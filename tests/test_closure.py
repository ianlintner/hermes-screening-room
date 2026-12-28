"""Review closes when an episode is approved or public, without faking approvals."""
from __future__ import annotations

from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from screening_room import catalog, closure, config, kanban_sync, publisher, reviews  # noqa: E402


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
            self.assertIsNone(closure.release_info(packaging), packaging)

    def test_reads_the_date_from_each_place_it_is_kept(self) -> None:
        public = {"privacy": "public", "video_id": "abc"}
        for extra in (
            {"published_at": "2026-01-05T12:00:00"},
            {"publish": {"published_at": "2026-01-05T12:00:00"}},
            {"status": "PUBLIC 2026-01-05 as abc, checked 2026-01-06"},
            {"status": "PUBLIC 2026-01-05T18:00:00Z as abc"},
            {"status": "Published Jan 5, 2026 with approval"},
            {"published_at": "soon", "status": "PUBLIC 2026-01-05"},
        ):
            info = closure.release_info({**public, **extra})
            self.assertEqual(info["date"], "2026-01-05", extra)
            self.assertEqual(info["covers_until"], int(local("2026-01-06T00:00:00")))

    def test_an_unreadable_date_closes_nothing(self) -> None:
        public = {"privacy": "public", "video_id": "abc"}
        for extra in (
            {},
            {"status": "public"},
            {"published_at": "0001-01-01T00:00:00"},
            {"published_at": "9999-12-31"},
            {"published_at": ["2026"], "status": 7},
        ):
            info = closure.release_info({**public, **extra})
            self.assertEqual((info["date"], info["covers_until"]), (None, 0), extra)

    def test_a_replaced_video_was_released(self) -> None:
        info = closure.release_info(
            {"privacy": "unlisted", "video_id": "old", "replaced_by_video_id": "new", "status": "x"}
        )
        self.assertEqual(info["url"], "https://youtu.be/old")

    def test_offset_release_date_is_read_in_the_host_zone(self) -> None:
        """An offset that crosses local midnight must not shift the cutoff a day."""
        # 23:30 at +02:00 is 21:30 UTC on the same day; 00:30 at +02:00 is
        # 22:30 UTC the day before. The cutoff is the end of that local day.
        for stamp, day in (
            ("2026-01-05T23:30:00+02:00", "2026-01-05"),
            ("2026-01-05T00:30:00+02:00", "2026-01-04"),
        ):
            info = closure.release_info({"privacy": "public", "video_id": "abc", "published_at": stamp})
            self.assertEqual(info["date"], day, stamp)
            expected = datetime.fromisoformat(stamp).astimezone().replace(
                hour=0, minute=0, second=0, microsecond=0
            ) + timedelta(days=1)
            self.assertEqual(info["covers_until"], expected.timestamp(), stamp)


class ReleaseDetectionTests(unittest.TestCase):
    def test_youtube_sidecar_is_not_masked_by_editorial_meta(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        meta = root / "packaging"
        meta.mkdir()
        project = root / "lib/projects/show"
        assets = project / "episodes/ep01/assets"
        assets.mkdir(parents=True)
        (project / "project.json").write_text(
            json.dumps({"project_id": "show", "title": "Show", "meta_dir": str(meta)})
        )
        (meta / "ep01_meta.json").write_text(
            json.dumps({"title": "Editorial title", "status": "IN PROGRESS", "privacy": "private"})
        )
        (meta / "ep01_youtube_meta.json").write_text(
            json.dumps(
                {
                    "privacy": "public",
                    "video_id": "abc",
                    "published_at": "2026-01-05T10:00:00Z",
                    "status": "PUBLISHED",
                }
            )
        )
        cfg = config.load_screening_config(
            {
                "library_root": str(root / "lib"),
                "reviews_db": str(root / "reviews.sqlite3"),
                "kanban_boards_dir": str(root / "boards"),
                "scan_legacy_globs": False,
            }
        )
        pkg = kanban_sync.enrich_episode_packaging(
            {"project_id": "show", "meta_dir": str(meta)}, "ep01"
        )
        self.assertEqual(pkg["title"], "Editorial title")
        self.assertEqual(pkg["release"]["date"], "2026-01-05")
        # The status agrees with the release it sits beside: the YouTube sidecar
        # that records the release supplies it, not the stale editorial file.
        self.assertEqual(pkg["packaging_status"], "PUBLISHED")
        path = assets / "cut.mp4"
        path.write_bytes(b"x")
        os.utime(path, (local("2026-01-05T09:00:00"),) * 2)
        snap = catalog.build_hierarchy(cfg)
        self.assertEqual(snap["assets"][0]["review_state"], "published")

    def test_replacement_only_release_and_malformed_fields(self) -> None:
        info = closure.release_info(
            {"privacy": "private", "replaced_by_video_id": "new", "published_at": "2026-01-05"}
        )
        self.assertEqual(info["video_id"], "new")
        self.assertEqual(info["date"], "2026-01-05")
        self.assertEqual(
            closure.release_info(
                {"privacy": "private", "video_id": "old", "replaced_by_video_id": 7}
            ),
            None,
        )
        self.assertIsNone(
            closure.release_info(
                {"privacy": "public", "video_id": "old", "status": {"published": "2026-01-05"}}
            )["date"]
        )

    def test_packaging_status_comes_from_the_file_that_records_the_release(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        meta = Path(tmp.name) / "packaging"
        meta.mkdir()
        project = {"project_id": "show", "meta_dir": str(meta)}
        (meta / "ep01_meta.json").write_text(
            json.dumps({"title": "T", "status": "IN PROGRESS"})
        )
        # A YouTube sidecar with a release wins the status, even if editorial says otherwise.
        (meta / "ep01_youtube_meta.json").write_text(
            json.dumps({"privacy": "public", "video_id": "abc", "status": "PUBLISHED"})
        )
        pkg = kanban_sync.enrich_episode_packaging(project, "ep01")
        self.assertEqual(pkg["packaging_status"], "PUBLISHED")
        self.assertIsNotNone(pkg["release"])
        # No YouTube release: the editorial status stays, beside no release.
        (meta / "ep01_youtube_meta.json").write_text(json.dumps({"privacy": "private"}))
        (meta / "ep01_meta.json").write_text(json.dumps({"title": "T", "status": "IN PROGRESS"}))
        pkg = kanban_sync.enrich_episode_packaging(project, "ep01")
        self.assertEqual(pkg["packaging_status"], "IN PROGRESS")
        self.assertIsNone(pkg["release"])
        # A YouTube release with no status of its own falls back to the editorial text.
        (meta / "ep01_youtube_meta.json").write_text(
            json.dumps({"privacy": "public", "video_id": "abc", "published_at": "2026-01-05"})
        )
        pkg = kanban_sync.enrich_episode_packaging(project, "ep01")
        self.assertEqual(pkg["packaging_status"], "IN PROGRESS")
        self.assertEqual(pkg["release"]["date"], "2026-01-05")


class CutoffPrecisionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.asset = {"latest_review": None, "latest_modified": 1000.0}
        self.release = {"covers_until": 1000.0}
        self.gate = {"decision": "approved", "created_utc": "2026-01-05T10:00:00.123456Z"}

    def test_approval_instant_is_not_covered_but_earlier_is(self) -> None:
        exact = closure._parse("2026-01-05T10:00:00.123456Z").timestamp()
        self.assertEqual(
            closure.review_state(
                {**self.asset, "latest_modified": exact - 0.05},
                release=None,
                gate=self.gate,
            ),
            "episode_approved",
        )
        self.assertEqual(
            closure.review_state(
                {**self.asset, "latest_modified": exact},
                release=None,
                gate=self.gate,
            ),
            "open",
        )

    def test_feedback_in_the_approval_second_stays_visible(self) -> None:
        stamp = "2026-01-05T10:00:00.123506Z"
        self.assertEqual(
            closure.review_state(
                self.asset,
                release=None,
                gate=self.gate,
                feedback={"decision": "feedback", "note": "late note", "created_utc": stamp},
            ),
            "feedback",
        )

    def test_release_boundary_and_unreadable_feedback_time(self) -> None:
        self.assertEqual(
            closure.review_state(
                {**self.asset, "latest_modified": local("2026-01-06T00:00:00")},
                release=self.release,
                gate=None,
            ),
            "open",
        )
        self.assertEqual(
            closure.review_state(
                self.asset,
                release=None,
                gate=None,
                feedback={"decision": "feedback", "note": "n", "created_utc": "not a date"},
            ),
            "feedback",
        )

    def test_blank_notes_do_not_count_as_feedback(self) -> None:
        for note in ("", "  \t\n "):
            self.assertEqual(
                closure.review_state(
                    self.asset,
                    release=None,
                    gate=None,
                    feedback={"decision": "feedback", "note": note, "created_utc": "2026-01-05T10:00:00Z"},
                ),
                "open",
                note,
            )
        self.assertFalse(
            closure.gate_feedback_open(
                {"decision": "feedback", "note": "  \n", "created_utc": "2026-01-05T10:00:00Z"}, None
            )
        )
        self.assertTrue(
            closure.gate_feedback_open(
                {"decision": "feedback", "note": "n", "created_utc": "bad"}, None
            )
        )

    def test_utc_now_has_sub_second_precision(self) -> None:
        stamps = {reviews.utc_now() for _ in range(4)}
        self.assertGreater(len(stamps), 1)
        self.assertTrue(all(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z", s) for s in stamps))

    def test_publisher_stamps_arrival_not_render_time(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        project = root / "lib/projects/show"
        assets = project / "episodes/ep01/assets"
        assets.mkdir(parents=True)
        (project / "project.json").write_text(
            json.dumps({"project_id": "show", "title": "Show"})
        )
        source = root / "render.mp4"
        source.write_bytes(b"late")
        old = local("2026-01-05T09:00:00")
        os.utime(source, (old, old))
        cfg = config.load_screening_config(
            {
                "library_root": str(root / "lib"),
                "reviews_db": str(root / "reviews.sqlite3"),
                "kanban_boards_dir": str(root / "boards"),
                "scan_legacy_globs": False,
            }
        )
        before = time.time()
        publisher.publish_asset_file(
            cfg, source_path=str(source), project_id="show", episode_id="ep01", asset_slug="late"
        )
        arrived = next(assets.glob("*.mp4")).stat().st_mtime
        self.assertGreaterEqual(arrived, before - 0.01)
        self.assertGreater(arrived, old + 3600)


    def test_stamp_is_applied_before_the_atomic_rename(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        project = root / "lib/projects/show"
        assets = project / "episodes/ep01/assets"
        assets.mkdir(parents=True)
        (project / "project.json").write_text(json.dumps({"project_id": "show", "title": "Show"}))
        source = root / "render.mp4"
        source.write_bytes(b"x")
        old = local("2026-01-05T09:00:00")
        os.utime(source, (old, old))
        cfg = config.load_screening_config({
            "library_root": str(root / "lib"),
            "reviews_db": str(root / "reviews.sqlite3"),
            "kanban_boards_dir": str(root / "boards"),
            "scan_legacy_globs": False,
        })
        seen: list[float] = []
        real_replace = os.replace
        def capture(src, dst):
            if Path(src).name.startswith(".pub-"):
                seen.append(os.stat(src).st_mtime)
            return real_replace(src, dst)
        with mock.patch("screening_room.publisher.os.replace", side_effect=capture):
            publisher.publish_asset_file(
                cfg, source_path=str(source), project_id="show", episode_id="ep01", asset_slug="arrival"
            )
        self.assertEqual(len(seen), 1)
        self.assertGreater(seen[0], old + 3600)


class AtomicReviewReadTests(unittest.TestCase):
    def test_verdict_and_time_are_read_from_one_record(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = Path(tmp.name) / "reviews.sqlite3"
        reviews.init_db(db)
        reviews.add_review(db, video_id="v", version="v1", decision="feedback", note="please", time_s=0)
        with mock.patch.object(reviews, "latest_asset_decisions", side_effect=RuntimeError("split read")):
            rows = reviews.latest_asset_reviews(db)
        self.assertEqual(rows[("v", "v1")]["decision"], "feedback")
        self.assertEqual(rows[("v", "v1")]["note"], "please")
        self.assertIsNotNone(closure._parse(rows[("v", "v1")]["created_utc"]))
        reviews.add_review(db, video_id="v", version="v1", decision="approved", note="")
        self.assertEqual(reviews.open_feedback_times(db), {})


    def test_build_hierarchy_uses_one_real_query_and_atomic_rows(self) -> None:
        # A split read can observe an approval committed after the verdict
        # query but before the feedback query. The hierarchy must derive both
        # from one row set. This test goes through a real SQLite ledger so the
        # verdict, note, timestamp and insert id come from the same record.
        from screening_room import catalog

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        db = root / "reviews.sqlite3"
        reviews.init_db(db)
        with mock.patch.object(reviews, "utc_now", return_value="2026-01-05T10:00:00.123456Z"):
            reviews.add_review(db, video_id="v", version="v1", decision="feedback", note="fix")
        cfg = mock.Mock()
        cfg.reviews_db = db
        cfg.library_root = root / "lib"
        cat = {
            ("p", "a"): (
                mock.Mock(),
                {
                    "id": "v", "version": "v1", "asset_id": "a", "modified": 0.0,
                    "pinned": False, "title": "a", "asset_title": "a", "group": "g",
                    "kind": "Experiment", "media_type": "video", "mime_type": "video/mp4",
                    "size": 1, "filename": "a.mp4", "file_path": "/a.mp4", "rel_path": "a.mp4",
                    "note": "", "project_id": "p", "episode_id": "e1", "revision": "v1",
                    "revision_num": 1, "asset_note": "",
                },
            )
        }
        with mock.patch.object(reviews, "latest_asset_decisions", side_effect=AssertionError("split read")), \
             mock.patch.object(catalog, "scan_catalog", return_value=cat), \
             mock.patch.object(catalog.kanban_sync, "load_projects", return_value=[]), \
             mock.patch.object(catalog.kanban_sync, "load_episode_manifests", return_value={}), \
             mock.patch.object(catalog.kanban_sync, "enrich_episode_packaging", return_value={}), \
             mock.patch.object(catalog.kanban_sync, "enrich_episode_kanban", return_value={}):
            snap = catalog.build_hierarchy(cfg)
        asset = snap["assets"][0]
        self.assertEqual(asset["latest_review"], "feedback")
        self.assertEqual(asset["review_state"], "feedback")
        self.assertEqual(snap["episodes"][0]["feedback_assets"], 1)
        # The row carries its id so later decisions can be ordered by insert.
        row = reviews.latest_asset_reviews(db)[("v", "v1")]
        self.assertGreater(row["id"], 0)
        self.assertEqual(row["note"], "fix")

    def test_verdict_belongs_only_to_the_exact_cut_fingerprint(self) -> None:
        # README: review_state is "the latest revision's own verdict, or none
        # yet", and "a later cut ... stays in the queue". A ledger row is the
        # verdict for the (video_id, version) fingerprint it was recorded
        # against; no other fingerprint, revision label or same byte count
        # applies to a different cut.
        old_fb = {"id": 1, "decision": "feedback", "note": "ship it", "created_utc": "2026-01-05T10:00:00Z"}
        old_ok = {"id": 2, "decision": "approved", "note": "", "created_utc": "2026-01-06T10:00:00Z"}
        ledger = {("v1", "18f5413f-3e8"): old_fb}

        exact = {"latest_id": "v1", "latest_version": "18f5413f-3e8", "latest_size": 0x3E8,
                 "latest_revision": "v1", "revision": "v1"}
        self.assertEqual(reviews.resolve_asset_review(exact, ledger), old_fb)
        self.assertEqual(
            closure.review_state({"latest_review": None, "latest_modified": 1.0},
                                 release=None, gate=None,
                                 feedback=reviews.resolve_asset_review(exact, ledger)),
            "feedback",
        )

        # Same-size re-cut (the reviewer probe's case): a rewritten file whose
        # byte count happens to match is still a new cut and stays open.
        same_size = {**exact, "latest_version": "9999-3e8"}
        self.assertIsNone(reviews.resolve_asset_review(same_size, ledger))
        self.assertEqual(
            closure.review_state({"latest_review": None, "latest_modified": 1.0},
                                 release=None, gate=None, feedback=None),
            "open",
        )

        # Re-cut with a different size after a fingerprint-keyed approval.
        recut = {"latest_id": "v1", "latest_version": "9999-1000", "latest_size": 0x1000,
                 "latest_revision": "v1", "revision": "v1"}
        self.assertIsNone(reviews.resolve_asset_review(recut, {("v1", "18f5413f-3e8"): old_ok}))

        # A new revision label (v2) has no verdict of its own either.
        new_label = {**recut, "latest_revision": "v2", "revision": "v2"}
        self.assertIsNone(reviews.resolve_asset_review(new_label, {("v1", "18f5413f-3e8"): old_ok}))

        # A ledger key stored under a revision label is not a fingerprint and
        # never matches a fingerprint-keyed cut.
        self.assertIsNone(reviews.resolve_asset_review(exact, {("v1", "v1"): old_fb}))

    def test_a_different_cut_decision_never_settles_this_cut(self) -> None:
        # A later approval or feedback recorded against another fingerprint
        # (even one with the same size) belongs to that cut only. Previously
        # the "later decision" sweep could let another cut's row overwrite the
        # verdict of the cut that matched.
        old_fb = {"id": 1, "decision": "feedback", "note": "ship it", "created_utc": "2026-01-05T10:00:00Z"}
        other_ok = {"id": 3, "decision": "approved", "note": "", "created_utc": "2026-01-07T10:00:00Z"}
        mixed = {("v1", "18f5413f-3e8"): old_fb, ("v1", "aaaa-3e8"): other_ok}

        # The copy's new fingerprint has its own later approval, which is its
        # own verdict (not a verdict inherited from the first cut's row).
        copied = {"latest_id": "v1", "latest_version": "aaaa-3e8", "latest_size": 0x3E8,
                  "latest_revision": "v1", "revision": "v1"}
        self.assertEqual(reviews.resolve_asset_review(copied, mixed), other_ok)

        # Cutting the same-size file again: the previous cut's approval and
        # feedback are both other cuts' rows. The newest row anywhere in the
        # ledger must not be borrowed.
        again = {**copied, "latest_version": "bbbb-3e8"}
        self.assertIsNone(reviews.resolve_asset_review(again, mixed))
        self.assertIsNone(
            reviews.resolve_asset_review(
                again,
                {("v1", "18f5413f-3e8"): {**old_fb, "id": 1},
                 ("v1", "aaaa-3e8"): {**other_ok, "id": 2,
                                      "decision": "feedback", "note": "again"}},
            )
        )

        # A revision label on the ledger row cannot settle a different cut.
        label_asset = {"latest_id": "v", "latest_version": "zzz", "latest_revision": "v2", "latest_size": 100}
        self.assertIsNone(
            reviews.resolve_asset_review(label_asset, {("v", "v2"): old_fb, ("v", "abcd-100"): other_ok})
        )

    def test_exact_match_reads_the_single_atomic_row(self) -> None:
        # ``latest_asset_reviews`` reduces each (video_id, version) by insert
        # order, so the newest verdict for the exact cut is the row returned;
        # the verdict and its note/time come from the same record.
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = Path(tmp.name) / "reviews.sqlite3"
        reviews.init_db(db)
        with mock.patch.object(reviews, "utc_now", return_value="2026-01-05T10:00:00.000001Z"):
            reviews.add_review(db, video_id="v", version="18f5413f-3e8", decision="feedback", note="fix")
        with mock.patch.object(reviews, "utc_now", return_value="2026-01-05T10:00:00.000002Z"):
            reviews.add_review(db, video_id="v", version="18f5413f-3e8", decision="approved", note="")
        rows = reviews.latest_asset_reviews(db)
        resolved = reviews.resolve_asset_review(
            {"latest_id": "v", "latest_version": "18f5413f-3e8"}, rows
        )
        self.assertEqual(resolved["decision"], "approved")
        self.assertEqual(resolved["note"], "")
        # A record for another fingerprint of the same video is not consulted.
        self.assertIsNone(
            reviews.resolve_asset_review({"latest_id": "v", "latest_version": "ffff-3e8"}, rows)
        )

    def test_size_and_label_never_match_an_unknown_or_malformed_cut(self) -> None:
        feedback = {"id": 1, "decision": "feedback", "note": "fix", "created_utc": "2026-01-05T10:00:00Z"}
        # Unreadable, missing or malformed ledger keys are never matched.
        for label in ("rev-2", "abc-zz", "not-a-fingerprint", "  ", 7):
            self.assertIsNone(
                reviews.resolve_asset_review(
                    {"latest_id": "v1", "latest_version": "x", "latest_size": 200}, {("v1", label): feedback}
                ),
                label,
            )
        # Unknown/missing current version: no verdict, never a guess.
        for missing in (None, "", 7, ["x"]):
            self.assertIsNone(
                reviews.resolve_asset_review(
                    {"latest_id": "v1", "latest_version": missing, "latest_size": 200},
                    {("v1", "abc-200"): feedback},
                ),
                missing,
            )
        # A different video is never considered, even with the same version.
        self.assertIsNone(
            reviews.resolve_asset_review(
                {"latest_id": "v2", "latest_version": "abc-200", "latest_size": 200},
                {("v1", "abc-200"): feedback},
            )
        )

    def test_malformed_asset_keys_and_rows_degrade_to_no_match(self) -> None:
        feedback = {"decision": "feedback", "note": "fix", "created_utc": "2026-01-05T10:00:00Z"}
        for bad in (["v1"], {"id": "v1"}, 7):
            self.assertIsNone(
                reviews.resolve_asset_review({"latest_id": bad, "latest_version": "x"},
                                             {("v1", "x"): feedback})
            )
        self.assertIsNone(
            reviews.resolve_asset_review({"latest_id": "v1", "latest_version": ["x"]},
                                         {("v1", "x"): feedback})
        )
        self.assertIsNone(reviews.resolve_asset_review({"latest_id": "v1"}, ["not-a-dict"]))
        self.assertIsNone(reviews.resolve_asset_review(None, {("v1", "x"): feedback}))

    def test_gate_feedback_uses_the_same_rule_as_asset_feedback(self) -> None:
        gate = {"decision": "feedback", "note": "  ", "created_utc": "bad"}
        self.assertFalse(closure.gate_feedback_open(gate, None))
        self.assertFalse(closure._feedback_at(gate["decision"], gate["note"], gate["created_utc"])[0])
        dated = {"decision": "feedback", "note": "fix", "created_utc": "bad"}
        self.assertTrue(closure.gate_feedback_open(dated, None))
        has, when = closure._feedback_at(dated["decision"], dated["note"], dated["created_utc"])
        self.assertTrue(has)
        self.assertIsNone(when)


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

    def test_a_cut_rendered_early_but_added_late_is_still_reviewed(self) -> None:
        source = self.root / "render.mp4"
        source.write_bytes(b"late")
        os.utime(source, (local("2026-01-05T09:00:00"),) * 2)
        self.approve_episode("2026-01-05T12:00:00")
        self.publish()
        publisher.publish_asset_file(
            self.cfg, source_path=str(source), project_id="show", episode_id="ep01", asset_slug="late"
        )
        self.assertEqual(self.states()["late-v1"], "open")

    def test_gate_feedback_is_settled_by_a_release_unless_it_came_later(self) -> None:
        def gate_open() -> bool:
            return catalog.build_hierarchy(self.cfg)["episodes"][0]["gate_feedback_open"]

        self.approve_episode("2026-01-05T09:00:00", "feedback")
        self.assertTrue(gate_open())
        self.publish()
        self.assertFalse(gate_open())
        self.approve_episode("2026-01-06T09:00:00", "feedback")
        self.assertTrue(gate_open())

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

    def test_a_new_cut_at_the_same_path_is_open_not_the_old_cut_feedback(self) -> None:
        # Round 3 regression: a rewritten file at the same path is a new cut.
        # It has no verdict of its own (README: "the latest revision's own
        # verdict, or none yet"), so it must stay in the Open queue instead of
        # inheriting the previous cut's feedback.
        self.review("clip", "feedback", "2026-01-05T11:00:00")
        self.assertEqual(self.states()["clip"], "feedback")
        self.recut("clip", "2026-01-05T12:00:00")
        self.assertEqual(self.states()["clip"], "open")
        clip = next(a for a in self.snap["assets"] if a["latest_filename"] == "clip.mp4")
        self.assertIsNone(clip["latest_review"])
        self.assertEqual(clip["revisions"][0]["review_state"], "open")
        self.assertEqual(self.snap["episodes"][0]["unreviewed_assets"], 3)
        self.assertEqual(self.snap["episodes"][0]["feedback_assets"], 0)

    def test_a_new_cut_after_a_later_approval_is_also_open(self) -> None:
        # A later approval of an earlier cut must not settle a newer cut
        # that was never reviewed.
        self.review("clip", "feedback", "2026-01-05T11:00:00")
        self.review("clip", "approved", "2026-01-05T11:30:00")
        self.assertEqual(self.states()["clip"], "approved")
        self.recut("clip", "2026-01-05T12:00:00")
        self.assertEqual(self.states()["clip"], "open")

    def recut(self, name: str, at: str) -> None:
        """Rewrite an existing file in place so its fingerprint and size change."""
        path = self.assets / f"{name}.mp4"
        path.write_bytes(b"a longer re-cut file")
        os.utime(path, (local(at), local(at)))

    def test_a_same_size_recut_is_still_a_new_cut(self) -> None:
        # The reviewer's probe: rewriting the file with a different cut of the
        # same byte count changes only the fingerprint. It is still a new cut
        # and must stay open, not inherit the previous cut's feedback.
        self.review("clip", "feedback", "2026-01-05T11:00:00")
        self.assertEqual(self.states()["clip"], "feedback")
        path = self.assets / "clip.mp4"
        same_size = path.read_bytes()
        self.assertEqual(len(same_size), len(b"clip"))
        path.write_bytes(b"CLIP")
        os.utime(path, (local("2026-01-05T12:00:00"), local("2026-01-05T12:00:00")))
        self.assertEqual(self.states()["clip"], "open")

    def test_a_new_revision_label_carries_no_old_verdict(self) -> None:
        # After v1 is approved, publishing a v2 cut creates a new revision
        # label. It has no verdict of its own and must not inherit v1's.
        self.review("clip", "approved", "2026-01-05T11:00:00")
        self.assertEqual(self.states()["clip"], "approved")
        source = self.root / "clip-v2.mp4"
        source.write_bytes(b"clip v2")
        os.utime(source, (local("2026-01-05T12:00:00"), local("2026-01-05T12:00:00")))
        publisher.publish_asset_file(
            self.cfg, source_path=str(source), project_id="show", episode_id="ep01",
            asset_slug="clip", revision="v2",
        )
        self.assertEqual(self.states()["clip-v2"], "open")
        clip = next(a for a in self.snap["assets"] if a["latest_filename"] == "clip-v2.mp4")
        self.assertEqual(clip["latest_revision"], "v2")
        self.assertEqual(clip["review_state"], "open")
        self.assertIsNone(clip["latest_review"])


if __name__ == "__main__":
    unittest.main()
