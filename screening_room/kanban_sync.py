"""Project/Episode DAM registry + strictly read-only Hermes Kanban enrichment & sync.

Security invariants:
- Kanban SQLite databases are opened strictly read-only (?mode=ro) and only for
  board slugs explicitly declared in trusted project manifests under library_root.
- All JSON manifests under library_root are non-symlink containment-checked and
  size-bounded.
- Auto-created episode folders stay strictly inside
  library_root/projects/<project>/episodes/<episode>/.
"""
from __future__ import annotations

from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import tempfile
import time
from typing import Any

from . import closure

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
EP_FROM_TEXT_RE = re.compile(
    r"(?:\[\s*(ep\d{2,3})\b[^\]]*\]|\bEpisode:\s*(ep\d{2,3})\b|\b[a-z0-9_-]+:(ep\d{2,3}):)",
    re.IGNORECASE,
)
EP_FROM_STR_RE = re.compile(r"(?:^|[^a-z0-9])(ep\d{2,3})(?:$|[^a-z0-9])", re.IGNORECASE)
CARD_KEY_RE = re.compile(
    r"(?:\bCard:\s*([a-z0-9_-]+)\b|\b[a-z0-9_-]+:ep\d{2,3}:([a-z0-9_-]+)\b)",
    re.IGNORECASE,
)

MAX_JSON_BYTES = 131072

_KANBAN_CACHE: dict[tuple[str, str, tuple[int, int, int, int]], dict[str, Any] | None] = {}
_SYNC_DB_SIG: dict[tuple[str, str], tuple[int, int, int, int]] = {}


def valid_slug(s: Any) -> bool:
    return isinstance(s, str) and bool(SLUG_RE.match(s))


OPENS_FROM_FOLDER = os.open in os.supports_dir_fd and hasattr(os, "O_DIRECTORY") and hasattr(os, "O_NOFOLLOW")


def open_contained(path: Path, root: Path) -> int | None:
    """Open a regular file inside ``root`` for reading and return its descriptor, or None.

    Each folder on the way is opened from the one above it, starting at
    ``root``, and none may be a link. So the file that is opened is inside
    ``root`` whatever happens to the names meanwhile. Never waits on a pipe.
    Check and read the descriptor, not the path.
    """
    flags = os.O_RDONLY
    for name in ("O_NOFOLLOW", "O_NONBLOCK", "O_CLOEXEC", "O_BINARY"):
        flags |= getattr(os, name, 0)
    fd = -1
    try:
        base = root.resolve(strict=True)
        if path.is_symlink():
            return None
        resolved = path.resolve(strict=True)
        parts = resolved.relative_to(base).parts
        if not parts:
            return None
        if OPENS_FROM_FOLDER:
            fd = os.open(base, flags | os.O_DIRECTORY)
            for i, name in enumerate(parts):
                below = os.open(name, flags if i == len(parts) - 1 else flags | os.O_DIRECTORY, dir_fd=fd)
                os.close(fd)
                fd = below
        else:  # Windows: names cannot be opened from a folder, so look again afterwards
            fd = os.open(resolved, flags)
            if path.resolve(strict=True) != resolved or not os.path.samestat(os.lstat(resolved), os.fstat(fd)):
                raise OSError("replaced while it was opened")
        if stat.S_ISREG(os.fstat(fd).st_mode):
            opened, fd = fd, -1
            return opened
        return None
    except (OSError, RuntimeError, ValueError):
        return None
    finally:
        if fd >= 0:
            os.close(fd)


def read_contained(path: Path, root: Path, max_bytes: int) -> bytes | None:
    """The bytes of a non-empty regular file inside ``root``, or None. Never more than ``max_bytes``."""
    fd = open_contained(path, root)
    if fd is None:
        return None
    try:
        with os.fdopen(fd, "rb") as handle:
            if not 0 < os.fstat(handle.fileno()).st_size <= max_bytes:
                return None
            data = handle.read(max_bytes + 1)
        return data if len(data) <= max_bytes else None
    except OSError:
        return None


def read_safe_json(path: Path, root: Path, max_bytes: int = MAX_JSON_BYTES) -> dict[str, Any]:
    raw = read_contained(path, root, max_bytes)
    try:
        data = json.loads(raw.decode("utf-8")) if raw else {}
    except (ValueError, RecursionError):
        return {}
    return data if isinstance(data, dict) else {}


def read_json_for_update(path: Path, root: Path, max_bytes: int = MAX_JSON_BYTES) -> dict[str, Any]:
    """A manifest about to be rewritten: ``{}`` when there is none yet.

    Raises ValueError when there is one that cannot be read, because writing
    what we made of it would erase what it says.
    """
    if not os.path.lexists(path):
        return {}
    raw = read_contained(path, root, max_bytes)
    try:
        data = json.loads(raw.decode("utf-8")) if raw else None
    except (ValueError, RecursionError):
        data = None
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} cannot be read (over {max_bytes // 1024} KB, or not JSON); it was left as it is")
    return data


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    atomic_write_text(path, json.dumps(payload, indent=2, sort_keys=False) + "\n")


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _db_signature(db_path: Path) -> tuple[int, int, int, int]:
    try:
        s1 = db_path.stat()
        m1, sz1 = s1.st_mtime_ns, s1.st_size
    except OSError:
        return (0, 0, 0, 0)
    wal = Path(str(db_path) + "-wal")
    try:
        s2 = wal.stat()
        m2, sz2 = s2.st_mtime_ns, s2.st_size
    except OSError:
        m2, sz2 = 0, 0
    return (m1, sz1, m2, sz2)


def _connect_ro(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.5)
    conn.row_factory = sqlite3.Row
    return conn


def extract_episode_code(title: str = "", body: str = "", idempotency_key: str = "") -> str | None:
    for text in (idempotency_key or "", title or "", body or ""):
        m = EP_FROM_TEXT_RE.search(text)
        if m:
            code = next((g for g in m.groups() if g), None)
            if code:
                return code.lower()
    return None


def infer_episode_from_text(text: str) -> str | None:
    m = EP_FROM_STR_RE.search(text or "")
    return m.group(1).lower() if m else None


def _extract_card_key(body: str = "", idempotency_key: str = "") -> str | None:
    for text in (idempotency_key or "", body or ""):
        m = CARD_KEY_RE.search(text)
        if m:
            key = next((g for g in m.groups() if g), None)
            if key:
                return key.lower()
    return None


def _is_gate1_card(title: str, card_key: str | None) -> bool:
    t = (title or "").lower()
    if card_key in {"80-publish", "gate-1", "gate1"}:
        return True
    return "gate 1" in t or "gate 2" in t or "final review" in t


def _is_gate0_card(title: str, card_key: str | None) -> bool:
    t = (title or "").lower()
    if card_key in {"00-greenlight", "gate-0", "gate0"}:
        return True
    return "gate 0" in t or "greenlight" in t


def load_projects(root: Path) -> list[dict[str, Any]]:
    projects: dict[str, dict[str, Any]] = {}

    reg = read_safe_json(root / "projects.json", root)
    raw_list_val = reg.get("projects")
    raw_list: list[Any] = raw_list_val if isinstance(raw_list_val, list) else []
    for item in raw_list:
        if isinstance(item, dict) and valid_slug(item.get("project_id")):
            pid = str(item["project_id"])
            projects[pid] = dict(item)

    proj_dir = root / "projects"
    if proj_dir.is_dir() and not proj_dir.is_symlink():
        for child in sorted(proj_dir.iterdir()):
            if not (child.is_dir() and not child.is_symlink() and valid_slug(child.name)):
                continue
            meta = read_safe_json(child / "project.json", root)
            if not meta:
                meta = {"project_id": child.name, "title": child.name.replace("-", " ").title()}
            raw_pid = meta.get("project_id")
            pid = str(raw_pid) if valid_slug(raw_pid) else child.name
            merged = dict(projects.get(pid, {}))
            merged.update(meta)
            merged["project_id"] = pid
            projects[pid] = merged

    out = []
    for pid, p in projects.items():
        kb = p.get("kanban_board")
        out.append(
            {
                "project_id": pid,
                "title": str(p.get("title") or pid.replace("-", " ").title()),
                "description": str(p.get("description") or ""),
                "kanban_board": kb if valid_slug(kb) else None,
                "meta_dir": str(p["meta_dir"]) if isinstance(p.get("meta_dir"), str) and p["meta_dir"] else None,
                "episodes_ledger_dir": (
                    str(p["episodes_ledger_dir"])
                    if isinstance(p.get("episodes_ledger_dir"), str) and p["episodes_ledger_dir"]
                    else None
                ),
                "default_collection": (
                    p.get("default_collection") if isinstance(p.get("default_collection"), dict) else None
                ),
                "order": int(p.get("order", 100)) if isinstance(p.get("order"), int) else 100,
            }
        )
    out.sort(key=lambda x: (x["order"], x["title"].lower()))
    return out


def ensure_project(
    root: Path,
    project_id: str,
    *,
    title: str | None = None,
    description: str = "",
    kanban_board: str | None = None,
    order: int = 100,
) -> tuple[Path, str]:
    if not valid_slug(project_id):
        raise ValueError(f"Invalid project_id slug: {project_id!r}")
    if kanban_board is not None and kanban_board != "" and not valid_slug(kanban_board):
        raise ValueError(f"Invalid kanban_board slug: {kanban_board!r}")
    proj_path = root / "projects" / project_id
    manifest_path = proj_path / "project.json"
    existed = manifest_path.exists()
    proj_path.mkdir(parents=True, exist_ok=True)
    (proj_path / "episodes").mkdir(parents=True, exist_ok=True)

    try:
        cur = read_json_for_update(manifest_path, root)
    except ValueError:
        return proj_path, "unchanged"
    before = json.dumps(cur, sort_keys=True)
    cur["project_id"] = project_id
    if title:
        cur["title"] = title.strip()
    else:
        cur.setdefault("title", project_id.replace("-", " ").title())
    if description or not existed:
        cur["description"] = description.strip()
    if kanban_board is not None:
        cur["kanban_board"] = kanban_board or None
    cur.setdefault("order", int(order))

    after = json.dumps(cur, sort_keys=True)
    if not existed:
        atomic_write_json(manifest_path, cur)
        return proj_path, "created"
    if after != before:
        atomic_write_json(manifest_path, cur)
        return proj_path, "updated"
    return proj_path, "unchanged"


def episode_dir(root: Path, project_id: str, episode_id: str) -> Path:
    if not (valid_slug(project_id) and valid_slug(episode_id)):
        raise ValueError(f"Invalid project/episode slug: {project_id!r}/{episode_id!r}")
    return root / "projects" / project_id / "episodes" / episode_id


def load_episode_manifests(root: Path, projects: list[dict[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
    out: dict[tuple[str, str], dict[str, Any]] = {}
    for p in projects:
        pid = p["project_id"]
        ep_root = root / "projects" / pid / "episodes"
        if not (ep_root.is_dir() and not ep_root.is_symlink()):
            continue
        for child in sorted(ep_root.iterdir()):
            if not (child.is_dir() and not child.is_symlink() and valid_slug(child.name)):
                continue
            eid = child.name
            meta = read_safe_json(child / "episode.json", root)
            code = str(meta.get("code") or eid.upper())
            out[(pid, eid)] = {
                "project_id": pid,
                "episode_id": eid,
                "code": code,
                "title": str(meta.get("title") or code),
                "kind": str(meta.get("kind") or "Episode"),
                "description": str(meta.get("description") or ""),
                "kanban_board": (
                    meta.get("kanban_board") if valid_slug(meta.get("kanban_board")) else p.get("kanban_board")
                ),
                "gate_card_id": meta.get("gate_card_id") if isinstance(meta.get("gate_card_id"), str) else None,
                "greenlight_card_id": (
                    meta.get("greenlight_card_id") if isinstance(meta.get("greenlight_card_id"), str) else None
                ),
                "linked_cards": meta.get("linked_cards") if isinstance(meta.get("linked_cards"), dict) else {},
                "auto_created_from_kanban": bool(meta.get("auto_created_from_kanban")),
                "created_utc": meta.get("created_utc"),
                "folder_rel": f"projects/{pid}/episodes/{eid}/assets",
            }
    return out


def ensure_episode_folder(
    root: Path,
    project_id: str,
    episode_id: str,
    *,
    title: str | None = None,
    code: str | None = None,
    kind: str = "Episode",
    description: str | None = None,
    kanban_board: str | None = None,
    gate_card_id: str | None = None,
    greenlight_card_id: str | None = None,
    linked_cards: dict[str, str] | None = None,
    auto_created_from_kanban: bool = False,
) -> tuple[Path, str]:
    """Atomically ensure project/episode folder + assets/ + episode.json exist."""
    ensure_project(root, project_id, kanban_board=kanban_board if kanban_board else None)
    ep_path = episode_dir(root, project_id, episode_id)
    assets_path = ep_path / "assets"
    manifest_path = ep_path / "episode.json"

    existed = manifest_path.exists()
    ep_path.mkdir(parents=True, exist_ok=True)
    assets_path.mkdir(parents=True, exist_ok=True)

    try:
        cur = read_json_for_update(manifest_path, root)
    except ValueError:
        return ep_path, "unchanged"
    before = json.dumps(cur, sort_keys=True)

    cur.setdefault("project_id", project_id)
    cur.setdefault("episode_id", episode_id)
    cur.setdefault("code", code or episode_id.upper())
    cur.setdefault("kind", kind)
    if title and (not cur.get("title") or cur.get("title") == cur.get("code")):
        cur["title"] = title
    else:
        cur.setdefault("title", title or code or episode_id.upper())
    if description and not cur.get("description"):
        cur["description"] = description
    else:
        cur.setdefault("description", description or "")
    if kanban_board and valid_slug(kanban_board):
        cur.setdefault("kanban_board", kanban_board)
    if gate_card_id:
        cur["gate_card_id"] = gate_card_id
    if greenlight_card_id:
        cur["greenlight_card_id"] = greenlight_card_id
    cards_map = dict(cur.get("linked_cards") or {}) if isinstance(cur.get("linked_cards"), dict) else {}
    if linked_cards:
        cards_map.update(linked_cards)
    if cards_map:
        cur["linked_cards"] = cards_map
    if auto_created_from_kanban and not existed:
        cur["auto_created_from_kanban"] = True
    cur.setdefault("created_utc", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))

    after = json.dumps(cur, sort_keys=True)
    if not existed:
        atomic_write_json(manifest_path, cur)
        return ep_path, "created"
    if after != before:
        atomic_write_json(manifest_path, cur)
        return ep_path, "updated"
    return ep_path, "unchanged"


def _load_sync_state(state_path: Path) -> dict[str, Any]:
    try:
        if state_path.is_file() and not state_path.is_symlink():
            data = json.loads(state_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except (OSError, ValueError):
        pass
    return {"boards": {}}


def enrich_episode_packaging(project: dict[str, Any], episode_id: str) -> dict[str, Any]:
    meta_dir_str = project.get("meta_dir")
    if not meta_dir_str or not valid_slug(episode_id):
        return {}
    meta_dir = Path(meta_dir_str).expanduser()
    # The YouTube sidecar is the source of release truth; an editorial meta
    # file with the same title must never mask it. Read both, preferring the
    # release fields from the documented YouTube file.
    editorial = read_safe_json(meta_dir / f"{episode_id}_meta.json", meta_dir)
    youtube = read_safe_json(meta_dir / f"{episode_id}_youtube_meta.json", meta_dir)
    data = editorial or youtube
    if not data:
        return {}
    out: dict[str, Any] = {}
    if isinstance(data.get("title"), str) and data["title"].strip():
        out["title"] = data["title"].strip()
    if isinstance(data.get("episode_question"), str) and data["episode_question"].strip():
        out["episode_question"] = data["episode_question"].strip()
    if isinstance(data.get("primary_keyword"), str) and data["primary_keyword"].strip():
        out["primary_keyword"] = data["primary_keyword"].strip()
    # The status that goes with the release must come from the same file: the
    # YouTube sidecar when it records a release, so a stale editorial "IN
    # PROGRESS" cannot sit beside a release date, and a "PUBLISHED" editorial
    # status cannot hide a YouTube sidecar that is still private.
    release_source = youtube if closure.release_info(youtube) else editorial
    status = release_source.get("status") if isinstance(release_source, dict) else None
    if not (isinstance(status, str) and status.strip()):
        status = data.get("status")
    if isinstance(status, str) and status.strip():
        out["packaging_status"] = status.strip()
    out["release"] = closure.release_info(youtube) or closure.release_info(editorial)
    return out


def sync_kanban_events(
    root: Path,
    *,
    boards_dir: Path,
    state_path: Path,
    board_filter: str | None = None,
    seed_only: bool = False,
    force: bool = False,
    failed: list[dict[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Consume new Kanban task_events(kind='created') read-only and auto-create episode folders.

    A board that cannot be read is skipped, so one broken board never stops the
    others. Pass ``failed`` to be told which ones: ``{"board", "error"}`` each.
    """
    projects = load_projects(root)
    state = _load_sync_state(state_path)
    boards_state = state.setdefault("boards", {})
    actions: list[dict[str, Any]] = []
    state_dirty = False

    if board_filter and failed is not None and not any(p.get("kanban_board") == board_filter for p in projects):
        failed.append({"board": board_filter, "error": "no project is linked to this board"})
    for proj in projects:
        board = proj.get("kanban_board")
        if not board:
            continue
        if board_filter and board != board_filter:
            continue
        db_path = boards_dir / board / "kanban.db"
        if not db_path.is_file():
            if failed is not None:
                failed.append({"board": board, "error": "no such board"})
            continue

        sig = _db_signature(db_path)
        cache_key = (str(root), board)
        if not force and not seed_only and _SYNC_DB_SIG.get(cache_key) == sig and board in boards_state:
            continue

        try:
            with closing(_connect_ro(db_path)) as conn:
                max_row = conn.execute("SELECT COALESCE(MAX(id), 0) AS mx FROM task_events").fetchone()
                max_id = int(max_row["mx"]) if max_row else 0

                if seed_only or board not in boards_state:
                    boards_state[board] = {"last_event_id": max_id, "seeded_at": int(time.time())}
                    state_dirty = True
                    _SYNC_DB_SIG[cache_key] = sig
                    continue

                last_id = int((boards_state.get(board) or {}).get("last_event_id", 0))
                if max_id < last_id:
                    last_id = 0

                rows = conn.execute(
                    """
                    SELECT e.id AS event_id, t.id AS task_id, t.title, t.body, t.idempotency_key,
                           t.status, t.priority, t.created_at
                    FROM task_events e
                    JOIN tasks t ON t.id = e.task_id
                    WHERE e.kind = 'created' AND e.id > ?
                    ORDER BY e.id ASC
                    LIMIT 500
                    """,
                    (last_id,),
                ).fetchall()

                new_last = last_id
                for r in rows:
                    new_last = max(new_last, int(r["event_id"]))
                    ep = extract_episode_code(r["title"] or "", r["body"] or "", r["idempotency_key"] or "")
                    if not ep or not valid_slug(ep):
                        continue
                    card_key = _extract_card_key(r["body"] or "", r["idempotency_key"] or "")
                    gate_id = r["task_id"] if _is_gate1_card(r["title"] or "", card_key) else None
                    g0_id = r["task_id"] if _is_gate0_card(r["title"] or "", card_key) else None
                    linked = {card_key or r["task_id"]: r["task_id"]}

                    pkg = enrich_episode_packaging(proj, ep)
                    ep_title = pkg.get("title") or f"{ep.upper()} · {proj['title']}"
                    ep_desc = pkg.get("episode_question") or ""
                    ep_path, action = ensure_episode_folder(
                        root,
                        proj["project_id"],
                        ep,
                        title=ep_title,
                        code=ep.upper(),
                        kind="Episode",
                        description=ep_desc,
                        kanban_board=board,
                        gate_card_id=gate_id,
                        greenlight_card_id=g0_id,
                        linked_cards=linked,
                        auto_created_from_kanban=True,
                    )
                    if action != "unchanged":
                        actions.append(
                            {
                                "project_id": proj["project_id"],
                                "episode_id": ep,
                                "board": board,
                                "task_id": r["task_id"],
                                "event_id": int(r["event_id"]),
                                "action": action,
                                "folder": str(ep_path),
                            }
                        )

                if max_id > new_last:
                    new_last = max_id
                if new_last != last_id:
                    boards_state[board] = {"last_event_id": new_last, "updated_at": int(time.time())}
                    state_dirty = True
                _SYNC_DB_SIG[cache_key] = sig
        except (sqlite3.Error, OSError) as exc:
            if failed is not None:
                failed.append({"board": board, "error": str(exc)[:200]})
            continue

    if state_dirty:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(state_path, state)
    return actions


def enrich_episode_kanban(
    project: dict[str, Any],
    episode_id: str,
    ep_meta: dict[str, Any],
    *,
    boards_dir: Path,
) -> dict[str, Any] | None:
    board = ep_meta.get("kanban_board") or project.get("kanban_board")
    if not valid_slug(board) or not valid_slug(episode_id):
        return None
    db_path = boards_dir / str(board) / "kanban.db"
    if not db_path.is_file():
        return None

    sig = _db_signature(db_path)
    cache_key = (str(db_path), episode_id, sig)
    if cache_key in _KANBAN_CACHE:
        return _KANBAN_CACHE[cache_key]

    try:
        with closing(_connect_ro(db_path)) as conn:
            ep_up = episode_id.upper()
            ep_lo = episode_id.lower()
            raw_rows = conn.execute(
                """
                SELECT id, title, body, status, priority, assignee, idempotency_key,
                       created_at, completed_at, result
                FROM tasks
                WHERE status != 'archived'
                  AND (
                    LOWER(COALESCE(idempotency_key, '')) LIKE ?
                    OR LOWER(COALESCE(title, '')) LIKE ?
                    OR LOWER(COALESCE(body, '')) LIKE ?
                  )
                ORDER BY created_at ASC, id ASC
                """,
                (f"%:{ep_lo}:%", f"%[{ep_lo}%", f"%episode: {ep_lo}%"),
            ).fetchall()

            rows: list[dict[str, Any]] = []
            for r in raw_rows:
                d = dict(r)
                found_ep = extract_episode_code(d.get("title") or "", d.get("body") or "", d.get("idempotency_key") or "")
                if found_ep == ep_lo or f"[{ep_up}" in (d.get("title") or "").upper():
                    rows.append(d)

            if not rows:
                _KANBAN_CACHE[cache_key] = None
                return None

            gate_card = None
            greenlight_card = None
            explicit_gate_id = ep_meta.get("gate_card_id")
            explicit_g0_id = ep_meta.get("greenlight_card_id")

            for r in rows:
                ck = _extract_card_key(r.get("body") or "", r.get("idempotency_key") or "")
                if explicit_gate_id and r["id"] == explicit_gate_id:
                    gate_card = r
                elif gate_card is None and _is_gate1_card(r.get("title") or "", ck):
                    gate_card = r
                if explicit_g0_id and r["id"] == explicit_g0_id:
                    greenlight_card = r
                elif greenlight_card is None and _is_gate0_card(r.get("title") or "", ck):
                    greenlight_card = r

            def _clip(text: str, limit: int) -> str:
                t = (text or "").strip()
                if len(t) <= limit:
                    return t
                cut = t[:limit].rsplit(" ", 1)[0].rstrip(" ,;:-")
                return (cut or t[:limit]) + "…"

            def enrich_card(card: dict[str, Any] | None) -> dict[str, Any] | None:
                if not card:
                    return None
                comments = conn.execute(
                    """
                    SELECT author, body, created_at
                    FROM task_comments
                    WHERE task_id = ?
                    ORDER BY created_at DESC, id DESC
                    LIMIT 20
                    """,
                    (card["id"],),
                ).fetchall()
                parents: list[dict[str, Any]] = []
                try:
                    parents = [
                        dict(p)
                        for p in conn.execute(
                            """
                            SELECT t.id, t.title, t.status, t.assignee
                            FROM task_links l
                            JOIN tasks t ON t.id = l.parent_id
                            WHERE l.child_id = ? AND t.status != 'done'
                            ORDER BY t.created_at ASC
                            """,
                            (card["id"],),
                        ).fetchall()
                    ]
                except sqlite3.Error:
                    parents = []
                return {
                    "id": card["id"],
                    "title": card["title"],
                    "status": card["status"],
                    "priority": card["priority"],
                    "assignee": card["assignee"],
                    "created_at": card["created_at"],
                    "completed_at": card["completed_at"],
                    "result": _clip(card.get("result") or "", 800),
                    "body_excerpt": _clip(card.get("body") or "", 700),
                    "comments_count": len(comments),
                    "latest_comment": _clip(comments[0]["body"], 360) if comments else None,
                    "unsatisfied_parents": parents,
                }

            counts: dict[str, int] = {}
            for r in rows:
                st = r["status"]
                counts[st] = counts.get(st, 0) + 1

            summary = {
                "board": board,
                "total_cards": len(rows),
                "done_cards": counts.get("done", 0),
                "running_cards": counts.get("running", 0),
                "blocked_cards": counts.get("blocked", 0),
                "todo_cards": counts.get("todo", 0) + counts.get("ready", 0) + counts.get("scheduled", 0),
                "review_cards": counts.get("review", 0),
                "gate_card": enrich_card(gate_card),
                "greenlight_card": enrich_card(greenlight_card),
                "cards": [
                    {
                        "id": r["id"],
                        "title": r["title"],
                        "status": r["status"],
                        "assignee": r["assignee"],
                        "priority": r["priority"],
                        "created_at": r["created_at"],
                        "completed_at": r["completed_at"],
                    }
                    for r in rows
                ],
            }
            if len(_KANBAN_CACHE) > 128:
                _KANBAN_CACHE.clear()
            _KANBAN_CACHE[cache_key] = summary
            return summary
    except sqlite3.Error:
        return None
