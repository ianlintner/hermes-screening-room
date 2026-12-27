"""Turn new review verdicts into Kanban work, so an agent acts on them.

The review ledger is the source of truth and this module follows it with a
cursor, so a verdict is picked up whichever surface wrote it, and one saved
while the dispatcher was down is picked up on its next tick.

For each new verdict on an episode whose project is linked to a Kanban board:

* if the card that published the revision is parked on it (``kanban_schedule``
  with no deadline, or blocked, with the revision's video_id in the reason),
  comment the verdict on it and unblock it;
* otherwise create one follow-up card, and comment on the episode's gate card.

Cards titled "OWNER HOLD" are never unblocked.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime
import json
import logging
from pathlib import Path
import time
from typing import Any, Iterator

from . import catalog, kanban_sync, reviews

try:  # POSIX only; elsewhere the card idempotency key still prevents duplicates.
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

log = logging.getLogger(__name__)

TABLES = ("reviews", "episode_reviews")
RETRY_SECONDS = 30  # many callers per dispatch tick; do not hammer a broken board
GIVE_UP_SECONDS = 3600
SAME_VERDICT_SECONDS = 60  # a repeat tap; later than this it is a new decision
AUTHOR = "screening-room"
LIMITS = (
    "This verdict is not a publish order. Release publicly only if an episode card already says this approval "
    "clears it, or the owner ordered it; otherwise block with the one question for the owner. It covers only "
    "what is named above. Leave OWNER HOLD cards alone unless their own conditions are met."
)


def _state_path(cfg: Any) -> Path:
    return cfg.data_dir / "review_events.json"


def _origins_path(cfg: Any) -> Path:
    return cfg.data_dir / "review_origins.json"


def _read(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


@contextmanager
def _locked(cfg: Any) -> Iterator[None]:
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    with open(cfg.data_dir / "review_events.lock", "a", encoding="utf-8") as handle:
        if fcntl is not None:
            fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def _initial_state(cfg: Any) -> dict[str, Any]:
    # Verdicts older than this feature are history, not new work.
    return {table: reviews.max_id(cfg.reviews_db, table) for table in TABLES}


def ensure_cursor(cfg: Any) -> None:
    """Mark everything already in the ledger as seen, once. Call before the first write.

    While the feature is off the cursor is dropped, so turning it back on does
    not act on the verdicts given in between.
    """
    if not cfg.review_events:
        _state_path(cfg).unlink(missing_ok=True)
        return
    if _state_path(cfg).is_file():
        return
    with _locked(cfg):
        if not _state_path(cfg).is_file():
            kanban_sync.atomic_write_json(_state_path(cfg), _initial_state(cfg))


def record_origin(
    cfg: Any,
    video_id: str,
    *,
    board: str | None = None,
    task_id: str | None = None,
    notify: dict[str, Any] | None = None,
) -> None:
    """Remember who published a revision, so its verdict can go back to them."""
    origin = {"board": board, "task_id": task_id, "notify": notify}
    if not any(origin.values()):
        return
    with _locked(cfg):
        origins = _read(_origins_path(cfg))
        origins[video_id] = origin
        kanban_sync.atomic_write_json(_origins_path(cfg), origins)


def process(cfg: Any) -> list[dict[str, Any]]:
    """Act on verdicts newer than the cursor. Returns one action per card touched."""
    ensure_cursor(cfg)
    if not cfg.review_events or not cfg.reviews_db.is_file():
        return []
    actions: list[dict[str, Any]] = []
    with _locked(cfg):
        state = _read(_state_path(cfg))
        if not state:
            state = _initial_state(cfg)
            kanban_sync.atomic_write_json(_state_path(cfg), state)
        pending: dict[str, Any] = state.setdefault("pending", {})
        dropped: list[str] = state.setdefault("dropped", [])
        context: dict[str, Any] = {}
        for table in TABLES:
            for row in reviews.rows_after(cfg.reviews_db, table, int(state.get(table) or 0)):
                key = f"{table}:{row['id']}"
                now = time.time()
                failed = pending.get(key)
                if failed and now - failed["tried"] < RETRY_SECONDS:
                    break
                try:
                    action = _handle(cfg, table, row, context, dropped)
                except Exception:
                    log.warning("screening-room: could not act on %s", key, exc_info=True)
                    since = failed["since"] if failed else now
                    if now - since < GIVE_UP_SECONDS:
                        pending[key] = {"since": since, "tried": now}
                        kanban_sync.atomic_write_json(_state_path(cfg), state)
                        break  # keep the order; retry from here
                    log.error("screening-room: giving up on %s; save the verdict again to retry", key)
                    dropped.append(key)
                    action = None
                if action:
                    actions.append(action)
                pending.pop(key, None)
                state[table] = row["id"]
                kanban_sync.atomic_write_json(_state_path(cfg), state)
    return actions


def _repeat_tap(cfg: Any, table: str, row: dict[str, Any], dropped: list[str]) -> bool:
    previous = reviews.previous_verdict(cfg.reviews_db, table, row)
    if not previous or (previous["decision"], previous["note"]) != (row["decision"], row["note"]):
        return False
    if f"{table}:{previous['id']}" in dropped:
        return False
    gap = datetime.fromisoformat(row["created_utc"].replace("Z", "+00:00")) - datetime.fromisoformat(
        previous["created_utc"].replace("Z", "+00:00")
    )
    return gap.total_seconds() <= SAME_VERDICT_SECONDS


def _board_db(cfg: Any, board: str) -> Path:
    # The default board predates per-board folders and lives beside them.
    if board == "default":
        return cfg.kanban_boards_dir.parent.parent / "kanban.db"
    return cfg.kanban_boards_dir / board / "kanban.db"


def _waits_for(kb: Any, conn: Any, task: Any, video_id: str) -> bool:
    """True only for a card that parked itself on this very revision."""
    if task.status not in ("blocked", "scheduled"):
        return False
    parks = [e for e in kb.list_events(conn, task.id) if e.kind == task.status]
    payload = (parks[-1].payload or {}) if parks else {}
    # A park with a deadline is waiting for that time, not for the owner.
    return "scheduled_until" not in payload and video_id in str(payload.get("reason") or "")


def _handle(
    cfg: Any, table: str, row: dict[str, Any], context: dict[str, Any], dropped: list[str]
) -> dict[str, Any] | None:
    if _repeat_tap(cfg, table, row, dropped):
        return None

    if "projects" not in context:
        context["projects"] = kanban_sync.load_projects(cfg.library_root)
        context["manifests"] = kanban_sync.load_episode_manifests(cfg.library_root, context["projects"])

    video_id = row["video_id"] if table == "reviews" else ""
    media: tuple[Path, dict[str, Any]] | None = None
    if video_id:
        if "catalog" not in context:
            context["catalog"] = catalog.scan_catalog(cfg)
        media = context["catalog"].get(video_id)
        if media is None:
            return None
        project_id, episode_id = media[1]["project_id"], media[1]["episode_id"]
    else:
        project_id, episode_id = row["project_id"], row["episode_id"]

    project = next((p for p in context["projects"] if p["project_id"] == project_id), {})
    episode = context["manifests"].get((project_id, episode_id), {})
    board = str(episode.get("kanban_board") or project.get("kanban_board") or "")
    if not kanban_sync.valid_slug(board):
        return None
    db_path = _board_db(cfg, board)
    if not db_path.is_file():
        return None

    from hermes_cli import kanban_db as kb  # type: ignore
    from hermes_cli import kanban_db_connect as kbc  # type: ignore

    origin = _read(_origins_path(cfg)).get(video_id) or {}
    source_id = str(origin.get("task_id") or "") if origin.get("board") == board else ""
    gate = (kanban_sync.enrich_episode_kanban(project, episode_id, episode, boards_dir=cfg.kanban_boards_dir) or {}).get(
        "gate_card"
    )
    gate_id = str(row.get("gate_card_id") or (gate or {}).get("id") or "")
    verdict = "Approved" if row["decision"] == "approved" else "Changes requested"
    label = (row.get("title") or episode_id).strip()
    facts = _facts(table, row, verdict, label, media)
    done = {"table": table, "review_id": row["id"], "board": board}

    with kbc.connect_closing(db_path=db_path) as conn:
        source = kb.get_task(conn, source_id) if source_id else None
        if source is not None and source.assignee and "owner hold" not in source.title.lower():
            marker = f"Resuming this card with the verdict ({table}:{row['id']})."
            said = any(c.author == AUTHOR and marker in c.body for c in kb.list_comments(conn, source.id))
            if _waits_for(kb, conn, source, video_id):
                if not said:
                    kb.add_comment(conn, source.id, AUTHOR, f"{facts}\n\n{LIMITS}\n{marker}")
                if kb.unblock_task(conn, source.id):
                    return {**done, "task_id": source.id, "action": "resumed"}
            elif said:  # resumed already, by a run that stopped before saving the cursor
                return {**done, "task_id": source.id, "action": "resumed"}

        task_id = kb.create_task(
            conn,
            title=f"[{episode_id.upper()}] {verdict}: {label}"[:200],
            body=_card_body(table, row, facts, board, project_id, episode_id, gate_id, source_id),
            assignee=cfg.review_assignee,
            created_by=AUTHOR,
            idempotency_key=f"screening:{table}:{row['id']}",
            board=board,
        )
        # The card exists from here on; notices are extras and must not repeat it.
        notify = origin.get("notify")
        if notify:
            try:
                from hermes_cli import kanban_db_notify  # type: ignore

                kanban_db_notify.add_notify_sub(conn, task_id=task_id, **notify)
            except Exception:
                log.warning("screening-room: could not subscribe the publisher to %s", task_id, exc_info=True)
        for other in {gate_id, source_id} - {"", task_id}:
            task = kb.get_task(conn, other)
            if task is not None and task.status not in ("done", "archived"):
                kb.add_comment(conn, other, AUTHOR, f"{facts}\nFollow-up card: {task_id}")
    return {**done, "task_id": task_id, "action": "created"}


def _facts(
    table: str,
    row: dict[str, Any],
    verdict: str,
    label: str,
    media: tuple[Path, dict[str, Any]] | None,
) -> str:
    """What was decided about what; goes on every card that hears of a verdict."""
    subject = "review" if table == "reviews" else "episode review"
    lines = [
        f"Screening Room {subject} #{row['id']}: {verdict.upper()} by {row['reviewer']} at {row['created_utc']}.",
        f"Subject: {label}",
    ]
    if row["note"]:
        lines.append("Reviewer note:")
        lines += [f"> {line}" for line in row["note"].splitlines()]
    if row.get("time_s") is not None:
        lines.append(f"At {row['time_s']}s in the media.")
    if media:
        path, meta = media
        lines.append(f"File: {path}")
        lines.append(f"video_id: {row['video_id']} | version: {row['version']} | revision: {meta.get('revision')}")
        if meta.get("version") != row["version"]:
            lines.append("WARNING: the file changed after this review; the verdict does not cover what is on disk now.")
    return "\n".join(lines)


def _card_body(
    table: str,
    row: dict[str, Any],
    facts: str,
    board: str,
    project_id: str,
    episode_id: str,
    gate_id: str,
    source_id: str,
) -> str:
    latest = (
        f'screening_list_reviews(video_id="{row["video_id"]}")'
        if table == "reviews"
        else f'screening_list_reviews(scope="episodes", project_id="{project_id}", episode_id="{episode_id}")'
    )
    lines = [f"Episode: {episode_id} | Project: {project_id} | Board: {board}", "", facts, ""]
    if gate_id:
        lines.append(f"Gate card: {gate_id}")
    if source_id:
        lines.append(f"Published by card: {source_id}")
    next_step = (
        "Carry out the next step this episode's cards define for an approved cut."
        if row["decision"] == "approved"
        else "Address the note: make the change or hand it to the card that owns it, then publish a new revision for review."
    )
    lines += [
        "",
        "Do now:",
        f"1. Check this is still the latest verdict with {latest}. If it is superseded, say so and complete.",
        "2. Read the episode's cards. If the work is already done or another card owns it, say so and complete; do not repeat it.",
        f"3. {next_step}",
        "",
        LIMITS,
    ]
    return "\n".join(lines)
