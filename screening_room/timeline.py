"""Episode timeline: one cut, the parts it is made of, and the notes pinned to it.

A read-only projection for the cutting-room view. It is built only from data
the review surface already serves: the media catalog, the append-only review
ledger and the trusted project/episode manifests (see ``timing``). It never
reads or writes the versioned assembly store, so it needs no assembly
capability and can never disagree with it about what an agent committed.

A part's own clip is bound in one of two ways, the explicit one first:

* the asset's sidecar names the part (``"part": "scene_02"`` in ``asset.json``,
  which ``screening_publish_asset(part=...)`` writes);
* the asset's file stem is the part id (``scene_02`` matches ``scene-02-v3.mp4``
  and ``<episode>-scene02-v1.mp4``).

Until such a clip is published the part plays as an excerpt of the cut.
"""
from __future__ import annotations

import re
from typing import Any, Mapping

from . import catalog, kanban_sync, reviews, timing
from .config import ScreeningConfig

# A packaging duration this close to the file's is the same cut.
DURATION_TOLERANCE_S = 0.5
DURATION_TOLERANCE_RATIO = 0.005
# Stamps and part starts are both kept in thousandths of a second. Older stamps
# were rounded to hundredths: one made at a part's start can lie just before it.
STAMP_SLACK_S = 0.0001
OLD_STAMP_SLACK_S = 0.006
# A stamp on the last frame can read a little past the measured length.
STAMP_END_TOLERANCE_S = 0.5
MAX_RELATED = 12
MAX_CARDS = 6
MAX_GENERAL_NOTES = 50
REVIEW_LIMIT = 500


def _revision_view(rev: Mapping[str, Any], closure_state: str | None = None) -> dict[str, Any]:
    own = rev.get("review")
    return {
        "id": rev["id"],
        "revision": rev["revision"],
        "version": rev["version"],
        "fingerprint": rev["fingerprint"],
        # The revision's own verdict. ``review_state`` is the closure-aware
        # one for the latest revision (published / episode_approved), so a
        # timeline view agrees with the asset list about what still needs review.
        "review": own,
        "review_state": closure_state or rev.get("review_state") or (own if own in ("approved", "feedback") else "open"),
        "is_latest": bool(rev.get("is_latest")),
        "filename": rev["filename"],
        "file_path": rev["file_path"],
        "media_type": rev["media_type"],
        "size": rev["size"],
        "modified": rev["modified"],
        "duration_s": rev.get("duration_s"),
        "fps": rev.get("fps"),
        "width": rev.get("width"),
        "height": rev.get("height"),
    }


def _asset_view(asset: Mapping[str, Any]) -> dict[str, Any]:
    state = asset.get("review_state")
    asset_state = state if isinstance(state, str) and state else (asset.get("latest_review") or "open")
    return {
        "asset_id": asset["asset_id"],
        "title": asset["title"],
        "media_type": asset["media_type"],
        "latest_id": asset["latest_id"],
        "latest_revision": asset["latest_revision"],
        "latest_review": asset.get("latest_review"),
        # The closure-aware verdict for the latest revision. Falls back to the raw
        # ledger value for older catalogs that never computed it.
        "review_state": asset_state,
        "revision_count": asset["revision_count"],
        "duration_s": asset.get("latest_duration_s"),
        "revisions": [
            _revision_view(rev, asset_state if rev.get("is_latest", False) and rev.get("id") == asset.get("latest_id") else None)
            for rev in asset["revisions"]
        ],
    }


def _names_part(part_id: str) -> re.Pattern[str]:
    """Matches a part id in spaced lower-case text: ``scene_1`` but not ``scene_10``."""
    runs = re.findall(r"[a-z]+|[0-9]+", part_id.lower())
    before = "(?<![0-9])" if runs and runs[0].isdigit() else "(?<![a-z])"
    after = "(?![0-9])" if runs and runs[-1].isdigit() else ""
    return re.compile(before + " ?".join(runs) + after)


def _spaced(text: Any) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower())


def _bind(parts: list[dict[str, Any]], assets: list[dict[str, Any]], cut_asset_id: str | None, episode_id: str) -> None:
    """Attach each part's own clip, related takes and stills."""
    episode = timing.norm(episode_id)
    others = [a for a in assets if a["asset_id"] != cut_asset_id]
    names = {
        a["asset_id"]: (
            timing.norm(catalog.base_stem(a.get("latest_filename") or "")),
            _spaced(catalog.base_stem(a.get("latest_filename") or "")) + "\n" + _spaced(a.get("title")),
        )
        for a in others
    }
    # An asset that names its part belongs to that part only, and comes before
    # any that merely looks like it.
    declared = {a["asset_id"]: a["part"] for a in others if a.get("part")}
    others.sort(key=lambda a: a["asset_id"] not in declared)

    for part in parts:
        part["clip"] = None
        part["related"] = []
        part["stills"] = []
        key = timing.norm(part["id"])
        nameable = timing.is_nameable(part)
        named = _names_part(part["id"])
        for asset in others:
            stem, text = names[asset["asset_id"]]
            owner = declared.get(asset["asset_id"])
            if owner is not None:
                mine = owner == part["id"]
                exact = mine
            else:
                exact = nameable and stem in (key, episode + key)
                mine = nameable and (exact or bool(named.search(text)))
            if not mine:
                continue
            if asset["media_type"] == "video":
                if exact and part["clip"] is None:
                    part["clip"] = _asset_view(asset)
                else:
                    part["related"].append(_asset_view(asset))
            elif asset["media_type"] == "image":
                part["stills"].append(_asset_view(asset))
        del part["related"][MAX_RELATED:]
        del part["stills"][MAX_RELATED:]


def _attach_cards(parts: list[dict[str, Any]], kanban: Any) -> None:
    """Kanban cards whose title names a part (``Scene 05``, ``scene_02``, ``Outro``)."""
    cards = kanban.get("cards") if isinstance(kanban, Mapping) else None
    titles = [
        (card, _spaced(card.get("title")))
        for card in (cards or [])
        if isinstance(card, Mapping) and card.get("id")
    ]
    for part in parts:
        part["cards"] = []
        if not titles or part["kind"] in ("cut", "chapter"):
            continue
        digits = timing.part_number(part["id"])
        words = re.findall(r"[a-z]+", part["id"].lower())
        if len("".join(words)) < 3:
            continue
        # "scene 5", "Scene-05" and "scene_005" are the same part; "scene 50"
        # and "scenes 1-6" are not.
        number = rf" ?0*{int(digits)}(?![0-9])" if digits else r"(?![a-z0-9])"
        pattern = re.compile(r"(?<![a-z0-9])" + " ?".join(words) + number)
        for card, title in titles:
            if pattern.search(title):
                part["cards"].append({
                    "id": card["id"],
                    "title": str(card.get("title") or "")[:200],
                    "status": card.get("status"),
                    "assignee": card.get("assignee"),
                })
                if len(part["cards"]) >= MAX_CARDS:
                    break


def build_episode_timeline(
    cfg: ScreeningConfig,
    project_id: str,
    episode_id: str,
    *,
    video_id: str | None = None,
    snap: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build the timeline for one episode. Raises LookupError when it does not exist."""
    if not (kanban_sync.valid_slug(project_id) and kanban_sync.valid_slug(episode_id)):
        raise LookupError("Episode not found")
    if snap is None:
        snap = catalog.build_hierarchy(cfg)
    episode = next(
        (e for e in snap["episodes"] if e["project_id"] == project_id and e["episode_id"] == episode_id),
        None,
    )
    if episode is None:
        raise LookupError("Episode not found")
    assets: list[dict[str, Any]] = episode.get("assets") or []

    # --- declared timing ----------------------------------------------------
    projects = {p["project_id"]: p for p in kanban_sync.load_projects(cfg.library_root)}
    project = projects.get(project_id) or {"project_id": project_id}
    declared = timing.load_timing(cfg.library_root, project, episode_id)
    declared_duration = declared["duration_s"]
    clip_names = timing.clip_names(declared, episode_id)

    # --- the cut -----------------------------------------------------------
    cut_asset = None
    cut_rev = None
    if video_id:
        for asset in assets:
            hit = next((r for r in asset["revisions"] if r["id"] == video_id), None)
            if hit and asset["media_type"] == "video":
                cut_asset, cut_rev = asset, hit
                break
        if cut_asset is None:
            raise LookupError("Cut not found in this episode")
    else:
        cut_asset = catalog.pick_cut(assets, clip_names)
        cut_rev = cut_asset["revisions"][0] if cut_asset else None

    # What opens when no video is asked for, so a view that stays on one
    # revision can tell that a newer one is out.
    main_asset = catalog.pick_cut(assets, clip_names)
    main = None
    if main_asset:
        main = {
            "asset_id": main_asset["asset_id"],
            "video_id": main_asset["latest_id"],
            "revision": main_asset["latest_revision"],
            "title": main_asset["title"],
        }

    cut_duration = cut_rev.get("duration_s") if cut_rev else None
    cut_fps = cut_rev.get("fps") if cut_rev else None

    # --- the parts, laid out on the cut ---------------------------------------
    fps = cut_fps
    if fps is None and declared["frames"] and declared_duration:
        fps = round(declared["frames"] / declared_duration, 3)

    duration = cut_duration if cut_duration else declared_duration
    matches: bool | None = None
    if cut_duration and declared_duration:
        tolerance = max(DURATION_TOLERANCE_S, cut_duration * DURATION_TOLERANCE_RATIO)
        matches = abs(cut_duration - declared_duration) <= tolerance

    parts, chapters = timing.resolve_parts(
        declared,
        duration=duration,
        fps=fps,
        cut_title=cut_asset["title"] if cut_asset else None,
        frames=cut_rev.get("frames") if cut_rev else None,
    )
    _bind(parts, assets, cut_asset["asset_id"] if cut_asset else None, episode_id)
    _attach_cards(parts, episode.get("kanban"))

    # --- notes -------------------------------------------------------------
    notes: list[dict[str, Any]] = []
    general: list[dict[str, Any]] = []
    if cut_asset:
        labels = {r["id"]: r["revision"] for r in cut_asset["revisions"]}
        versions = {r["id"]: r["version"] for r in cut_asset["revisions"]}
        exact_from = reviews.exact_stamps_from(cfg.reviews_db)
        rows = reviews.list_reviews(cfg.reviews_db, video_ids=list(labels), limit=REVIEW_LIMIT)
        for row in rows:
            on_cut = row["video_id"] == cut_rev["id"] and row["version"] == cut_rev["version"]
            item = {
                "id": row["id"],
                "decision": row["decision"],
                "note": row["note"],
                "reviewer": row["reviewer"],
                "created_utc": row["created_utc"],
                "video_id": row["video_id"],
                "revision": labels.get(row["video_id"], ""),
                "on_cut": on_cut,
                # Whether the exact file this was written about can still be opened.
                "playable": versions.get(row["video_id"]) == row["version"],
            }
            time_s = timing.number(row.get("time_s"))
            if time_s is None:
                if row["note"]:
                    general.append(item)
                continue
            item["time_s"] = time_s
            # The part on screen at that moment. Only this revision's notes have
            # one: the same second of another revision is other footage.
            item["part_id"] = None
            slack = STAMP_SLACK_S if exact_from is not None and row["id"] >= exact_from else OLD_STAMP_SLACK_S
            if on_cut and (not duration or time_s <= duration + STAMP_END_TOLERANCE_S):
                for part in parts:
                    if part["start_s"] <= time_s + slack:
                        item["part_id"] = part["id"]
            notes.append(item)
        notes.sort(key=lambda n: (n["time_s"], n["id"]))
    for part in parts:
        part["note_count"] = sum(1 for n in notes if n["part_id"] == part["id"])

    cut = None
    if cut_asset and cut_rev:
        cut = {
            "asset_id": cut_asset["asset_id"],
            "asset_title": cut_asset["title"],
            "video_id": cut_rev["id"],
            "version": cut_rev["version"],
            "fingerprint": cut_rev["fingerprint"],
            "revision": cut_rev["revision"],
            "review": cut_rev.get("review"),
            "review_state": cut_asset.get("review_state") if cut_rev.get("is_latest") else (
                cut_rev.get("review_state") or (cut_rev.get("review") if cut_rev.get("review") in ("approved", "feedback") else "open")
            ),
            "is_latest": bool(cut_rev.get("is_latest")),
            "filename": cut_rev["filename"],
            "file_path": cut_rev["file_path"],
            "media_type": cut_rev["media_type"],
            "mime_type": cut_rev["mime_type"],
            "size": cut_rev["size"],
            "modified": cut_rev["modified"],
            "note": cut_rev.get("note") or "",
            "duration_s": cut_duration,
            "fps": cut_fps,
            "frames": cut_rev.get("frames"),
            "width": cut_rev.get("width"),
            "height": cut_rev.get("height"),
        }

    return {
        "project_id": project_id,
        "episode_id": episode_id,
        "episode_title": episode["title"],
        "code": episode["code"],
        "cut": cut,
        "main": main,
        "cuts": [_asset_view(a) for a in assets if a["media_type"] == "video"],
        "duration_s": round(duration, 3) if duration else None,
        "fps": fps,
        "frames": (cut_rev.get("frames") if cut_rev else None) or declared["frames"],
        "timing": {
            "source": declared["source"],
            "declared_duration_s": declared_duration,
            "matches_cut": matches,
        },
        "parts": parts,
        "chapters": chapters,
        "notes": notes,
        "general_notes": general[:MAX_GENERAL_NOTES],
        "summary": {
            "parts": len(parts),
            "clips_loaded": sum(1 for p in parts if p["clip"]),
            "notes": len(notes),
            "notes_on_cut": sum(1 for n in notes if n["on_cut"]),
            "open_feedback": sum(1 for n in notes if n["on_cut"] and n["decision"] == "feedback"),
        },
    }
