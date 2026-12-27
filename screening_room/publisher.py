"""Safe atomic asset/revision publisher for Hermes Screening Room."""
from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import tempfile
from typing import Any

from . import catalog, kanban_sync
from .config import ScreeningConfig

SAFE_FILENAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")
PART_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")


def _safe_stem(raw: str) -> str:
    cleaned = SAFE_FILENAME_RE.sub("-", raw.strip()).strip("-._")
    if not cleaned:
        raise ValueError("Invalid asset name")
    return cleaned[:96]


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

    # Atomic copy via temp file in same directory
    fd, tmp_name = tempfile.mkstemp(prefix=".pub-", suffix=ext, dir=str(dest_dir))
    os.close(fd)
    try:
        shutil.copy2(src, tmp_name)
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, dest_path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    # Update asset.json sidecar if title, note or part supplied
    if title or note or part_id:
        sidecar_path = dest_dir / "asset.json"
        sidecar = kanban_sync.read_safe_json(sidecar_path, cfg.library_root) if sidecar_path.exists() else {}
        files_map = dict(sidecar.get("files") or {}) if isinstance(sidecar.get("files"), dict) else {}
        entry = dict(files_map.get(dest_name) or {})
        if title:
            entry["asset_title"] = title.strip()
        if note:
            entry["note"] = note.strip()
        if part_id:
            entry["part"] = part_id
        entry["label"] = rev_label
        files_map[dest_name] = entry
        sidecar["files"] = files_map
        kanban_sync.atomic_write_json(sidecar_path, sidecar)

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
