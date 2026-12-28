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
    if not isinstance(value, str):
        return None
    text = value.strip()
    try:
        if text[:1].isalpha():
            parsed = datetime.strptime(text, "%b %d, %Y")
        else:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return parsed.astimezone() if 2000 <= parsed.year < 2100 else None
    except (ValueError, OverflowError, OSError):
        return None


def _video_id(value: Any) -> str:
    """A usable YouTube id, or empty. Truthy non-strings are not ids."""
    return value.strip() if isinstance(value, str) and value.strip() else ""


def release_info(packaging: dict[str, Any]) -> dict[str, Any] | None:
    """The public release a packaging file records, or None.

    ``privacy`` alone is only the plan; the video id shows the upload happened.
    A video replaced by a newer one was still released, even if the original
    id is no longer recorded. Without a readable date the release covers
    nothing: guessing one could close work nobody has seen.
    """
    if not isinstance(packaging, dict):
        return None
    video_id = _video_id(packaging.get("video_id"))
    replacement = _video_id(packaging.get("replaced_by_video_id"))
    if not video_id and not replacement:
        return None
    if packaging.get("privacy") != "public" and not replacement:
        return None
    nested = packaging.get("publish")
    when = _parse(packaging.get("published_at")) or (
        _parse(nested.get("published_at")) if isinstance(nested, dict) else None
    )
    if when is None:
        status = packaging.get("status")
        found = _DATED.search(status) if isinstance(status, str) else None
        when = _parse(found.group()) if found else None
    covers_until = 0.0
    if when is not None:
        # Most records carry only a date, so a release covers that whole local day.
        # ``when`` is already in the host's zone (naive values were read as local);
        # an offset in the file is converted, so the cutoff is the end of the day
        # the release went public here, not on the offset's wall clock.
        local_when = when.astimezone() if when.tzinfo is not None else when
        next_day = local_when.replace(tzinfo=None, hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
        covers_until = next_day.timestamp()
    url = packaging.get("url")
    shown_id = video_id or replacement
    return {
        "video_id": shown_id,
        "url": url if isinstance(url, str) and url.startswith("https://") else f"https://youtu.be/{shown_id}",
        "date": when.date().isoformat() if when else None,
        "covers_until": covers_until,
    }


def _feedback_at(
    decision: Any,
    note: Any,
    created_utc: Any,
) -> tuple[bool, float | None]:
    """Whether real feedback stands, and when it was given if readable.

    Verdict, note and timestamp are one record: a note made of whitespace asks
    for nothing. An unreadable time still asks for a review, but cannot be
    compared against a release or approval cutoff.
    """
    if isinstance(decision, str) and decision == "feedback":
        text = note.strip() if isinstance(note, str) else ""
        if text:
            parsed = _parse(created_utc)
            return True, parsed.timestamp() if parsed else None
    return False, None


def gate_feedback_open(gate: dict[str, Any] | None, release: dict[str, Any] | None) -> bool:
    """Whether the episode's latest verdict still asks for changes.

    Uses the same rule as asset feedback: a blank note asks for nothing, while
    a note with an unreadable date stays open because it cannot be placed
    against a release cutoff.
    """
    if not isinstance(gate, dict):
        return False
    has_feedback, asked = _feedback_at(
        gate.get("decision"), gate.get("note"), gate.get("created_utc")
    )
    if not has_feedback:
        return False
    if asked is None:
        return True
    return not release or asked >= release["covers_until"]


def review_state(
    asset: dict[str, Any],
    *,
    release: dict[str, Any] | None,
    gate: dict[str, Any] | None,
    feedback: dict[str, Any] | None = None,
    feedback_utc: str | None = None,
) -> str:
    """approved | feedback | open | published | episode_approved, for the latest revision.

    ``feedback_utc`` is accepted for older callers; new callers pass the whole
    latest review record so the verdict and its timestamp cannot disagree.
    """
    decision = asset.get("latest_review")
    if decision == "approved":
        return "approved"
    if feedback is None:
        feedback = {
            "decision": "feedback" if feedback_utc else None,
            "note": "legacy feedback" if feedback_utc else "",
            "created_utc": feedback_utc,
        }
    has_feedback, asked = _feedback_at(
        feedback.get("decision"), feedback.get("note"), feedback.get("created_utc")
    )
    newest = max(float(asset.get("latest_modified") or 0), asked or 0.0)
    # Undated feedback cannot be placed against a cutoff; leave it in the queue.
    if has_feedback and asked is None:
        return "feedback"
    if release and newest < release["covers_until"]:
        return "published"
    approved_at = None
    if isinstance(gate, dict) and gate.get("decision") == "approved":
        parsed = _parse(gate.get("created_utc"))
        approved_at = parsed.timestamp() if parsed else None
    if approved_at is not None and newest < approved_at:
        return "episode_approved"
    if asked is not None:
        return "feedback"
    return decision if isinstance(decision, str) and decision else "open"
