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
    except Exception:
        return False
    if pid <= 0 or pid > 2**31 - 1:
        return False
    if os.name == "nt":
        # os.kill(pid, 0) is NOT a liveness probe on Windows: CPython routes
        # it to a console control event or TerminateProcess. Use OpenProcess.
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if not handle:
                # ERROR_ACCESS_DENIED (5): a process owned by another user
                # still exists; only a real lookup failure means dead.
                import ctypes as _ct
                if _ct.get_last_error() == 5:
                    return True
                return False
            kernel32.CloseHandle(handle)
            return True
        except Exception:
            return True  # cannot determine safely: respect the lock
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False
    return True


def _read_lock(lock: Path) -> tuple[str, dict[str, Any], tuple[int, int] | None]:
    """Bounded, no-follow read of a lock file. Returns (raw, owner, identity)."""
    try:
        flags = os.O_RDONLY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        if hasattr(os, "O_NONBLOCK"):
            flags |= os.O_NONBLOCK
        fd = os.open(lock, flags)
    except OSError:
        return "", {}, None
    try:
        st = os.fstat(fd)
        import stat as _stat

        if not _stat.S_ISREG(st.st_mode) or st.st_size > LOCK_MAX_BYTES:
            return "", {}, (st.st_dev, st.st_ino)
        raw_bytes = b""
        try:
            raw_bytes = os.read(fd, LOCK_MAX_BYTES + 1)
        except OSError:
            return "", {}, (st.st_dev, st.st_ino)
        ident = (st.st_dev, st.st_ino)
        try:
            raw = raw_bytes[:LOCK_MAX_BYTES].decode("utf-8", "replace")
        except Exception:
            return "", {}, ident
        try:
            owner = json.loads(raw)
        except Exception:
            owner = {}
        return raw, owner if isinstance(owner, dict) else {}, ident
    finally:
        os.close(fd)


def _remove_if_identity(path: Path, ident: tuple[int, int] | None) -> bool:
    """Remove *path* only if it is still the inode *ident*.

    Renaming to a unique quarantine name is atomic: exactly one contender
    moves the file, and the quarantined file's identity is re-checked
    before deletion, so a replacement created after the check is never
    deleted. (stat-then-unlink could delete a replacement.)
    """
    if ident is None:
        return False
    quarantine = path.with_name(f".{path.name}.stale-{uuid.uuid4().hex}")
    try:
        os.rename(path, quarantine)
    except OSError:
        return False
    try:
        st = os.stat(quarantine)
        if (st.st_dev, st.st_ino) != ident:
            try:
                os.rename(quarantine, path)
            except OSError:
                pass
            return False
        os.unlink(quarantine)
        return True
    except OSError:
        return False


def _unlink_if_identity(path: Path, ident: tuple[int, int] | None) -> bool:
    return _remove_if_identity(path, ident)


def _create_populated(path: Path, payload: str) -> bool:
    """Atomically create *path* already containing *payload* (no empty window).

    Write a unique temp file, then os.link() it into place: link fails if the
    destination exists, so no contender can ever observe an empty claim.
    """
    try:
        fd, tmp = tempfile.mkstemp(prefix=".locktmp-", dir=str(path.parent))
    except OSError:
        return False
    try:
        try:
            os.write(fd, payload.encode("utf-8"))
        finally:
            os.close(fd)
        if hasattr(os, "link"):
            try:
                os.link(tmp, path)
            except FileExistsError:
                return False
            except OSError as exc:
                # Hard links unsupported on this filesystem (EPERM/ENOTSUP/
                # EINVAL/EXDEV/...): fall through to the O_EXCL create.
                import errno as _errno
                if exc.errno not in (_errno.EPERM, _errno.EACCES, _errno.ENOTSUP,
                                     _errno.EOPNOTSUPP, _errno.EINVAL, _errno.EXDEV,
                                     _errno.ENOSYS):
                    return False
            else:
                return True
        # Fallback where hard links are unavailable: O_EXCL create.
        try:
            fd2 = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except OSError:
            return False
        try:
            os.write(fd2, payload.encode("utf-8"))
        finally:
            os.close(fd2)
        return True
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _claim_reclaim(directory: Path) -> tuple[Path, str] | None:
    """Atomically claim the reclaim role; recover a dead reclaimer's claim."""
    claim = directory / RECLAIM_NAME
    payload = f"{os.getpid()} {uuid.uuid4().hex}\n"
    if _create_populated(claim, payload):
        return claim, payload
    raw, _owner, ident = _read_lock(claim)
    parts = raw.split()
    if not parts or _pid_alive(parts[0]):
        return None
    _unlink_if_identity(claim, ident)
    if _create_populated(claim, payload):
        return claim, payload
    return None


@contextmanager
def _one_at_a_time(directory: Path) -> Iterator[None]:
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
    held_fd = -1
    held_ident: tuple[int, int] | None = None
    while True:
        if _create_populated(lock, payload):
            try:
                held_fd = os.open(lock, os.O_RDONLY)
                held_ident = (lambda st: (st.st_dev, st.st_ino))(os.fstat(held_fd))
            except OSError:
                held_fd = -1
            break
        raw, owner, ident = _read_lock(lock)
        if _pid_alive(owner.get("pid")):
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"Another publish holds {lock}. If none is running, delete that file and try again."
                )
            time.sleep(0.05)
            continue
        claimed = _claim_reclaim(directory)
        if claimed is None:
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Another publisher is reclaiming {lock}. Try again shortly.")
            time.sleep(0.05)
            continue
        claim, claim_payload = claimed
        try:
            current, current_owner, current_ident = _read_lock(lock)
            if current_ident != ident or current != raw or _pid_alive(current_owner.get("pid")):
                continue
            _unlink_if_identity(lock, ident)
            if _create_populated(lock, payload):
                try:
                    held_fd = os.open(lock, os.O_RDONLY)
                    held_ident = (lambda st: (st.st_dev, st.st_ino))(os.fstat(held_fd))
                except OSError:
                    held_fd = -1
                break
        finally:
            _raw, _o, claim_ident = _read_lock(claim)
            if _raw == claim_payload:
                _unlink_if_identity(claim, claim_ident)
        if time.monotonic() >= deadline:
            raise RuntimeError(
                f"Another publish holds {lock}. If none is running, delete that file and try again."
            )
    try:
        yield
    finally:
        if held_fd >= 0:
            os.close(held_fd)
        _raw, owner, ident = _read_lock(lock)
        if ident == held_ident and owner.get("token") == token and owner.get("pid") == os.getpid():
            _unlink_if_identity(lock, ident)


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
