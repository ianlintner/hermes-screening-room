"""Episode timeline: media probe, part timing, clip binding, notes and the API."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import struct
import sys
import tempfile
import time
from typing import Any
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
API = "/api/plugins/screening-room"


def _box(kind: bytes, payload: bytes = b"") -> bytes:
    return struct.pack(">I4s", 8 + len(payload), kind) + payload


def _timed(kind: bytes, timescale: int, duration: int, *, version: int = 0, tail: bytes = b"") -> bytes:
    """An mvhd or mdhd box: version/flags, two times, timescale, duration."""
    if version == 1:
        body = struct.pack(">B3x", 1) + bytes(16) + struct.pack(">IQ", timescale, duration)
    else:
        body = struct.pack(">B3x", 0) + bytes(8) + struct.pack(">II", timescale, duration)
    return _box(kind, body + tail)


def _track(handler: bytes, *, width: int = 0, height: int = 0, timescale: int = 1000,
           duration: int = 0, samples: int = 0, version: int = 0) -> bytes:
    head = bytes(84) if version == 0 else bytes(96)
    # Width and height are 16.16 fixed point at the end of tkhd.
    size_at = 76 if version == 0 else 88
    tkhd_body = bytearray(struct.pack(">B3x", version) + head[4:])
    tkhd_body[size_at:size_at + 8] = struct.pack(">II", width << 16, height << 16)
    stsz = _box(b"stsz", bytes(4) + struct.pack(">II", 0, samples))
    mdia = _box(
        b"mdia",
        _timed(b"mdhd", timescale, duration, version=version)
        + _box(b"hdlr", bytes(8) + handler + bytes(12))
        + _box(b"minf", _box(b"stbl", stsz)),
    )
    return _box(b"trak", _box(b"tkhd", bytes(tkhd_body)) + mdia)


def _turned(data: bytes) -> bytes:
    """The same file with its picture track rotated a quarter turn, as phones write it."""
    at = data.index(b"tkhd") + 4 + 40
    matrix = struct.pack(">9i", 0, 1 << 16, 0, -(1 << 16), 0, 0, 0, 0, 1 << 30)
    return data[:at] + matrix + data[at + 36:]


def make_mp4(seconds: float, *, fps: float = 30.0, width: int = 1920, height: int = 1080,
             audio: bool = True, version: int = 0, moov_first: bool = True, padding: int = 256) -> bytes:
    """A structurally valid ISO BMFF file with no real samples."""
    timescale = 1000
    duration = round(seconds * timescale)
    tracks = _track(b"vide", width=width, height=height, timescale=timescale, duration=duration,
                    samples=round(seconds * fps), version=version)
    if audio:
        tracks += _track(b"soun", timescale=timescale, duration=duration, samples=round(seconds * 43), version=version)
    moov = _box(b"moov", _timed(b"mvhd", timescale, duration, version=version, tail=bytes(80)) + tracks)
    ftyp = _box(b"ftyp", b"isom" + bytes(4) + b"isomiso2")
    mdat = _box(b"mdat", bytes(padding))
    return ftyp + (moov + mdat if moov_first else mdat + moov)


class _Cell(unittest.TestCase):
    """A throwaway Hermes home with its own library and review ledger."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.hermes_home = self.tmp / "hermes_home"
        self.hermes_home.mkdir(parents=True)
        keys = ("HERMES_HOME", "HERMES_SCREENING_LIBRARY_ROOT", "HERMES_SCREENING_REVIEWS_DB")
        self._old_env = {k: os.environ.get(k) for k in keys}
        os.environ["HERMES_HOME"] = str(self.hermes_home)
        os.environ.pop("HERMES_SCREENING_LIBRARY_ROOT", None)
        os.environ.pop("HERMES_SCREENING_REVIEWS_DB", None)
        from screening_room import config, mediaprobe

        mediaprobe._cache.clear()
        self.cfg = config.load_screening_config()
        self.meta_dir = self.tmp / "show" / "packaging"
        self.meta_dir.mkdir(parents=True)

    def tearDown(self) -> None:
        for k, v in self._old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def project(self, project_id: str = "show", **extra) -> None:
        root = self.cfg.library_root / "projects" / project_id
        root.mkdir(parents=True, exist_ok=True)
        (root / "project.json").write_text(json.dumps({
            "project_id": project_id, "title": "The Show", "meta_dir": str(self.meta_dir), **extra,
        }))

    def media(self, name: str, seconds: float, **kwargs) -> Path:
        path = self.tmp / name
        path.write_bytes(make_mp4(seconds, **kwargs))
        return path

    def publish(self, source: Path, *, episode: str = "ep01", project: str = "show", **kwargs) -> dict:
        from screening_room import publisher

        return publisher.publish_asset_file(self.cfg, source_path=source, project_id=project, episode_id=episode, **kwargs)

    def timeline(self, episode: str = "ep01", **kwargs) -> dict:
        from screening_room import timeline

        return timeline.build_episode_timeline(self.cfg, "show", episode, **kwargs)


class MediaProbeTests(_Cell):
    def probe_path(self, path: Path) -> dict:
        """Probe an existing path (including missing/symlinks) like the catalog."""
        from screening_room import kanban_sync, mediaprobe

        fd = kanban_sync.open_contained(path, self.tmp)
        if fd is None:
            return {}
        try:
            return mediaprobe.probe_fd(fd, path, os.fstat(fd))
        finally:
            os.close(fd)

    def probe(self, data: bytes, name: str = "clip.mp4") -> dict:
        """Probe a file the same way the catalog does: through a contained fd."""
        from screening_room import kanban_sync, mediaprobe

        path = self.tmp / name
        path.write_bytes(data)
        fd = kanban_sync.open_contained(path, self.tmp)
        if fd is None:
            return {}
        try:
            return mediaprobe.probe_fd(fd, path, os.fstat(fd))
        finally:
            os.close(fd)

    def test_reads_duration_frame_rate_and_picture_size(self) -> None:
        info = self.probe(make_mp4(12.5, fps=30, width=1080, height=1920))
        self.assertEqual(info["duration_s"], 12.5)
        self.assertEqual(info["fps"], 30.0)
        self.assertEqual(info["frames"], 375)
        self.assertEqual((info["width"], info["height"]), (1080, 1920))
        self.assertTrue(info["has_video"] and info["has_audio"])

    def test_a_rotated_track_reports_the_size_as_shown(self) -> None:
        info = self.probe(_turned(make_mp4(5.0, width=1920, height=1080)))
        self.assertEqual((info["width"], info["height"]), (1080, 1920))

    def test_reads_64_bit_headers_and_a_trailing_moov(self) -> None:
        info = self.probe(make_mp4(600.0, fps=24, version=1, moov_first=False, padding=4096))
        self.assertEqual(info["duration_s"], 600.0)
        self.assertEqual(info["fps"], 24.0)
        self.assertEqual((info["width"], info["height"]), (1920, 1080))

    def test_audio_only_file_has_a_duration_and_no_picture(self) -> None:
        moov = _box(b"moov", _timed(b"mvhd", 1000, 3000) + _track(b"soun", duration=3000, samples=120))
        info = self.probe(_box(b"ftyp", b"M4A " + bytes(4)) + moov, name="voice.m4a")
        self.assertEqual(info["duration_s"], 3.0)
        self.assertFalse(info["has_video"])
        self.assertNotIn("fps", info)
        self.assertNotIn("width", info)

    def test_a_slideshow_track_is_not_a_frame_rate(self) -> None:
        info = self.probe(make_mp4(100.0, fps=0.05))
        self.assertEqual(info["duration_s"], 100.0)
        self.assertNotIn("fps", info)

    def test_anything_it_cannot_read_is_empty_never_an_error(self) -> None:
        good = make_mp4(5.0)
        cases = {
            "empty.mp4": b"",
            "garbage.mp4": os.urandom(4096),
            "truncated.mp4": good[: len(good) // 3],
            "no-moov.mp4": _box(b"ftyp", b"isom") + _box(b"mdat", bytes(64)),
            "zero-timescale.mp4": _box(b"moov", _timed(b"mvhd", 0, 500)),
            "unknown-duration.mp4": _box(b"moov", _timed(b"mvhd", 1000, 0xFFFFFFFF)),
            "oversized-box.mp4": struct.pack(">I4s", 0x7FFFFFFF, b"moov") + bytes(32),
            "tiny-box.mp4": struct.pack(">I4s", 4, b"moov") + bytes(32),
        }
        for name, data in cases.items():
            with self.subTest(name=name):
                self.assertEqual(self.probe(data, name), {})
        self.assertEqual(self.probe(good, "clip.webm"), {})
        self.assertEqual(self.probe_path(self.tmp / "missing.mp4"), {})

    def test_never_follows_a_symlink(self) -> None:
        real = self.media("real.mp4", 4.0)
        link = self.tmp / "link.mp4"
        link.symlink_to(real)
        self.assertEqual(self.probe_path(link), {})
        self.assertEqual(self.probe_path(real)["duration_s"], 4.0)

    def test_a_rewritten_file_is_probed_again(self) -> None:
        path = self.media("clip.mp4", 4.0)
        self.assertEqual(self.probe_path(path)["duration_s"], 4.0)
        path.write_bytes(make_mp4(9.0, padding=512))
        self.assertEqual(self.probe_path(path)["duration_s"], 9.0)
        # The caller's result is a copy: changing it must not poison the cache.
        self.probe_path(path)["duration_s"] = 1.0
        self.assertEqual(self.probe_path(path)["duration_s"], 9.0)

    def test_reads_only_headers_of_a_large_file(self) -> None:
        path = self.tmp / "huge.mp4"
        moov = _box(b"moov", _timed(b"mvhd", 1000, 7000) + _track(b"vide", width=640, height=360, duration=7000, samples=210))
        size = 3 * 1024 ** 3
        with path.open("wb") as fh:
            fh.write(_box(b"ftyp", b"isom"))
            # 64-bit box size, and a hole instead of 3 GiB of samples.
            fh.write(struct.pack(">I4sQ", 1, b"mdat", size))
            fh.seek(size - 16, os.SEEK_CUR)
            fh.write(moov)
        info = self.probe_path(path)
        self.assertEqual(info["duration_s"], 7.0)
        self.assertEqual(info["fps"], 30.0)


class TimingTests(_Cell):
    def test_timestamps(self) -> None:
        from screening_room import timing

        self.assertEqual(timing.parse_timestamp("1:02"), 62.0)
        self.assertEqual(timing.parse_timestamp("01:02:03"), 3723.0)
        self.assertEqual(timing.parse_timestamp(" 0:05.5 "), 5.5)
        self.assertEqual(timing.parse_timestamp(12), 12.0)
        for bad in ("1:75", "1:61:00", "abc", "", None, True, -1, float("nan"), float("inf"), "12"):
            with self.subTest(value=bad):
                self.assertIsNone(timing.parse_timestamp(bad))

    def test_description_chapters_are_the_longest_increasing_run(self) -> None:
        from screening_room import timing

        text = "\n".join([
            "Released at 9:30 on a Tuesday, not a chapter.",
            "",
            "Chapters",
            "0:00 Cold open",
            "- 1:15 — The clue",
            "02:40 | Three checks",
            "10:05 Verdict",
            "",
            "Sources: 3:00 is when the talk starts.",
        ])
        chapters = timing.parse_description_chapters(text)
        self.assertEqual([c["title"] for c in chapters], ["Cold open", "The clue", "Three checks", "Verdict"])
        self.assertEqual([c["start_s"] for c in chapters], [0.0, 75.0, 160.0, 605.0])
        # A lone timestamp, or a list that only goes backwards, is not a chapter list.
        self.assertEqual(timing.parse_description_chapters("1:00 Only one"), [])
        self.assertEqual(timing.parse_description_chapters("5:00 Later\n1:00 Earlier"), [])
        self.assertEqual(timing.parse_description_chapters(None), [])

    def test_part_kinds_and_labels(self) -> None:
        from screening_room import timing

        kinds = {"scene_01": "scene", "ch_02": "card", "outro": "outro", "intro": "intro", "cold-open": "intro",
                 "bumper3": "bumper", "sc-12": "scene", "channel_plug": "scene", "anything": "scene"}
        for part_id, kind in kinds.items():
            with self.subTest(part=part_id):
                self.assertEqual(timing.infer_kind(part_id), kind)
        self.assertEqual(timing.part_label("scene_02", "scene"), "S02")
        self.assertEqual(timing.part_label("ch_11", "card"), "C11")
        self.assertEqual(timing.part_label("outro", "outro"), "Outro")
        self.assertEqual(timing.part_label("chapter_03", "chapter"), "CH03")

    def test_episode_manifest_wins_over_packaging(self) -> None:
        from screening_room import kanban_sync, timing

        self.project()
        ep_dir, _ = kanban_sync.ensure_episode_folder(self.cfg.library_root, "show", "ep01")
        project = kanban_sync.load_projects(self.cfg.library_root)[0]
        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({
            "video_duration_s": 90.0, "video_frames": 2700,
            "parts": [{"part": "scene_01", "start_s": 0}, {"part": "scene_02", "start_s": 40}],
        }))
        got = timing.load_timing(self.cfg.library_root, project, "ep01")
        self.assertEqual(got["source"], "packaging:parts")
        self.assertEqual((got["duration_s"], got["frames"]), (90.0, 2700))
        self.assertEqual([p["id"] for p in got["parts"]], ["scene_01", "scene_02"])

        manifest = json.loads((ep_dir / "episode.json").read_text())
        manifest["timeline"] = {"parts": [{"id": "intro", "start": "0:00"}, {"id": "scene_01", "start": "0:07", "title": "Hook"}]}
        (ep_dir / "episode.json").write_text(json.dumps(manifest))
        got = timing.load_timing(self.cfg.library_root, project, "ep01")
        self.assertEqual(got["source"], "episode:parts")
        self.assertEqual([(p["id"], p["kind"], p["start_s"]) for p in got["parts"]],
                         [("intro", "intro", 0.0), ("scene_01", "scene", 7.0)])

    def test_chapters_file_is_read_only_from_inside_the_project(self) -> None:
        from screening_room import kanban_sync, timing

        self.project()
        project = kanban_sync.load_projects(self.cfg.library_root)[0]
        renders = self.tmp / "show" / "renders" / "ep01"
        renders.mkdir(parents=True)
        (renders / "chapters.json").write_text(json.dumps([
            {"part": "scene_01", "start_frame": 0}, {"part": "ch_02", "start_frame": 900},
        ]))
        outside = self.tmp / "outside.json"
        outside.write_text(json.dumps([{"part": "stolen", "start_s": 0}]))

        def load(chapters_file: str) -> dict:
            (self.meta_dir / "ep01_meta.json").write_text(json.dumps({
                "chapters_file": chapters_file, "description": "0:00 One\n0:30 Two",
            }))
            return timing.load_timing(self.cfg.library_root, project, "ep01")

        got = load("renders/ep01/chapters.json")
        self.assertEqual(got["source"], "packaging:chapters_file")
        self.assertEqual([(p["id"], p["start_frame"]) for p in got["parts"]], [("scene_01", 0), ("ch_02", 900)])
        for escape in ("../outside.json", str(outside), "renders/../../outside.json"):
            with self.subTest(path=escape):
                got = load(escape)
                self.assertEqual(got["parts"], [])
                self.assertEqual(got["source"], "packaging:chapters")
        link = renders / "link.json"
        link.symlink_to(outside)
        self.assertEqual(load("renders/ep01/link.json")["parts"], [])

    def test_parts_are_laid_out_on_the_cut(self) -> None:
        from screening_room import timing

        declared = {
            "parts": [
                {"id": "ch_02", "kind": "card", "title": "", "start_s": None, "start_frame": 900},
                {"id": "scene_01", "kind": "scene", "title": "", "start_s": None, "start_frame": 0},
                {"id": "scene_02", "kind": "scene", "title": "", "start_s": None, "start_frame": 960},
                {"id": "dup", "kind": "scene", "title": "", "start_s": 32.0, "start_frame": None},
                {"id": "outro", "kind": "outro", "title": "", "start_s": 55.0, "start_frame": None},
                {"id": "late", "kind": "scene", "title": "", "start_s": 75.0, "start_frame": None},
            ],
            "chapters": [{"title": "Cold open", "start_s": 0.0}, {"title": "The clue", "start_s": 31.0},
                         {"title": "Never shown", "start_s": 70.0}],
        }
        parts, chapters = timing.resolve_parts(declared, duration=60.0, fps=30.0, cut_title="Main cut")
        self.assertEqual([p["id"] for p in parts], ["scene_01", "ch_02", "scene_02", "outro"])
        self.assertEqual([(p["start_s"], p["end_s"]) for p in parts], [(0.0, 30.0), (30.0, 32.0), (32.0, 55.0), (55.0, 60.0)])
        self.assertEqual([p["index"] for p in parts], [0, 1, 2, 3])
        self.assertEqual([p["label"] for p in parts], ["S01", "C02", "S02", "Outro"])
        # A card is named for the chapter it introduces; an outro keeps its own name.
        self.assertEqual([p["title"] for p in parts], ["Cold open", "The clue", "The clue", "Outro"])
        self.assertEqual([(p["start_frame"], p["end_frame"]) for p in parts], [(0, 900), (900, 960), (960, 1650), (1650, 1800)])
        self.assertEqual([(c["title"], c["end_s"]) for c in chapters], [("Cold open", 31.0), ("The clue", 60.0)])

    def test_without_a_frame_rate_frame_only_parts_are_dropped(self) -> None:
        from screening_room import timing

        declared = {"parts": [{"id": "scene_01", "kind": "scene", "title": "", "start_s": None, "start_frame": 0}], "chapters": []}
        parts, _ = timing.resolve_parts(declared, duration=10.0, fps=None, cut_title="Main cut")
        self.assertEqual([(p["id"], p["kind"], p["end_s"]) for p in parts], [("cut", "cut", 10.0)])

    def test_a_long_line_of_spaces_is_not_slow(self) -> None:
        from screening_room import timing

        started = time.monotonic()
        timing.parse_description_chapters("0:00 a" + " " * 120_000 + "b\n0:10 Next")
        self.assertLess(time.monotonic() - started, 1.0)

    def test_frames_are_converted_between_the_manifest_rate_and_the_cut_rate(self) -> None:
        from screening_room import timing

        declared = {"duration_s": 60.0, "frames": 1800, "chapters": [], "parts": [
            {"id": "scene_01", "kind": "scene", "title": "", "start_s": None, "start_frame": 0},
            {"id": "scene_02", "kind": "scene", "title": "", "start_s": None, "start_frame": 900},
        ]}
        parts, _ = timing.resolve_parts(declared, duration=60.05, fps=60.0, cut_title="Cut", frames=3600)
        self.assertEqual([(p["start_s"], p["start_frame"], p["end_frame"]) for p in parts], [(0.0, 0, 1800), (30.0, 1800, 3600)])

    def test_a_part_used_twice_is_two_parts(self) -> None:
        from screening_room import timing

        rows = timing._clean_parts([{"part": "bumper", "start_s": 20}, {"part": "scene_02", "start_s": 22},
                                    {"part": "bumper", "start_s": 40}, {"part": "scene_02", "start_s": 42}])
        self.assertEqual([(p["id"], p["kind"], timing.part_label(p["id"], p["kind"])) for p in rows], [
            ("bumper", "bumper", "Bumper"), ("scene_02", "scene", "S02"),
            ("bumper.b", "bumper", "Bumper"), ("scene_02.b", "scene", "S02"),
        ])

    def test_packaging_without_timing_does_not_hide_the_other_file(self) -> None:
        from screening_room import timing

        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({"title": "No timing here", "duration_s": 60}))
        (self.meta_dir / "ep01_youtube_meta.json").write_text(json.dumps({"description": "0:00 One\n0:30 Two"}))
        project = {"project_id": "show", "meta_dir": str(self.meta_dir)}
        self.assertEqual(len(timing.load_timing(self.cfg.library_root, project, "ep01")["chapters"]), 2)
        self.assertEqual(timing.load_timing(self.cfg.library_root, project, "ep02"), timing.EMPTY_TIMING)

    def test_nothing_declared(self) -> None:
        from screening_room import timing

        parts, chapters = timing.resolve_parts(timing.EMPTY_TIMING, duration=42.0, fps=None, cut_title="Teaser")
        self.assertEqual([(p["id"], p["title"], p["start_s"], p["end_s"]) for p in parts], [("cut", "Teaser", 0.0, 42.0)])
        self.assertEqual(chapters, [])
        self.assertEqual(timing.resolve_parts(timing.EMPTY_TIMING, duration=None, fps=None, cut_title=None), ([], []))


class TimelineTests(_Cell):
    def declare(self, **meta) -> None:
        self.project()
        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({
            "parts": [
                {"part": "scene_01", "start_s": 0}, {"part": "ch_02", "start_s": 20},
                {"part": "scene_02", "start_s": 22}, {"part": "outro", "start_s": 50},
            ],
            "description": "0:00 Cold open\n0:20 The clue",
            **meta,
        }))

    def test_cut_parts_and_clips(self) -> None:
        self.declare(video_duration_s=60.0)
        cut = self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut", title="Main cut")
        self.publish(self.media("a.mp4", 28.0), asset_slug="scene-02", title="Scene 02 take")
        self.publish(self.media("b.mp4", 29.0), asset_slug="scene-02", title="Scene 02 take")
        self.publish(self.media("c.mp4", 27.0), asset_slug="ep01-scene02-alt")
        still = self.tmp / "frame.png"
        still.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(32))
        self.publish(still, asset_slug="scene_02-keyframe")
        self.publish(self.media("d.mp4", 5.0), asset_slug="teaser")

        view = self.timeline()
        self.assertEqual(view["cut"]["video_id"], cut["video_id"])
        self.assertEqual(view["cut"]["asset_title"], "Main cut")
        self.assertEqual((view["duration_s"], view["fps"], view["frames"]), (60.0, 30.0, 1800))
        self.assertEqual(view["timing"], {"source": "packaging:parts", "declared_duration_s": 60.0, "matches_cut": True})
        self.assertEqual([p["id"] for p in view["parts"]], ["scene_01", "ch_02", "scene_02", "outro"])
        self.assertEqual([p["title"] for p in view["parts"]], ["Cold open", "The clue", "The clue", "Outro"])
        self.assertEqual(view["chapters"][1], {"title": "The clue", "start_s": 20.0, "end_s": 60.0})

        scene = view["parts"][2]
        self.assertEqual(scene["clip"]["title"], "Scene 02 take")
        self.assertEqual([r["revision"] for r in scene["clip"]["revisions"]], ["v2", "v1"])
        self.assertEqual(scene["clip"]["duration_s"], 29.0)
        self.assertEqual([a["title"] for a in scene["related"]], ["ep01 scene02 alt"])
        self.assertEqual(len(scene["stills"]), 1)
        for other in (view["parts"][0], view["parts"][1], view["parts"][3]):
            self.assertIsNone(other["clip"])
            self.assertEqual(other["related"] + other["stills"], [])
        self.assertEqual(view["summary"]["clips_loaded"], 1)
        # Every video in the episode can be laid out as the cut.
        self.assertEqual(len(view["cuts"]), 4)

    def test_a_sidecar_part_wins_over_the_file_name(self) -> None:
        self.declare()
        self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        named = self.publish(self.media("a.mp4", 28.0), asset_slug="scene-02")
        declared = self.publish(self.media("b.mp4", 20.0), asset_slug="pickup-take", part="scene_01", subgroup="pickups")
        self.assertEqual(declared["part"], "scene_01")
        auto = self.publish(self.media("c.mp4", 9.0), part="outro", subgroup="tails")
        self.assertTrue(Path(auto["file_path"]).name.startswith("outro-v1"))

        parts = {p["id"]: p for p in self.timeline()["parts"]}
        self.assertEqual(parts["scene_01"]["clip"]["asset_id"], declared["asset_id"])
        self.assertEqual(parts["scene_02"]["clip"]["asset_id"], named["asset_id"])
        self.assertEqual(parts["outro"]["clip"]["asset_id"], auto["asset_id"])

        # A sidecar that names a part the timeline does not have binds nothing.
        from screening_room import publisher

        with self.assertRaises(ValueError):
            publisher.publish_asset_file(self.cfg, source_path=self.media("e.mp4", 3.0), project_id="show",
                                         episode_id="ep88", part="../escape")
        self.assertFalse((self.cfg.library_root / "projects/show/episodes/ep88").exists())
        self.publish(self.media("f.mp4", 3.0), asset_slug="orphan", part="scene_99", subgroup="orphans")
        parts = {p["id"]: p for p in self.timeline()["parts"]}
        self.assertEqual(sum(1 for p in parts.values() if p["clip"]), 3)

    def test_notes_land_on_the_part_under_them(self) -> None:
        from screening_room import reviews

        self.declare()
        old = self.publish(self.media("main1.mp4", 58.0), asset_slug="main-cut")
        new = self.publish(self.media("main2.mp4", 60.0), asset_slug="main-cut")

        def note(pub: dict, decision: str, text: str, time_s: float | None) -> None:
            reviews.add_review(self.cfg.reviews_db, video_id=pub["video_id"], version=pub["version"],
                               decision=decision, note=text, time_s=time_s, reviewer="ian")

        note(old, "feedback", "old cut: trim the open", 3.0)
        note(new, "feedback", "card is late", 21.0)
        note(new, "feedback", "last frame flashes", 60.0)
        note(new, "approved", "love this beat", 22.0)
        note(new, "approved", "ship it", None)

        view = self.timeline()
        self.assertEqual(view["cut"]["revision"], "v2")
        self.assertEqual(
            [(n["time_s"], n["part_id"], n["decision"], n["on_cut"], n["revision"]) for n in view["notes"]],
            [(3.0, None, "feedback", False, "v1"), (21.0, "ch_02", "feedback", True, "v2"),
             (22.0, "scene_02", "approved", True, "v2"), (60.0, "outro", "feedback", True, "v2")],
        )
        self.assertEqual([n["note"] for n in view["general_notes"]], ["ship it"])
        self.assertEqual({p["id"]: p["note_count"] for p in view["parts"]},
                         {"scene_01": 0, "ch_02": 1, "scene_02": 1, "outro": 1})
        self.assertEqual(view["summary"], {"parts": 4, "clips_loaded": 0, "notes": 4, "notes_on_cut": 3, "open_feedback": 2})

        # Laying out the older revision makes its own note the one on the cut.
        older = self.timeline(video_id=old["video_id"])
        self.assertEqual((older["main"]["video_id"], older["main"]["revision"]), (new["video_id"], "v2"))
        self.assertEqual(older["cut"]["revision"], "v1")
        self.assertFalse(older["cut"]["is_latest"])
        self.assertEqual(older["duration_s"], 58.0)
        self.assertEqual([n["on_cut"] for n in older["notes"]], [True, False, False, False])

    def test_a_note_made_exactly_at_a_part_start_is_on_that_part(self) -> None:
        from screening_room import reviews

        self.declare(parts=[{"part": "scene_01", "start_s": 0}, {"part": "ch_02", "start_s": 20.333}])
        cut = self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        reviews.add_review(self.cfg.reviews_db, video_id=cut["video_id"], version=cut["version"],
                           decision="feedback", note="here", time_s=20.333, reviewer="ian")
        (note,) = self.timeline()["notes"]
        self.assertEqual((note["time_s"], note["part_id"]), (20.333, "ch_02"))
        # From when reviews were kept in hundredths.
        with sqlite3.connect(self.cfg.reviews_db) as conn:
            conn.execute("UPDATE reviews SET time_s = 20.33")
            conn.execute("UPDATE ledger_marks SET value = 2")
        self.assertEqual(self.timeline()["notes"][0]["part_id"], "ch_02")

    def test_timeline_payload_carries_closure_aware_review_state(self) -> None:
        """A published asset must read `published` on the timeline too, not its raw verdict."""
        from screening_room import reviews

        self.declare()
        cut = self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut", title="Main cut")
        clip = self.publish(self.media("a.mp4", 20.0), asset_slug="pickup-take", part="scene_02")
        # A verdict, then the episode goes public after it: closure covers it.
        reviews.add_review(self.cfg.reviews_db, video_id=cut["video_id"], version=cut["version"],
                           decision="feedback", note="tighten", reviewer="ian")
        (self.meta_dir / "ep01_youtube_meta.json").write_text(json.dumps({
            "privacy": "public", "video_id": "abc", "published_at": "2099-01-05T10:00:00Z",
        }))
        view = self.timeline()
        self.assertEqual(view["cut"]["review"], "feedback")
        self.assertEqual(view["cut"]["review_state"], "published")
        cut_view = next(a for a in view["cuts"] if a["asset_id"] == cut["asset_id"])
        self.assertEqual((cut_view["latest_review"], cut_view["review_state"]), ("feedback", "published"))
        latest_rev = cut_view["revisions"][0]
        self.assertEqual((latest_rev["review"], latest_rev["review_state"]), ("feedback", "published"))
        # A clip with no verdict of its own is not inherited from the cut's
        # verdict: it only takes the same wrap-up closure as every other asset.
        clip_view = view["parts"][2]["clip"]
        self.assertEqual(clip_view["asset_id"], clip["asset_id"])
        self.assertEqual(clip_view["review_state"], "published")
        # A file that arrives after the release is new work and stays open.
        (self.meta_dir / "ep01_youtube_meta.json").write_text(json.dumps({
            "privacy": "public", "video_id": "abc", "published_at": "2020-01-05T10:00:00Z",
        }))
        late = self.publish(self.media("late.mp4", 5.0), asset_slug="late-take", title="Late take")
        late_view = next(a for a in self.timeline()["cuts"] if a["asset_id"] == late["asset_id"])
        self.assertEqual((late_view["latest_review"], late_view["review_state"]), (None, "open"))
        # Restore the future release for the older-cut check below.
        (self.meta_dir / "ep01_youtube_meta.json").write_text(json.dumps({
            "privacy": "public", "video_id": "abc", "published_at": "2099-01-05T10:00:00Z",
        }))
        # An older cut keeps its own verdict instead of the latest closure.
        older = self.publish(self.media("main2.mp4", 60.0), asset_slug="main-cut")
        self.assertNotEqual(older["video_id"], cut["video_id"])
        view = self.timeline(video_id=cut["video_id"])
        self.assertEqual(view["cut"]["review_state"], "feedback")
        self.assertFalse(view["cut"]["is_latest"])

    def test_a_part_clip_is_never_the_cut(self) -> None:
        self.declare()
        clip = self.publish(self.media("c.mp4", 40.0), part="scene_02")
        view = self.timeline()
        self.assertIsNone(view["cut"])
        self.assertEqual(view["parts"][2]["clip"]["asset_id"], clip["asset_id"])
        cut = self.publish(self.media("v.mp4", 60.0), asset_slug="ep01")
        os.utime(cut["file_path"], (1_000_000, 1_000_000))
        self.assertEqual(self.timeline()["cut"]["video_id"], cut["video_id"])

    def test_a_declared_clip_beats_a_newer_file_named_like_the_part(self) -> None:
        self.declare()
        self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        declared = self.publish(self.media("a.mp4", 20.0), asset_slug="pickup-take", part="scene_01")
        os.utime(declared["file_path"], (1_000_000, 1_000_000))
        named = self.publish(self.media("b.mp4", 21.0), asset_slug="scene-01")
        part = self.timeline()["parts"][0]
        self.assertEqual(part["clip"]["asset_id"], declared["asset_id"])
        self.assertEqual([a["asset_id"] for a in part["related"]], [named["asset_id"]])

    def test_a_clip_keeps_its_part_on_the_next_revision(self) -> None:
        self.declare()
        self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        self.publish(self.media("a.mp4", 20.0), asset_slug="pickup-take", part="scene_02")
        self.publish(self.media("b.mp4", 21.0), asset_slug="pickup-take")
        self.assertEqual(self.timeline()["parts"][2]["clip"]["latest_revision"], "v2")

    def test_scene_1_does_not_collect_the_takes_of_scene_10(self) -> None:
        self.declare(parts=[{"part": "scene_1", "start_s": 0}, {"part": "scene_10", "start_s": 30}])
        self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        self.publish(self.media("a.mp4", 9.0), asset_slug="scene-10-alt", title="Scene 10 alt")
        self.publish(self.media("b.mp4", 8.0), asset_slug="scene-1-2nd-take", title="Second take")
        one, ten = self.timeline()["parts"]
        self.assertEqual([a["title"] for a in one["related"]], ["Second take"])
        self.assertEqual([a["title"] for a in ten["related"]], ["Scene 10 alt"])

    def test_a_cut_whose_length_cannot_be_read_still_wins_by_name(self) -> None:
        self.project()
        self.publish(self.media("clip.mp4", 6.0), asset_slug="scene-01")
        webm = self.tmp / "main.webm"
        webm.write_bytes(b"\x1aE\xdf\xa3" + bytes(64))
        cut = self.publish(webm, asset_slug="main-cut")
        self.assertEqual(self.timeline()["cut"]["video_id"], cut["video_id"])

    def test_one_absurd_manifest_leaves_every_other_episode_working(self) -> None:
        self.declare(video_duration_s=10**400, video_frames=10**400,
                     parts=[{"part": "scene_01", "start_s": 10**400, "start_frame": 10**400},
                            {"part": "scene_\ud800", "start_s": 0}])
        self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        self.publish(self.media("other.mp4", 60.0), asset_slug="main-cut", episode="ep02")
        json.dumps(self.timeline("ep01"), ensure_ascii=False).encode("utf-8")
        self.assertEqual(self.timeline("ep02")["duration_s"], 60.0)

    def test_picks_the_cut(self) -> None:
        self.project()
        self.publish(self.media("clip.mp4", 6.0), asset_slug="scene-01")
        early = self.publish(self.media("long.mp4", 300.0), asset_slug="rough-assembly")
        self.assertEqual(self.timeline()["cut"]["video_id"], early["video_id"])
        # A name that says "this is the cut" outranks a newer long video.
        master = self.publish(self.media("m.mp4", 280.0), asset_slug="ep01-master")
        os.utime(master["file_path"], (1_000_000, 1_000_000))
        self.assertEqual(self.timeline()["cut"]["asset_id"], master["asset_id"])
        view = self.timeline()
        # Nothing declared: the whole cut is one part, and it never binds a clip.
        self.assertEqual([(p["id"], p["kind"], p["end_s"], p["clip"]) for p in view["parts"]], [("cut", "cut", 280.0, None)])
        self.assertEqual(view["timing"]["source"], "none")
        self.assertIsNone(view["timing"]["matches_cut"])

    def test_a_manifest_timed_for_another_cut_is_flagged(self) -> None:
        self.declare(video_duration_s=45.0)
        self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        view = self.timeline()
        self.assertEqual(view["timing"]["declared_duration_s"], 45.0)
        self.assertIs(view["timing"]["matches_cut"], False)
        self.assertEqual(view["duration_s"], 60.0)

    def test_an_episode_without_video_has_parts_and_no_cut(self) -> None:
        self.declare(video_duration_s=60.0)
        still = self.tmp / "poster.png"
        still.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(32))
        self.publish(still, asset_slug="poster")
        view = self.timeline()
        self.assertIsNone(view["cut"])
        self.assertEqual(view["duration_s"], 60.0)
        self.assertEqual([p["id"] for p in view["parts"]], ["scene_01", "ch_02", "scene_02", "outro"])
        self.assertEqual(view["notes"], [])

    def test_unknown_scopes(self) -> None:
        self.declare()
        cut = self.publish(self.media("main.mp4", 60.0), asset_slug="main-cut")
        other = self.publish(self.media("x.mp4", 9.0), episode="ep02", asset_slug="main-cut")
        still = self.tmp / "frame.png"
        still.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(32))
        image = self.publish(still, asset_slug="frame")
        from screening_room import timeline

        for project, episode, video in (
            ("show", "ep99", None), ("nope", "ep01", None), ("../x", "ep01", None), ("show", "EP01", None),
            ("show", "ep01", other["video_id"]), ("show", "ep01", image["video_id"]), ("show", "ep01", "0" * 16),
        ):
            with self.subTest(project=project, episode=episode, video=video):
                with self.assertRaises(LookupError):
                    timeline.build_episode_timeline(self.cfg, project, episode, video_id=video)
        self.assertEqual(self.timeline(video_id=cut["video_id"])["cut"]["video_id"], cut["video_id"])

    def test_kanban_cards_are_matched_to_the_part_they_name(self) -> None:
        from screening_room import timeline

        parts: list[dict[str, Any]] = [
            {"id": "scene_05", "kind": "scene"}, {"id": "scene_50", "kind": "scene"},
            {"id": "ch_05", "kind": "card"}, {"id": "outro", "kind": "outro"}, {"id": "cut", "kind": "cut"},
        ]
        kanban = {"cards": [
            {"id": "t_1", "title": "[EP16] Scene 05 guest feeds", "status": "done", "assignee": "builder"},
            {"id": "t_2", "title": "Trial: rebuild scene_5 from a scene card", "status": "running"},
            {"id": "t_3", "title": "Scene 50: the long tail", "status": "todo"},
            {"id": "t_4", "title": "Fix the outro sting", "status": "review"},
            {"id": "t_5", "title": "Write the script (scenes 1-6)", "status": "done"},
            {"title": "no id"},
        ]}
        timeline._attach_cards(parts, kanban)
        got = {p["id"]: [c["id"] for c in p["cards"]] for p in parts}
        self.assertEqual(got, {"scene_05": ["t_1", "t_2"], "scene_50": ["t_3"], "ch_05": [], "outro": ["t_4"], "cut": []})
        self.assertEqual(parts[0]["cards"][0], {"id": "t_1", "title": "[EP16] Scene 05 guest feeds", "status": "done", "assignee": "builder"})
        timeline._attach_cards(parts, None)
        self.assertTrue(all(p["cards"] == [] for p in parts))


class CatalogTimelineTests(_Cell):
    def test_catalog_carries_durations_and_the_episode_strip(self) -> None:
        from screening_room import catalog

        self.project()
        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({
            "parts": [{"part": "scene_01", "start_s": 0}, {"part": "ch_02", "start_s": 20}, {"part": "scene_02", "start_s": 22}],
        }))
        self.publish(self.media("main.mp4", 60.0, width=1080, height=1920), asset_slug="main-cut")
        self.publish(self.media("clip.mp4", 6.0), asset_slug="scene-01", part="scene_01", subgroup="clips")
        snap = catalog.build_hierarchy(self.cfg)
        episode = snap["episodes"][0]
        self.assertEqual(episode["cut"]["title"], "main cut")
        self.assertEqual((episode["cut"]["duration_s"], episode["cut"]["width"], episode["cut"]["height"]), (60.0, 1080, 1920))
        self.assertEqual(episode["cut"]["strip"], [
            {"kind": "scene", "start_s": 0.0, "end_s": 20.0},
            {"kind": "card", "start_s": 20.0, "end_s": 22.0},
            {"kind": "scene", "start_s": 22.0, "end_s": 60.0},
        ])
        # The project's episode summary carries the same cut.
        self.assertEqual(snap["projects"][0]["episodes"][0]["cut"], episode["cut"])
        by_title = {a["title"]: a for a in snap["assets"]}
        self.assertEqual(by_title["scene 01"]["part"], "scene_01")
        self.assertIsNone(by_title["main cut"]["part"])
        self.assertEqual(by_title["main cut"]["latest_duration_s"], 60.0)
        self.assertEqual(by_title["main cut"]["revisions"][0]["fps"], 30.0)

    def test_an_episode_of_stills_has_no_cut(self) -> None:
        from screening_room import catalog

        still = self.tmp / "poster.png"
        still.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(32))
        self.publish(still, asset_slug="poster")
        self.assertIsNone(catalog.build_hierarchy(self.cfg)["episodes"][0]["cut"])

    def test_a_video_that_cannot_be_probed_is_still_a_cut(self) -> None:
        from screening_room import catalog

        raw = self.tmp / "legacy.mp4"
        raw.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"A" * 2048)
        self.publish(raw, asset_slug="legacy")
        episode = catalog.build_hierarchy(self.cfg)["episodes"][0]
        self.assertEqual(episode["cut"]["title"], "legacy")
        self.assertIsNone(episode["cut"]["duration_s"])
        self.assertEqual(episode["cut"]["strip"], [])


class TimelineApiTests(_Cell):
    def client(self) -> TestClient:
        spec = importlib.util.spec_from_file_location("hermes_screening_room_api_timeline", REPO_ROOT / "dashboard" / "plugin_api.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        app = FastAPI()
        app.include_router(mod.router, prefix=API)
        return TestClient(app)

    def test_timeline_endpoint(self) -> None:
        from screening_room import reviews

        self.project()
        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({
            "parts": [{"part": "scene_01", "start_s": 0}, {"part": "scene_02", "start_s": 22}],
        }))
        old = self.publish(self.media("main1.mp4", 50.0), asset_slug="main-cut")
        new = self.publish(self.media("main2.mp4", 60.0), asset_slug="main-cut")
        reviews.add_review(self.cfg.reviews_db, video_id=new["video_id"], version=new["version"],
                           decision="feedback", note="tighten", time_s=30.0)
        client = self.client()

        res = client.get(f"{API}/timeline", params={"project": "show", "episode": "ep01"})
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["cut"]["video_id"], new["video_id"])
        self.assertEqual([p["id"] for p in body["parts"]], ["scene_01", "scene_02"])
        self.assertEqual([(n["time_s"], n["part_id"]) for n in body["notes"]], [(30.0, "scene_02")])
        # The same path the review surface already serves for this revision.
        self.assertEqual(Path(body["cut"]["file_path"]), Path(new["file_path"]).resolve())

        res = client.get(f"{API}/timeline", params={"project": "show", "episode": "ep01", "video": old["video_id"]})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["duration_s"], 50.0)

        for params in (
            {"project": "show", "episode": "ep02"},
            {"project": "show", "episode": "ep01", "video": "f" * 16},
            {"project": "..", "episode": "ep01"},
        ):
            with self.subTest(params=params):
                self.assertEqual(client.get(f"{API}/timeline", params=params).status_code, 404)
        self.assertEqual(client.get(f"{API}/timeline", params={"project": "show"}).status_code, 422)

        snap = client.get(f"{API}/snapshot").json()
        self.assertEqual(len(snap["episodes"][0]["cut"]["strip"]), 2)

    def test_agent_tools(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "hermes_screening_room_plugin_timeline", REPO_ROOT / "__init__.py",
            submodule_search_locations=[str(REPO_ROOT)],
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules["hermes_screening_room_plugin_timeline"] = mod
        spec.loader.exec_module(mod)
        tools: dict = {}

        class Ctx:
            def get_config(self, key, default=None):
                return default

            def register_tool(self, *, name, toolset, schema, handler):
                tools[name] = (schema, handler)

            def register_hook(self, *args, **kwargs):
                pass

            def register_skill(self, *args, **kwargs):
                pass

            def register_cli_command(self, *args, **kwargs):
                pass

        mod.register(Ctx())
        schema, get_timeline = tools["screening_get_timeline"]
        self.assertEqual(schema["parameters"]["required"], ["episode_id"])
        publish_schema, publish = tools["screening_publish_asset"]
        self.assertIn("part", publish_schema["parameters"]["properties"])

        self.project()
        (self.meta_dir / "ep01_meta.json").write_text(json.dumps({
            "parts": [{"part": "scene_01", "start_s": 0}, {"part": "scene_02", "start_s": 22}],
        }))
        json.loads(publish({"source_path": str(self.media("main.mp4", 60.0)), "project_id": "show",
                            "episode_id": "ep01", "asset_slug": "main-cut"}))
        clip = json.loads(publish({"source_path": str(self.media("clip.mp4", 30.0)), "project_id": "show",
                                   "episode_id": "ep01", "part": "scene_02"}))
        self.assertEqual(clip["part"], "scene_02")

        # The episode slug is unique, so the project can be left out.
        view = json.loads(get_timeline({"episode_id": "ep01"}))
        self.assertEqual(view["project_id"], "show")
        self.assertEqual(view["parts"][1]["clip"]["asset_id"], clip["asset_id"])
        self.assertEqual(view["summary"]["clips_loaded"], 1)

        self.assertIn("error", json.loads(get_timeline({})))
        self.assertIn("error", json.loads(get_timeline({"episode_id": "ep77"})))
        self.assertIn("error", json.loads(get_timeline({"project_id": "show", "episode_id": "ep01", "video_id": "0" * 16})))
        json.loads(publish({"source_path": str(self.media("x.mp4", 5.0)), "project_id": "other", "episode_id": "ep01"}))
        self.assertIn("project_id is required", json.loads(get_timeline({"episode_id": "ep01"}))["error"])
        # A default project that lacks the episode must not hide the one that has it.
        os.environ["HERMES_SCREENING_DEFAULT_PROJECT"] = "show"
        self.addCleanup(os.environ.pop, "HERMES_SCREENING_DEFAULT_PROJECT", None)
        json.loads(publish({"source_path": str(self.media("z.mp4", 5.0)), "project_id": "other", "episode_id": "ep05"}))
        for name in ("screening_get_timeline", "screening_get_episode"):
            self.assertEqual(json.loads(tools[name][1]({"episode_id": "ep05"}))["project_id"], "other")
            self.assertEqual(json.loads(tools[name][1]({"episode_id": "ep01"}))["project_id"], "show")
        self.assertIn("error", json.loads(publish({"source_path": str(self.media("y.mp4", 5.0)), "project_id": "show",
                                                   "episode_id": "ep01", "part": "bad part!"})))


if __name__ == "__main__":
    unittest.main()
