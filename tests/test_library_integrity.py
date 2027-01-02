"""What the library promises: a review stays with its file, publishing loses
nothing, only checked files are read, and a failed sync says so."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import importlib.util
import itertools
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import types
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))
sys.path.insert(0, str(REPO_ROOT / "tests"))

from test_timeline import API, _Cell, make_mp4  # noqa: E402


class _LibraryCell(_Cell):
    def setUp(self) -> None:
        super().setUp()
        self.project()

    def declare(self, *parts: dict, **meta) -> None:
        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({"parts": list(parts), **meta}))

    def api(self):
        spec = importlib.util.spec_from_file_location("hermes_screening_room_api_integrity", REPO_ROOT / "dashboard" / "plugin_api.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        app = FastAPI()
        app.include_router(mod.router, prefix=API)
        return mod, TestClient(app)

    def watched(self, video_id: str) -> dict:
        """What a page sends to say which file was on screen."""
        rev = self.revision(video_id)
        return {"video_id": video_id, "version": rev["version"], "fingerprint": rev["fingerprint"]}

    def revision(self, video_id: str) -> dict:
        from screening_room import catalog

        snap = catalog.build_hierarchy(self.cfg)
        return next(r for a in snap["assets"] for r in a["revisions"] if r["id"] == video_id)


class ReviewedFileTests(_LibraryCell):
    def replace_in_place(self, path: str | Path, change_at: int = -8) -> None:
        """Other bytes under the same name, size and date."""
        path = Path(path)
        before = path.stat()
        data = bytearray(path.read_bytes())
        data[change_at] ^= 0xFF
        other = path.with_name(".other")
        other.write_bytes(bytes(data))
        os.utime(other, ns=(before.st_atime_ns, before.st_mtime_ns))
        os.replace(other, path)
        after = path.stat()
        self.assertEqual((after.st_size, after.st_mtime_ns), (before.st_size, before.st_mtime_ns))
        self.assertNotEqual(after.st_ino, before.st_ino)

    def test_a_replacement_of_the_same_size_and_date_does_not_inherit_the_approval(self) -> None:
        _, client = self.api()
        for padding in (256, 2_000_000):
            with self.subTest(padding=padding):
                pub = self.publish(self.media(f"m{padding}.mp4", 60.0, padding=padding), asset_slug=f"cut-{padding}")
                keep = self.tmp / f"keep{padding}.mp4"
                shutil.copy2(pub["file_path"], keep)
                opened = self.revision(pub["video_id"])
                body = {**self.watched(pub["video_id"]), "decision": "approved"}
                self.assertEqual(client.post(f"{API}/reviews", json=body).status_code, 200)
                self.assertEqual(self.revision(pub["video_id"])["review"], "approved")

                self.replace_in_place(pub["file_path"])
                replaced = self.revision(pub["video_id"])
                self.assertIsNone(replaced["review"])
                self.assertNotEqual(replaced["version"], opened["version"])
                # A form still open on the old file cannot review the new one.
                self.assertEqual(client.post(f"{API}/reviews", json=body).status_code, 409)
                self.assertEqual(client.post(f"{API}/reviews", json={**self.watched(pub["video_id"]), "decision": "feedback", "note": "no"}).status_code, 200)
                self.assertEqual(self.revision(pub["video_id"])["review"], "feedback")

                # The file that was approved is still approved, from a backup too.
                shutil.copy2(keep, pub["file_path"])
                self.assertEqual(self.revision(pub["video_id"])["review"], "approved")

    def test_a_first_review_cannot_land_on_a_file_that_was_swapped_in(self) -> None:
        from screening_room import catalog, reviews

        mod, client = self.api()
        pub = self.publish(self.media("a.mp4", 60.0))
        opened = self.watched(pub["video_id"])
        self.replace_in_place(pub["file_path"])
        # Same date, same size, never reviewed: only the content tells them apart.
        self.assertEqual(self.revision(pub["video_id"])["version"], opened["version"])
        self.assertEqual(client.post(f"{API}/reviews", json={**opened, "decision": "approved"}).status_code, 409)
        for missing in ("version", "fingerprint"):
            body = {k: v for k, v in self.watched(pub["video_id"]).items() if k != missing}
            self.assertEqual(client.post(f"{API}/reviews", json={**body, "decision": "approved"}).status_code, 400)
        self.assertEqual((reviews.reviewed_files(self.cfg.reviews_db), reviews.list_reviews(self.cfg.reviews_db)), ({}, []))
        self.assertEqual(client.post(f"{API}/reviews", json={**self.watched(pub["video_id"]), "decision": "approved"}).status_code, 200)

        # Swapped between the check and the save: the review stays with the file that was checked.
        late = self.publish(self.media("b.mp4", 50.0), asset_slug="late")
        body = {**self.watched(late["video_id"]), "decision": "approved"}
        core = sys.modules[mod._load_core()[3].__name__]
        remember = core.remember_reviewed_files

        def swap_then_remember(*args):
            self.replace_in_place(late["file_path"])
            remember(*args)

        with mock.patch.object(core, "remember_reviewed_files", swap_then_remember):
            self.assertEqual(client.post(f"{API}/reviews", json=body).status_code, 200)
        self.assertIsNone(self.revision(late["video_id"])["review"])
        self.assertIsNotNone(catalog)

    def test_a_replaced_file_can_still_be_pinned_in_an_assembly(self) -> None:
        from screening_room import assembly_contract

        _, client = self.api()
        pub = self.publish(self.media("a.mp4", 60.0))
        client.post(f"{API}/reviews", json={**self.watched(pub["video_id"]), "decision": "approved"})
        before = self.revision(pub["video_id"])["version"]
        self.replace_in_place(pub["file_path"])
        version = self.revision(pub["video_id"])["version"]
        self.assertNotEqual(version, before)
        assembly_contract._check_pin({
            "project_id": "show", "episode_id": "ep01", "asset_id": pub["asset_id"], "video_id": pub["video_id"],
            "revision": "v1", "version": version, "sha256": "0" * 64, "role": "source",
        }, "pin")
        schema = json.loads((REPO_ROOT / "schema/assembly.schema.json").read_text())
        self.assertRegex(version, schema["$defs"]["pin"]["properties"]["version"]["pattern"])

    def test_only_the_file_that_was_listed_is_served(self) -> None:
        mod, client = self.api()
        pub = self.publish(self.media("a.mp4", 60.0))
        rev = self.revision(pub["video_id"])
        url = f"{API}/media/{pub['video_id']}?rev={rev['version']}&file={rev['fingerprint']}"
        data = Path(pub["file_path"]).read_bytes()
        self.assertEqual(client.get(url).content, data)
        self.assertEqual(client.get(url, headers={"Range": "bytes=5-14"}).content, data[5:15])
        self.assertEqual(client.get(url, headers={"Range": f"bytes={len(data)}-"}).status_code, 416)
        core = mod._load_core()[3]
        scan = core.scan_catalog

        def scan_then_swap(cfg):
            found = scan(cfg)
            self.replace_in_place(pub["file_path"])
            return found

        for headers in ({}, {"Range": "bytes=0-9"}):
            with mock.patch.object(core, "scan_catalog", scan_then_swap):
                self.assertEqual(client.get(f"{API}/media/{pub['video_id']}", headers=headers).status_code, 410)
        self.replace_in_place(pub["file_path"], change_at=-9)
        self.assertEqual(client.get(url).status_code, 410)

    def test_reviews_from_before_files_were_recorded_keep_working_and_are_caught_up(self) -> None:
        from screening_room import reviews

        old = self.publish(self.media("a.mp4", 60.0), asset_slug="old-cut")
        other = self.publish(self.media("b.mp4", 50.0), asset_slug="other-cut")
        reviews.add_review(self.cfg.reviews_db, video_id=old["video_id"], version=old["version"], decision="approved")
        with sqlite3.connect(self.cfg.reviews_db) as conn:
            conn.execute("DROP TABLE reviewed_files")
        self.assertEqual(self.revision(old["video_id"])["review"], "approved")

        _, client = self.api()
        client.post(f"{API}/reviews", json={**self.watched(other["video_id"]), "decision": "approved"})
        self.assertEqual({key[0] for key in reviews.reviewed_files(self.cfg.reviews_db)}, {old["video_id"], other["video_id"]})
        self.replace_in_place(old["file_path"])
        self.assertIsNone(self.revision(old["video_id"])["review"])
        self.assertEqual(self.revision(other["video_id"])["review"], "approved")

    def test_a_refused_review_records_nothing(self) -> None:
        from screening_room import reviews

        pub = self.publish(self.media("a.mp4", 60.0))
        _, client = self.api()
        self.assertEqual(client.post(f"{API}/reviews", json={**self.watched(pub["video_id"]), "decision": "feedback"}).status_code, 400)
        self.assertEqual(reviews.reviewed_files(self.cfg.reviews_db), {})

    def test_a_note_belongs_to_the_footage_it_was_made_on(self) -> None:
        from screening_room import reviews

        self.declare({"part": "scene_01", "start_s": 0}, {"part": "scene_02", "start_s": 20.333})
        old = self.publish(self.media("a.mp4", 90.0), asset_slug="main-cut")
        cut = self.publish(self.media("b.mp4", 60.0), asset_slug="main-cut")

        def note(pub: dict, text: str, time_s: float) -> None:
            reviews.add_review(self.cfg.reviews_db, video_id=pub["video_id"], version=self.revision(pub["video_id"])["version"],
                               decision="feedback", note=text, time_s=time_s)

        note(old, "old", 30.0)
        note(cut, "well before", 20.33)
        note(cut, "just before", 20.332)
        note(cut, "at the start", 20.333)
        note(cut, "last frame", 60.02)
        note(cut, "nowhere", 75.0)
        placed = {n["note"]: (n["part_id"], n["on_cut"], n["playable"]) for n in self.timeline()["notes"]}
        self.assertEqual(placed, {
            "old": (None, False, True), "well before": ("scene_01", True, True), "just before": ("scene_01", True, True), "at the start": ("scene_02", True, True),
            "last frame": ("scene_02", True, True), "nowhere": (None, True, True),
        })
        Path(old["file_path"]).write_bytes(make_mp4(91.0))
        self.assertFalse(next(n for n in self.timeline()["notes"] if n["note"] == "old")["playable"])


class CutTests(_LibraryCell):
    def test_a_file_named_like_a_part_is_its_clip_and_not_the_cut(self) -> None:
        self.declare({"part": "opening", "start_s": 0}, {"part": "finale", "start_s": 30})
        clip = self.publish(self.media("a.mp4", 200.0), asset_slug="finale")
        view = self.timeline()
        self.assertIsNone(view["cut"])
        self.assertEqual(view["parts"][1]["clip"]["asset_id"], clip["asset_id"])

        # Longer and newer than the cut, and still a clip.
        cut = self.publish(self.media("b.mp4", 60.0), asset_slug="main-cut")
        os.utime(cut["file_path"], (1_000_000, 1_000_000))
        view = self.timeline()
        self.assertEqual(view["cut"]["video_id"], cut["video_id"])
        self.assertEqual(view["parts"][1]["clip"]["asset_id"], clip["asset_id"])

    def test_a_long_raw_take_does_not_push_out_the_named_cut(self) -> None:
        self.publish(self.media("a.mp4", 300.0), asset_slug="scene-04-raw")
        cut = self.publish(self.media("b.mp4", 60.0), asset_slug="main-cut")
        self.assertEqual(self.timeline()["cut"]["video_id"], cut["video_id"])

    def test_a_chapter_can_be_given_a_clip(self) -> None:
        self.declare(chapters=[{"title": "Opening", "start_s": 0}, {"title": "Middle", "start_s": 20}, {"title": "Close", "start_s": 40}])
        self.publish(self.media("a.mp4", 60.0), asset_slug="main-cut")
        part = self.timeline()["parts"][1]
        self.assertEqual(part["kind"], "chapter")
        clip = self.publish(self.media("b.mp4", 20.0), asset_slug="pickup", part=part["id"])
        self.assertEqual(self.timeline()["parts"][1]["clip"]["asset_id"], clip["asset_id"])

    def test_a_cut_with_only_stale_placements_is_one_part(self) -> None:
        self.declare({"part": "scene_01", "start_s": 90}, {"part": "scene_02", "start_s": 120})
        self.publish(self.media("a.mp4", 60.0), asset_slug="main-cut")
        self.assertEqual([(p["kind"], p["start_s"], p["end_s"]) for p in self.timeline()["parts"]], [("cut", 0.0, 60.0)])

    def test_a_part_after_the_last_picture_has_no_inverted_frame_range(self) -> None:
        from screening_room import timing

        self.declare({"part": "scene_01", "start_s": 0}, {"part": "outro", "start_s": 59})
        declared = timing.load_timing(self.cfg.library_root, {"project_id": "show", "meta_dir": str(self.meta_dir)}, "ep01")
        parts, _ = timing.resolve_parts(declared, duration=60.0, fps=30.0, cut_title="Cut", frames=1740)
        self.assertEqual([(p["start_frame"], p["end_frame"]) for p in parts], [(0, 1740), (1740, 1740)])


class PublishTests(_LibraryCell):
    @property
    def assets(self) -> Path:
        return self.cfg.library_root / "projects/show/episodes/ep01/assets"

    def fill(self, entries: int, note: str = "n" * 120) -> dict:
        self.publish(self.media("first.mp4", 5.0), asset_slug="first", title="First", part="scene_01")
        path = self.assets / "asset.json"
        sidecar = json.loads(path.read_text())
        sidecar["files"].update({f"old-{i}-v1.mp4": {"asset_title": f"Old {i}", "note": note, "label": "v1"} for i in range(entries)})
        path.write_text(json.dumps(sidecar, indent=2))
        return sidecar["files"]

    def test_a_long_sidecar_keeps_every_entry_and_is_still_read(self) -> None:
        before = self.fill(1200)
        self.assertGreater((self.assets / "asset.json").stat().st_size, 131072)
        pub = self.publish(self.media("n.mp4", 5.0), asset_slug="next", title="Next one", part="scene_02")
        after = json.loads((self.assets / "asset.json").read_text())["files"]
        self.assertEqual({name: entry for name, entry in after.items() if name in before}, before)
        self.assertEqual(len(after), len(before) + 1)
        from screening_room import catalog

        asset = next(a for a in catalog.build_hierarchy(self.cfg)["assets"] if a["asset_id"] == pub["asset_id"])
        self.assertEqual((asset["title"], asset["part"]), ("Next one", "scene_02"))

    def test_a_sidecar_that_cannot_be_updated_publishes_nothing(self) -> None:
        self.fill(0)
        path = self.assets / "asset.json"
        for text in ("{ not json", "[]", json.dumps({"files": {f"f{i}.mp4": {"note": "n" * 4000} for i in range(300)}})):
            with self.subTest(size=len(text)):
                path.write_text(text)
                names = sorted(p.name for p in self.assets.iterdir())
                with self.assertRaises(ValueError):
                    self.publish(self.media("n.mp4", 5.0), asset_slug="next", title="Next one")
                self.assertEqual(path.read_text(), text)
                self.assertEqual(sorted(p.name for p in self.assets.iterdir()), names)

    def test_a_publish_that_fails_at_the_last_step_leaves_no_trace(self) -> None:
        from screening_room import publisher

        replace = os.replace

        def fail(source, target, *args, **kwargs):
            if str(target).endswith(".mp4"):
                raise OSError("disk full")
            return replace(source, target, *args, **kwargs)

        def attempt() -> None:
            with mock.patch.object(publisher.os, "replace", fail), self.assertRaises(OSError):
                self.publish(self.media("n.mp4", 5.0), asset_slug="next", title="Stale title", part="scene_01")

        attempt()
        self.assertEqual(list(self.assets.iterdir()), [])
        self.fill(3)
        before = (self.assets / "asset.json").read_bytes()
        attempt()
        self.assertEqual((self.assets / "asset.json").read_bytes(), before)
        self.publish(self.media("n.mp4", 5.0), asset_slug="next")
        view = self.timeline()
        self.assertEqual([c["title"] for c in view["cuts"] if "tale" in c["title"]], [])

    def test_without_folder_locks_a_lock_file_does_the_same(self) -> None:
        from screening_room import publisher

        with mock.patch("fcntl.flock", side_effect=OSError("not supported")):
            self.test_publishing_at_once_loses_no_file_and_no_entry()
            before = sorted(p.name for p in self.assets.iterdir())
            (self.assets / publisher.LOCK_NAME).write_text(json.dumps({"pid": os.getpid(), "token": "live"}))
            with mock.patch.object(publisher, "LOCK_WAIT_S", 0.1), self.assertRaisesRegex(RuntimeError, "delete that file"):
                self.publish(self.media("late.mp4", 5.0), asset_slug="late", title="Late")
            self.assertEqual(
                json.loads((self.assets / publisher.LOCK_NAME).read_text())["token"], "live"
            )
            (self.assets / publisher.LOCK_NAME).unlink()
            self.assertEqual(sorted(p.name for p in self.assets.iterdir()), before)

    def test_a_lock_file_left_by_a_dead_publisher_is_recovered(self) -> None:
        from screening_room import publisher

        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        self.assets.mkdir(parents=True, exist_ok=True)
        with mock.patch("fcntl.flock", side_effect=OSError("not supported")):
            (self.assets / publisher.LOCK_NAME).write_text(
                json.dumps({"pid": dead.pid, "token": "crashed"})
            )
            result = self.publish(self.media("revived.mp4", 5.0), asset_slug="revived", title="Revived")
            self.assertNotIn(publisher.LOCK_NAME, [p.name for p in self.assets.iterdir()])
            self.assertNotIn(publisher.RECLAIM_NAME, [p.name for p in self.assets.iterdir()])
            self.assertEqual(result["revision"], "v1")

    def test_recovering_a_stale_lock_never_lets_two_publishers_in(self) -> None:
        from screening_room import publisher

        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        self.assets.mkdir(parents=True, exist_ok=True)
        lock = self.assets / publisher.LOCK_NAME
        lock.write_text(json.dumps({"pid": dead.pid, "token": "crashed"}))
        inside: list[int] = []
        current = 0
        peak = 0
        counter = threading.Lock()
        barrier = threading.Barrier(8)

        def worker() -> None:
            nonlocal current, peak
            barrier.wait()
            with publisher._one_at_a_time(self.assets):
                inside.append(1)
                with counter:
                    current += 1
                    peak = max(peak, current)
                time.sleep(0.02)
                with counter:
                    current -= 1

        with mock.patch("fcntl.flock", side_effect=OSError("not supported")):
            with ThreadPoolExecutor(8) as pool:
                list(pool.map(lambda _: worker(), range(8)))
        self.assertEqual(len(inside), 8)
        self.assertEqual(peak, 1, "two publishers overlapped inside the fallback lock")
        self.assertFalse(lock.exists())
        self.assertFalse((self.assets / publisher.RECLAIM_NAME).exists())

    def test_dead_reclaim_claim_also_never_lets_two_publishers_in(self) -> None:
        from screening_room import publisher

        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        self.assets.mkdir(parents=True, exist_ok=True)
        (self.assets / publisher.LOCK_NAME).write_text(json.dumps({"pid": dead.pid, "token": "crashed"}))
        (self.assets / publisher.RECLAIM_NAME).write_text(f"{dead.pid} deadclaim\n")
        current = peak = 0
        counter = threading.Lock()
        barrier = threading.Barrier(8)
        inside: list[int] = []

        def worker() -> None:
            nonlocal current, peak
            barrier.wait()
            with publisher._one_at_a_time(self.assets):
                inside.append(1)
                with counter:
                    current += 1
                    peak = max(peak, current)
                time.sleep(0.02)
                with counter:
                    current -= 1

        with mock.patch("fcntl.flock", side_effect=OSError("not supported")):
            with ThreadPoolExecutor(8) as pool:
                list(pool.map(lambda _: worker(), range(8)))
        self.assertEqual(len(inside), 8)
        self.assertEqual(peak, 1)
        self.assertEqual([p.name for p in self.assets.iterdir() if p.name.startswith(".")], [])

    def test_create_populated_falls_back_when_hard_links_unsupported(self) -> None:
        from screening_room import publisher

        target = self.assets / "x.lock"
        self.assets.mkdir(parents=True, exist_ok=True)
        with mock.patch.object(os, "link", side_effect=PermissionError(1, "EPERM")):
            self.assertTrue(publisher._create_populated(target, "payload\n"))
        self.assertEqual(target.read_text(), "payload\n")
        with mock.patch.object(os, "link", side_effect=FileExistsError(17, "exists")):
            self.assertFalse(publisher._create_populated(target, "other\n"))
        self.assertEqual(target.read_text(), "payload\n")

    def test_publishing_at_once_loses_no_file_and_no_entry(self) -> None:
        sources = [self.media(f"s{i}.mp4", 5.0 + i) for i in range(12)]
        ready = threading.Barrier(len(sources))

        def publish(i: int) -> dict:
            ready.wait()
            return self.publish(sources[i], asset_slug="same-name", title="Same", note=f"take {i}")

        with ThreadPoolExecutor(len(sources)) as pool:
            done = list(pool.map(publish, range(len(sources))))
        self.assertEqual(sorted(int(d["revision"][1:]) for d in done), list(range(1, len(sources) + 1)))
        entries = json.loads((self.assets / "asset.json").read_text())["files"]
        self.assertEqual(sorted(e["note"] for e in entries.values()), sorted(f"take {i}" for i in range(len(sources))))
        self.assertEqual([p.name for p in self.assets.iterdir() if p.name.startswith(".")], [])

    def test_a_manifest_that_cannot_be_read_is_left_alone_by_a_sync(self) -> None:
        from screening_room import kanban_sync

        path = self.cfg.library_root / "projects/show/project.json"
        path.write_text("{ half written")
        kanban_sync.ensure_project(self.cfg.library_root, "show", title="Show")
        self.assertEqual(path.read_text(), "{ half written")


class CheckedReadTests(_LibraryCell):
    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_pipe_is_refused_without_waiting_for_a_writer(self) -> None:
        from screening_room import kanban_sync

        root = self.cfg.library_root
        for name in ("pipe.json", "pipe.mp4"):
            os.mkfifo(root / name)
        done: list = []
        worker = threading.Thread(daemon=True, target=lambda: done.extend([
            kanban_sync.read_safe_json(root / "pipe.json", root),
            kanban_sync.open_contained(root / "pipe.mp4", root),
        ]))
        worker.start()
        worker.join(5)
        self.assertEqual(done, [{}, None])

    def test_a_folder_swapped_for_a_link_is_not_followed(self) -> None:
        from screening_room import kanban_sync

        root = self.cfg.library_root
        (root / "real").mkdir(parents=True)
        (root / "real/a.json").write_text('{"in": 1}')
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "a.json").write_text('{"secret": 1}')
        path = root / "real/a.json"
        self.assertEqual(kanban_sync.read_safe_json(path, root), {"in": 1})
        real_open = os.open

        def swap() -> None:
            (root / "real").rename(root / "moved")
            (root / "real").symlink_to(outside)

        def restore() -> None:
            (root / "real").unlink()
            (root / "moved").rename(root / "real")

        # Swapped before the folder is opened, before the file in it is, and
        # swapped only for the moment of either: never the file outside.
        for from_folder, name, back in itertools.product({False, kanban_sync.OPENS_FROM_FOLDER}, ("real", "a.json"), (False, True)):
            hits = []

            def opened(target, flags, *args, **kwargs):
                if Path(target).name != name or hits:
                    return real_open(target, flags, *args, **kwargs)
                hits.append(name)
                swap()
                try:
                    return real_open(target, flags, *args, **kwargs)
                finally:
                    if back:
                        restore()

            with self.subTest(from_folder=from_folder, at=name, back=back):
                with mock.patch.object(kanban_sync, "OPENS_FROM_FOLDER", from_folder), mock.patch.object(os, "open", opened):
                    self.assertIn(kanban_sync.read_safe_json(path, root), ({}, {"in": 1}))
                # Without that support the folder is not opened by itself.
                self.assertEqual(bool(hits), from_folder or name == "a.json")
                if hits and not back:
                    restore()
        self.assertEqual(kanban_sync.read_safe_json(path, root), {"in": 1})

    def test_the_catalog_never_lists_a_file_from_outside(self) -> None:
        from screening_room import catalog, kanban_sync

        pub = self.publish(self.media("a.mp4", 60.0))
        assets = Path(pub["file_path"]).parent
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / Path(pub["file_path"]).name).write_bytes(make_mp4(33.0))
        real = kanban_sync.open_contained

        def swapped(path, root):
            assets.rename(assets.with_name("moved"))
            assets.symlink_to(outside)
            try:
                return real(path, root)
            finally:
                assets.unlink()
                assets.with_name("moved").rename(assets)

        with mock.patch.object(kanban_sync, "open_contained", swapped):
            self.assertEqual(catalog.scan_catalog(self.cfg), {})
        self.assertEqual([m["duration_s"] for _, m in catalog.scan_catalog(self.cfg).values()], [60.0])

    def test_a_system_without_positional_reads_finds_the_same(self) -> None:
        from screening_room import catalog, mediaprobe

        self.publish(self.media("a.mp4", 60.0, padding=2_000_000))
        facts = ("version", "fingerprint", "duration_s", "fps")
        expected = [[m[k] for k in facts] for _, m in catalog.scan_catalog(self.cfg).values()]
        mediaprobe._cache.clear()
        mediaprobe._prints.clear()
        with mock.patch.object(mediaprobe, "os", types.SimpleNamespace(**{k: getattr(os, k) for k in dir(os) if k != "pread"})):
            self.assertEqual([[m[k] for k in facts] for _, m in catalog.scan_catalog(self.cfg).values()], expected)
        self.assertEqual(expected[0][2], 60.0)

    def test_a_file_that_grows_after_the_check_is_not_read_past_the_limit(self) -> None:
        from screening_room import kanban_sync

        root = self.cfg.library_root
        path = root / "a.json"
        path.write_text(json.dumps({"k": "v" * 50}))
        real_fdopen = os.fdopen

        def grown(fd, *args, **kwargs):
            path.write_text(json.dumps({"k": "v" * 5000}))
            return real_fdopen(fd, *args, **kwargs)

        with mock.patch.object(os, "fdopen", grown):
            self.assertIsNone(kanban_sync.read_contained(path, root, 100))


class SyncTests(_LibraryCell):
    def setUp(self) -> None:
        super().setUp()
        self.boards = self.tmp / "boards"
        (self.boards / "broken").mkdir(parents=True)
        (self.boards / "broken/kanban.db").write_bytes(b"this is not a database" * 100)
        self.link("broken")
        os.environ["HERMES_SCREENING_KANBAN_BOARDS_DIR"] = str(self.boards)
        self.addCleanup(os.environ.pop, "HERMES_SCREENING_KANBAN_BOARDS_DIR", None)

    def link(self, board: str) -> None:
        path = self.cfg.library_root / "projects/show/project.json"
        path.write_text(json.dumps({"project_id": "show", "title": "Show", "kanban_board": board}))

    def test_a_board_that_cannot_be_read_is_named(self) -> None:
        _, client = self.api()
        body = client.post(f"{API}/sync-kanban", json={}).json()
        self.assertEqual((body["synced"], [f["board"] for f in body["failed"]]), (0, ["broken"]))
        self.assertIn("database", body["failed"][0]["error"])
        # Opening the page still works.
        self.assertEqual(client.get(f"{API}/snapshot").status_code, 200)

    def test_a_board_that_is_missing_or_not_linked_is_named(self) -> None:
        _, client = self.api()
        self.link("missing")
        self.assertEqual(client.post(f"{API}/sync-kanban", json={}).json()["failed"], [{"board": "missing", "error": "no such board"}])
        res = client.post(f"{API}/sync-kanban", params={"board": "other"}, json={"board": "other"})
        self.assertEqual(res.json()["failed"], [{"board": "other", "error": "no project is linked to this board"}])


class SocketTests(_LibraryCell):
    def host(self, allowed):
        chat = types.ModuleType("hermes_cli.web_server_chat")
        setattr(chat, "_ws_auth_ok", allowed)
        package = types.ModuleType("hermes_cli")
        package.__path__ = []
        return mock.patch.dict(sys.modules, {"hermes_cli": package, "hermes_cli.web_server_chat": chat})

    def test_the_event_socket_opens_only_with_the_hosts_credential(self) -> None:
        mod, client = self.api()
        with self.host(lambda ws: ws.query_params.get("token") == "good"):
            for query in ("", "?token=bad"):
                with self.subTest(query=query), self.assertRaises(WebSocketDisconnect) as refused:
                    with client.websocket_connect(f"{API}/events{query}"):
                        pass
                self.assertEqual(refused.exception.code, 1008)
            self.assertEqual(mod._hub._clients, set())
            pub = self.publish(self.media("a.mp4", 60.0))
            with client.websocket_connect(f"{API}/events?token=good") as socket:
                self.assertEqual(client.post(f"{API}/reviews", json={**self.watched(pub["video_id"]), "decision": "approved"}).status_code, 200)
                self.assertEqual(socket.receive_json()["event"], "review.created")

    def test_the_event_socket_stays_closed_when_the_host_cannot_be_asked(self) -> None:
        _, client = self.api()

        def broken(ws):
            raise AttributeError("moved in a newer host")

        absent = mock.patch.dict(sys.modules, {"hermes_cli": None, "hermes_cli.web_server_chat": None})
        for label, patch in (("absent", absent), ("broken", self.host(broken))):
            with self.subTest(label), patch, self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect(f"{API}/events?token=good"):
                    pass


if __name__ == "__main__":
    unittest.main()
