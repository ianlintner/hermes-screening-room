"""Where an episode's parts start: read from the manifests, laid out on a cut.

Nothing here touches the media catalog or the review ledger, so both the
catalog (episode strips) and the timeline (full view) can use it.

Sources, first match wins:

1. ``timeline`` in the episode's own ``episode.json`` (inside ``library_root``);
2. the project's packaging metadata (``<meta_dir>/<episode>_meta.json`` or
   ``<episode>_youtube_meta.json``): inline ``parts`` / ``chapters``, a
   ``chapters_file`` beside it, or chapter lines in ``description``;
3. nothing known: the whole cut is one part.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
from typing import Any, Mapping

from . import kanban_sync

PART_KINDS = ("intro", "scene", "card", "bumper", "outro", "chapter", "cut")
MAX_PARTS = 2000
MAX_TITLE = 240
MAX_PARTS_FILE_BYTES = 262144
MAX_LINE = 512
MAX_FRAMES = 10**9
# A chapter card belongs to the chapter that starts within this many seconds.
CARD_LEAD_S = 1.5

_TIMESTAMP_RE = re.compile(r"^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$")
_CHAPTER_LINE_RE = re.compile(
    r"^\s*(?:[-*•]\s*)?((?:\d{1,3}:)?\d{1,2}:\d{2})(?:\s*[-–—|]\s*|\s+)(\S.*?)\s*$"
)
_KIND_PREFIXES = (
    ("card", ("ch", "chapter", "card", "title")),
    ("intro", ("intro", "cold", "open", "teaser")),
    ("outro", ("outro", "credits", "end", "close")),
    ("bumper", ("bumper", "sting", "ident")),
    ("scene", ("scene", "sc", "shot", "seg", "part")),
)
_KIND_NAMES = {
    "intro": "Intro",
    "scene": "Scene",
    "card": "Chapter card",
    "bumper": "Bumper",
    "outro": "Outro",
    "chapter": "Chapter",
    "cut": "Cut",
}
_KIND_SHORT = {"scene": "S", "card": "C", "bumper": "B", "chapter": "CH"}

EMPTY_TIMING: dict[str, Any] = {
    "duration_s": None,
    "frames": None,
    "parts": [],
    "chapters": [],
    "source": "none",
}


def norm(text: Any) -> str:
    """Letters and digits only, lower case: how names are compared."""
    return re.sub(r"[^a-z0-9]+", "", str(text or "").lower())


def is_nameable(part: Mapping[str, Any]) -> bool:
    """Whether a file can be this part's clip by its name alone."""
    return part["kind"] not in ("cut", "chapter") and len(norm(part["id"])) >= 3


def clip_names(timing: Mapping[str, Any], episode_id: str) -> set[str]:
    """The normalised file stems that belong to a declared part of this episode."""
    keys = {norm(part["id"]) for part in timing.get("parts") or [] if is_nameable(part)}
    return keys | {norm(episode_id) + key for key in keys}


def number(value: Any) -> float | None:
    """A finite, non-negative number (bool excluded), else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        result = float(value)
    except OverflowError:  # an integer too large for a float
        return None
    return result if math.isfinite(result) and result >= 0 else None


def frame_count(value: Any) -> int | None:
    """A plausible, non-negative frame number, else None."""
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if 0 <= value <= MAX_FRAMES else None


def _text(value: Any, limit: int) -> str:
    """Trimmed, bounded text that can always be encoded (no lone surrogates)."""
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit].encode("utf-8", "replace").decode("utf-8")


def parse_timestamp(value: Any) -> float | None:
    """Seconds from a number or an ``M:SS`` / ``H:MM:SS`` string."""
    as_number = number(value)
    if as_number is not None:
        return as_number
    if not isinstance(value, str):
        return None
    match = _TIMESTAMP_RE.match(value.strip())
    if not match:
        return None
    hours = int(match.group(1) or 0)
    minutes = int(match.group(2))
    seconds = int(match.group(3))
    if seconds >= 60 or (match.group(1) and minutes >= 60):
        return None
    fraction = float(f"0.{match.group(4)}") if match.group(4) else 0.0
    return hours * 3600 + minutes * 60 + seconds + fraction


def parse_description_chapters(text: Any) -> list[dict[str, Any]]:
    """Chapter lines (``00:00 Title``) from a video description.

    The longest run of consecutive, strictly increasing chapter lines wins, so
    a stray timestamp in the body text is not mistaken for a chapter list.
    """
    if not isinstance(text, str):
        return []
    best: list[dict[str, Any]] = []
    run: list[dict[str, Any]] = []
    for line in text.splitlines()[:4000]:
        match = _CHAPTER_LINE_RE.match(line[:MAX_LINE])
        start = parse_timestamp(match.group(1)) if match else None
        if match is None or start is None:
            if len(run) > len(best):
                best = run
            run = []
            continue
        if run and start <= run[-1]["start_s"]:
            # Time went backwards: this line starts a new list.
            if len(run) > len(best):
                best = run
            run = []
        run.append({"title": _text(match.group(2), MAX_TITLE), "start_s": start})
    if len(run) > len(best):
        best = run
    return best if len(best) >= 2 else []


def infer_kind(part_id: str) -> str:
    """The part kind a bare id implies: ``ch_02`` is a card, ``scene_01`` a scene."""
    lowered = part_id.lower()
    for kind, prefixes in _KIND_PREFIXES:
        for prefix in prefixes:
            if re.match(rf"^{prefix}(?:[-_ .]?\d+)?(?:$|[-_ .])", lowered):
                return kind
    return "scene"


def part_number(part_id: str) -> str:
    """The last run of digits in a part id, or ''."""
    match = re.search(r"(\d+)(?!.*\d)", part_id)
    return match.group(1) if match else ""


def part_label(part_id: str, kind: str) -> str:
    """A label short enough for a narrow block: ``S02``, ``C03``, ``Outro``."""
    digits = part_number(part_id)
    short = _KIND_SHORT.get(kind)
    if short and digits:
        return f"{short}{digits.zfill(2)}"
    return _KIND_NAMES.get(kind, "Part")


def _default_title(part_id: str, kind: str) -> str:
    digits = part_number(part_id)
    name = _KIND_NAMES.get(kind, "Part")
    return f"{name} {digits.zfill(2)}" if digits else name


def _read_json_file(path: Path, root: Path, max_bytes: int) -> Any:
    """Parse a contained, regular, size-bounded JSON file, or return None."""
    raw = kanban_sync.read_contained(path, root, max_bytes)
    try:
        return json.loads(raw.decode("utf-8")) if raw else None
    except (ValueError, RecursionError):
        return None


def _clean_parts(raw: Any) -> list[dict[str, Any]]:
    """Normalise a parts list; rows without an id or a start are dropped."""
    if isinstance(raw, Mapping):
        raw = raw.get("parts")
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in raw[:MAX_PARTS]:
        if not isinstance(row, Mapping):
            continue
        part_id = _text(row.get("part") if isinstance(row.get("part"), str) else row.get("id"), 96)
        if not part_id:
            continue
        start = parse_timestamp(row.get("start_s"))
        if start is None:
            start = parse_timestamp(row.get("start"))
        frame = frame_count(row.get("start_frame"))
        if start is None and frame is None:
            continue
        kind = row.get("kind")
        kind = kind if kind in PART_KINDS else infer_kind(part_id)
        # A part used twice (a bumper between scenes) is two parts on the
        # timeline. Letters, so the number in the id stays the part's own.
        if part_id in seen:
            part_id = next((f"{part_id}.{c}" for c in "bcdefghijklmnopqrstuvwxyz" if f"{part_id}.{c}" not in seen), "")
            if not part_id:
                continue
        seen.add(part_id)
        out.append({
            "id": part_id,
            "kind": kind,
            "title": _text(row.get("title"), MAX_TITLE),
            "start_s": start,
            "start_frame": frame,
        })
    return out


def _clean_chapters(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for row in raw[:MAX_PARTS]:
        if not isinstance(row, Mapping):
            continue
        title = _text(row.get("title"), MAX_TITLE)
        start = None
        for key in ("start_s", "start", "time", "t"):
            start = parse_timestamp(row.get(key))
            if start is not None:
                break
        if start is None or not title:
            continue
        if out and start <= out[-1]["start_s"]:
            continue
        out.append({"title": title, "start_s": start})
    return out


def _timing_from_mapping(data: Mapping[str, Any], *, base_dir: Path | None, source: str) -> dict[str, Any]:
    """Extract parts, chapters and totals from one manifest mapping."""
    duration = number(data.get("video_duration_s"))
    if duration is None:
        duration = number(data.get("duration_s"))
    frames = frame_count(data.get("video_frames", data.get("frames"))) or None

    parts = _clean_parts(data.get("parts"))
    origin = f"{source}:parts" if parts else ""
    rel = data.get("chapters_file") if isinstance(data.get("chapters_file"), str) else data.get("parts_file")
    if not parts and isinstance(rel, str) and rel.strip() and base_dir is not None:
        rel_path = Path(rel.strip())
        # Trusted manifest, but still a relative path below the project root.
        if not rel_path.is_absolute() and ".." not in rel_path.parts:
            root = base_dir.parent
            for candidate in (base_dir / rel_path, root / rel_path):
                parts = _clean_parts(_read_json_file(candidate, root, MAX_PARTS_FILE_BYTES))
                if parts:
                    origin = f"{source}:chapters_file"
                    break

    chapters = _clean_chapters(data.get("chapters"))
    if not chapters:
        chapters = parse_description_chapters(data.get("description"))
    if not origin and chapters:
        origin = f"{source}:chapters"
    return {
        "duration_s": duration if duration else None,
        "frames": frames,
        "parts": parts,
        "chapters": chapters,
        "source": origin or "none",
    }


def load_timing(root: Path, project: Mapping[str, Any], episode_id: str) -> dict[str, Any]:
    """Parts, chapters and totals the manifests declare for one episode."""
    if not kanban_sync.valid_slug(episode_id) or not kanban_sync.valid_slug(project.get("project_id")):
        return dict(EMPTY_TIMING)

    manifest = kanban_sync.read_safe_json(
        root / "projects" / str(project["project_id"]) / "episodes" / episode_id / "episode.json", root
    )
    declared = manifest.get("timeline")
    if isinstance(declared, Mapping):
        timing = _timing_from_mapping(declared, base_dir=None, source="episode")
        if timing["parts"] or timing["chapters"]:
            return timing

    meta_dir_raw = project.get("meta_dir")
    if isinstance(meta_dir_raw, str) and meta_dir_raw:
        meta_dir = Path(meta_dir_raw).expanduser()
        totals: dict[str, Any] | None = None
        for name in (f"{episode_id}_meta.json", f"{episode_id}_youtube_meta.json"):
            data = kanban_sync.read_safe_json(meta_dir / name, meta_dir)
            if not data:
                continue
            timing = _timing_from_mapping(data, base_dir=meta_dir, source="packaging")
            if timing["parts"] or timing["chapters"]:
                return timing
            totals = totals or timing
        if totals:
            return totals
    return dict(EMPTY_TIMING)


def resolve_parts(
    timing: Mapping[str, Any],
    *,
    duration: float | None,
    fps: float | None,
    cut_title: str | None,
    frames: int | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Lay the declared parts and chapters out on a cut of ``duration`` seconds.

    Returns ``(parts, chapters)``, both ordered and non-overlapping. A part or
    chapter that starts at or after the end of the cut is dropped: the manifest
    was timed for another file. With nothing left and a cut present, the whole
    cut is one part. ``frames`` is the cut's own frame count, if known.

    Seconds are what the manifest and the cut share. Declared frame numbers
    count at the manifest's rate, so they are turned into seconds at that rate
    and every frame returned here counts at the cut's.
    """
    declared_fps = fps
    if timing.get("frames") and timing.get("duration_s"):
        declared_fps = timing["frames"] / timing["duration_s"]
    raw_parts: list[dict[str, Any]] = [dict(p) for p in timing.get("parts") or []]
    for part in raw_parts:
        if part["start_s"] is None:
            part["start_s"] = part["start_frame"] / declared_fps if declared_fps else None
    raw_parts = [p for p in raw_parts if p["start_s"] is not None]
    raw_parts.sort(key=lambda p: p["start_s"])
    chapters: list[dict[str, Any]] = [dict(c) for c in timing.get("chapters") or []]
    if duration:
        raw_parts = [p for p in raw_parts if p["start_s"] < duration]
        chapters = [c for c in chapters if c["start_s"] < duration]

    if not raw_parts and chapters:
        raw_parts = [
            {
                "id": f"chapter_{i + 1:02d}",
                "kind": "chapter",
                "title": c["title"],
                "start_s": c["start_s"],
                "start_frame": None,
            }
            for i, c in enumerate(chapters)
        ]
    if not raw_parts and cut_title is not None:
        raw_parts = [{"id": "cut", "kind": "cut", "title": cut_title, "start_s": 0.0, "start_frame": 0}]

    # Two parts cannot start on the same instant; the first one keeps it.
    ordered: list[dict[str, Any]] = []
    for part in raw_parts:
        if ordered and part["start_s"] <= ordered[-1]["start_s"]:
            continue
        ordered.append(part)

    for i, chapter in enumerate(chapters):
        chapter["end_s"] = chapters[i + 1]["start_s"] if i + 1 < len(chapters) else duration

    parts: list[dict[str, Any]] = []
    for i, part in enumerate(ordered):
        start = part["start_s"]
        end = ordered[i + 1]["start_s"] if i + 1 < len(ordered) else duration
        chapter = None
        for candidate in chapters:
            if candidate["start_s"] <= start + CARD_LEAD_S:
                chapter = candidate["title"]
        named_by_chapter = part["kind"] in ("scene", "card", "chapter") and chapter
        title = part["title"] or (chapter if named_by_chapter else "")
        start_frame = round(start * fps) if fps else part["start_frame"]
        end_frame = round(end * fps) if (fps and end is not None) else None
        if frames:  # the sound can outlast the picture
            start_frame = None if start_frame is None else min(start_frame, frames)
            end_frame = None if end_frame is None else min(end_frame, frames)
        parts.append({
            "id": part["id"],
            "index": i,
            "kind": part["kind"],
            "label": part_label(part["id"], part["kind"]),
            "title": title or _default_title(part["id"], part["kind"]),
            "chapter": chapter,
            "start_s": round(start, 3),
            "end_s": round(end, 3) if end is not None else None,
            "duration_s": round(end - start, 3) if end is not None else None,
            "start_frame": start_frame,
            "end_frame": end_frame,
        })

    return parts, [
        {
            "title": c["title"],
            "start_s": round(c["start_s"], 3),
            "end_s": round(c["end_s"], 3) if c["end_s"] is not None else None,
        }
        for c in chapters
    ]
