"""Media catalog scanner, revision grouper, and DAM hierarchy builder.

Supports video, audio, and image review assets organized under:
  <library_root>/projects/<project_id>/episodes/<episode_id>/assets/[<subgroup>/]<file>
with optional asset.json sidecars and optional legacy folder globs.
"""
from __future__ import annotations

from collections import Counter
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
from typing import Any, Collection, Mapping

from .config import ScreeningConfig
from . import closure, kanban_sync, mediaprobe, reviews, timing

MEDIA_TYPES: dict[str, tuple[str, str]] = {
    ".mp4": ("video", "video/mp4"),
    ".webm": ("video", "video/webm"),
    ".mov": ("video", "video/quicktime"),
    ".mkv": ("video", "video/x-matroska"),
    ".mp3": ("audio", "audio/mpeg"),
    ".wav": ("audio", "audio/wav"),
    ".m4a": ("audio", "audio/mp4"),
    ".ogg": ("audio", "audio/ogg"),
    ".flac": ("audio", "audio/flac"),
    ".opus": ("audio", "audio/ogg; codecs=opus"),
    ".png": ("image", "image/png"),
    ".jpg": ("image", "image/jpeg"),
    ".jpeg": ("image", "image/jpeg"),
    ".webp": ("image", "image/webp"),
    ".gif": ("image", "image/gif"),
}

IGNORED_NAME_TOKENS = ("temp", "partial", "tmp", "proxy", "input")
STEM_REV_RE = re.compile(
    r"^(?P<base>.+?)(?:[-_.](?P<prefix>rev|v|r)(?P<num>\d+)|[-_.]final(?:[-_.]?(?P<fnum>\d+))?)$",
    re.IGNORECASE,
)
DEFAULT_NOTE = "Ready for review."
# Shared with the publisher, which must never write more than is read back.
MAX_SIDECAR_BYTES = 1048576
# A video at least this fraction of the longest one in its episode may be the cut.
CUT_LENGTH_RATIO = 0.5
PART_NAME_RE = re.compile(r"(?:^|[^a-z])(?:scene|shot|chapter|card|intro|outro|bumper)[^a-z0-9]?\d*(?:$|[^a-z0-9])")
CUT_HINTS = frozenset(("main", "master", "final", "full", "episode", "cut"))
MAX_PART_ID = 96
MAX_STRIP_PARTS = 240


def media_kind_and_mime(path: Path) -> tuple[str, str]:
    ext = path.suffix.lower()
    if ext in MEDIA_TYPES:
        return MEDIA_TYPES[ext]
    guessed, _ = mimetypes.guess_type(path.name)
    if guessed:
        major = guessed.split("/", 1)[0]
        if major in {"video", "audio", "image"}:
            return major, guessed
    return "file", "application/octet-stream"


def is_supported_media(path: Path) -> bool:
    return path.suffix.lower() in MEDIA_TYPES


def usable_media(path: Path, root: Path) -> bool:
    try:
        resolved = path.resolve(strict=True)
        root_resolved = root.resolve()
        return (
            resolved.is_relative_to(root_resolved)
            and not path.is_symlink()
            and path.is_file()
            and is_supported_media(path)
            and path.stat().st_size > 0
        )
    except (OSError, RuntimeError):
        return False


def _clean_label(stem: str) -> str:
    label = re.sub(r"[-_]+", " ", stem).strip()
    return label or stem


def _read_sidecar(directory: Path, root: Path) -> dict[str, Any]:
    path = directory / "asset.json"
    return kanban_sync.read_safe_json(path, root, max_bytes=MAX_SIDECAR_BYTES)


def _split_stem_revision(stem: str) -> tuple[str, str, int]:
    m = STEM_REV_RE.match(stem)
    if not m:
        return stem, "v1", 1
    base = m.group("base").rstrip("-_.")
    if m.group("prefix"):
        num = int(m.group("num"))
        prefix = "r" if m.group("prefix").lower() == "r" else "v"
        return base, f"{prefix}{num}", num
    fnum = int(m.group("fnum")) if m.group("fnum") else 999
    lbl = f"final-{fnum}" if m.group("fnum") else "final"
    return base, lbl, 900 + fnum


def _parse_asset_meta(
    p: Path,
    kind: str,
    sidecar: dict[str, Any],
    *,
    explicit_project: str | None = None,
    explicit_episode: str | None = None,
    explicit_group: str | None = None,
    default_project: str = "default",
) -> dict[str, Any]:
    base_stem, rev_label, rev_num = _split_stem_revision(p.stem)
    group = explicit_group or (p.parents[1].name if len(p.parents) > 1 else p.parent.name)
    files_meta = sidecar.get("files") if isinstance(sidecar.get("files"), dict) else {}
    file_meta = files_meta.get(p.name) if isinstance(files_meta.get(p.name), dict) else {}

    asset_key = f"{p.parent}::{base_stem.lower()}"
    custom_key = file_meta.get("asset_key") or sidecar.get("asset_key")
    if isinstance(custom_key, str) and custom_key.strip():
        asset_key = custom_key.strip()

    custom_label = file_meta.get("label")
    if isinstance(custom_label, str) and custom_label.strip():
        rev_label = custom_label.strip()
        m_lbl = re.match(r"^[vr](\d+)$", rev_label, re.IGNORECASE)
        if m_lbl:
            rev_num = int(m_lbl.group(1))

    custom_num = file_meta.get("revision_num")
    if isinstance(custom_num, int) and not isinstance(custom_num, bool) and custom_num >= 0:
        rev_num = custom_num

    asset_id = hashlib.sha256(("asset:" + asset_key).encode("utf-8")).hexdigest()[:16]
    asset_title = _clean_label(base_stem)
    custom_title = file_meta.get("asset_title") or sidecar.get("title")
    if isinstance(custom_title, str) and custom_title.strip():
        asset_title = custom_title.strip()

    asset_note = ""
    if isinstance(sidecar.get("note"), str) and sidecar["note"].strip():
        asset_note = sidecar["note"].strip()

    # The timeline part this asset is the clip of, when its sidecar says so.
    part = file_meta.get("part") if isinstance(file_meta.get("part"), str) else sidecar.get("part")
    part = part.strip()[:MAX_PART_ID] if isinstance(part, str) and part.strip() else None

    rev_note = DEFAULT_NOTE
    if isinstance(file_meta.get("note"), str) and file_meta["note"].strip():
        rev_note = file_meta["note"].strip()
    elif asset_note:
        rev_note = asset_note

    if explicit_project and explicit_episode:
        project_id, episode_id = explicit_project, explicit_episode
    else:
        sc_p = sidecar.get("project_id")
        sc_e = sidecar.get("episode_id")
        project_id = str(sc_p) if kanban_sync.valid_slug(sc_p) else default_project
        if kanban_sync.valid_slug(sc_e):
            episode_id = str(sc_e)
        else:
            inferred = kanban_sync.infer_episode_from_text(f"{p} {asset_title} {group}")
            episode_id = inferred or "inbox"

    return {
        "asset_id": asset_id,
        "asset_title": asset_title,
        "group": group,
        "revision": rev_label,
        "revision_num": rev_num,
        "asset_note": asset_note,
        "note": rev_note,
        "part": part,
        "project_id": project_id,
        "episode_id": episode_id,
    }


def base_stem(filename: str) -> str:
    """A file name without its extension and revision suffix."""
    return _split_stem_revision(Path(filename).stem)[0]


def pick_cut(assets: list[dict[str, Any]], clip_names: Collection[str] = ()) -> dict[str, Any] | None:
    """The asset that is the episode itself, among one episode's assets.

    Never the clip of a part, whether its sidecar says so or its name is one of
    ``clip_names`` (see ``timing.clip_names``). Of the rest only a long video
    qualifies (one whose length cannot be read may be long). A pin decides; then
    a name that says so; a name like ``scene-03`` counts against; then the newest.
    """
    videos = [
        a
        for a in assets
        if a.get("media_type") == "video"
        and not a.get("part")
        and (a.get("pinned") or timing.norm(base_stem(a.get("latest_filename") or "")) not in clip_names)
    ]
    if not videos:
        return None

    def stem(asset: dict[str, Any]) -> str:
        return Path(asset.get("latest_filename") or "").stem.lower()

    # A raw take can outlast the cut it was made for, so takes do not set the bar.
    whole = [a for a in videos if not PART_NAME_RE.search(stem(a))] or videos
    longest = max((a.get("latest_duration_s") or 0.0) for a in whole)
    candidates = [
        a
        for a in videos
        if a.get("pinned") or a.get("latest_duration_s") is None or a["latest_duration_s"] >= longest * CUT_LENGTH_RATIO
    ]

    def rank(asset: dict[str, Any]) -> tuple[Any, ...]:
        is_part = bool(PART_NAME_RE.search(stem(asset)))
        return (
            bool(asset.get("pinned")),
            bool(set(re.split(r"[^a-z0-9]+", stem(asset))) & CUT_HINTS) and not is_part,
            not is_part,
            asset.get("latest_duration_s") is not None,
            asset.get("latest_modified") or 0,
            asset.get("latest_duration_s") or 0.0,
            asset.get("latest_size") or 0,
        )

    return max(candidates, key=rank)


def _next_revision_label(revisions: list[dict[str, Any]]) -> str:
    prefix = "v"
    max_num = 0
    for r in revisions:
        lbl = str(r.get("revision") or "")
        m = re.match(r"^([vr])(\d+)$", lbl, re.IGNORECASE)
        if m:
            prefix = m.group(1).lower()
            max_num = max(max_num, int(m.group(2)))
        elif isinstance(r.get("revision_num"), int):
            max_num = max(max_num, r["revision_num"])
    return f"{prefix}{max(max_num + 1, 2)}"


def _version(info: os.stat_result, fingerprint: str, reviewed: str | None) -> str:
    """The version a review of this file is saved under: its date and size.

    ``reviewed`` is the fingerprint of the file last reviewed under that
    version. Another file in its place, of the same date and size, gets a
    version of its own, so it never inherits that review.
    """
    changed = bool(reviewed and fingerprint and fingerprint != reviewed)
    return f"{info.st_mtime_ns:x}{fingerprint[:12] if changed else ''}-{info.st_size:x}"


def remember_reviewed_files(cfg: ScreeningConfig, cat: Mapping[str, tuple[Path, dict[str, Any]]], video_id: str) -> None:
    """Record what the file about to be reviewed holds, as this scan saw it.

    Files reviewed before this was recorded are caught up with on the way.
    """
    known = reviews.reviewed_files(cfg.reviews_db)
    decided = reviews.latest_asset_decisions(cfg.reviews_db)
    reviews.record_files(cfg.reviews_db, {
        (key, meta["version"]): meta["fingerprint"]
        for key, (_, meta) in cat.items()
        if meta["fingerprint"] and (key, meta["version"]) not in known and (key == video_id or (key, meta["version"]) in decided)
    })


def scan_catalog(cfg: ScreeningConfig) -> dict[str, tuple[Path, dict[str, Any]]]:
    """Scan library_root for supported media files and return key -> (Path, metadata)."""
    root = cfg.library_root
    result: dict[str, tuple[Path, dict[str, Any]]] = {}
    if not root.is_dir():
        return result

    seen: set[Path] = set()
    known = reviews.reviewed_files(cfg.reviews_db)
    sidecars: dict[Path, dict[str, Any]] = {}
    projects_cfg = kanban_sync.load_projects(root)
    fallback_proj = (
        cfg.default_project
        if kanban_sync.valid_slug(cfg.default_project)
        else (projects_cfg[0]["project_id"] if projects_cfg else "default")
    )

    def get_sidecar(directory: Path) -> dict[str, Any]:
        if directory not in sidecars:
            sidecars[directory] = _read_sidecar(directory, root)
        return sidecars[directory]

    def add_file(
        p: Path,
        *,
        kind: str,
        explicit_project: str | None = None,
        explicit_episode: str | None = None,
        explicit_group: str | None = None,
        pinned: bool = False,
    ) -> None:
        if p in seen or not usable_media(p, root):
            return
        # A dot file is a copy still being published.
        if p.name.startswith(".") or any(tok in p.name.lower() for tok in IGNORED_NAME_TOKENS):
            return
        seen.add(p)
        # Everything known about the file comes from this one descriptor.
        fd = kanban_sync.open_contained(p, root)
        if fd is None:
            return
        try:
            s = os.fstat(fd)
            m_kind, mime = media_kind_and_mime(p)
            probe = mediaprobe.probe_fd(fd, p, s) if m_kind in ("video", "audio") else {}
            fingerprint = mediaprobe.fingerprint_fd(fd, p, s)
        except OSError:
            return
        finally:
            os.close(fd)
        rel = str(p.relative_to(root))
        key = hashlib.sha256(rel.encode("utf-8")).hexdigest()[:16]
        base_version = _version(s, "", None)
        sidecar = get_sidecar(p.parent)
        ameta = _parse_asset_meta(
            p,
            kind,
            sidecar,
            explicit_project=explicit_project,
            explicit_episode=explicit_episode,
            explicit_group=explicit_group,
            default_project=fallback_proj,
        )
        sub_label = explicit_group or (p.parents[1].name if len(p.parents) > 1 else p.parent.name)
        display_title = f"{p.stem.replace('-', ' ')} · {sub_label}"
        result[key] = (
            p,
            {
                "id": key,
                "title": display_title,
                "kind": kind,
                "media_type": m_kind,
                "mime_type": mime,
                "filename": p.name,
                "file_path": str(p.resolve()),
                "rel_path": rel,
                "note": ameta["note"],
                "pinned": pinned,
                "size": s.st_size,
                "modified_ns": s.st_mtime_ns,
                "modified": int(s.st_mtime),
                "version": _version(s, fingerprint, known.get((key, base_version))),
                "fingerprint": fingerprint,
                "duration_s": probe.get("duration_s"),
                "width": probe.get("width"),
                "height": probe.get("height"),
                "fps": probe.get("fps"),
                "frames": probe.get("frames"),
                "asset_id": ameta["asset_id"],
                "asset_title": ameta["asset_title"],
                "group": ameta["group"],
                "revision": ameta["revision"],
                "revision_num": ameta["revision_num"],
                "asset_note": ameta["asset_note"],
                "part": ameta["part"],
                "project_id": ameta["project_id"],
                "episode_id": ameta["episode_id"],
            },
        )

    # Canonical DAM layout: projects/<proj>/episodes/<ep>/assets/(<sub/>)?<media>
    proj_root = root / "projects"
    if proj_root.is_dir() and not proj_root.is_symlink():
        for p_dir in sorted(proj_root.iterdir()):
            if not (p_dir.is_dir() and not p_dir.is_symlink() and kanban_sync.valid_slug(p_dir.name)):
                continue
            eps_dir = p_dir / "episodes"
            if not (eps_dir.is_dir() and not eps_dir.is_symlink()):
                continue
            for ep_dir in sorted(eps_dir.iterdir()):
                if not (ep_dir.is_dir() and not ep_dir.is_symlink() and kanban_sync.valid_slug(ep_dir.name)):
                    continue
                assets_dir = ep_dir / "assets"
                if not (assets_dir.is_dir() and not assets_dir.is_symlink()):
                    continue
                for child in sorted(assets_dir.iterdir()):
                    if child.is_symlink():
                        continue
                    if child.is_file() and is_supported_media(child):
                        add_file(
                            child,
                            kind="Episode asset",
                            explicit_project=p_dir.name,
                            explicit_episode=ep_dir.name,
                            explicit_group=ep_dir.name,
                        )
                    elif child.is_dir():
                        for sub in sorted(child.iterdir()):
                            if not sub.is_symlink() and sub.is_file() and is_supported_media(sub):
                                add_file(
                                    sub,
                                    kind="Episode asset",
                                    explicit_project=p_dir.name,
                                    explicit_episode=ep_dir.name,
                                    explicit_group=child.name,
                                )

    if cfg.scan_legacy_globs:
        for pattern in (
            "ep[0-9][0-9]-r[0-9]*/review/*",
            "ep[0-9][0-9]-look-*/reel/*",
            "spikes/*/cut/*",
        ):
            for p in sorted(root.glob(pattern)):
                if not is_supported_media(p):
                    continue
                kind = "Experiment" if p.parent.name == "cut" else "Archive"
                add_file(p, kind=kind)

    return result


def build_views(
    cat: dict[str, tuple[Path, dict[str, Any]]],
    latest_map: dict[tuple[str, str], str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    by_asset: dict[str, list[dict[str, Any]]] = {}
    flat: list[dict[str, Any]] = []
    for _, raw in cat.values():
        row = dict(raw)
        row["review"] = latest_map.get((row["id"], row["version"]))
        flat.append(row)
        by_asset.setdefault(row["asset_id"], []).append(row)

    assets: list[dict[str, Any]] = []
    for asset_id, revs in by_asset.items():
        revs.sort(key=lambda item: (item["revision_num"], item["modified"], item["id"]), reverse=True)
        rev_count = len(revs)
        latest_row = revs[0]
        pinned = any(r["pinned"] for r in revs)
        for idx, r in enumerate(revs):
            r["revision_count"] = rev_count
            r["is_latest"] = idx == 0
            review = r["review"]
            r["review_state"] = (
                "approved" if review == "approved"
                else "feedback" if review == "feedback"
                else "open"
            )

        asset_note = latest_row.get("asset_note") or ""
        if not asset_note and latest_row.get("note") and latest_row["note"] != DEFAULT_NOTE:
            asset_note = latest_row["note"]

        assets.append(
            {
                "asset_id": asset_id,
                "project_id": latest_row["project_id"],
                "episode_id": latest_row["episode_id"],
                "title": latest_row["asset_title"],
                "group": latest_row["group"],
                "kind": latest_row["kind"],
                "media_type": latest_row["media_type"],
                "mime_type": latest_row["mime_type"],
                "pinned": pinned,
                "note": asset_note,
                # Binding a clip binds the asset: a later revision published
                # without naming the part stays in its slot.
                "part": next((r.get("part") for r in revs if r.get("part")), None),
                "latest_id": latest_row["id"],
                "latest_version": latest_row["version"],
                "latest_fingerprint": latest_row.get("fingerprint"),
                "latest_revision": latest_row["revision"],
                "latest_review": latest_row["review"],
                "latest_modified": latest_row["modified"],
                "latest_size": latest_row["size"],
                "latest_file_path": latest_row["file_path"],
                "latest_filename": latest_row["filename"],
                "latest_duration_s": latest_row.get("duration_s"),
                "latest_width": latest_row.get("width"),
                "latest_height": latest_row.get("height"),
                "revision_count": rev_count,
                "next_revision": _next_revision_label(revs),
                "revisions": [
                    {
                        "id": r["id"],
                        "title": r["title"],
                        "filename": r["filename"],
                        "file_path": r["file_path"],
                        "media_type": r["media_type"],
                        "mime_type": r["mime_type"],
                        "revision": r["revision"],
                        "revision_num": r["revision_num"],
                        "version": r["version"],
                        "fingerprint": r.get("fingerprint"),
                        "size": r["size"],
                        "modified": r["modified"],
                        "duration_s": r.get("duration_s"),
                        "width": r.get("width"),
                        "height": r.get("height"),
                        "fps": r.get("fps"),
                        "frames": r.get("frames"),
                        "review": r["review"],
                        "review_state": r["review_state"],
                        "note": r["note"],
                        "is_latest": r["is_latest"],
                    }
                    for r in revs
                ],
            }
        )

    flat.sort(key=lambda item: (0 if item["pinned"] else 1, -item["modified"], item["id"]))
    assets.sort(key=lambda item: (0 if item["pinned"] else 1, -item["latest_modified"], item["asset_id"]))
    return flat, assets


def _episode_sort_key(ep: dict[str, Any]) -> tuple[int, int, int, str]:
    is_coll = 1 if ep.get("kind") == "Collection" else 0
    m = re.match(r"^ep(\d+)$", str(ep.get("episode_id") or ""), re.IGNORECASE)
    ep_num = int(m.group(1)) if m else -1
    return (is_coll, -ep_num, -(ep.get("latest_modified") or 0), str(ep.get("episode_id") or ""))


def build_hierarchy(
    cfg: ScreeningConfig,
    *,
    cat: dict[str, tuple[Path, dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Build complete DAM snapshot: flat revisions, grouped assets, projects, and episodes."""
    if cat is None:
        cat = scan_catalog(cfg)
    # One query per table: verdict and note/time of a revision come from the
    # same row, so an approval committed between two reads cannot pair a new
    # verdict with an old feedback record (or the other way round).
    asset_reviews = reviews.latest_asset_reviews(cfg.reviews_db)
    latest_asset_map = {
        key: row["decision"] for key, row in asset_reviews.items()
    }
    latest_ep_map = reviews.latest_episode_decisions(cfg.reviews_db)
    all_ep_reviews = reviews.list_episode_reviews(cfg.reviews_db, limit=1000)

    flat, asset_rows = build_views(cat, latest_asset_map)
    projects_cfg = kanban_sync.load_projects(cfg.library_root)
    proj_by_id = {p["project_id"]: p for p in projects_cfg}
    manifests = kanban_sync.load_episode_manifests(cfg.library_root, projects_cfg)

    assets_by_ep: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for a in asset_rows:
        assets_by_ep.setdefault((a["project_id"], a["episode_id"]), []).append(a)

    ep_reviews_by_key: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for er in all_ep_reviews:
        ep_reviews_by_key.setdefault((er["project_id"], er["episode_id"]), []).append(er)

    all_keys = set(manifests.keys()) | set(assets_by_ep.keys())
    episodes_out: list[dict[str, Any]] = []
    ep_title_map: dict[tuple[str, str], str] = {}

    for pid, eid in sorted(all_keys):
        proj = proj_by_id.get(pid)
        if not proj:
            proj = {
                "project_id": pid,
                "title": pid.replace("-", " ").title(),
                "description": "",
                "kanban_board": None,
                "meta_dir": None,
                "episodes_ledger_dir": None,
                "default_collection": None,
                "order": 200,
            }
            proj_by_id[pid] = proj
            projects_cfg.append(proj)

        meta = manifests.get((pid, eid)) or {
            "project_id": pid,
            "episode_id": eid,
            "code": eid.upper(),
            "title": eid.upper(),
            "kind": "Collection" if eid in {"inbox", "stage-lab"} else "Episode",
            "description": "",
            "kanban_board": proj.get("kanban_board") if eid not in {"inbox", "stage-lab"} else None,
            "gate_card_id": None,
            "greenlight_card_id": None,
            "linked_cards": {},
            "auto_created_from_kanban": False,
            "created_utc": None,
            "folder_rel": f"projects/{pid}/episodes/{eid}/assets",
        }

        pkg = kanban_sync.enrich_episode_packaging(proj, eid)
        kb = kanban_sync.enrich_episode_kanban(proj, eid, meta, boards_dir=cfg.kanban_boards_dir)
        ep_assets = assets_by_ep.get((pid, eid), [])
        ep_assets.sort(key=lambda a: (0 if a["pinned"] else 1, -a["latest_modified"], a["title"].lower()))

        title = meta.get("title") or eid.upper()
        if pkg.get("title") and (title == eid.upper() or title.startswith(eid.upper() + " · " + proj["title"])):
            title = f"{eid.upper()} · {pkg['title']}"
        elif pkg.get("title") and not title.upper().startswith(eid.upper()):
            title = f"{eid.upper()} · {pkg['title']}"
        ep_title_map[(pid, eid)] = title

        desc = meta.get("description") or pkg.get("episode_question") or ""
        if not desc and kb and (kb.get("greenlight_card") or {}).get("result"):
            desc = kb["greenlight_card"]["result"][:280]

        gate_latest = latest_ep_map.get((pid, eid))
        release = pkg.get("release")
        for a in ep_assets:
            a["review_state"] = closure.review_state(
                a,
                release=release,
                gate=gate_latest,
                feedback=reviews.resolve_asset_review(a, asset_reviews),
            )
        states = Counter(a["review_state"] for a in ep_assets)
        rev_total = sum(a["revision_count"] for a in ep_assets)
        latest_mod = max((a["latest_modified"] for a in ep_assets), default=0)

        gate_history = ep_reviews_by_key.get((pid, eid), [])
        declared = timing.load_timing(cfg.library_root, proj, eid)
        cut_asset = pick_cut(ep_assets, timing.clip_names(declared, eid))
        # The cut's parts as a strip, so an episode card can show its shape.
        strip: list[dict[str, Any]] = []
        if cut_asset and cut_asset["latest_duration_s"]:
            strip_parts, _ = timing.resolve_parts(
                declared,
                duration=cut_asset["latest_duration_s"],
                fps=cut_asset["revisions"][0]["fps"],
                cut_title=cut_asset["title"],
                frames=cut_asset["revisions"][0]["frames"],
            )
            strip = [
                {"kind": p["kind"], "start_s": p["start_s"], "end_s": p["end_s"]}
                for p in strip_parts[:MAX_STRIP_PARTS]
            ]

        episodes_out.append(
            {
                "project_id": pid,
                "project_title": proj["title"],
                "episode_id": eid,
                "code": meta.get("code") or eid.upper(),
                "title": title,
                "kind": meta.get("kind") or "Episode",
                "description": desc,
                "episode_question": pkg.get("episode_question") or "",
                "primary_keyword": pkg.get("primary_keyword") or "",
                "folder_rel": meta.get("folder_rel") or f"projects/{pid}/episodes/{eid}/assets",
                "folder_abs": str(cfg.library_root / (meta.get("folder_rel") or f"projects/{pid}/episodes/{eid}/assets")),
                "auto_created_from_kanban": bool(meta.get("auto_created_from_kanban")),
                "asset_count": len(ep_assets),
                "revision_count": rev_total,
                "approved_assets": states["approved"],
                "feedback_assets": states["feedback"],
                "unreviewed_assets": states["open"],
                "closed_assets": states["published"] + states["episode_approved"],
                "release": release,
                "latest_modified": latest_mod,
                "gate_decision": gate_latest["decision"] if gate_latest else None,
                "gate_feedback_open": closure.gate_feedback_open(gate_latest, release),
                "gate_note": gate_latest["note"] if gate_latest else "",
                "gate_updated_utc": gate_latest["created_utc"] if gate_latest else None,
                "gate_reviews": gate_history,
                "cut": (
                    {
                        "asset_id": cut_asset["asset_id"],
                        "video_id": cut_asset["latest_id"],
                        "title": cut_asset["title"],
                        "revision": cut_asset["latest_revision"],
                        "review": cut_asset["latest_review"],
                        "duration_s": cut_asset["latest_duration_s"],
                        "width": cut_asset["latest_width"],
                        "height": cut_asset["latest_height"],
                        "strip": strip,
                    }
                    if cut_asset
                    else None
                ),
                "kanban": kb,
                "assets": ep_assets,
            }
        )

    for row in flat:
        row["episode_title"] = ep_title_map.get((row["project_id"], row["episode_id"]), row["episode_id"].upper())
    for a in asset_rows:
        a["episode_title"] = ep_title_map.get((a["project_id"], a["episode_id"]), a["episode_id"].upper())

    episodes_out.sort(key=_episode_sort_key)

    eps_by_proj: dict[str, list[dict[str, Any]]] = {}
    for ep in episodes_out:
        eps_by_proj.setdefault(ep["project_id"], []).append(ep)

    projects_out: list[dict[str, Any]] = []
    for p in sorted(projects_cfg, key=lambda x: (x.get("order", 100), x["title"].lower())):
        pid = p["project_id"]
        peps = eps_by_proj.get(pid, [])
        projects_out.append(
            {
                "project_id": pid,
                "title": p["title"],
                "description": p.get("description") or "",
                "kanban_board": p.get("kanban_board"),
                "episode_count": len(peps),
                "asset_count": sum(e["asset_count"] for e in peps),
                "revision_count": sum(e["revision_count"] for e in peps),
                "approved_assets": sum(e["approved_assets"] for e in peps),
                "feedback_assets": sum(e["feedback_assets"] for e in peps),
                "unreviewed_assets": sum(e["unreviewed_assets"] for e in peps),
                "closed_assets": sum(e["closed_assets"] for e in peps),
                "approved_episodes": sum(1 for e in peps if e["gate_decision"] == "approved"),
                "episodes": [
                    {k: v for k, v in e.items() if k not in {"assets", "gate_reviews"}}
                    for e in peps
                ],
            }
        )

    # Map Kanban task IDs -> compact episode summary for Kanban card badge decoration
    kanban_badges: dict[str, dict[str, Any]] = {}
    for ep in episodes_out:
        kb = ep.get("kanban")
        if not isinstance(kb, dict):
            continue
        badge_info = {
            "project_id": ep["project_id"],
            "episode_id": ep["episode_id"],
            "code": ep["code"],
            "gate_decision": ep["gate_decision"],
            "asset_count": ep["asset_count"],
            "approved_assets": ep["approved_assets"],
            "feedback_assets": ep["feedback_assets"],
            "unreviewed_assets": ep["unreviewed_assets"],
            "release": ep["release"],
            "gate_feedback_open": ep["gate_feedback_open"],
        }
        gate_id = (kb.get("gate_card") or {}).get("id")
        if gate_id:
            kanban_badges[gate_id] = {**badge_info, "is_gate": True}
        for c in kb.get("cards") or []:
            cid = c.get("id")
            if cid and cid not in kanban_badges:
                kanban_badges[cid] = {**badge_info, "is_gate": False}

    return {
        "flat": flat,
        "assets": asset_rows,
        "projects": projects_out,
        "episodes": episodes_out,
        "kanban_badges": kanban_badges,
        "summary": {
            "project_count": len(projects_out),
            "episode_count": len(episodes_out),
            "asset_count": len(asset_rows),
            "revision_count": len(flat),
            "approved_assets": sum(e["approved_assets"] for e in episodes_out),
            "feedback_assets": sum(e["feedback_assets"] for e in episodes_out),
            "unreviewed_assets": sum(e["unreviewed_assets"] for e in episodes_out),
            "closed_assets": sum(e["closed_assets"] for e in episodes_out),
        },
    }
