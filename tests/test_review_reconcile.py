"""Regression: a verdict handled just before its publisher parked still resumes it.

The publisher card may be running when the review tick first sees the verdict
(it creates the follow-up and advances the cursor). The card then parks on
``SCREENING_ROOM_REVIEW:<video_id>``. With no deadline involved, the next tick
must reconcile that park against the handled verdict — unless the card was
renamed OWNER HOLD, in which case it is left alone.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3
import sys
import types
import unittest
from unittest import mock

import test_review_events as _rev_events


SCHEMA = """
CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, body TEXT, status TEXT, assignee TEXT,
  idempotency_key TEXT, created_by TEXT, current_run_id INTEGER, scheduled_until TEXT,
  consecutive_failures INTEGER, last_failure_error TEXT, created_at INTEGER);
CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, run_id INTEGER,
  kind TEXT, payload TEXT, created_at INTEGER);
CREATE TABLE task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, author TEXT,
  body TEXT, created_at INTEGER);
CREATE TABLE task_links (parent_id TEXT, child_id TEXT);
"""


class SqlKanban(types.ModuleType):
    """A real-sqlite host stand-in, exposing the host's resume helpers."""

    def __init__(self, db_path: Path) -> None:
        super().__init__("hermes_cli.kanban_db")
        self.db_path = db_path
        self.home = db_path.parent
        with sqlite3.connect(db_path) as conn:
            conn.executescript(SCHEMA)

    @contextmanager
    def connect_closing(self, db_path=None):
        conn = sqlite3.connect(db_path or self.db_path)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
        finally:
            conn.close()

    def get_task(self, conn, task_id):
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            return None
        return types.SimpleNamespace(
            id=row["id"], title=row["title"], status=row["status"], assignee=row["assignee"],
            body=row["body"], idempotency_key=row["idempotency_key"],
        )

    def list_events(self, conn, task_id):
        rows = conn.execute(
            "SELECT kind, payload FROM task_events WHERE task_id = ? ORDER BY id", (task_id,)
        ).fetchall()
        out = []
        for r in rows:
            try:
                payload = json.loads(r["payload"]) if r["payload"] else {}
            except ValueError:
                payload = {}
            out.append(types.SimpleNamespace(kind=r["kind"], payload=payload))
        return out

    def list_comments(self, conn, task_id):
        rows = conn.execute(
            "SELECT author, body FROM task_comments WHERE task_id = ? ORDER BY id", (task_id,)
        ).fetchall()
        return [types.SimpleNamespace(author=r["author"], body=r["body"]) for r in rows]

    def add_comment(self, conn, task_id, author, body):
        self._insert_comment(conn, task_id, author, body, 1)
        return 1

    def _insert_comment(self, conn, task_id, author, body, created_at):
        conn.execute(
            "INSERT INTO task_comments (task_id, author, body, created_at) VALUES (?, ?, ?, ?)",
            (task_id, author, body, created_at),
        )

    def _append_event(self, conn, task_id, kind, payload=None, *, run_id=None):
        conn.execute(
            "INSERT INTO task_events (task_id, run_id, kind, payload, created_at) VALUES (?, ?, ?, ?, 1)",
            (task_id, run_id, kind, json.dumps(payload) if payload is not None else None),
        )

    def _resume_status_from_events(self, conn, task_id):
        return "ready"

    def _parents_satisfied(self, conn, task_id):
        row = conn.execute(
            "SELECT 1 FROM task_links l JOIN tasks p ON p.id = l.parent_id "
            "WHERE l.child_id = ? AND p.status NOT IN ('done', 'archived') LIMIT 1",
            (task_id,),
        ).fetchone()
        return row is None

    def _reclaim_dangling_run(self, conn, task_id, *, statuses, now, note):
        return None

    def create_task(self, conn, **kwargs):
        key = kwargs.get("idempotency_key")
        if key:
            hit = conn.execute("SELECT id FROM tasks WHERE idempotency_key = ?", (key,)).fetchone()
            if hit is not None:
                return hit["id"]
        cols = ("id", "title", "body", "status", "assignee", "idempotency_key", "created_by", "created_at")
        n = conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
        task_id = f"t_{n}"
        conn.execute(
            f"INSERT INTO tasks ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
            (task_id, kwargs.get("title"), kwargs.get("body"), "ready", kwargs.get("assignee"),
             key, kwargs.get("created_by"), 1),
        )
        return task_id

    def kanban_home(self):
        return Path(self.db_path).parents[3] if self.db_path.parent.name == "board" else Path(self.db_path).parent


class _ReconcileBase(unittest.TestCase):
    """Copy only the ReviewEventTests fixture (no inherited test methods)."""

    setUp = _rev_events.ReviewEventTests.setUp
    review = _rev_events.ReviewEventTests.review
    publisher = _rev_events.ReviewEventTests.publisher


class ReconcileTests(_ReconcileBase):
    def setUp(self) -> None:
        super().setUp()  # ReviewEventTests fixture (review_events + fake kanban)
        self.sql_kb = SqlKanban(self.cfg.hermes_home / "kanban" / "boards" / "board" / "kanban.db")
        package = types.ModuleType("hermes_cli")
        package.kanban_db = package.kanban_db_connect = self.sql_kb
        self.patch_again = mock.patch.dict(sys.modules, {
            "hermes_cli": package,
            "hermes_cli.kanban_db": self.sql_kb,
            "hermes_cli.kanban_db_connect": self.sql_kb,
            "hermes_cli.kanban_db_notify": sys.modules["hermes_cli.kanban_db_notify"],
        })
        self.patch_again.start()
        self.addCleanup(self.patch_again.stop)

    def sql(self, query: str, params=()):
        with self.sql_kb.connect_closing() as conn:
            cur = conn.execute(query, params)
            conn.commit()
            return cur.fetchall()

    def park(self, task_id: str, title: str = "Cut", reason: str | None = None, status: str = "scheduled"):
        with self.sql_kb.connect_closing() as conn:
            conn.execute("UPDATE tasks SET title = ?, status = ? WHERE id = ?", (title, status, task_id))
            conn.commit()
            self.sql_kb._append_event(
                conn, task_id, status,
                {"reason": reason or self.events._review_reason(self.video_id)},
            )
            conn.commit()

    def make_card(self, task_id: str, title: str = "Cut", status: str = "running", body: str = ""):
        with self.sql_kb.connect_closing() as conn:
            conn.execute(
                "INSERT INTO tasks (id, title, status, body, assignee) VALUES (?, ?, ?, ?, 'media-builder')",
                (task_id, title, status, body),
            )
            conn.commit()

    def test_followup_card_and_notices_are_committed_before_the_cursor_advances(self) -> None:
        """Board writes must survive connect_closing for both card paths.

        SqlKanban's create_task and add_comment leave their INSERTs open under
        sqlite's default isolation. The fake connector's add_comment only
        appends to a list, so only this SQL-backed connector exposes the bug
        where process() advances the cursor while the writes roll back.
        """
        self.make_card("t_gate", "Gate 1 [ep1]", status="done", body="project: show")
        self.review("feedback", "first note", time_s=1)
        (first,) = self.events.process(self.cfg)
        self.assertEqual(first["action"], "created")
        # The new card itself, and the "Follow-up card" notice on the gate,
        # must both be durable before the cursor includes this verdict.
        self.assertEqual(
            len(self.sql("SELECT id FROM tasks WHERE id = ?", (first["task_id"],))), 1
        )
        gate_notices = self.sql(
            "SELECT body FROM task_comments WHERE task_id = ?", ("t_gate",)
        )
        self.assertTrue(
            any(f"Follow-up card: {first['task_id']}" in row[0] for row in gate_notices),
            gate_notices,
        )

        self.review("feedback", "second note", time_s=2)
        (second,) = self.events.process(self.cfg)
        self.assertEqual(second["action"], "commented")
        self.assertEqual(second["task_id"], first["task_id"])
        comments = self.sql("SELECT body FROM task_comments WHERE task_id = ?", (first["task_id"],))
        self.assertTrue(any("second note" in row[0] for row in comments), comments)
        self.assertEqual(self.events.process(self.cfg), [])

    def test_a_shared_note_action_can_resume_a_late_park(self) -> None:
        # Notes are feedback verdicts. When a publisher parks after the latest
        # note was appended to an existing follow-up card, reconcile must use
        # that note (not an older verdict) to resume the card.
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review("feedback", "first note", time_s=1)
        (first,) = self.events.process(self.cfg)
        self.assertEqual(first["action"], "created")
        self.review("feedback", "second note", time_s=2)
        (second,) = self.events.process(self.cfg)
        self.assertEqual(second["action"], "commented")
        self.park("t_pub", status="scheduled")
        (resumed,) = self.events.process(self.cfg)
        self.assertEqual((resumed["action"], resumed["task_id"]), ("resumed", "t_pub"))
        bodies = [c["body"] for c in self.sql("SELECT body FROM task_comments WHERE task_id='t_pub'")]
        resumes = [b for b in bodies if "Resuming this card with the verdict" in b]
        self.assertTrue(resumes, bodies)
        self.assertTrue(any("second note" in b for b in resumes), resumes)
        self.assertEqual(self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "ready")

    def test_a_verdict_handled_before_the_park_resumes_on_the_next_tick(self) -> None:
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review()  # the verdict arrives while the publisher is still running
        (first,) = self.events.process(self.cfg)
        self.assertEqual(first["action"], "created")  # nothing parked yet
        self.assertEqual(self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "running")
        self.park("t_pub", status="scheduled")  # the publisher now parks on the verdict
        (second,) = self.events.process(self.cfg)
        self.assertEqual((second["action"], second["task_id"]), ("resumed", "t_pub"))
        self.assertEqual(self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "ready")
        bodies = [c["body"] for c in self.sql("SELECT body FROM task_comments WHERE task_id='t_pub'")]
        self.assertTrue(any("not a publish order" in body for body in bodies), bodies)
        self.assertTrue(any("Resuming this card with the verdict" in body for body in bodies), bodies)
        # Reconciles once only.
        self.assertEqual(self.events.process(self.cfg), [])

    def test_reconcile_leaves_an_owner_hold_card_alone(self) -> None:
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review()
        self.events.process(self.cfg)
        self.park("t_pub", title="OWNER HOLD: do not resume", status="scheduled")
        self.assertEqual(self.events.process(self.cfg), [])
        self.assertEqual(
            self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "scheduled"
        )

    def test_reconcile_ignores_anonymous_verdicts(self) -> None:
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review(host_admitted=False)
        self.events.process(self.cfg)
        self.park("t_pub", status="scheduled")
        self.assertEqual(self.events.process(self.cfg), [])
        self.assertEqual(
            self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "scheduled"
        )

    def test_reconcile_does_not_act_on_a_stale_version(self) -> None:
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review()
        self.events.process(self.cfg)
        (self.cfg.library_root / "projects/show/episodes/ep1/assets/cut.mp4").write_bytes(b"y" * 2048)
        self.park("t_pub", status="scheduled")
        self.assertEqual(self.events.process(self.cfg), [])
        self.assertEqual(
            self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "scheduled"
        )

    def test_older_created_verdict_does_not_resume_after_newer_resume(self) -> None:
        # Row 1 creates a follow-up while the publisher is running. Row 2 is a
        # newer verdict handled as a direct resume. When the card re-parks,
        # reconcile must not fall back to row 1's older "created" action.
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review(client_key="older")
        (first,) = self.events.process(self.cfg)
        self.assertEqual(first["action"], "created")
        self.park("t_pub", status="scheduled")
        self.review(decision="feedback", note="NEWER", client_key="newer")
        (second,) = self.events.process(self.cfg)
        self.assertEqual(second["action"], "resumed")
        self.assertEqual(second["review_id"], 2)
        self.park("t_pub", status="scheduled")
        self.assertEqual(self.events.process(self.cfg), [])
        self.assertEqual(
            self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "scheduled"
        )

    def test_newer_anonymous_verdict_blocks_reconcile_of_older_created_action(self) -> None:
        # An unadmitted verdict cannot resume a card itself, but it still
        # supersedes an older admitted "created" follow-up: reconcile must not
        # re-apply stale privileged feedback after a newer anonymous verdict.
        self.make_card("t_pub", status="running")
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")
        self.review(client_key="older")
        (first,) = self.events.process(self.cfg)
        self.assertEqual(first["action"], "created")
        self.park("t_pub", status="scheduled")
        self.review(decision="approved", note="NEWER-ANON", client_key="newer-anon", host_admitted=False)
        (second,) = self.events.process(self.cfg)
        self.assertEqual(second["action"], "created")  # follow-up only; cannot resume
        self.park("t_pub", status="scheduled")
        self.assertEqual(self.events.process(self.cfg), [])
        self.assertEqual(
            self.sql("SELECT status FROM tasks WHERE id='t_pub'")[0]["status"], "scheduled"
        )
        # No older verdict was replayed as a resume onto the card. The
        # cross-reference notice from creating a follow-up is expected and is
        # not a resume instruction.
        comments = self.sql("SELECT body FROM task_comments WHERE task_id='t_pub'")
        self.assertFalse(any("Resuming this card with the verdict" in (c["body"] or "") for c in comments))


if __name__ == "__main__":
    unittest.main()
