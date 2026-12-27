"""Review verdicts turn into Kanban work."""
from __future__ import annotations

from contextlib import contextmanager
import dataclasses
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock

from test_screening_room import _load_plugin_module


class FakeKanban(types.ModuleType):
    def __init__(self) -> None:
        super().__init__("hermes_cli.kanban_db")
        self.tasks: dict[str, types.SimpleNamespace] = {}
        self.comments: list[tuple[str, str]] = []
        self.broken = False
        self.reasons: dict[str, str] = {}

    def card(self, task_id: str, status: str, title: str = "Cut", assignee: str | None = "media-builder") -> None:
        self.tasks[task_id] = types.SimpleNamespace(id=task_id, status=status, title=title, assignee=assignee)

    @contextmanager
    def connect_closing(self, db_path=None):
        if self.broken:
            raise OSError("locked")
        yield None

    def get_task(self, conn, task_id):
        return self.tasks.get(task_id)

    def add_comment(self, conn, task_id, author, body):
        self.comments.append((task_id, body))

    def list_comments(self, conn, task_id):
        return [types.SimpleNamespace(author="screening-room", body=b) for t, b in self.comments if t == task_id]

    def list_events(self, conn, task_id):
        return [types.SimpleNamespace(kind=self.tasks[task_id].status, payload={"reason": self.reasons.get(task_id, "")})]

    def unblock_task(self, conn, task_id):
        self.tasks[task_id].status = "ready"
        return True

    def create_task(self, conn, **kwargs):
        task_id = f"t_{len(self.tasks)}"
        self.tasks[task_id] = types.SimpleNamespace(status="ready", **{**kwargs, "id": task_id})
        return task_id


class ReviewEventTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        _load_plugin_module()
        core = "hermes_screening_room_plugin.screening_room"
        self.events = sys.modules[f"{core}.review_events"]
        self.reviews = sys.modules[f"{core}.reviews"]
        config = sys.modules[f"{core}.config"]
        catalog = sys.modules[f"{core}.catalog"]
        sync = sys.modules[f"{core}.kanban_sync"]

        library = root / "library"
        sync.ensure_episode_folder(library, "show", "ep1", kanban_board="board")
        (library / "projects/show/episodes/ep1/assets/cut.mp4").write_bytes(b"x" * 2048)
        boards = root / "boards"
        (boards / "board").mkdir(parents=True)
        (boards / "board/kanban.db").touch()
        self.cfg = config.ScreeningConfig(
            hermes_home=root, data_dir=root / "data", library_root=library, reviews_db=root / "reviews.sqlite3",
            kanban_boards_dir=boards, kanban_sync_state=root / "sync.json", default_project="show",
            default_reviewer="owner", auto_sync_kanban=False, scan_legacy_globs=False,
        )
        (self.video_id, (_, meta)), = catalog.scan_catalog(self.cfg).items()
        self.version = meta["version"]
        self.kb = FakeKanban()
        package = types.ModuleType("hermes_cli")
        package.kanban_db = package.kanban_db_connect = self.kb
        patcher = mock.patch.dict(sys.modules, {"hermes_cli": package, "hermes_cli.kanban_db": self.kb, "hermes_cli.kanban_db_connect": self.kb})
        patcher.start()
        self.addCleanup(patcher.stop)
        # The dashboard reads cards from the real schema; these tests only need the gate lookup to be empty.
        gate = mock.patch.object(sync, "enrich_episode_kanban", return_value=None)
        gate.start()
        self.addCleanup(gate.stop)
        self.events.ensure_cursor(self.cfg)

    def review(self, decision: str = "approved", note: str = "") -> None:
        self.reviews.add_review(
            self.cfg.reviews_db, video_id=self.video_id, version=self.version, decision=decision, note=note
        )

    def test_approval_creates_one_card(self) -> None:
        self.review()
        (action,) = self.events.process(self.cfg)
        self.assertEqual(action["action"], "created")
        card = self.kb.tasks[action["task_id"]]
        self.assertEqual(card.assignee, "default")
        self.assertIn("APPROVED", card.body)
        self.assertIn("not a publish order", card.body)
        self.assertEqual(self.events.process(self.cfg), [])

    def test_history_is_not_replayed(self) -> None:
        (self.cfg.data_dir / "review_events.json").unlink()
        self.review()
        self.assertEqual(self.events.process(self.cfg), [])

    def test_double_tap_is_one_card_but_a_changed_verdict_is_another(self) -> None:
        self.review()
        self.review()
        self.assertEqual(len(self.events.process(self.cfg)), 1)
        self.review("feedback", "Tighten the open")
        (action,) = self.events.process(self.cfg)
        self.assertIn("> Tighten the open", self.kb.tasks[action["task_id"]].body)

    def publisher(self, reason: str, title: str = "Cut", status: str = "scheduled") -> None:
        self.kb.card("t_pub", status, title=title)
        self.kb.reasons["t_pub"] = reason
        self.events.record_origin(self.cfg, self.video_id, board="board", task_id="t_pub")

    def test_resumes_the_publisher_waiting_on_this_revision(self) -> None:
        self.publisher(f"Screening Room review of {self.video_id}")
        self.review()
        (action,) = self.events.process(self.cfg)
        self.assertEqual((action["action"], action["task_id"]), ("resumed", "t_pub"))
        self.assertEqual(self.kb.tasks["t_pub"].status, "ready")
        self.assertEqual(list(self.kb.tasks), ["t_pub"])
        comment = self.kb.comments[0][1]
        self.assertIn(self.video_id, comment)
        self.assertIn("not a publish order", comment)

    def test_leaves_a_card_parked_for_another_reason(self) -> None:
        for reason, title, status in (
            ("Which title should I use?", "Cut", "blocked"),
            ("Waiting for the release date", "Cut", "scheduled"),
            (f"review of {self.video_id}", "OWNER HOLD: publish", "blocked"),
        ):
            self.publisher(reason, title, status)
            self.review("feedback", title + reason)
            (action,) = self.events.process(self.cfg)
            self.assertEqual(action["action"], "created", reason)
            self.assertEqual(self.kb.tasks["t_pub"].status, status, reason)

    def test_a_rerun_after_a_resume_creates_no_second_card(self) -> None:
        self.publisher(f"review of {self.video_id}")
        state = self.cfg.data_dir / "review_events.json"
        self.review()
        before = state.read_text()
        self.events.process(self.cfg)
        state.write_text(before)  # as if the process died before saving the cursor
        (action,) = self.events.process(self.cfg)
        self.assertEqual(action["action"], "resumed")
        self.assertEqual(list(self.kb.tasks), ["t_pub"])

    def test_a_later_identical_episode_approval_is_new(self) -> None:
        def approve(at: str) -> None:
            with mock.patch.object(self.reviews, "utc_now", return_value=at):
                self.reviews.add_episode_review(
                    self.cfg.reviews_db, project_id="show", episode_id="ep1", decision="approved"
                )

        approve("2026-01-01T10:00:00Z")
        approve("2026-01-01T10:00:05Z")
        self.assertEqual(len(self.events.process(self.cfg)), 1)
        approve("2026-01-02T10:00:00Z")
        self.assertEqual(len(self.events.process(self.cfg)), 1)

    def test_retries_are_spaced_and_survive_a_short_outage(self) -> None:
        self.review()
        self.kb.broken = True
        with mock.patch.object(self.events.time, "time", return_value=1000.0), self.assertLogs(self.events.log):
            for _ in range(20):
                self.assertEqual(self.events.process(self.cfg), [])
        self.kb.broken = False
        with mock.patch.object(self.events.time, "time", return_value=1060.0):
            self.assertEqual(len(self.events.process(self.cfg)), 1)

    def test_verdicts_given_while_off_are_not_replayed(self) -> None:
        off = dataclasses.replace(self.cfg, review_events=False)
        self.events.ensure_cursor(off)
        self.review()
        self.assertEqual(self.events.process(self.cfg), [])


if __name__ == "__main__":
    unittest.main()
