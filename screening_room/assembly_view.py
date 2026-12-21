"""Read-only HTTP view over pinned assembly revisions.

This module is deliberately free of IO beyond two strictly read-only sources:
the versioned assembly store (SQLite ``mode=ro``) and the media catalog scan.
It never calls auto-sync, snapshot, review-ledger or initializer paths, and it
exposes no mutating routes. The caller's identity is not consulted: access is
gated by a secret capability token provisioned in the server's single owner
profile and injected by the host. The token gates the same process home the
read-only store resolves; a profile *name* alone is never a credential.

All response objects are built from closed contract fields; local filesystem
paths, card bodies and private scope labels are never serialized.
"""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import re
import sys
import threading
from typing import Any, Mapping

PLUGIN_DIR = Path(__file__).resolve().parent.parent
PKG_NAME = "hermes_screening_room_core"


def _load_core() -> None:
    """Load sibling core modules under the router's shared package name."""
    pkg_dir = PLUGIN_DIR / "screening_room"
    if PKG_NAME not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            PKG_NAME, pkg_dir / "__init__.py", submodule_search_locations=[str(pkg_dir)]
        )
        if spec is None or spec.loader is None:
            raise RuntimeError("Could not load screening_room core")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[PKG_NAME] = mod
        spec.loader.exec_module(mod)

    for name in ("config", "catalog", "kanban_sync", "assembly_contract", "assembly_store", "reviews"):
        full = f"{PKG_NAME}.{name}"
        if full not in sys.modules:
            spec = importlib.util.spec_from_file_location(full, pkg_dir / f"{name}.py")
            if spec is None or spec.loader is None:
                raise RuntimeError(f"Could not load {full}")
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full] = mod
            spec.loader.exec_module(mod)


_load_core()
config = sys.modules[f"{PKG_NAME}.config"]
catalog = sys.modules[f"{PKG_NAME}.catalog"]
kanban_sync = sys.modules[f"{PKG_NAME}.kanban_sync"]
ac = sys.modules[f"{PKG_NAME}.assembly_contract"]
store = sys.modules[f"{PKG_NAME}.assembly_store"]
reviews = sys.modules[f"{PKG_NAME}.reviews"]

# The FastAPI module owns the actual route decorators; importing it here gives
# the view the same helper surface (and test seam) without duplicating logic.
_api_spec = importlib.util.spec_from_file_location(
    "hermes_screening_room_api_view", PLUGIN_DIR / "dashboard" / "plugin_api.py"
)
if _api_spec is None or _api_spec.loader is None:
    raise RuntimeError("Could not load the dashboard plugin API")
api_module = importlib.util.module_from_spec(_api_spec)
_api_spec.loader.exec_module(api_module)

PROFILE_HEADER = "X-Hermes-Assembly-Profile"
TOKEN_HEADER = "X-Hermes-Assembly-Token"
TOKEN_FILE = "assembly_view.token"
_SAFE_PROFILE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}\Z")
_TOKEN_RE = re.compile(r"[0-9a-f]{64}\Z")
_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_CHUNK_SIZE = 1024 * 256

_PIN_VIEW_FIELDS = ("video_id", "version", "revision", "role")
_FRAME_VIEW_FIELDS = ("role", "image", "offset", "take_id")
_PART_VIEW_FIELDS = (
    "id", "kind", "title", "frames", "start", "end", "status",
    "selected", "source", "keyframes", "producers",
)


class ViewError(ValueError):
    """A view request that must surface as an HTTP error."""


class Unauthorized(ViewError):
    """The host profile header is absent, malformed or mismatched."""


class ProfileUnavailable(ViewError):
    """The owner profile has no initialized assembly store."""


class InvalidScope(ViewError):
    """A scope identifier is malformed or does not own the revision."""


class UnknownAssembly(ViewError):
    """The requested revision, member or media does not exist in scope."""


class StaleAssemblyMedia(ViewError):
    """A pinned file no longer matches its catalog token or digest."""


def _sanitize_pin(pin: Any) -> dict[str, Any] | None:
    if pin is None:
        return None
    return {key: pin[key] for key in _PIN_VIEW_FIELDS}


def _sanitize_frame(frame: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "role": frame["role"],
        "image": _sanitize_pin(frame.get("image")),
        "offset": frame.get("offset"),
        "take_id": frame.get("take_id"),
    }


def _sanitize_rendition(rendition: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if rendition is None:
        return None
    return {
        "media": _sanitize_pin(rendition["media"]),
        "timescale": rendition["timescale"],
        "origin_ticks": rendition["origin_ticks"],
        "runs": [
            {"frame": run["frame"], "pts": run["pts"], "step": run["step"]}
            for run in rendition["runs"]
        ],
    }


def token_path(cfg: Any) -> Path:
    """Host-only capability file inside the single owner profile's data dir."""
    return Path(cfg.data_dir) / TOKEN_FILE


def provision_view_token(cfg: Any) -> str:
    """Provision (or read) the host capability. Never called from a GET route."""
    import secrets
    import tempfile

    path = token_path(cfg)
    parent = path.parent
    # The capability lives in a private directory: create it 0700 even when
    # the data dir does not exist yet (mode is independent of the umask).
    parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(parent, 0o700)
    except OSError:
        pass
    try:
        return _read_view_token(path)
    except Unauthorized as exc:
        if "symlink" in str(exc):
            raise
    except (OSError, UnicodeError):
        pass
    # Write a complete, durable token to a private temporary file first, then
    # publish it with an atomic hard link. O_EXCL-style link contention means
    # a loser can never observe an empty half-written capability file.
    token = secrets.token_hex(32)
    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".view-token-", dir=parent)
    tmp = Path(tmp_name)
    try:
        os.fchmod(tmp_fd, 0o600)
        with os.fdopen(tmp_fd, "w", encoding="ascii") as handle:
            handle.write(token + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(tmp, path)
        except FileExistsError:
            return _read_view_token(path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    else:
        try:
            tmp.unlink()
        except OSError:
            pass
    return token


def _read_view_token(path: Path) -> str:
    """Read the capability through a no-follow descriptor, never by name."""
    if not hasattr(os, "O_NOFOLLOW"):
        raise Unauthorized("assembly view token unavailable")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
    except OSError:
        raise Unauthorized("assembly view token unavailable") from None
    try:
        info = os.fstat(fd)
        if not os.path.isfile(path) or info.st_size > 128:
            raise Unauthorized("invalid assembly view token")
        data = b""
        while chunk := os.read(fd, 128 - len(data)):
            data += chunk
    except OSError:
        raise Unauthorized("assembly view token unavailable") from None
    finally:
        os.close(fd)
    try:
        token = data.decode("ascii").strip()
    except UnicodeError:
        raise Unauthorized("invalid assembly view token") from None
    if not _TOKEN_RE.fullmatch(token):
        raise Unauthorized("invalid assembly view token")
    return token


def _profile(cfg: Any, request: Any) -> str:
    """Authenticate the single owner profile with a host-held secret token.

    A profile *name* is metadata, not a credential: it is never sufficient.
    The token file is provisioned privately in the owner profile's data dir;
    both the token and the resolved profile home are checked, and reads always
    go through that same process home via the store's dynamic resolver.
    """
    import hmac

    supplied_token = str(request.headers.get(TOKEN_HEADER) or "").strip()
    supplied_profile = str(request.headers.get(PROFILE_HEADER) or "").strip()
    if supplied_profile and not _SAFE_PROFILE_RE.fullmatch(supplied_profile):
        raise Unauthorized("invalid assembly profile")
    if not _TOKEN_RE.fullmatch(supplied_token):
        raise Unauthorized("assembly view token required")
    home = Path(cfg.hermes_home).resolve()
    # Bind the authenticated home to the exact database the read handlers use;
    # a process-home change between config load and store access fails closed.
    expected_db = Path(cfg.data_dir) / "assemblies.sqlite3"
    if store.db_path().resolve() != expected_db.resolve():
        raise Unauthorized("assembly profile mismatch")
    if supplied_profile and supplied_profile != home.name:
        raise Unauthorized("assembly profile mismatch")
    path = token_path(cfg)
    try:
        expected = _read_view_token(path)
    except Unauthorized:
        raise Unauthorized("assembly view token unavailable") from None
    if not hmac.compare_digest(supplied_token, expected):
        raise Unauthorized("assembly profile mismatch")
    return home.name


def _scoped(project_id: str | None, episode_id: str | None) -> tuple[str, str]:
    if not project_id or not episode_id:
        raise InvalidScope("project_id and episode_id are required")
    try:
        ac._id(project_id, "project_id")
        ac._id(episode_id, "episode_id")
    except BaseException as exc:
        raise InvalidScope(f"invalid scope: {exc}") from None
    return str(project_id), str(episode_id)


def _revision(value: str) -> str:
    try:
        ac._id(value, "revision_id")
    except BaseException as exc:
        raise UnknownAssembly(f"invalid revision: {exc}") from None
    return str(value)


def _read_assembly(project_id: str, episode_id: str, revision_id: str) -> dict[str, Any]:
    revision_id = _revision(revision_id)
    try:
        doc = store.get_assembly(project_id, episode_id, revision_id)
    except store.NotFound as exc:
        # A revision that exists under another scope is a cross-scope denial;
        # an entirely unknown id is simply not found.
        with store.read_conn() as conn:
            row = conn.execute(
                "SELECT 1 FROM revisions WHERE revision_id=? LIMIT 1", (revision_id,)
            ).fetchone()
        if row is not None:
            raise InvalidScope("revision belongs to another scope") from None
        raise UnknownAssembly(str(exc)) from None
    if doc["project_id"] != project_id or doc["episode_id"] != episode_id:
        raise InvalidScope("assembly belongs to another scope")
    return doc


def _state(project_id: str, episode_id: str, doc: Mapping[str, Any]) -> str:
    revision_id = doc["revision_id"]
    if store.list_builds(project_id, episode_id, revision_id):
        return "built"
    parent = doc.get("parent_id")
    if parent and store.list_builds(project_id, episode_id, parent):
        return "partial"
    return "draft"


def _receipt_for(project_id: str, episode_id: str, doc: Mapping[str, Any]) -> dict[str, Any] | None:
    builds = store.list_builds(project_id, episode_id, doc["revision_id"])
    if not builds:
        return None
    # A revision may carry several job receipts; the canonical timeline uses
    # the earliest by job id so the view is deterministic.
    return sorted(builds, key=lambda row: row["job_id"])[0]


def _part_status(part: Mapping[str, Any], receipt: Mapping[str, Any] | None) -> str:
    ranges = {r["id"]: r for r in (receipt or {}).get("ranges", [])}
    entry = ranges.get(part["id"])
    selected = next(
        (take for take in part["takes"] if take["id"] == part["selected"]), None
    )
    if receipt is None:
        if part["frames"] is None:
            return "missing"
        if selected is None:
            return "still"
        return "planned"
    if entry is None:
        return "missing"
    if selected is None:
        return "missing"
    clip = selected.get("clip")
    if clip is None:
        if selected.get("recipe_sha256") != entry["input_sha256"]:
            return "stale"
        return "excerpt"
    if clip["sha256"] != entry["input_sha256"]:
        return "stale"
    return "ready"


def build_assembly_view(
    project_id: str | None, episode_id: str | None, revision_id: str
) -> dict[str, Any]:
    """Build the sanitized, read-only timeline for one pinned revision."""
    project_id, episode_id = _scoped(project_id, episode_id)
    doc = _read_assembly(project_id, episode_id, revision_id)
    receipt = _receipt_for(project_id, episode_id, doc)
    ranges = {r["id"]: r for r in (receipt or {}).get("ranges", [])}
    parts = []
    for part in doc["placements"]:
        selected = next(
            (take for take in part["takes"] if take["id"] == part["selected"]), None
        )
        entry = ranges.get(part["id"])
        parts.append({
            "id": part["id"],
            "kind": part["kind"],
            "title": part["title"],
            "frames": part["frames"],
            "start": entry["start"] if entry else None,
            "end": entry["end"] if entry else None,
            "status": _part_status(part, receipt),
            "selected": part["selected"],
            "source": _sanitize_pin(selected.get("clip") if selected else None),
            "keyframes": [_sanitize_frame(frame) for frame in part["keyframes"]],
            "producers": [
                {"board": producer["board"], "card": producer["card"]}
                for producer in part["producers"]
            ],
        })
    return {
        "revision_id": doc["revision_id"],
        "parent_id": doc["parent_id"],
        "state": _state(project_id, episode_id, doc),
        "fps": {"num": doc["fps"]["num"], "den": doc["fps"]["den"]},
        "review": _sanitize_rendition(receipt.get("review") if receipt else None),
        "parts": parts,
    }


def list_assembly_views(project_id: str | None, episode_id: str | None) -> list[dict[str, Any]]:
    """List every immutable revision in one scope, oldest first."""
    project_id, episode_id = _scoped(project_id, episode_id)
    with store.read_conn() as conn:
        rows = conn.execute(
            """SELECT revision_id, parent_id, document FROM revisions
               WHERE project_id=? AND episode_id=?
               ORDER BY LENGTH(revision_id), revision_id""",
            (project_id, episode_id),
        ).fetchall()
    items = []
    for row in rows:
        doc = store._doc(row)
        if doc["project_id"] != project_id or doc["episode_id"] != episode_id:
            continue
        items.append({
            "revision_id": doc["revision_id"],
            "parent_id": doc["parent_id"],
            "state": _state(project_id, episode_id, doc),
        })
    if not items:
        raise UnknownAssembly("no assemblies for this scope")
    return items


def diff_view(
    project_id: str | None, episode_id: str | None, base_id: str, target_id: str
) -> dict[str, Any]:
    """Expose exactly the guard-free diff produced by the agent tool."""
    project_id, episode_id = _scoped(project_id, episode_id)
    _read_assembly(project_id, episode_id, base_id)
    _read_assembly(project_id, episode_id, target_id)
    return store.diff(project_id, episode_id, base_id, target_id)


# --- media identity and safe descriptor streaming --------------------------

_digest_cache: dict[tuple[int, int, int, int, int], str] = {}
_pin_identity: dict[tuple[str, ...], tuple[int, int, int, int, int]] = {}
_CACHE_LIMIT = 256
_CACHE_LOCK = threading.RLock()


def _file_identity(path: Path) -> os.stat_result:
    return os.stat(path, follow_symlinks=False)


def _identity_key(info: os.stat_result) -> tuple[int, int, int, int, int]:
    return (
        info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
    )


def _safe_realpath(path: Path, root: Path) -> Path:
    """Resolve once, then re-check containment on every later use.

    The path eventually opened must be the path that was checked: intermediate
    symlinked directories are rejected, and containment is verified against
    the resolved root. Callers open the returned realpath with O_NOFOLLOW, so
    the final component cannot be swapped for a symlink either.
    """
    try:
        resolved_root = root.resolve(strict=True)
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise StaleAssemblyMedia(f"media path cannot be resolved: {exc}") from None
    if not resolved.is_relative_to(resolved_root):
        raise StaleAssemblyMedia("media escapes the library root")
    if path.is_symlink() or resolved.is_symlink():
        raise StaleAssemblyMedia("media is a symlink")
    return resolved


def _open_verified(resolved: Path):
    """Open a resolved path with no-follow, checking before/after identity."""
    try:
        before = _file_identity(resolved)
        if not resolved.is_file() or not hasattr(os, "O_NOFOLLOW"):
            raise StaleAssemblyMedia("media is not a regular file")
        fd = os.open(resolved, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
    except OSError as exc:
        raise StaleAssemblyMedia(f"media cannot be opened safely: {exc}") from None
    try:
        opened = os.fstat(fd)
        key = _identity_key(opened)
        if key != _identity_key(before):
            raise StaleAssemblyMedia("media was replaced before opening")
        return fd, key
    except BaseException:
        os.close(fd)
        raise


def _evict(cache: dict) -> None:
    while len(cache) > _CACHE_LIMIT:
        cache.pop(next(iter(cache)))


def _verified_digest(
    path: Path, root: Path, expected: str,
    pin_key: tuple[str, ...] | None = None,
) -> int:
    """Hash through a no-follow fd; bind the digest to the opened identity.

    The stat before open, the fstat of the descriptor and the stat after read
    must all agree on device/inode/size/mtime/ctime. Caches are guarded by a
    process-wide reentrant lock because requests run in worker threads.
    """
    resolved = _safe_realpath(path, root)
    fd, key = _open_verified(resolved)
    try:
        with _CACHE_LOCK:
            digest = _digest_cache.get(key)
        if digest is None:
            import hashlib

            hasher = hashlib.sha256()
            while chunk := os.read(fd, 65536):
                hasher.update(chunk)
            digest = hasher.hexdigest()
            with _CACHE_LOCK:
                _digest_cache[key] = digest
                _evict(_digest_cache)
        try:
            after = _file_identity(resolved)
        except OSError as exc:
            raise StaleAssemblyMedia(f"media identity check failed: {exc}") from None
    except OSError as exc:
        raise StaleAssemblyMedia(f"media hash failed: {exc}") from None
    finally:
        os.close(fd)
    if _identity_key(after) != key:
        raise StaleAssemblyMedia("media identity changed during verification")
    if pin_key is not None:
        with _CACHE_LOCK:
            recorded = _pin_identity.setdefault(pin_key, key)
            if recorded != key:
                raise StaleAssemblyMedia(
                    "pinned media identity changed since first verification"
                )
            _evict(_pin_identity)
    if digest != expected:
        raise StaleAssemblyMedia("media digest mismatch")
    return key[2]


def check_stream_identity(path: Path, root: Path, pin_key: tuple[str, ...]) -> None:
    """Pre-flight the stream descriptor without reading any bytes."""
    resolved = _safe_realpath(path, root)
    fd, key = _open_verified(resolved)
    os.close(fd)
    with _CACHE_LOCK:
        recorded = _pin_identity.get(pin_key)
    if recorded is None or recorded != key:
        raise StaleAssemblyMedia("pinned media identity changed before streaming")


def stream_verified_range(
    path: Path,
    root: Path,
    pin_key: tuple[str, ...],
    start: int,
    length: int,
):
    """Yield bytes from a freshly opened, re-checked no-follow descriptor.

    Containment is re-evaluated at stream time: a directory swap between the
    digest check and the response must fail closed even when the final file
    identity is unchanged.
    """
    resolved = _safe_realpath(path, root)
    fd, key = _open_verified(resolved)
    try:
        with _CACHE_LOCK:
            recorded = _pin_identity.get(pin_key)
        if recorded is None or recorded != key:
            raise StaleAssemblyMedia("pinned media identity changed before streaming")
        os.lseek(fd, start, os.SEEK_SET)
        remaining = length
        while remaining > 0:
            chunk = os.read(fd, min(_CHUNK_SIZE, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
    finally:
        os.close(fd)


def _eligible_pins(view: Mapping[str, Any], video_id: str, rev: str) -> list[dict[str, Any]]:
    """Collect only pins bound to this exact revision and video id."""
    pins: list[dict[str, Any]] = []
    if view["review"] and view["review"]["media"]["video_id"] == video_id:
        pins.append(view["review"]["media"])
    for part in view["parts"]:
        if part["source"] and part["source"]["video_id"] == video_id:
            pins.append(part["source"])
        for frame in part["keyframes"]:
            image = frame["image"]
            if image and image["video_id"] == video_id:
                pins.append(image)
    return pins


def _exact_pin(pins: list[dict[str, Any]], version: str, rev: str) -> dict[str, Any] | None:
    """Select the one pin matching all three identity components.

    Revision-only matching let a wrong-version pin win by list order; the
    catalog version and requested revision must both agree before a digest is
    trusted.
    """
    return next(
        (pin for pin in pins if pin["version"] == version and pin["revision"] == rev),
        None,
    )


def resolve_assembly_media(
    project_id: str | None,
    episode_id: str | None,
    revision_id: str,
    video_id: str,
    rev: str | None,
    cfg: Any,
) -> tuple[Path, dict[str, Any], int, tuple[str, ...]]:
    """Resolve one exact pinned member against the scoped catalog and digest."""
    project_id, episode_id = _scoped(project_id, episode_id)
    if not re.fullmatch(r"[0-9a-f]{16}", video_id or "") or not rev:
        raise UnknownAssembly("unknown pinned media member")
    view = build_assembly_view(project_id, episode_id, revision_id)
    # Media is exposed only for a revision with an exact attached receipt; a
    # draft/partial assembly has no built member to stream.
    if view["review"] is None:
        raise UnknownAssembly("revision has no built media receipt")
    pins = _eligible_pins(view, video_id, rev)
    if not pins:
        raise UnknownAssembly("media member is not pinned by this revision")
    if not any(pin["revision"] == rev for pin in pins):
        raise StaleAssemblyMedia("pinned media revision is stale")

    cat = catalog.scan_catalog(cfg)
    matches = [
        (path, meta) for path, meta in cat.values()
        if meta.get("id") == video_id
        and meta.get("project_id") == project_id
        and meta.get("episode_id") == episode_id
    ]
    if len(matches) != 1:
        raise UnknownAssembly("pinned media is not uniquely in scope")
    path, meta = matches[0]
    pin = _exact_pin(pins, meta["version"], rev)
    if pin is None:
        raise StaleAssemblyMedia("pinned media version is stale")
    # The pin in the stored assembly carries the authoritative digest; the
    # sanitized view omits it, so recover it from the underlying revision.
    doc = _read_assembly(project_id, episode_id, revision_id)
    expected_values: set[str] = set()

    def _record(media: Any) -> None:
        if (
            media
            and media["video_id"] == video_id
            and media["version"] == meta["version"]
            and media["revision"] == rev
        ):
            expected_values.add(media["sha256"])

    for part in doc["placements"]:
        for take in part["takes"]:
            _record(take.get("clip"))
        for frame in part["keyframes"]:
            _record(frame.get("image"))
    receipt = _receipt_for(project_id, episode_id, doc)
    if receipt:
        for key in ("master", "review"):
            _record(receipt.get(key, {}).get("media"))
    if len(expected_values) != 1:
        # No pin, or conflicting digests for the same identity: never let
        # iteration order pick an arbitrary digest.
        raise UnknownAssembly("pinned media digest is unavailable")
    expected = expected_values.pop()
    pin_key = (
        str(cfg.library_root), project_id, episode_id, revision_id, video_id, rev
    )
    size = _verified_digest(path, cfg.library_root, expected, pin_key)
    return path, meta, size, pin_key

