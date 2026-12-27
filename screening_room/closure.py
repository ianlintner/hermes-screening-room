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

_DATED = re.compile(
    r"(?<!\d)20\d\d-\d\d-\d\d(?!\d)(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?"
    r"|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, 20\d\d\b"
)


def _parse(value: Any) -> datetime | None:
    text = str(value)
    try:
        if text[:1].isalpha():
            parsed = datetime.strptime(text, "%b %d, %Y")
        else:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return parsed.astimezone() if 2000 <= parsed.year < 2100 else None
    except (ValueError, OverflowError, OSError):
        return None


def release_info(packaging: dict[str, Any]) -> dict[str, Any] | None:
    """The public release a packaging file records, or None.

    ``privacy`` alone is only the plan; the video id shows the upload happened.
    A video replaced by a newer one was still released. Without a readable date
    the release covers nothing: guessing one could close work nobody has seen.
    """
    video_id = packaging.get("video_id")
    if not isinstance(video_id, str) or not video_id.strip():
        return None
    if packaging.get("privacy") != "public" and not packaging.get("replaced_by_video_id"):
        return None
    nested = packaging.get("publish")
    when = _parse(packaging.get("published_at")) or (
        _parse(nested.get("published_at")) if isinstance(nested, dict) else None
    )
    if when is None:
        found = _DATED.search(str(packaging.get("status") or ""))
        when = _parse(found.group()) if found else None
    covers_until = 0
    if when is not None:
        # Most records carry only a date, so a release covers that whole local day.
        next_day = when.replace(tzinfo=None, hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
        covers_until = int(next_day.timestamp())
    url = packaging.get("url")
    return {
        "video_id": video_id.strip(),
        "url": url if isinstance(url, str) and url.startswith("https://") else f"https://youtu.be/{video_id.strip()}",
        "date": when.date().isoformat() if when else None,
        "covers_until": covers_until,
    }


def gate_feedback_open(gate: dict[str, Any] | None, release: dict[str, Any] | None) -> bool:
    """Whether the episode's latest verdict still asks for changes."""
    if not gate or gate["decision"] != "feedback":
        return False
    asked = _parse(gate["created_utc"])
    return not release or asked is None or asked.timestamp() >= release["covers_until"]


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
