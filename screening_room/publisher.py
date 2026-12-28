"""Safe atomic asset/revision publisher for Hermes Screening Room."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import time
import uuid
from typing import Any, Callable, Iterator

from . import catalog, kanban_sync
from .config import ScreeningConfig

SAFE_FILENAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")
PART_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")


def _safe_stem(raw: str) -> str:
    cleaned = SAFE_FILENAME_RE.sub("-", raw.strip()).strip("-._")
    if not cleaned:
        raise ValueError("Invalid asset name")
    return cleaned[:96]


LOCK_NAME = ".publish.lock"
LOCK_WAIT_S = 30.0
RECLAIM_NAME = ".publish.reclaim"
LOCK_MAX_BYTES = 4096


def _pid_alive(pid: Any) -> bool:
    """Whether the process recorded in a lock file still exists."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False  # unreadable/unknown owner: never trusted as live
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # another user's process exists but may not be signalled
    except (OSError, ValueError):
        return False
    return True


def _read_lock(lock: Path) -> tuple[str, dict[str, Any]]:
    """Return (raw text, parsed owner) for a lock file, tolerating corruption."""
    try:
        raw = lock.read_bytes()[:LOCK_MAX_BYTES].decode("utf-8", "replace")
    except OSError:
        return "", {}
    try:
        owner = json.loads(raw)
    except ValueError:
        owner = {}
    return raw, owner if isinstance(owner, dict) else {}


def _create_lock(lock: Path, payload: str) -> bool:
    """Atomically claim the lock file; never overwrite another publisher's claim."""
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except (FileExistsError, PermissionError):
        return False
    try:
        os.write(fd, payload.encode("utf-8"))
    finally:
        os.close(fd)
    return True


def _claim_reclaim(directory: Path) -> Path | None:
    """Only one publisher may reclaim a stale lock at a time."""
    claim = directory / RECLAIM_NAME
    payload = f"{os.getpid()} {uuid.uuid4().hex}\n"
    try:
        fd = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except (FileExistsError, PermissionError):
        # A dead reclaimer must not wedge the folder forever either.
        stale, _ = _read_lock(claim)
        parts = stale.split()
        if not parts or _pid_alive(parts[0]):
            return None
        try:
            os.unlink(claim)
        except OSError:
            return None
        try:
            fd = os.open(claim, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except (FileExistsError, PermissionError):
            return None
    try:
        os.write(fd, payload.encode("utf-8"))
    finally:
        os.close(fd)
    return claim


@contextmanager
def _one_at_a_time(directory: Path) -> Iterator[None]:
    """Serialise publishers of one folder, across processes.

    The folder itself is locked, so nothing is left behind. Where folders
    cannot be locked (Windows, some network drives) a lock file takes its
    place; publishing never goes on without one of the two.

    The fallback lock records its owning pid and a unique token. A live owner
    is waited for; a dead one is reclaimed under an exclusive reclaim claim,
    with an atomic O_EXCL create as the final lock acquisition. A crash can
    therefore never leave a lock that waits 30 s on every later publish, and
    two publishers can never both hold the lock — even if both see a stale
    file and race to replace it.
    """
    fd = -1
    try:
        import fcntl

        fd = os.open(directory, os.O_RDONLY)
        fcntl.flock(fd, fcntl.LOCK_EX)
    except (ImportError, OSError):
        if fd >= 0:
            os.close(fd)
        fd = -1
    if fd >= 0:
        try:
            yield
        finally:
            os.close(fd)
        return

    lock = directory / LOCK_NAME
    token = uuid.uuid4().hex
    payload = json.dumps({"pid": os.getpid(), "token": token}) + "\n"
    deadline = time.monotonic() + LOCK_WAIT_S
    while True:
        if _create_lock(lock, payload):
            break
        raw, owner = _read_lock(lock)
        if _pid_alive(owner.get("pid")):
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"Another publish holds {lock}. If none is running, delete that file and try again."
                )
            time.sleep(0.05)
            continue
        # The recorded owner is gone (or the file is corrupt). Reclaim under
        # a second atomic claim so only one publisher can remove the old file.
        claim = _claim_reclaim(directory)
        if claim is None:
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"Another publisher is reclaiming {lock}. Try again shortly."
                )
            time.sleep(0.05)
            continue
        try:
            current, current_owner = _read_lock(lock)
            if current != raw or _pid_alive(current_owner.get("pid")):
                continue  # another publisher took over; re-check from the top
            try:
                lock.unlink()
            except FileNotFoundError:
                pass
            if _create_lock(lock, payload):
                break
        finally:
            try:
                claim.unlink()
            except OSError:
                pass
        if time.monotonic() >= deadline:
            raise RuntimeError(
                f"Another publish holds {lock}. If none is running, delete that file and try again."
            )
    try:
        yield
    finally:
        current, owner = _read_lock(lock)
        if owner.get("token") == token and owner.get("pid") == os.getpid():
            try:
                lock.unlink()
            except FileNotFoundError:
                pass


def _record(root: Path, dest_dir: Path, dest_name: str, changes: dict[str, str]) -> Callable[[], None]:
    """Merge one file's entry into the folder's asset.json and return how to undo it.

    Raises rather than lose any other entry.
    """
    path = dest_dir / "asset.json"
    sidecar = kanban_sync.read_json_for_update(path, root, catalog.MAX_SIDECAR_BYTES)
    before = kanban_sync.read_contained(path, root, catalog.MAX_SIDECAR_BYTES)
    files_map = dict(sidecar["files"]) if isinstance(sidecar.get("files"), dict) else {}
    entry = files_map.get(dest_name)
    files_map[dest_name] = {**(entry if isinstance(entry, dict) else {}), **changes}
    sidecar["files"] = files_map
    if len(json.dumps(sidecar, indent=2).encode("utf-8")) >= catalog.MAX_SIDECAR_BYTES:
        raise ValueError(f"asset.json in {dest_dir.name}/ is full; publish into a subgroup")
    kanban_sync.atomic_write_json(path, sidecar)

    def undo() -> None:
        if before is None:
            path.unlink(missing_ok=True)
        else:
            kanban_sync.atomic_write_text(path, before.decode("utf-8"))

    return undo


def publish_asset_file(
    cfg: ScreeningConfig,
    *,
    source_path: str | Path,
    project_id: str,
    episode_id: str,
    asset_slug: str | None = None,
    title: str | None = None,
    note: str | None = None,
    revision: str | None = None,
    subgroup: str | None = None,
    part: str | None = None,
) -> dict[str, Any]:
    """Copy a local media file atomically into an episode's assets/ folder.

    Automatically assigns the next revision (v1, v2, ...) when revision is omitted
    and updates asset.json sidecar metadata when title/note/part are provided.

    ``part`` is the timeline part this file is the clip of (``scene_03``). It is
    recorded in the sidecar so the clip loads into that part of the episode
    timeline, and it names the asset when ``asset_slug`` is omitted.
    """
    src = Path(source_path).expanduser()
    if src.is_symlink() or not src.is_file():
        raise FileNotFoundError(f"Source media file not found or is a symlink: {src}")
    if not catalog.is_supported_media(src):
        raise ValueError(f"Unsupported media extension: {src.suffix!r}")
    if not kanban_sync.valid_slug(project_id) or not kanban_sync.valid_slug(episode_id):
        raise ValueError("project_id and episode_id must match ^[a-z0-9][a-z0-9_-]{0,63}$")

    part_id = part.strip() if isinstance(part, str) else ""
    if part_id and not PART_ID_RE.match(part_id):
        raise ValueError(f"Invalid part id: {part!r}")

    ep_path, _ = kanban_sync.ensure_episode_folder(cfg.library_root, project_id, episode_id)
    dest_dir = ep_path / "assets"
    if subgroup:
        if not kanban_sync.valid_slug(subgroup):
            raise ValueError(f"Invalid subgroup slug: {subgroup!r}")
        dest_dir = dest_dir / subgroup
    dest_dir.mkdir(parents=True, exist_ok=True)

    ext = src.suffix.lower()
    if asset_slug:
        base_stem = _safe_stem(asset_slug)
    elif part_id:
        base_stem = _safe_stem(part_id)
    else:
        base_stem = _safe_stem(catalog.base_stem(src.name))

    # The copy can take a while, so it is made before anything is locked.
    fd, tmp_name = tempfile.mkstemp(prefix=".pub-", suffix=ext, dir=str(dest_dir))
    os.close(fd)
    try:
        # Not copy2: the file's time must say when it arrived, not when it was rendered,
        # or a cut added after an episode closed would look as if it had been covered.
        shutil.copyfile(src, tmp_name)
        os.chmod(tmp_name, 0o644)
        with _one_at_a_time(dest_dir):
            # Determine next revision number by inspecting existing files with matching base stem
            existing_nums: list[int] = []
            for child in dest_dir.iterdir():
                if child.is_file() and catalog.is_supported_media(child):
                    c_base, _, c_num = catalog._split_stem_revision(child.stem)
                    if c_base.lower() == base_stem.lower():
                        existing_nums.append(c_num)

            if revision:
                rev_label = _safe_stem(revision).lower()
            else:
                next_num = (max(existing_nums) + 1) if existing_nums else 1
                rev_label = f"v{next_num}"

            dest_name = f"{base_stem}-{rev_label}{ext}"
            dest_path = dest_dir / dest_name
            if dest_path.exists():
                # Avoid silent overwrite; bump suffix safely
                suffix_idx = 2
                while (dest_dir / f"{base_stem}-{rev_label}-{suffix_idx}{ext}").exists():
                    suffix_idx += 1
                dest_name = f"{base_stem}-{rev_label}-{suffix_idx}{ext}"
                dest_path = dest_dir / dest_name

            # Recorded before the file appears: it is never seen without its
            # title and part, and a sidecar that cannot be updated publishes nothing.
            undo = None
            if title or note or part_id:
                changes = {"label": rev_label}
                if title:
                    changes["asset_title"] = title.strip()
                if note:
                    changes["note"] = note.strip()
                if part_id:
                    changes["part"] = part_id
                undo = _record(cfg.library_root, dest_dir, dest_name, changes)
            try:
                # Stamp right before the rename so even a scan racing the replace sees the
                # arrival time, never the staged copy's original render time.
                now = time.time()
                os.utime(tmp_name, (now, now))
                os.replace(tmp_name, dest_path)
            except BaseException:
                if undo:
                    undo()
                raise
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    # Re-scan to return canonical record + directive helper
    cat = catalog.scan_catalog(cfg)
    for key, (p, meta) in cat.items():
        if p.resolve() == dest_path.resolve():
            return {
                "video_id": key,
                "asset_id": meta["asset_id"],
                "project_id": project_id,
                "episode_id": episode_id,
                "revision": meta["revision"],
                "version": meta["version"],
                "part": meta["part"],
                "file_path": str(dest_path),
                "directive": f'::screening{{project="{project_id}" episode="{episode_id}" asset="{meta["asset_id"]}" video="{key}"}}',
            }

    return {
        "project_id": project_id,
        "episode_id": episode_id,
        "revision": rev_label,
        "file_path": str(dest_path),
    }
