"""When an episode's assets stop needing review, and what to call them then.

Nothing here writes to the review ledger. An asset nobody approved is never
recorded as approved: it gets a state of its own, worked out from the episode
each time, so an audit can still tell the two apart.

* ``published``: the episode is out; this file never got its own approval.
* ``episode_approved``: the owner approved the whole episode, not this file.

Both cover only what existed at the time. A file, or feedback with a note, that
arrives later is new work and stays in the queue.
"""
from __future__ import annotations

from datetime import datetime, timedelta
import re
from typing import Any

_DAY = re.compile(r"\b20\d\d-\d\d-\d\d\b")


def _parse(value: Any) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.astimezone()


def release_info(packaging: dict[str, Any], file_mtime: float) -> dict[str, Any] | None:
    """The public release a packaging file records, or None.

    ``privacy`` alone is only the plan; the video id shows the upload happened.
    A video replaced by a newer one was still released.
    """
    video_id = packaging.get("video_id")
    if not isinstance(video_id, str) or not video_id.strip():
        return None
    if packaging.get("privacy") != "public" and not packaging.get("replaced_by_video_id"):
        return None
    nested = packaging.get("publish")
    stamp = packaging.get("published_at") or (nested.get("published_at") if isinstance(nested, dict) else None)
    when = _parse(stamp) if stamp else None
    if when is None:
        found = _DAY.search(str(packaging.get("status") or ""))
        when = _parse(found.group()) if found else None
    if when is None:
        when = datetime.fromtimestamp(file_mtime).astimezone()
    # Most records carry only a date, so a release covers that whole local day.
    midnight = when.replace(hour=0, minute=0, second=0, microsecond=0)
    url = packaging.get("url")
    return {
        "video_id": video_id.strip(),
        "url": url if isinstance(url, str) and url.startswith("https://") else f"https://youtu.be/{video_id.strip()}",
        "date": when.date().isoformat(),
        "covers_until": int((midnight + timedelta(days=1)).timestamp()),
    }


def review_state(
    asset: dict[str, Any],
    *,
    release: dict[str, Any] | None,
    gate: dict[str, Any] | None,
    feedback_utc: str | None,
) -> str:
    """approved | feedback | open | published | episode_approved, for the latest revision."""
    decision = asset["latest_review"]
    if decision == "approved":
        return "approved"
    asked = _parse(feedback_utc) if feedback_utc else None
    newest = max(float(asset["latest_modified"] or 0), asked.timestamp() if asked else 0.0)
    if release and newest < release["covers_until"]:
        return "published"
    approved_at = _parse(gate["created_utc"]) if gate and gate["decision"] == "approved" else None
    if approved_at and newest <= approved_at.timestamp():
        return "episode_approved"
    return decision or "open"
