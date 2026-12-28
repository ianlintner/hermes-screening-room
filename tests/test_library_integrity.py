"""What the library promises: a review stays with its file, publishing loses
nothing, only checked files are read, and a failed sync says so."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import threading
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
                body = {"video_id": pub["video_id"], "version": opened["version"], "decision": "approved"}
                self.assertEqual(client.post(f"{API}/reviews", json=body).status_code, 200)
                self.assertEqual(self.revision(pub["video_id"])["review"], "approved")

                self.replace_in_place(pub["file_path"])
                replaced = self.revision(pub["video_id"])
                self.assertIsNone(replaced["review"])
                self.assertNotEqual(replaced["version"], opened["version"])
                # A form still open on the old file cannot review the new one.
                self.assertEqual(client.post(f"{API}/reviews", json=body).status_code, 409)
                self.assertEqual(client.post(f"{API}/reviews", json={**body, "version": replaced["version"], "decision": "feedback", "note": "no"}).status_code, 200)
                self.assertEqual(self.revision(pub["video_id"])["review"], "feedback")

                # The file that was approved is still approved, from a backup too.
                shutil.copy2(keep, pub["file_path"])
                self.assertEqual(self.revision(pub["video_id"])["review"], "approved")

    def test_reviews_from_before_files_were_recorded_keep_working_and_are_caught_up(self) -> None:
        from screening_room import reviews

        old = self.publish(self.media("a.mp4", 60.0), asset_slug="old-cut")
        other = self.publish(self.media("b.mp4", 50.0), asset_slug="other-cut")
        reviews.add_review(self.cfg.reviews_db, video_id=old["video_id"], version=old["version"], decision="approved")
        with sqlite3.connect(self.cfg.reviews_db) as conn:
            conn.execute("DROP TABLE reviewed_files")
        self.assertEqual(self.revision(old["video_id"])["review"], "approved")

        _, client = self.api()
        client.post(f"{API}/reviews", json={"video_id": other["video_id"], "decision": "approved"})
        self.assertEqual({key[0] for key in reviews.reviewed_files(self.cfg.reviews_db)}, {old["video_id"], other["video_id"]})
        self.replace_in_place(old["file_path"])
        self.assertIsNone(self.revision(old["video_id"])["review"])
        self.assertEqual(self.revision(other["video_id"])["review"], "approved")

    def test_a_refused_review_records_nothing(self) -> None:
        from screening_room import reviews

        pub = self.publish(self.media("a.mp4", 60.0))
        _, client = self.api()
        self.assertEqual(client.post(f"{API}/reviews", json={"video_id": pub["video_id"], "decision": "feedback"}).status_code, 400)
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
        note(cut, "just before", 20.331)
        note(cut, "at the start", 20.333)
        note(cut, "last frame", 60.02)
        note(cut, "nowhere", 75.0)
        placed = {n["note"]: (n["part_id"], n["on_cut"], n["playable"]) for n in self.timeline()["notes"]}
        self.assertEqual(placed, {
            "old": (None, False, True), "just before": ("scene_01", True, True), "at the start": ("scene_02", True, True),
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
        from screening_room import kanban_sync, mediaprobe

        root = self.cfg.library_root
        for name in ("pipe.json", "pipe.mp4"):
            os.mkfifo(root / name)
        done: list = []
        worker = threading.Thread(daemon=True, target=lambda: done.extend([
            kanban_sync.read_safe_json(root / "pipe.json", root), mediaprobe.probe_media(root / "pipe.mp4"),
            mediaprobe.fingerprint(root / "pipe.mp4", (root / "pipe.mp4").stat()),
        ]))
        worker.start()
        worker.join(5)
        self.assertEqual(done, [{}, {}, ""])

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

        def swapped(target, flags, *args, **kwargs):
            if str(target).endswith("a.json"):
                (root / "real").rename(root / "moved")
                (root / "real").symlink_to(outside)
            return real_open(target, flags, *args, **kwargs)

        with mock.patch.object(os, "open", swapped):
            self.assertEqual(kanban_sync.read_safe_json(path, root), {})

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

    def test_only_the_file_that_was_checked_is_probed(self) -> None:
        from screening_room import mediaprobe

        path = self.media("a.mp4", 60.0)
        checked = path.stat()
        other = self.media("b.mp4", 30.0)
        os.replace(other, path)
        self.assertEqual(mediaprobe.probe_media(path, checked), {})
        self.assertEqual(mediaprobe.fingerprint(path, checked), "")
        self.assertEqual(mediaprobe.probe_media(path, path.stat())["duration_s"], 30.0)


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
                client.post(f"{API}/reviews", json={"video_id": pub["video_id"], "decision": "approved"})
                self.assertEqual(socket.receive_json()["event"], "review.created")


if __name__ == "__main__":
    unittest.main()
