"""Versioned, guarded assembly storage for Hermes Screening Room.

Writes are enabled ONLY in a trusted isolated orchestration process that sets
``HERMES_SCREENING_ASSEMBLY_WRITER=1`` in its own environment. Caller arguments
can never enable writes, and both registration and every write handler enforce
the guard independently. Read handlers open SQLite with ``mode=ro`` and never
create schema or a database file.

The assembly JSON contract is frozen in ``assembly_contract.py``; this module
adds storage, compare-and-swap revisions, idempotent replay, pinned media
digests and build receipts without changing that contract or gate semantics.
"""
from __future__ import annotations

from contextlib import contextmanager, closing
import copy
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import time
from typing import Any, Iterator, Mapping

from . import assembly_contract as ac
from . import catalog
from .config import load_screening_config, resolve_hermes_home

WRITER_ENV = "HERMES_SCREENING_ASSEMBLY_WRITER"
MAX_OPS = 128
SCHEMA_VERSION = 1

# Test seam only: a callable invoked inside the write transaction before commit.
# Production never sets it; tests inject a crash to prove rollback.
crash_hook = None


class StoreError(ValueError):
    """Base class for all assembly-store failures."""


class WriterDisabled(StoreError):
    """The process environment does not authorize assembly writes."""


class NotFound(StoreError):
    """A requested assembly, revision or build does not exist."""


class Conflict(StoreError):
    """Replay conflict, receipt conflict or another contention case."""


class StaleParent(StoreError):
    """The supplied base revision is no longer the head."""


class InvalidOperation(StoreError):
    """An operation batch is malformed or produces an invalid assembly."""


class PinVerifyError(StoreError):
    """A pinned media item changed, escaped scope or cannot be verified."""


def writer_enabled() -> bool:
    """True only for the exact writer value in the process environment."""
    return os.environ.get(WRITER_ENV) == "1"


def _require_writer() -> None:
    if not writer_enabled():
        raise WriterDisabled(
            f"assembly writes require {WRITER_ENV}=1 in the process environment"
        )


def db_path() -> Path:
    """Resolve the separate assemblies database dynamically, never at import."""
    return resolve_hermes_home() / "plugin-data" / "screening-room" / "assemblies.sqlite3"


SCHEMA = f"""
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revisions (
    project_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    parent_id TEXT,
    operation_id TEXT NOT NULL,
    document TEXT NOT NULL,
    created_utc TEXT NOT NULL,
    PRIMARY KEY (project_id, episode_id, revision_id)
);
CREATE TABLE IF NOT EXISTS heads (
    project_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    PRIMARY KEY (project_id, episode_id)
);
CREATE TABLE IF NOT EXISTS operations (
    project_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    base_id TEXT,
    revision_id TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    created_utc TEXT NOT NULL,
    PRIMARY KEY (project_id, episode_id, operation_id)
);
CREATE TABLE IF NOT EXISTS allocations (
    project_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    last_revision INTEGER NOT NULL,
    PRIMARY KEY (project_id, episode_id, asset_id)
);
CREATE TABLE IF NOT EXISTS builds (
    project_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    receipt TEXT NOT NULL,
    created_utc TEXT NOT NULL,
    PRIMARY KEY (project_id, episode_id, revision_id, job_id)
);
CREATE INDEX IF NOT EXISTS revisions_scope ON revisions (project_id, episode_id, revision_id);
CREATE INDEX IF NOT EXISTS builds_scope ON builds (project_id, episode_id, revision_id);
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '{SCHEMA_VERSION}');
"""


def _connect(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(path, timeout=15, isolation_level=None)
    conn.execute("PRAGMA busy_timeout = 15000")
    conn.row_factory = sqlite3.Row
    return conn


def _safe_db_path(path: Path, missing: type[StoreError] = StoreError) -> Path:
    """Reject symlinked/non-regular database paths on both read and write."""
    if path.is_symlink():
        raise StoreError("assembly database path is a symlink")
    if not path.is_file():
        raise missing("assembly store is not initialized")
    return path


def init_db() -> Path:
    """Create the assemblies database. Writer-guard enforced."""
    _require_writer()
    path = db_path()
    if path.is_symlink():
        raise StoreError("assembly database path is a symlink")
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(_connect(path)) as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path


@contextmanager
def read_conn() -> Iterator[sqlite3.Connection]:
    """Open a strictly read-only connection; never create schema or a file."""
    path = _safe_db_path(db_path(), missing=NotFound)
    uri = f"file:{path.resolve()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=15)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def _write_tx() -> Iterator[sqlite3.Connection]:
    """Writer-guarded immediate transaction; rolled back on any exception."""
    _require_writer()
    path = init_db()
    _safe_db_path(path)
    conn = _connect(path)
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        if crash_hook is not None:
            crash_hook()
        conn.execute("COMMIT")
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        conn.close()


def utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _scope(project_id: Any, episode_id: Any) -> tuple[str, str]:
    ac._id(project_id, "project_id")
    ac._id(episode_id, "episode_id")
    return str(project_id), str(episode_id)


def _revision_id(value: Any) -> str:
    ac._id(value, "revision_id")
    return str(value)


def _doc(row: sqlite3.Row | Mapping[str, Any]) -> dict[str, Any]:
    return json.loads(row["document"])


def head_id(project_id: str, episode_id: str) -> str:
    project_id, episode_id = _scope(project_id, episode_id)
    with read_conn() as conn:
        row = conn.execute(
            "SELECT revision_id FROM heads WHERE project_id=? AND episode_id=?",
            (project_id, episode_id),
        ).fetchone()
    if row is None:
        raise NotFound("no assembly head for this scope")
    return str(row["revision_id"])


def get_assembly(
    project_id: str, episode_id: str, revision_id: str | None = None
) -> dict[str, Any]:
    project_id, episode_id = _scope(project_id, episode_id)
    if revision_id is None:
        revision_id = head_id(project_id, episode_id)
    else:
        revision_id = _revision_id(revision_id)
    with read_conn() as conn:
        row = conn.execute(
            """SELECT document FROM revisions
               WHERE project_id=? AND episode_id=? AND revision_id=?""",
            (project_id, episode_id, revision_id),
        ).fetchone()
    if row is None:
        raise NotFound(f"unknown assembly revision: {revision_id}")
    return _doc(row)


def list_builds(project_id: str, episode_id: str, revision_id: str) -> list[dict[str, Any]]:
    project_id, episode_id = _scope(project_id, episode_id)
    revision_id = _revision_id(revision_id)
    with read_conn() as conn:
        rows = conn.execute(
            """SELECT receipt FROM builds
               WHERE project_id=? AND episode_id=? AND revision_id=? ORDER BY job_id""",
            (project_id, episode_id, revision_id),
        ).fetchall()
    return [json.loads(row["receipt"]) for row in rows]


def diff(project_id: str, episode_id: str, base_id: str, target_id: str) -> dict[str, Any]:
    """Compare two immutable revisions (read-only).

    A placement is reported with ``position`` when its neighbours among the
    placements present in BOTH revisions change. Pure insertion/removal shifts
    absolute indices without reordering anyone, so they do not produce false
    position changes; a move that swaps adjacent placements or moves one to
    the tail does.
    """
    project_id, episode_id = _scope(project_id, episode_id)
    base = get_assembly(project_id, episode_id, base_id)
    target = get_assembly(project_id, episode_id, target_id)
    if base["project_id"] != target["project_id"] or base["episode_id"] != target["episode_id"]:
        raise NotFound("cross-scope assembly comparison")

    def by_id(doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
        return {part["id"]: part for part in doc["placements"]}

    base_parts, target_parts = by_id(base), by_id(target)
    changes: dict[str, set[str]] = {}
    for part_id in sorted(set(base_parts) | set(target_parts)):
        old, new = base_parts.get(part_id), target_parts.get(part_id)
        fields: set[str] = set()
        if old is None or new is None:
            fields.add("presence")
        else:
            for key in sorted(set(old) | set(new)):
                if old.get(key) != new.get(key):
                    fields.add(key)
        if fields:
            changes[part_id] = fields
    base_order = [p["id"] for p in base["placements"]]
    target_order = [p["id"] for p in target["placements"]]
    shared = set(base_parts) & set(target_parts)
    base_shared = [i for i in base_order if i in shared]
    target_shared = [i for i in target_order if i in shared]

    def neighbours(order: list[str]) -> dict[str, tuple[str | None, str | None]]:
        result: dict[str, tuple[str | None, str | None]] = {}
        for index, part_id in enumerate(order):
            before = order[index - 1] if index else None
            after = order[index + 1] if index + 1 < len(order) else None
            result[part_id] = (before, after)
        return result

    base_neighbours = neighbours(base_shared)
    target_neighbours = neighbours(target_shared)
    for part_id in sorted(shared):
        if base_neighbours[part_id] != target_neighbours[part_id]:
            changes.setdefault(part_id, set()).add("position")
    return {
        "changes": [
            {"id": part_id, "fields": sorted(fields)}
            for part_id, fields in sorted(changes.items())
        ]
    }


# --- controlled pin ingestion ------------------------------------------------

def _file_digest(path: Path, root: Path) -> str:
    """Hash a regular file through a safe fd; reject symlinks and escapes."""
    try:
        resolved_root = root.resolve(strict=True)
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise PinVerifyError(f"pin path cannot be resolved: {exc}") from None
    if not resolved.is_relative_to(resolved_root):
        raise PinVerifyError("pin path escapes the library root")
    if path.is_symlink() or resolved.is_symlink():
        raise PinVerifyError("pin path is a symlink")
    try:
        before = os.stat(path, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode):
            raise PinVerifyError("pin is not a regular file")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0))
    except OSError as exc:
        raise PinVerifyError(f"pin cannot be opened safely: {exc}") from None
    digest = hashlib.sha256()
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise PinVerifyError("pin file was replaced before hashing")
        while chunk := os.read(fd, 65536):
            digest.update(chunk)
        mid = os.fstat(fd)
        after = os.stat(path, follow_symlinks=False)
    except OSError as exc:
        raise PinVerifyError(f"pin hashing failed: {exc}") from None
    finally:
        os.close(fd)
    for label, info in (("descriptor", mid), ("path", after)):
        if (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns) != (
            before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns
        ):
            raise PinVerifyError(f"pin changed during hashing ({label} stat mismatch)")
    return digest.hexdigest()


def verify_pins(assembly: Mapping[str, Any], cfg: Any = None) -> dict[str, Any]:
    """Verify every pin against the catalog scan and safe file digest.

    Lookups are by video_id from the catalog only: caller-supplied paths are
    never consulted. The returned assembly has authoritative sha256 values.
    """
    if cfg is None:
        cfg = load_screening_config()
    result = copy.deepcopy(dict(assembly))
    cat = catalog.scan_catalog(cfg)
    by_video: dict[str, list[tuple[Path, dict[str, Any]]]] = {}
    for path, meta in cat.values():
        by_video.setdefault(meta["id"], []).append((path, meta))

    def check(pin: Any, where: str) -> None:
        try:
            ac._check_pin(pin, where)
        except Exception as exc:
            raise PinVerifyError(f"{where}: invalid pin: {exc}") from None
        if pin["project_id"] != result["project_id"] or pin["episode_id"] != result["episode_id"]:
            raise PinVerifyError(f"{where}: foreign project/episode scope")
        # Only catalog entries in the pin's scope are eligible. Foreign-scope
        # entries with a colliding id (or hostile metadata) cannot block a
        # legitimate in-scope pin, nor can they be substituted for it.
        in_scope = [
            (path, meta) for path, meta in by_video.get(pin["video_id"], [])
            if meta["project_id"] == pin["project_id"]
            and meta["episode_id"] == pin["episode_id"]
        ]
        if len(in_scope) != 1:
            raise PinVerifyError(f"{where}: video_id is not uniquely in scope")
        path, meta = in_scope[0]
        if meta["version"] != pin["version"]:
            raise PinVerifyError(f"{where}: version changed")
        actual = _file_digest(path, cfg.library_root)
        if pin["sha256"] != actual:
            raise PinVerifyError(f"{where}: sha256 mismatch")
        if meta["revision"] != pin["revision"]:
            raise PinVerifyError(f"{where}: revision label changed")

    for pi, part in enumerate(result["placements"]):
        for ti, take in enumerate(part["takes"]):
            if take["clip"] is not None:
                check(take["clip"], f"placements[{pi}].takes[{ti}].clip")
        for fi, frame in enumerate(part["keyframes"]):
            if frame["image"] is not None:
                check(frame["image"], f"placements[{pi}].keyframes[{fi}].image")
    return result


# --- operation application ---------------------------------------------------

def _op_doc(op: Any) -> str:
    try:
        return json.dumps(op, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    except (TypeError, ValueError):
        raise InvalidOperation("operation is not JSON-serializable") from None


def _payload_hash(payload: Mapping[str, Any]) -> str:
    return hashlib.sha256(_op_doc(payload).encode("utf-8")).hexdigest()


def _op_id(value: Any, where: str) -> str:
    try:
        return _revision_id(value)
    except StoreError:
        raise InvalidOperation(f"{where}: invalid identifier") from None
    except BaseException as exc:
        raise InvalidOperation(f"{where}: invalid identifier ({exc})") from None


def _valid_part(part: Any) -> dict[str, Any]:
    if not isinstance(part, dict):
        raise InvalidOperation("insert/replace requires a part object")
    result = copy.deepcopy(part)
    try:
        ac._check_part(result, "part")
    except Exception as exc:
        raise InvalidOperation(f"invalid part: {exc}") from None
    return result


def apply_ops(base: dict[str, Any] | None, ops: Any, cfg: Any = None) -> dict[str, Any]:
    """Apply a bounded, tagged operation batch to a base assembly snapshot."""
    if not isinstance(ops, list) or not ops or len(ops) > MAX_OPS:
        raise InvalidOperation(f"ops must be a nonempty list of at most {MAX_OPS} operations")
    if base is None:
        doc = {
            "schema": "assembly/v1",
            "project_id": "",
            "episode_id": "",
            "revision_id": "",
            "parent_id": None,
            "fps": {"num": 30, "den": 1},
            "placements": [],
            "operation_id": "",
            "reason": "",
            "author_card": "",
        }
    else:
        doc = copy.deepcopy(dict(base))

    for index, op in enumerate(ops):
        where = f"ops[{index}]"
        if not isinstance(op, dict) or not isinstance(op.get("op"), str):
            raise InvalidOperation(f"{where}: expected an object with an 'op' tag")
        kind = op["op"]
        extra = set(op) - {"op", "part", "id", "after_id", "take", "keyframes"}
        if extra:
            raise InvalidOperation(f"{where}: unexpected fields {sorted(extra)}")
        placements = doc["placements"]
        if kind in {"insert", "replace"}:
            part = _valid_part(op.get("part"))
            expected = {"op", "part"} if kind == "replace" else {"op", "part", "after_id"}
            if set(op) - expected:
                raise InvalidOperation(f"{where}: wrong fields for {kind}")
            if kind == "replace":
                found = False
                for i, current in enumerate(placements):
                    if current["id"] == part["id"]:
                        placements[i] = part
                        found = True
                        break
                if not found:
                    raise InvalidOperation(f"{where}: unknown placement {part['id']}")
            else:
                if any(p["id"] == part["id"] for p in placements):
                    raise InvalidOperation(f"{where}: duplicate placement id")
                after = op.get("after_id")
                if after is not None:
                    try:
                        ac._id(after, where + ".after_id")
                    except BaseException as exc:
                        raise InvalidOperation(f"{where}: invalid after_id ({exc})") from None
                    positions = [i for i, p in enumerate(placements) if p["id"] == after]
                    if len(positions) != 1:
                        raise InvalidOperation(f"{where}: unknown after_id")
                    placements.insert(positions[0] + 1, part)
                else:
                    placements.append(part)
        elif kind == "move":
            if set(op) - {"op", "id", "after_id"}:
                raise InvalidOperation(f"{where}: wrong fields for move")
            target = _op_id(op.get("id"), where)
            positions = [i for i, p in enumerate(placements) if p["id"] == target]
            if len(positions) != 1:
                raise InvalidOperation(f"{where}: unknown placement {target}")
            part = placements.pop(positions[0])
            after = op.get("after_id")
            if after is not None:
                try:
                    ac._id(after, where + ".after_id")
                except BaseException as exc:
                    raise InvalidOperation(f"{where}: invalid after_id ({exc})") from None
                if after == target:
                    raise InvalidOperation(f"{where}: cannot move after itself")
                dest = [i for i, p in enumerate(placements) if p["id"] == after]
                if len(dest) != 1:
                    raise InvalidOperation(f"{where}: unknown after_id")
                placements.insert(dest[0] + 1, part)
            else:
                placements.append(part)
        elif kind == "remove":
            if set(op) - {"op", "id"}:
                raise InvalidOperation(f"{where}: wrong fields for remove")
            target = _op_id(op.get("id"), where)
            kept = [p for p in placements if p["id"] != target]
            if len(kept) == len(placements):
                raise InvalidOperation(f"{where}: unknown placement {target}")
            doc["placements"] = kept
        elif kind == "set_take":
            if set(op) - {"op", "id", "take"}:
                raise InvalidOperation(f"{where}: wrong fields for set_take")
            target = _op_id(op.get("id"), where)
            take = op.get("take")
            if not isinstance(take, dict):
                raise InvalidOperation(f"{where}: take must be an object")
            try:
                ac._check_take(take, where + ".take")
            except Exception as exc:
                raise InvalidOperation(f"{where}: invalid take: {exc}") from None
            part = next((p for p in placements if p["id"] == target), None)
            if part is None:
                raise InvalidOperation(f"{where}: unknown placement {target}")
            if any(t["id"] == take["id"] for t in part["takes"] if t["id"] != take["id"]):
                raise InvalidOperation(f"{where}: duplicate take id")
            part["takes"] = [t for t in part["takes"] if t["id"] != take["id"]] + [copy.deepcopy(take)]
            part["selected"] = take["id"]
        elif kind == "set_frames":
            if set(op) - {"op", "id", "keyframes"}:
                raise InvalidOperation(f"{where}: wrong fields for set_frames")
            target = _op_id(op.get("id"), where)
            keyframes = op.get("keyframes")
            if not isinstance(keyframes, list):
                raise InvalidOperation(f"{where}: keyframes must be an array")
            try:
                ac._array(keyframes, where + ".keyframes")
                for i, frame in enumerate(keyframes):
                    ac._check_frame(frame, f"{where}.keyframes[{i}]")
            except Exception as exc:
                raise InvalidOperation(f"{where}: invalid keyframes: {exc}") from None
            part = next((p for p in placements if p["id"] == target), None)
            if part is None:
                raise InvalidOperation(f"{where}: unknown placement {target}")
            part["keyframes"] = copy.deepcopy(keyframes)
        else:
            raise InvalidOperation(f"{where}: unknown operation {kind!r}")

    if base is None:
        if any(op["op"] not in {"insert", "replace"} for op in ops):
            raise InvalidOperation("initial assembly may only insert parts")
        first = ops[0]["part"]
        doc["project_id"] = first["project_id"] if "project_id" in first else ""
        # project/episode/reason/etc. are stamped by commit, not by the batch.
    return doc


# --- writes ------------------------------------------------------------------

def _allocate_revision(conn: sqlite3.Connection, project_id: str, episode_id: str,
                       asset_ids: list[str]) -> str:
    """Allocate the next revision under the immediate transaction lock.

    The whole database is serialized by ``BEGIN IMMEDIATE`` in ``_write_tx``;
    per-asset rows additionally record the highest number handed out for each
    pinned asset so a missing head row cannot make numbering regress.
    """
    current = conn.execute(
        "SELECT revision_id FROM heads WHERE project_id=? AND episode_id=?",
        (project_id, episode_id),
    ).fetchone()
    number = 0
    if current is not None:
        tail = str(current["revision_id"]).lstrip("r")
        if not tail.isdigit():
            raise Conflict("corrupt head revision")
        number = int(tail)
    # The highest previously allocated or recorded revision is authoritative:
    # a missing/damaged head row must never let allocation numbers regress.
    row = conn.execute(
        """SELECT MAX(last_revision) AS last FROM allocations
           WHERE project_id=? AND episode_id=?""",
        (project_id, episode_id),
    ).fetchone()
    number = max(number, int(row["last"] or 0))
    row = conn.execute(
        "SELECT revision_id FROM revisions WHERE project_id=? AND episode_id=?",
        (project_id, episode_id),
    ).fetchall()
    for recorded in row:
        tail = str(recorded["revision_id"]).lstrip("r")
        if not tail.isdigit():
            raise Conflict("corrupt recorded revision")
        number = max(number, int(tail))
    ids = sorted(set(asset_ids))
    if ids:
        row = conn.execute(
            f"""SELECT MAX(last_revision) AS last FROM allocations
                WHERE project_id=? AND episode_id=? AND asset_id IN ({",".join("?" for _ in ids)})""",
            (project_id, episode_id, *ids),
        ).fetchone()
        number = max(number, int(row["last"] or 0))
    for asset_id in ids:
        conn.execute(
            """INSERT INTO allocations (project_id, episode_id, asset_id, last_revision)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(project_id, episode_id, asset_id)
               DO UPDATE SET last_revision=max(last_revision, excluded.last_revision)""",
            (project_id, episode_id, asset_id, number + 1),
        )
    conn.execute(
        """INSERT INTO heads (project_id, episode_id, revision_id) VALUES (?, ?, ?)
           ON CONFLICT(project_id, episode_id)
           DO UPDATE SET revision_id=excluded.revision_id""",
        (project_id, episode_id, f"r{number + 1}"),
    )
    return f"r{number + 1}"


def commit(
    project_id: str,
    episode_id: str,
    *,
    base_id: str | None,
    operation_id: str,
    reason: str,
    author_card: str,
    fps: Any,
    ops: Any,
    cfg: Any = None,
) -> dict[str, Any]:
    """Commit an operation batch with compare-and-swap semantics.

    Idempotency key: (project_id, episode_id, operation_id, reason,
    author_card, fps, ops). ``base_id`` is NOT part of it: a client retry with
    a stale or advanced base returns the original revision before the head
    check, while an operation_id reused with a changed payload is a Conflict.
    """
    _require_writer()
    project_id, episode_id = _scope(project_id, episode_id)
    ac._id(operation_id, "operation_id")
    ac._text(reason, "reason")
    ac._id(author_card, "author_card")
    try:
        ac._object(fps, frozenset(("num", "den")), "fps")
        ac._positive(fps["num"], "fps.num")
        ac._positive(fps["den"], "fps.den")
    except Exception as exc:
        raise InvalidOperation(f"invalid fps: {exc}") from None
    if base_id is not None:
        base_id = _revision_id(base_id)
    if cfg is None:
        cfg = load_screening_config()
    # base_id is deliberately excluded from the idempotency key: a legitimate
    # client retry may carry a stale or advanced base and must still replay the
    # original revision. Every other field is part of the operation payload.
    payload = {
        "project_id": project_id,
        "episode_id": episode_id,
        "operation_id": operation_id,
        "reason": reason,
        "author_card": author_card,
        "fps": dict(fps),
        "ops": ops,
    }
    payload_hash = _payload_hash(payload)
    stamp = utc_now()

    with _write_tx() as conn:
        # Replay is checked before the head: an idempotent retry returns the
        # original revision even after the head has advanced.
        replay = conn.execute(
            """SELECT revision_id, payload_sha256 FROM operations
               WHERE project_id=? AND episode_id=? AND operation_id=?""",
            (project_id, episode_id, operation_id),
        ).fetchone()
        if replay is not None:
            if replay["payload_sha256"] != payload_hash:
                raise Conflict("operation_id reused with a different payload")
            row = conn.execute(
                """SELECT document FROM revisions
                   WHERE project_id=? AND episode_id=? AND revision_id=?""",
                (project_id, episode_id, replay["revision_id"]),
            ).fetchone()
            if row is None:
                raise Conflict("replay points to a missing revision")
            return _doc(row)

        head = conn.execute(
            "SELECT revision_id FROM heads WHERE project_id=? AND episode_id=?",
            (project_id, episode_id),
        ).fetchone()
        actual_head = str(head["revision_id"]) if head is not None else None
        if actual_head != base_id:
            raise StaleParent(f"base_id {base_id} is not the head ({actual_head})")
        base = None
        if base_id is not None:
            base_row = conn.execute(
                """SELECT document FROM revisions
                   WHERE project_id=? AND episode_id=? AND revision_id=?""",
                (project_id, episode_id, base_id),
            ).fetchone()
            if base_row is None:
                raise NotFound(f"unknown base revision: {base_id}")
            base = _doc(base_row)

        doc = apply_ops(base, ops, cfg)
        doc["project_id"] = project_id
        doc["episode_id"] = episode_id
        doc["fps"] = dict(fps)
        doc["operation_id"] = operation_id
        doc["reason"] = reason
        doc["author_card"] = author_card
        doc["parent_id"] = base_id
        # Allocation happens inside the immediate transaction, before the
        # contract validation, so the document carries its server-assigned ID.
        asset_ids = [
            pin["asset_id"]
            for part in doc["placements"]
            for take in part["takes"]
            if (pin := take["clip"]) is not None
        ]
        revision_id = _allocate_revision(conn, project_id, episode_id, asset_ids)
        doc["revision_id"] = revision_id
        try:
            ac.validate_assembly(doc)
        except Exception as exc:
            raise InvalidOperation(f"resulting assembly is invalid: {exc}") from None
        doc = verify_pins(doc, cfg)
        try:
            ac.validate_assembly(doc)
        except Exception as exc:
            raise InvalidOperation(f"final assembly is invalid: {exc}") from None
        encoded = json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        conn.execute(
            """INSERT INTO revisions
               (project_id, episode_id, revision_id, parent_id, operation_id, document, created_utc)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (project_id, episode_id, revision_id, base_id, operation_id, encoded, stamp),
        )
        conn.execute(
            """INSERT INTO operations
               (project_id, episode_id, operation_id, base_id, revision_id, payload_sha256, created_utc)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (project_id, episode_id, operation_id, base_id, revision_id, payload_hash, stamp),
        )
    return doc


def attach_build(
    project_id: str, episode_id: str, revision_id: str, receipt: Any, cfg: Any = None
) -> dict[str, Any]:
    """Bind a validated build receipt to one immutable revision."""
    _require_writer()
    project_id, episode_id = _scope(project_id, episode_id)
    revision_id = _revision_id(revision_id)
    if cfg is None:
        cfg = load_screening_config()
    with _write_tx() as conn:
        row = conn.execute(
            """SELECT document FROM revisions
               WHERE project_id=? AND episode_id=? AND revision_id=?""",
            (project_id, episode_id, revision_id),
        ).fetchone()
        if row is None:
            raise NotFound(f"unknown assembly revision: {revision_id}")
        assembly = _doc(row)
        try:
            ac.validate_receipt(receipt, assembly)
        except Exception as exc:
            raise Conflict(f"invalid receipt: {exc}") from None
        verify_pins(assembly, cfg)
        job_id = receipt["job_id"]
        encoded = json.dumps(receipt, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        existing = conn.execute(
            """SELECT receipt FROM builds
               WHERE project_id=? AND episode_id=? AND revision_id=? AND job_id=?""",
            (project_id, episode_id, revision_id, job_id),
        ).fetchone()
        if existing is not None:
            if existing["receipt"] != encoded:
                raise Conflict("build job_id reused with a different receipt")
            return copy.deepcopy(receipt)
        conn.execute(
            """INSERT INTO builds (project_id, episode_id, revision_id, job_id, receipt, created_utc)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (project_id, episode_id, revision_id, job_id, encoded, utc_now()),
        )
    return copy.deepcopy(receipt)
