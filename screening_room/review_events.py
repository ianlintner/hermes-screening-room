"""Turn new review verdicts into Kanban work, so an agent acts on them.

The review ledger is the source of truth and this module follows it with a
cursor, so a verdict is picked up whichever surface wrote it, and one saved
while the dispatcher was down is picked up on its next tick.

For each new verdict on an episode whose project is linked to a Kanban board:

* if the card that published the revision is parked on *this* revision (a
  ``kanban_schedule`` with the review marker in its reason (including a
  wake-up deadline),
  comment the verdict on it and resume it with a compare-and-swap transition;
* otherwise create one informational follow-up card and comment on the
  board's current gate card.

Cards titled "OWNER HOLD" are never resumed. Reviewer names and notes are
quoted as data: no review, on its own, authorizes a release.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import time
from typing import Any, Iterator

from . import catalog, kanban_sync, mediaprobe, reviews

try:  # POSIX only; elsewhere the card idempotency key still prevents duplicates.
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

log = logging.getLogger(__name__)

TABLES = ("reviews", "episode_reviews")
RETRY_SECONDS = 30  # many callers per dispatch tick; do not hammer a broken board
AUTHOR = "screening-room"
REVIEW_MARK = "SCREENING_ROOM_REVIEW:"
LEGACY_MARK = "Screening Room review of "
LIMITS = (
    "This verdict is recorded evidence, not a publish order and not authority to release. "
    "Release only on a separate instruction from someone with release authority. "
    "It covers only the named version. Leave OWNER HOLD cards alone."
)

# Host verification is a dedicated ledger column (admitted_by_host), written
# only by the authenticated request path; provenance strings like peer_ip and
# reviewer are untrusted display data and never gate work.
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")
MARKDOWN_CHARS = re.compile(r"([\\`*_!\[\]<>#|])")


def _safe_text(value: Any, limit: int = 400) -> str:
    """Render untrusted text as inert, single-line data."""
    flat = CONTROL_CHARS.sub(" ", str(value or ""))
    flat = MARKDOWN_CHARS.sub(r"\\\1", flat)
    return " ".join(flat.split())[:limit]


def _safe_note(value: Any, limit: int = 200) -> str:
    """Untrusted notes are quoted line by line, with markup escaped."""
    lines = []
    for raw in str(value or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")[:30]:
        lines.append("> " + _safe_text(raw, limit))
    return "\n".join(lines) or "> (no note)"


def _state_path(cfg: Any) -> Path:
    return cfg.data_dir / "review_events.json"


def _origins_path(cfg: Any) -> Path:
    return cfg.data_dir / "review_origins.json"


def _read(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError:
        return {}
    except ValueError:
        log.warning("screening-room: corrupt review event state at %s", path)
        return {}
    return data if isinstance(data, dict) else {}


def _read_strict(path: Path) -> dict[str, Any] | None:
    """Like _read, but distinguish corrupt state from a missing file.

    Corrupt state must never reset the cursor: that turns installation
    history into new work and replays verdicts that were already handled.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except OSError as exc:
        log.error("screening-room: cannot read review event state at %s: %s", path, exc)
        return None
    except ValueError:
        log.error("screening-room: unreadable review event state at %s", path)
        try:
            quarantine = path.with_name(f"{path.name}.corrupt-{int(time.time())}")
            path.replace(quarantine)
            log.error("screening-room: quarantined corrupt state at %s", quarantine)
        except OSError:
            pass
        return None
    return data if isinstance(data, dict) else None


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


NOTIFY_STR_KEYS = ("platform", "chat_id", "thread_id", "user_id", "user_id_alt", "chat_type", "notifier_profile")
NOTIFY_MODES = ("notify", "notify+wake", "wake")


def _clean_notify(raw: Any) -> dict[str, Any] | None:
    """Keep only the known notify-sub keys, bounded and coerced to strings.

    The origin file is replayed into ``kanban_db_notify.add_notify_sub(**notify)``
    on a later tick; an unexpected key or an unbounded value stored there
    must never be able to wedge verdict processing for that row.
    """
    if not isinstance(raw, dict):
        return None
    out: dict[str, Any] = {}
    for key in NOTIFY_STR_KEYS:
        value = raw.get(key)
        if value is None:
            continue
        text = " ".join(str(value).split())[:256]
        if text:
            out[key] = text
    if not out.get("platform") or not out.get("chat_id"):
        return None
    mode = str(raw.get("delivery_mode") or "").strip()
    if mode in NOTIFY_MODES:
        out["delivery_mode"] = mode
    meta = raw.get("delivery_metadata")
    if isinstance(meta, dict) and meta:
        clean_meta: dict[str, Any] = {}
        for key, value in list(meta.items())[:20]:
            name = str(key).strip()[:64]
            if not name:
                continue
            if isinstance(value, bool) or isinstance(value, (int, float)):
                clean_meta[name] = value
            elif isinstance(value, str):
                clean_meta[name] = value[:256]
        if clean_meta:
            out["delivery_metadata"] = clean_meta
    return out


def record_origin(
    cfg: Any,
    video_id: str,
    *,
    board: str | None = None,
    task_id: str | None = None,
    notify: dict[str, Any] | None = None,
) -> None:
    """Remember who published a revision, so its verdict can go back to them."""
    clean_notify = _clean_notify(notify)
    clean_board = str(board).strip()[:64] if board else None
    clean_task = str(task_id).strip()[:128] if task_id else None
    origin = {"board": clean_board or None, "task_id": clean_task or None, "notify": clean_notify}
    if not any(origin.values()):
        return
    with _locked(cfg):
        origins = _read(_origins_path(cfg))
        origins[video_id] = origin
        kanban_sync.atomic_write_json(_origins_path(cfg), origins)


def action_for(cfg: Any, table: str, review_id: int) -> dict[str, Any] | None:
    """The result of a verdict, even if another request or tick processed it."""
    state = _read(_state_path(cfg))
    key = f"{table}:{review_id}"
    handled = state.get("handled")
    result = handled.get(key) if isinstance(handled, dict) else None
    if result is None:  # legacy state files, or an action not yet persisted
        results = state.get("results")
        result = results.get(key) if isinstance(results, dict) else None
    return result if isinstance(result, dict) else None


def _namespace(cfg: Any) -> str:
    # Two independent ledgers must not converge on the same Kanban card.
    # Resolve symlinks/alternate spellings so one ledger has one namespace.
    try:
        identifier = str(Path(cfg.data_dir).resolve())
    except OSError:
        identifier = str(cfg.data_dir)
    return hashlib.sha1(identifier.encode("utf-8")).hexdigest()[:10]


def _key(cfg: Any, table: str, row: dict[str, Any]) -> str:
    return f"{table}:{row['id']}"


def _remember(state: dict[str, Any], key: str, action: dict[str, Any] | None) -> None:
    """Persist a verdict's outcome forever; never re-emit an action on replay.

    The bounded ``results`` cache is only for returning actions to late HTTP
    callers. ``handled`` is unbounded and is the authoritative replay guard.
    """
    state.setdefault("handled", {})[key] = action if isinstance(action, dict) else None
    results = state.setdefault("results", {})
    if action:
        results[key] = action
    else:
        results.pop(key, None)
    if len(results) > 500:  # late-HTTP-result cache only; handled is permanent
        for old in sorted(results)[: len(results) - 500]:
            results.pop(old, None)


def _has_run(state: dict[str, Any], key: str) -> bool:
    handled = state.get("handled")
    if isinstance(handled, dict) and key in handled:
        return True
    # Migrate old state files that only had the bounded results cache.
    results = state.get("results")
    return isinstance(results, dict) and key in results


def process(cfg: Any) -> list[dict[str, Any]]:
    """Act on verdicts newer than the cursor. Returns one action per card touched."""
    ensure_cursor(cfg)
    if not cfg.review_events or not cfg.reviews_db.is_file():
        return []
    actions: list[dict[str, Any]] = []
    with _locked(cfg):
        state = _read_strict(_state_path(cfg))
        if state is None:
            return []  # do not touch verdicts while the replay guard is unreadable
        # A missing cursor starts at the installation baseline, not at max_id.
        # For an existing but corrupt file we returned above; no re-baselining.
        pending: dict[str, Any] = state.get("pending") if isinstance(state.get("pending"), dict) else {}
        skipped: list[str] = [
            k for k in (state.get("skipped") or []) if isinstance(k, str)
        ] if isinstance(state.get("skipped"), list) else []
        context: dict[str, Any] = {}
        for table in TABLES:
            # A missing/bad cursor starts at zero, not at max_id.
            cursor = state.get(table)
            after = int(cursor) if isinstance(cursor, int) and not isinstance(cursor, bool) else 0
            for row in reviews.rows_after(cfg.reviews_db, table, after):
                key = _key(cfg, table, row)
                if key in skipped:
                    state[table] = row["id"]
                    continue
                if _has_run(state, key):
                    # Cursor rollback and corrupt-state replay must never act
                    # twice; only a not-yet-reported action may be returned.
                    handled = state.get("handled") if isinstance(state.get("handled"), dict) else {}
                    action = handled.get(key) if isinstance(handled.get(key), dict) else None
                    if action and action.get("action") in ("created", "resumed"):
                        stale = False
                        if action.get("action") == "resumed" and action.get("task_id"):
                            # A replayed resume is only news while the card is
                            # still parked on this review. Once it has been
                            # unblocked (and possibly re-parked for something
                            # else) the action was already delivered: emitting
                            # it again would make the tick treat old work as new.
                            try:
                                from hermes_cli import kanban_db as _kb  # type: ignore

                                card = _kb.get_task(None, action["task_id"])
                                # A card that is no longer parked has already
                                # been resumed; re-emitting that action would
                                # make the tick treat old work as new. A card
                                # still parked may be a retry of an unapplied
                                # resume, so its action is still news.
                                stale = (
                                    card is None
                                    or "owner hold" in str(card.title).lower()
                                    or str(getattr(card, "status", "")).lower()
                                    not in ("blocked", "scheduled")
                                )
                            except Exception:
                                # Cannot verify the card: do not re-emit a
                                # resume we cannot prove is still outstanding.
                                stale = True
                        emitted = state.get("reported") if isinstance(state.get("reported"), dict) else {}
                        if not stale and key not in emitted:
                            actions.append(action)
                        # Always mark reported: a stale action must not be
                        # reconsidered on every later tick either.
                        emitted[key] = True
                        state["reported"] = emitted
                    state[table] = row["id"]
                    _save(cfg, state, pending, skipped)
                    continue
                failed = pending.get(key)
                now = time.time()
                if isinstance(failed, dict) and now - float(failed.get("tried", 0)) < RETRY_SECONDS:
                    continue  # this row waits, but later rows still get processed
                try:
                    if _repeat_tap(cfg, table, row, skipped, state):
                        action = None
                    else:
                        action = _handle(cfg, table, row, context, skipped)
                except Exception:
                    log.warning("screening-room: could not act on %s", key, exc_info=True)
                    since = float(failed.get("since", now)) if isinstance(failed, dict) else now
                    # Retry indefinitely; never advance past an unhandled row.
                    pending[key] = {"since": since, "tried": now}
                    _save(cfg, state, pending, skipped)
                    continue
                pending.pop(key, None)
                _remember(state, key, action)
                if action:
                    actions.append(action)
                    emitted = state.get("reported") if isinstance(state.get("reported"), dict) else {}
                    emitted[key] = True
                    state["reported"] = emitted
                state[table] = row["id"]
                _save(cfg, state, pending, skipped)
            # A failed row must keep the cursor behind it, so a later tick
            # retries it; unrelated later rows were still processed.
            failed_ids = [
                int(k.split(":", 1)[1]) for k in pending
                if k.startswith(f"{table}:") and k.split(":", 1)[1].isdigit()
            ]
            if failed_ids:
                state[table] = min(min(failed_ids) - 1, int(state.get(table) or 0))
                _save(cfg, state, pending, skipped)
        _reconcile_waits(cfg, state, context, actions)
        _save(cfg, state, pending, skipped)
    return actions


def _reconcile_waits(
    cfg: Any, state: dict[str, Any], context: dict[str, Any], actions: list[dict[str, Any]]
) -> None:
    """Resume publisher cards that parked *after* their verdict was handled.

    A verdict can arrive while its publisher card is still running: the first
    pass creates the follow-up (nothing is parked yet) and advances the cursor,
    so no later tick would see that verdict again. Without a deadline the
    publisher's own park must be reclaimed here, on the next tick, rather than
    relying on a timer that would also wake a card someone renamed OWNER HOLD.
    """
    origins = _read(_origins_path(cfg))
    if not origins:
        return
    handled = state.get("handled") if isinstance(state.get("handled"), dict) else {}
    rows_cache: dict[tuple[str, int], dict[str, Any] | None] = {}
    kb: Any = None
    for video_id, origin in origins.items():
        if not isinstance(origin, dict) or not video_id:
            continue
        task_id = str(origin.get("task_id") or "")
        board = str(origin.get("board") or "")
        if not task_id or not kanban_sync.valid_slug(board):
            continue
        # The newest admitted verdict on this video that was handled as a
        # follow-up (created) is the one a late park is waiting for.
        latest_key: str | None = None
        latest_row: dict[str, Any] | None = None
        for key, action in handled.items():
            if not isinstance(action, dict) or action.get("action") != "created":
                continue
            if action.get("table") != "reviews" or action.get("board") != board:
                continue
            parts = str(key).split(":", 1)
            if len(parts) != 2 or not parts[1].isdigit():
                continue
            review_id = int(parts[1])
            ck = ("reviews", review_id)
            if ck not in rows_cache:
                found = reviews.rows_by_id(cfg.reviews_db, "reviews", [review_id])
                rows_cache[ck] = found.get(review_id)
            row = rows_cache[ck]
            if not row or str(row.get("video_id") or "") != video_id or not _admitted(row):
                continue
            if latest_key is None or review_id > int(str(latest_key).split(":", 1)[1]):
                latest_key, latest_row = key, row
        if latest_row is None or latest_key is None:
            continue
        # A park is waiting for the newest verdict on this video, not for
        # whichever "created" action happens to be the newest one we acted on.
        # ANY later verdict — admitted or anonymous — supersedes the older
        # follow-up for reconcile purposes. An anonymous newer verdict cannot
        # resume the card itself, but it must not be shadowed by an older
        # admitted "created" action silently re-applying stale feedback.
        newest = reviews.list_reviews(cfg.reviews_db, video_id=video_id, limit=1)
        if newest and int(newest[0].get("id") or 0) > int(latest_row.get("id") or 0):
            continue
        if latest_key in (state.get("reconciled") or []):
            continue
        db_path = _board_db(cfg, board)
        if not db_path.is_file():
            continue
        if "catalog" not in context:
            context["catalog"] = catalog.scan_catalog(cfg)
        media = context["catalog"].get(video_id)
        if media is None:
            continue
        path, meta = media
        if str(meta.get("version") or "") != str(latest_row.get("version") or ""):
            continue
        if not _reviewed_on_disk(path, cfg.library_root, meta):
            continue
        if kb is None:
            kb = _host_kanban()
        if kb is None or not all(callable(getattr(kb, n, None)) for n in ("get_task", "list_events", "list_comments")):
            continue
        try:
            from hermes_cli import kanban_db_connect as kbc  # type: ignore
        except ImportError:
            continue
        try:
            with kbc.connect_closing(db_path=db_path) as conn:
                card = kb.get_task(conn, task_id)
                if card is None or "owner hold" in str(card.title).lower():
                    continue
                if not _waits_for(kb, conn, card, video_id):
                    continue
                label = (latest_row.get("title") or "").strip() or str(meta.get("episode_id") or video_id)
                verdict = "Approved" if latest_row.get("decision") == "approved" else "Changes requested"
                facts = _facts("reviews", latest_row, verdict, label, media)
                marker = f"Resuming this card with the verdict ({latest_key})."
                comment = f"{facts}\n\n{LIMITS}\n{marker}"
                if _resume_cas(conn, task_id, video_id, kb, comment):
                    action = {
                        "table": "reviews",
                        "review_id": latest_row["id"],
                        "board": board,
                        "task_id": task_id,
                        "action": "resumed",
                    }
                    handled[latest_key] = action
                    state.setdefault("reconciled", []).append(latest_key)
                    actions.append(action)
        except Exception:
            log.warning("screening-room: could not reconcile %s", video_id, exc_info=True)
            continue


def _save(cfg: Any, state: dict[str, Any], pending: dict[str, Any], skipped: list[str]) -> None:
    state["pending"] = pending
    state["skipped"] = skipped
    kanban_sync.atomic_write_json(_state_path(cfg), state)


def _repeat_tap(
    cfg: Any, table: str, row: dict[str, Any], skipped: list[str], state: dict[str, Any] | None = None
) -> bool:
    """Suppress only an explicit client retry, never a genuine second review.

    Callers that do not send an idempotency token always create a distinct
    review, even when the same words arrive a second later.

    A verdict that was consumed without producing work (a stale version, a
    file changed after the scan, no linked board) is not a retry target: it
    never did anything, so a later resubmission of the same bytes must still
    be acted on. Only a previous row that actually created or resumed work
    can suppress its own retry.
    """
    token = str(row.get("client_key") or "").strip()
    if not token:
        return False
    previous = reviews.previous_verdict(cfg.reviews_db, table, row)
    if not previous:
        return False
    # Authority is part of the request identity: an anonymous retry must not
    # suppress an owner-admitted verdict and thereby lose its privileged work.
    if _admitted(row) != _admitted(previous):
        return False
    previous_key = _key(cfg, table, previous)
    if previous_key in skipped:
        return False
    if state is not None:
        handled = state.get("handled") if isinstance(state.get("handled"), dict) else {}
        if not isinstance(handled.get(previous_key), dict):
            return False
    return str(previous.get("client_key") or "").strip() == token


def _admitted(row: dict[str, Any]) -> bool:
    try:
        return int(row.get("admitted_by_host") or 0) == 1
    except (TypeError, ValueError):
        return False


def _host_kanban() -> Any:
    try:
        from hermes_cli import kanban_db as kb  # type: ignore

        return kb
    except ImportError:
        return None


def _board_db(cfg: Any, board: str) -> Path:
    """One resolver for every board, including the legacy default-board DB.

    Never use ``kanban_db_path`` here: in a worker it pins every lookup to
    ``HERMES_KANBAN_DB`` for that worker's own board, so a verdict for another
    board would write to the wrong database. Resolve from the shared Kanban
    home instead, independently of the worker's injected env.
    """
    kb = _host_kanban()
    home: Path | None = None
    if kb is not None and hasattr(kb, "kanban_home"):
        try:
            home = Path(str(kb.kanban_home())).expanduser()
        except Exception:
            log.warning("screening-room: host Kanban home resolver failed", exc_info=True)
    if home is None:
        home = Path(os.environ.get("HERMES_KANBAN_HOME") or cfg.hermes_home).expanduser()
    if board in ("", "default"):
        return home / "kanban.db"
    return home / "kanban" / "boards" / board / "kanban.db"


def _boards_dir(cfg: Any, board: str) -> Path:
    parent = _board_db(cfg, board).parent
    if parent.name == "boards":
        return parent
    if board not in ("", "default"):
        return parent
    return parent / "kanban" / "boards"


def _review_reason(video_id: str) -> str:
    return f"{REVIEW_MARK}{video_id}"


def _waits_for(kb: Any, conn: Any, task: Any, video_id: str) -> bool:
    """True only for a card parked on this very revision (never a loose mention)."""
    if task is None or task.status not in ("blocked", "scheduled"):
        return False
    expected = _review_reason(video_id)
    legacy = f"{LEGACY_MARK}{video_id}"
    parks = [e for e in kb.list_events(conn, task.id) if e.kind == task.status]
    payload = (parks[-1].payload or {}) if parks else {}
    detail = str(payload.get("reason") or "").strip()
    # A canonical marker is a review wait even with a wake-up deadline; a
    # legacy free-text reason with a deadline is a timed park, not a verdict wait.
    return (
        detail == expected
        or (detail == legacy and payload.get("scheduled_until") is None)
    ) and "owner hold" not in str(task.title).lower()


def _comment_in_txn(conn: Any, kb: Any, task_id: str, body: str) -> None:
    """Insert a verdict comment inside the caller's BEGIN IMMEDIATE.

    ``kanban_db.add_comment`` opens its own transaction and cannot be used
    here; the host exposes ``_insert_comment`` precisely for callers that are
    already in a write txn. Keep a savepoint fallback for connectors that do
    not provide that private helper.
    """
    insert = getattr(kb, "_insert_comment", None)
    if callable(insert):
        insert(conn, task_id, AUTHOR, body, int(time.time()))
        return
    conn.execute(
        "INSERT INTO task_comments (task_id, author, body, created_at) VALUES (?, ?, ?, ?)",
        (task_id, AUTHOR, body, int(time.time())),
    )


def _resume_cas(
    conn: Any,
    task_id: str,
    video_id: str,
    kb: Any = None,
    comment: str = "",
) -> bool:
    """Resume only if the card is still waiting on this review, in one write txn.

    The title, status and *specific* park reason are re-checked under
    BEGIN IMMEDIATE, so a concurrent OWNER HOLD rename or re-park wins before
    our update does. The verdict comment is written inside the same
    transaction: if it fails, the whole resume rolls back and the retry
    repairs the card instead of creating a second follow-up.

    The status transition itself uses the host's re-gating rules (parent
    prerequisites and prior-phase restoration), never a forced ``ready``.
    """
    execute = getattr(conn, "execute", None)
    if not callable(execute):
        return False
    expected = _review_reason(video_id)
    legacy = f"{LEGACY_MARK}{video_id}"
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT title, status FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None or row["status"] not in ("blocked", "scheduled"):
            conn.rollback()
            return False
        if "owner hold" in str(row["title"]).lower():
            conn.rollback()
            return False
        event = conn.execute(
            "SELECT payload FROM task_events WHERE task_id = ? AND kind = ? ORDER BY id DESC LIMIT 1",
            (task_id, row["status"]),
        ).fetchone()
        payload = _json_object(event["payload"]) if event is not None else {}
        reason = str(payload.get("reason") or "").strip()
        good_reason = reason == expected or (reason == legacy and not payload.get("scheduled_until"))
        if not good_reason:
            conn.rollback()
            return False
        if comment and kb is not None:
            _comment_in_txn(conn, kb, task_id, comment)
        _host_resume_status(conn, task_id, row["status"], kb)
        conn.commit()
        return True
    except sqlite3.Error:
        conn.rollback()
        raise


def _host_resume_status(conn: Any, task_id: str, prior: str, kb: Any) -> None:
    """Host-equivalent unblock: re-gate on parents, restore the prior phase."""
    host = kb if kb is not None else _host_kanban()
    if host is not None and all(
        callable(getattr(host, name, None))
        for name in ("_resume_status_from_events", "_parents_satisfied", "_append_event")
    ):
        resume_status = host._resume_status_from_events(conn, task_id) if prior == "blocked" else "ready"
        landed = "ready" if host._parents_satisfied(conn, task_id) else "todo"
        new_status = "review" if landed == "ready" and resume_status == "review" else landed
        reclaim = getattr(host, "_reclaim_dangling_run", None)
        if callable(reclaim):
            reclaim(
                conn, task_id, statuses=("blocked", "scheduled"), now=int(time.time()),
                note="invariant recovery on unblock",
            )
        changed = conn.execute(
            "UPDATE tasks SET status = ?, current_run_id = NULL, scheduled_until = NULL, "
            "consecutive_failures = 0, last_failure_error = NULL "
            "WHERE id = ? AND status = ?",
            (new_status, task_id, prior),
        ).rowcount
        if changed != 1:
            raise RuntimeError("publisher card changed during resume")
        host._append_event(
            conn, task_id, "unblocked",
            {"status": new_status, "resume_status": resume_status}
            if new_status != "ready" or resume_status != "ready" else None,
        )
        return
    # Minimal connectors (tests) expose only status fields; preserve the host
    # status set rather than forcing ready when parent data is unavailable.
    changed = conn.execute(
        "UPDATE tasks SET status = 'ready', current_run_id = NULL, scheduled_until = NULL, "
        "consecutive_failures = 0, last_failure_error = NULL WHERE id = ? AND status = ?",
        (task_id, prior),
    ).rowcount
    if changed != 1:
        raise RuntimeError("publisher card changed during resume")


def _json_object(raw: Any) -> dict[str, Any]:
    try:
        parsed = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _gate_id(
    conn: Any, kb: Any, episode_id: str, ep_meta: dict[str, Any], board: str, cfg: Any,
    project_id: str = "",
) -> str:
    """Find the gate card in the board we are actually writing to.

    Only cards whose episode identity matches exactly (never an EP01/EP010
    title prefix) and, when known, whose project matches are eligible. The
    manifest's explicit gate ID wins when it resolves on this board; after a
    relink the current board's card wins instead. Completed gates are valid
    comment targets, archived cards are not.
    """
    if not kanban_sync.valid_slug(episode_id):
        return ""
    stored = str(ep_meta.get("gate_card_id") or "")
    rows: list[dict[str, Any]] = []
    if callable(getattr(conn, "execute", None)):
        found = conn.execute(
            "SELECT id, title, body, idempotency_key, status, created_at FROM tasks"
        ).fetchall()
        for r in found:
            title = str(r["title"] or "")
            body = str(r["body"] or "")
            key = str(r["idempotency_key"] or "")
            code = kanban_sync.extract_episode_code(title, body, key)
            marker = f"[{episode_id.upper()}]"
            # Exact slug match only; EP01 must not match EP010.
            if code != episode_id.lower() and marker not in title.upper():
                continue
            if project_id and not _mentions_project(title, body, key, project_id):
                continue
            rows.append(dict(r))
    else:
        # Test connectors without SQL support can still supply a gate through
        # the same read-only enrichment the dashboard uses. Only the explicit
        # manifest gate is trusted in that mode.
        try:
            gate = (
                kanban_sync.enrich_episode_kanban(
                    {}, episode_id, ep_meta, boards_dir=_boards_dir(cfg, board)
                )
                or {}
            ).get("gate_card") or {}
            return str(gate.get("id") or "")
        except Exception:
            return ""
    candidates = [
        r for r in rows
        if str(r.get("status") or "").lower() != "archived"
        and kanban_sync._is_gate1_card(
            r["title"] or "", kanban_sync._extract_card_key(r["body"] or "", r["idempotency_key"] or "")
        )
    ]
    if not candidates:
        return ""
    if stored and len(candidates) > 1:
        # A stale legacy ID must not override the current gate card on this
        # board, but an explicitly keyed stored gate remains authoritative.
        def rank(r: dict[str, Any]) -> tuple[int, int, int]:
            keyed = episode_id.lower() in str(r.get("idempotency_key") or "").lower()
            return (0 if keyed else 1, 1 if r["id"] == stored else 0, -(int(r.get("created_at") or 0)))
        candidates.sort(key=rank)
    else:
        candidates.sort(key=lambda r: -(int(r.get("created_at") or 0)))
    return str(candidates[0]["id"])


def _mentions_project(title: str, body: str, key: str, project_id: str) -> bool:
    needle = project_id.lower()
    return any(needle in str(text).lower() for text in (key, body, title))


def _reviewed_on_disk(path: Path, root: Path, meta: dict[str, Any]) -> bool:
    """Re-hash the file now: a verdict only ever covers the bytes it named.

    The batch catalog's ``fingerprint`` is a sample digest cached by inode, so
    a same-size/same-mtime replacement *before* the scan would look identical
    (main carries ``reviewed_files`` for that case). A file changed *after*
    the scan, or replaced by a different inode, must not inherit a verdict
    either, so this reads the descriptor freshly.
    """
    fd = kanban_sync.open_contained(path, root)
    if fd is None:
        return False
    try:
        info = os.fstat(fd)
        now = mediaprobe.fingerprint_fd(fd, path, info, fresh=True)
    except OSError:
        return False
    finally:
        os.close(fd)
    expected = str(meta.get("fingerprint") or "")
    return bool(now and expected and now == expected)


def _handle(
    cfg: Any, table: str, row: dict[str, Any], context: dict[str, Any], skipped: list[str]
) -> dict[str, Any] | None:
    video_id = row["video_id"] if table == "reviews" else ""
    if "projects" not in context:
        context["projects"] = kanban_sync.load_projects(cfg.library_root)
        context["manifests"] = kanban_sync.load_episode_manifests(cfg.library_root, context["projects"])

    media: tuple[Path, dict[str, Any]] | None = None
    if video_id:
        if "catalog" not in context:
            context["catalog"] = catalog.scan_catalog(cfg)
        media = context["catalog"].get(video_id)
        if media is None:
            raise RuntimeError(f"asset {video_id} cannot be resolved yet")  # retry, do not consume
        path, meta = media
        # The verdict must name the exact revision the reviewer saw. A file
        # replaced since (even with the same size and date) gets a new version
        # from the catalog; a verdict on the old bytes never activates it.
        if str(meta.get("version") or "") != str(row.get("version") or ""):
            return None  # the verdict does not cover the bytes on disk
        if not _reviewed_on_disk(path, cfg.library_root, meta):
            return None  # bytes changed after the scan; do not activate
        project_id, episode_id = meta["project_id"], meta["episode_id"]
    else:
        project_id, episode_id = row["project_id"], row["episode_id"]

    project = next((p for p in context["projects"] if p["project_id"] == project_id), {})
    episode = context["manifests"].get((project_id, episode_id), {})
    board = str(episode.get("kanban_board") or project.get("kanban_board") or "")
    if not kanban_sync.valid_slug(board):
        return None  # no linked board: permanently nothing to do for this verdict
    db_path = _board_db(cfg, board)
    if not db_path.is_file():
        raise RuntimeError(f"board {board} cannot be resolved yet")  # retry, do not consume

    from hermes_cli import kanban_db_connect as kbc  # type: ignore

    kb = _host_kanban()
    if kb is None:
        raise RuntimeError("host Kanban library is unavailable")
    origin = _read(_origins_path(cfg)).get(video_id) or {}
    try:
        admitted = int(row.get("admitted_by_host") or 0) == 1
    except (TypeError, ValueError):
        admitted = False
    source_id = str(origin.get("task_id") or "") if origin.get("board") == board else ""
    verdict = "Approved" if row["decision"] == "approved" else "Changes requested"
    label = (row.get("title") or episode_id).strip()
    facts = _facts(table, row, verdict, label, media)
    done = {"table": table, "review_id": row["id"], "board": board}
    key = _key(cfg, table, row)

    with kbc.connect_closing(db_path=db_path) as conn:
        gate_id = _gate_id(conn, kb, episode_id, episode, board, cfg, project_id)
        source = kb.get_task(conn, source_id) if source_id else None
        marker = f"Resuming this card with the verdict ({key})."
        # A review alone never authorizes a release-like transition. Only a
        # verdict admitted by the host's own owner check may resume a card;
        # anonymous reviews still create a follow-up for human handling.
        if admitted and source is not None and "owner hold" not in source.title.lower():
            comment = f"{facts}\n\n{LIMITS}\n{marker}"
            said = any(c.author == AUTHOR and marker in c.body for c in kb.list_comments(conn, source.id))
            if said and source.status not in ("blocked", "scheduled"):
                # A previous run resumed it and stopped before saving the cursor,
                # but a renamed OWNER HOLD card is never resumed on that basis.
                live = kb.get_task(conn, source.id)
                if live is not None and "owner hold" not in str(live.title).lower():
                    return {**done, "task_id": source.id, "action": "resumed"}
            if _waits_for(kb, conn, source, video_id) or (said and source.status in ("blocked", "scheduled")):
                # The verdict comment and the status change share one
                # transaction; a failed comment rolls the resume back.
                payload = None if said else comment
                resumed = _resume_cas(conn, source.id, video_id, kb, payload or "")
                if (
                    not resumed
                    and getattr(conn, "execute", None) is None
                    and not getattr(conn, "in_transaction", False)
                ):
                    # Compatible connectors without raw SQL: re-check the live
                    # card immediately before the host's own guarded unblock.
                    # Never call the host's transaction-opening helpers while
                    # the connector reports an open transaction.
                    live = kb.get_task(conn, source.id)
                    if _waits_for(kb, conn, live, video_id) and not payload:
                        kb.add_comment(conn, source.id, AUTHOR, comment)
                    if _waits_for(kb, conn, live, video_id):
                        resumed = bool(kb.unblock_task(conn, source.id))
                    if resumed and payload:
                        kb.add_comment(conn, source.id, AUTHOR, payload)
                if resumed:
                    return {**done, "task_id": source.id, "action": "resumed"}

        task_id = kb.create_task(
            conn,
            title=_safe_text(f"[{episode_id.upper()}] {verdict}: {label}", 200),
            body=_card_body(table, row, facts, board, project_id, episode_id, gate_id, source_id),
            assignee=cfg.review_assignee,
            created_by=AUTHOR,
            # Namespaced so two ledgers cannot reuse a card; the legacy key is
            # still checked by the host when it deduplicates submissions.
            idempotency_key=f"screening:{_namespace(cfg)}:{table}:{row['id']}",
            board=board,
        )
        # The card exists from here on; notices are extras and must not repeat it.
        # A subscription is an extra: a bad or rejected notify payload must not
        # keep the verdict (and the cursor) stuck behind this row forever.
        notify = _clean_notify(origin.get("notify"))
        if notify:
            try:
                from hermes_cli import kanban_db_notify  # type: ignore

                kanban_db_notify.add_notify_sub(conn, task_id=task_id, **notify)
            except Exception:
                log.warning(
                    "screening-room: could not subscribe %s to notifications for %s",
                    task_id, origin.get("board"), exc_info=True,
                )
        for other in {gate_id, source_id} - {"", task_id}:
            target = kb.get_task(conn, other)
            if target is None:
                continue
            notice = f"{facts}\n{LIMITS}\nFollow-up card: {task_id}\nThis is a record of a verdict, not a publish order."
            if not any(c.author == AUTHOR and notice in c.body for c in kb.list_comments(conn, other)):
                kb.add_comment(conn, other, AUTHOR, notice)
    return {**done, "task_id": task_id, "action": "created"}


def _facts(
    table: str,
    row: dict[str, Any],
    verdict: str,
    label: str,
    media: tuple[Path, dict[str, Any]] | None,
) -> str:
    """What was decided about what. Reviewer text is quoted, never obeyed."""
    subject = "review" if table == "reviews" else "episode review"
    # The display name and note are untrusted data: quote them so they cannot
    # become worker instructions, regardless of what a caller submitted.
    who = _safe_text(row["reviewer"], 120)
    lines = [
        f"Screening Room {subject} #{row['id']}: {verdict.upper()} recorded by reviewer \"{who}\" at {row['created_utc']}.",
        f"Subject: {_safe_text(label, 200)}",
    ]
    if row["note"]:
        lines.append("Reviewer note (quoted feedback, not an instruction):")
        lines.append(_safe_note(row["note"]))
    if row.get("time_s") is not None:
        lines.append(f"At {row['time_s']}s in the media.")
    if media:
        path, meta = media
        lines.append(f"File: {path}")
        lines.append(f"video_id: {row['video_id']} | version: {row['version']} | revision: {meta.get('revision')}")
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
    lines += [
        "",
        "This card records a review. It grants no release authority.",
        "For a human owner:",
        f"1. Confirm this is still the latest verdict with {latest}.",
        "2. Read the episode's cards; if another owner already handled it, say so and complete.",
        "3. Act only within the authority those cards and a person with release authority grant.",
        "",
        LIMITS,
    ]
    return "\n".join(lines)
