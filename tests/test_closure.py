"""Review closes when an episode is approved or public, without faking approvals."""
from __future__ import annotations

from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from screening_room import catalog, closure, config, reviews  # noqa: E402


def local(stamp: str) -> float:
    return datetime.fromisoformat(stamp).astimezone().timestamp()


class ReleaseInfoTests(unittest.TestCase):
    def test_a_plan_to_publish_is_not_a_release(self) -> None:
        for packaging in (
            {"privacy": "public", "status": "NOT PUBLISHED 2026-01-05"},
            {"privacy": "unlisted", "video_id": "abc"},
            {"privacy": "private", "video_id": "abc", "status": "withdrawn"},
            {"privacy": "public", "video_id": " "},
        ):
            self.assertIsNone(closure.release_info(packaging, 0), packaging)

    def test_reads_the_date_from_each_place_it_is_kept(self) -> None:
        public = {"privacy": "public", "video_id": "abc"}
        for extra in (
            {"published_at": "2026-01-05T12:00:00"},
            {"publish": {"published_at": "2026-01-05T12:00:00"}},
            {"status": "PUBLIC 2026-01-05 as abc, checked 2026-01-06"},
        ):
            info = closure.release_info({**public, **extra}, 0)
            self.assertEqual(info["date"], "2026-01-05", extra)
            self.assertEqual(info["covers_until"], int(local("2026-01-06T00:00:00")))
        self.assertEqual(closure.release_info(public, local("2026-01-07T09:00:00"))["date"], "2026-01-07")

    def test_a_replaced_video_was_released(self) -> None:
        info = closure.release_info(
            {"privacy": "unlisted", "video_id": "old", "replaced_by_video_id": "new", "status": "x"}, 0
        )
        self.assertEqual(info["url"], "https://youtu.be/old")


class HierarchyTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.meta = self.root / "packaging"
        self.meta.mkdir()
        project = self.root / "lib/projects/show"
        self.assets = project / "episodes/ep01/assets"
        self.assets.mkdir(parents=True)
        (project / "project.json").write_text(
            json.dumps({"project_id": "show", "title": "Show", "meta_dir": str(self.meta)})
        )
        self.cfg = config.load_screening_config(
            {
                "library_root": str(self.root / "lib"),
                "reviews_db": str(self.root / "reviews.sqlite3"),
                "kanban_boards_dir": str(self.root / "boards"),
                "scan_legacy_globs": False,
            }
        )
        for name in ("cut", "clip", "poster"):
            self.add(name, "2026-01-05T10:00:00")

    def add(self, name: str, at: str) -> None:
        path = self.assets / f"{name}.mp4"
        path.write_bytes(name.encode())
        os.utime(path, (local(at), local(at)))

    def review(self, name: str, decision: str, at: str) -> None:
        found = next((k, m) for k, (p, m) in catalog.scan_catalog(self.cfg).items() if p.stem == name)
        stamp = datetime.fromisoformat(at).astimezone().isoformat()
        with mock.patch.object(reviews, "utc_now", return_value=stamp):
            reviews.add_review(
                self.cfg.reviews_db, video_id=found[0], version=found[1]["version"], decision=decision, note="n"
            )

    def approve_episode(self, at: str, decision: str = "approved") -> None:
        stamp = datetime.fromisoformat(at).astimezone().isoformat()
        with mock.patch.object(reviews, "utc_now", return_value=stamp):
            reviews.add_episode_review(
                self.cfg.reviews_db, project_id="show", episode_id="ep01", decision=decision, note="n"
            )

    def publish(self) -> None:
        (self.meta / "ep01_youtube_meta.json").write_text(
            json.dumps({"privacy": "public", "video_id": "abc", "status": "PUBLIC 2026-01-05"})
        )

    def states(self) -> dict[str, str]:
        self.snap = catalog.build_hierarchy(self.cfg)
        return {Path(a["latest_filename"]).stem: a["review_state"] for a in self.snap["assets"]}

    def test_publishing_closes_the_rest_and_leaves_the_ledger_alone(self) -> None:
        self.review("cut", "approved", "2026-01-05T11:00:00")
        self.review("clip", "feedback", "2026-01-05T11:00:00")
        self.assertEqual(self.states(), {"cut": "approved", "clip": "feedback", "poster": "open"})
        self.publish()
        self.assertEqual(self.states(), {"cut": "approved", "clip": "published", "poster": "published"})
        summary = self.snap["summary"]
        self.assertEqual(
            [summary[k] for k in ("approved_assets", "feedback_assets", "unreviewed_assets", "closed_assets")],
            [1, 0, 0, 2],
        )
        clip = next(a for a in self.snap["assets"] if a["latest_filename"] == "clip.mp4")
        self.assertEqual(clip["latest_review"], "feedback")
        with sqlite3.connect(self.cfg.reviews_db) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM reviews").fetchone()[0], 2)

    def test_work_that_arrives_after_the_release_day_is_still_reviewed(self) -> None:
        self.publish()
        self.add("poster", "2026-01-05T23:00:00")
        self.add("cut", "2026-01-06T09:00:00")
        self.review("clip", "feedback", "2026-01-06T09:00:00")
        self.assertEqual(self.states(), {"cut": "open", "clip": "feedback", "poster": "published"})

    def test_blank_feedback_after_release_asks_for_nothing(self) -> None:
        self.review("clip", "feedback", "2026-01-06T09:00:00")
        with sqlite3.connect(self.cfg.reviews_db) as conn:  # older ledgers accepted a blank note
            conn.execute("UPDATE reviews SET note = ''")
        self.assertEqual(self.states()["clip"], "feedback")
        self.publish()
        self.assertEqual(self.states()["clip"], "published")

    def test_episode_approval_closes_what_it_covered(self) -> None:
        self.approve_episode("2026-01-05T12:00:00")
        self.add("cut", "2026-01-05T12:30:00")
        self.assertEqual(
            self.states(), {"cut": "open", "clip": "episode_approved", "poster": "episode_approved"}
        )
        self.approve_episode("2026-01-05T13:00:00", "feedback")
        self.assertEqual(set(self.states().values()), {"open"})


if __name__ == "__main__":
    unittest.main()
