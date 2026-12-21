"""Tests for versioned, guarded assembly storage and tools (synthetic data only)."""
from __future__ import annotations

import copy
import hashlib
import importlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest import mock
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from screening_room import assembly_contract as ac  # noqa: E402
from screening_room import assembly_store as store  # noqa: E402
from screening_room import assembly_tools as tools  # noqa: E402
from screening_room import catalog  # noqa: E402
from screening_room.config import load_screening_config  # noqa: E402

FIXTURES = REPO_ROOT / "tests" / "fixtures"


def _load_fixture(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))


def _load_plugin_module():
    spec = importlib.util.spec_from_file_location(
        "hermes_screening_room_plugin", REPO_ROOT / "__init__.py",
        submodule_search_locations=[str(REPO_ROOT)],
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class AssemblyStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.home = self.root / "home"
        self.library = self.root / "library"
        assets = self.library / "projects" / "demo" / "episodes" / "pilot" / "assets"
        assets.mkdir(parents=True)
        self.clip = assets / "main-v1.mp4"
        self.clip.write_bytes(b"synthetic clip bytes for digest\n" * 8)
        self.foreign = assets / "foreign-v1.mp4"
        self.foreign.write_bytes(b"another synthetic clip\n")
        env = mock.patch.dict(
            os.environ,
            {
                "HERMES_HOME": str(self.home),
                "HERMES_SCREENING_LIBRARY_ROOT": str(self.library),
            },
        )
        env.start()
        self.addCleanup(env.stop)
        self.cfg = load_screening_config()
        cat = catalog.scan_catalog(self.cfg)
        entry = next((k, m) for k, (_, m) in cat.items() if m["filename"] == "main-v1.mp4")
        self.video_id, self.meta = entry
        self.asset_id = self.meta["asset_id"]
        self.sha = hashlib.sha256(self.clip.read_bytes()).hexdigest()
        self.pin = {
            "project_id": "demo",
            "episode_id": "pilot",
            "asset_id": self.asset_id,
            "video_id": self.video_id,
            "revision": "v1",
            "version": self.meta["version"],
            "sha256": self.sha,
            "role": "source",
        }

    def _part(self, part_id: str = "a") -> dict:
        part = copy.deepcopy(_load_fixture("assembly")["placements"][0])
        part["id"] = part_id
        part["takes"][0]["id"] = "blue"
        part["takes"][0]["clip"] = copy.deepcopy(self.pin)
        part["selected"] = "blue"
        part["frames"] = 60
        part["keyframes"] = [
            {"role": "sample", "image": None, "offset": 10, "take_id": "blue"}
        ]
        return part

    def _seed(self) -> dict:
        return store.commit(
            "demo",
            "pilot",
            base_id=None,
            operation_id="init",
            reason="Synthetic initial assembly",
            author_card="card-init",
            fps={"num": 30, "den": 1},
            ops=[{"op": "insert", "part": self._part("a")}, {"op": "insert", "part": self._part("b")}],
        )

    def _op(self, op_id: str, base_id: str, op: dict) -> dict:
        return store.commit(
            "demo",
            "pilot",
            base_id=base_id,
            operation_id=op_id,
            reason="Synthetic edit",
            author_card="card-edit",
            fps={"num": 30, "den": 1},
            ops=[op],
        )

    # --- writer guard / read-only -----------------------------------------
    def test_writer_env_guard_and_no_schema_on_read(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            os.environ["HERMES_HOME"] = str(self.home)
            self.assertFalse(store.writer_enabled())
            with self.assertRaises(store.WriterDisabled):
                store.init_db()
        self.assertFalse(store.db_path().exists())
        with self.assertRaises(store.NotFound):
            store.get_assembly("demo", "pilot")
        self.assertFalse(store.db_path().exists(), "read must not create the database")

    def test_writer_env_non_one_rejected(self) -> None:
        for value in ("0", "true", "yes", "2", ""):
            with mock.patch.dict(os.environ, {store.WRITER_ENV: value}):
                self.assertFalse(store.writer_enabled())
                with self.assertRaises(store.WriterDisabled):
                    self._seed()

    # --- basic revisioning -------------------------------------------------
    def test_head_and_diff_reads(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            first = self._seed()
            self.assertEqual(first["revision_id"], "r1")
            self.assertIsNone(first["parent_id"])
            head = store.get_assembly("demo", "pilot")
            self.assertEqual(head, first)
            by_id = store.get_assembly("demo", "pilot", "r1")
            self.assertEqual(by_id, first)
            self.assertEqual(store.head_id("demo", "pilot"), "r1")
            changed = copy.deepcopy(self._part("b"))
            other = copy.deepcopy(changed["takes"][0])
            other["id"] = "green"
            changed["takes"].append(other)
            changed["selected"] = "green"
            changed["keyframes"] = []
            second = self._op("clear-b", "r1", {"op": "replace", "part": changed})
            self.assertEqual(second["revision_id"], "r2")
            self.assertEqual(second["parent_id"], "r1")
            self.assertEqual(store.head_id("demo", "pilot"), "r2")
            diff = store.diff("demo", "pilot", "r1", "r2")
            self.assertEqual(
                diff, {"changes": [{"id": "b", "fields": ["keyframes", "selected", "takes"]}]}
            )
            self.assertEqual(store.get_assembly("demo", "pilot", "r1"), first)

    def test_unknown_revision_and_foreign_scope(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            self._seed()
            with self.assertRaises(store.NotFound):
                store.get_assembly("demo", "pilot", "r99")
            with self.assertRaises(store.NotFound):
                store.get_assembly("other", "pilot")
            with self.assertRaises(store.NotFound):
                store.diff("demo", "pilot", "r1", "r99")

    # --- compare-and-swap, replay, rollback --------------------------------
    def test_all_tagged_operations_are_applied(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            part_c = self._part("c")
            with_id = self._op("insert-c", "r1", {"op": "insert", "part": part_c})
            self.assertEqual([p["id"] for p in with_id["placements"]], ["a", "b", "c"])
            # move to head (after_id null)
            moved = self._op("move-a", "r2", {"op": "move", "id": "a", "after_id": None})
            self.assertEqual([p["id"] for p in moved["placements"]], ["b", "c", "a"])
            # set_take installs a new local take and selects it
            new_take = copy.deepcopy(self.pin)
            take = {
                "id": "extra", "clip": new_take, "recipe_sha256": None,
                "audio": "silent", "mix_sha256": None, "inputs": [],
            }
            taken = self._op("take-b", "r3", {"op": "set_take", "id": "b", "take": take})
            part_b = next(p for p in taken["placements"] if p["id"] == "b")
            self.assertEqual(part_b["selected"], "extra")
            self.assertEqual(len(part_b["takes"]), 2)
            # set_frames replaces the timeline of a placement
            frames = [{"role": "poster", "image": None, "offset": 2, "take_id": "extra"}]
            framed = self._op("frames-b", "r4", {"op": "set_frames", "id": "b", "keyframes": frames})
            part_b = next(p for p in framed["placements"] if p["id"] == "b")
            self.assertEqual(part_b["keyframes"], frames)
            # insert respects after_id
            after = self._op("insert-d", "r5", {
                "op": "insert", "part": self._part("d"), "after_id": "b",
            })
            order = [p["id"] for p in after["placements"]]
            self.assertEqual(order[order.index("b") + 1], "d")

    def test_per_asset_allocation_is_serialized_across_connections(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            first = self._op("alloc-a", base["revision_id"], {"op": "remove", "id": "b"})
            second = self._op("alloc-b", first["revision_id"], {"op": "remove", "id": "a"})
            self.assertEqual((first["revision_id"], second["revision_id"]), ("r2", "r3"))
            # Each commit opens its own immediate transaction; the allocation
            # counter records the highest revision for this asset.
            with store.read_conn() as conn:
                allocation = conn.execute(
                    "SELECT last_revision FROM allocations WHERE asset_id=?", (self.asset_id,)
                ).fetchone()
            self.assertEqual(allocation["last_revision"], 2)

    def test_two_writers_same_base_exactly_one_wins(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            winners: list[str] = []
            losers: list[str] = []
            barrier = threading.Barrier(2)

            def attempt(name: str, part_id: str, op_id: str) -> None:
                try:
                    barrier.wait(timeout=10)
                    result = self._op(op_id, base["revision_id"], {"op": "remove", "id": part_id})
                    winners.append(result["revision_id"])
                except store.StoreError as exc:
                    losers.append(type(exc).__name__)

            threads = [
                threading.Thread(target=attempt, args=("first", "a", "edit-a")),
                threading.Thread(target=attempt, args=("second", "b", "edit-b")),
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=20)
            self.assertEqual(len(winners), 1)
            self.assertEqual(len(losers), 1)
            self.assertEqual(losers[0], "StaleParent")
            with store.read_conn() as conn:
                count = conn.execute("SELECT COUNT(*) FROM revisions").fetchone()[0]
            self.assertEqual(count, 2, "exactly one new revision row")

    def test_retry_is_noop_and_payload_reuse_conflicts(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            op = {"op": "remove", "id": "b"}
            first = self._op("drop-b", base["revision_id"], op)
            again = self._op("drop-b", base["revision_id"], op)
            self.assertEqual(first, again)
            with store.read_conn() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM revisions").fetchone()[0], 2)
            with self.assertRaises(store.Conflict):
                self._op("drop-b", base["revision_id"], {"op": "remove", "id": "a"})

    def test_stale_parent_rejected(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            first = self._seed()
            second = self._op("next", first["revision_id"], {"op": "remove", "id": "b"})
            with self.assertRaises(store.StaleParent):
                self._op("stale", first["revision_id"], {"op": "remove", "id": "a"})
            self.assertEqual(store.head_id("demo", "pilot"), second["revision_id"])

    def test_invalid_batch_rolls_back(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            bad_ops = [
                {"op": "remove", "id": "a"},
                {"op": "insert", "part": self._part("a")},
                {"op": "remove", "id": "missing"},
            ]
            with self.assertRaises(store.InvalidOperation):
                store.commit(
                    "demo", "pilot", base_id=base["revision_id"], operation_id="bad",
                    reason="Synthetic bad batch", author_card="card-edit",
                    fps={"num": 30, "den": 1}, ops=bad_ops,
                )
            self.assertEqual(store.head_id("demo", "pilot"), "r1")
            with self.assertRaises(store.InvalidOperation):
                store.commit(
                    "demo", "pilot", base_id=base["revision_id"], operation_id="too-many",
                    reason="Synthetic long batch", author_card="card-edit",
                    fps={"num": 30, "den": 1},
                    ops=[{"op": "remove", "id": "b"}] * 129,
                )
            with store.read_conn() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM revisions").fetchone()[0], 1)
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM operations").fetchone()[0], 1)

    def test_injected_crash_rolls_back(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            def boom():
                raise RuntimeError("injected crash")
            with mock.patch.object(store, "crash_hook", boom):
                with self.assertRaisesRegex(RuntimeError, "injected crash"):
                    self._op("crash", base["revision_id"], {"op": "remove", "id": "a"})
            self.assertEqual(store.head_id("demo", "pilot"), "r1")
            with store.read_conn() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM revisions").fetchone()[0], 1)
            # operation id is free again after rollback
            self._op("crash", "r1", {"op": "remove", "id": "a"})
            self.assertEqual(store.head_id("demo", "pilot"), "r2")

    def test_malicious_operation_batch_rejected(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            cases = [
                [{"op": "drop", "id": "a"}],
                [{"op": "remove", "id": "../a"}],
                [{"op": "insert", "part": "not-an-object"}],
                [{"id": "a"}],
                [{"op": "set_take", "id": "a", "take": {"oops": 1}}],
                [{"op": "set_frames", "id": "a", "keyframes": [{"bad": 1}]}],
                [{"op": "move", "id": "a", "after_id": "missing"}],
                [{"op": "insert", "part": self._part("a"), "after_id": "missing"}],
            ]
            for index, ops in enumerate(cases):
                with self.assertRaises((store.InvalidOperation, store.Conflict)):
                    store.commit(
                        "demo", "pilot", base_id=base["revision_id"],
                        operation_id=f"evil-{index}", reason="Synthetic malicious batch",
                        author_card="card-edit", fps={"num": 30, "den": 1}, ops=ops,
                    )
            self.assertEqual(store.head_id("demo", "pilot"), "r1")

    # --- pin verification --------------------------------------------------
    def test_changed_version_same_size_rejected(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            self._seed()
            original = self.clip.read_bytes()
            self.clip.write_bytes(b"X" + original[1:])  # identical size, new version+hash
            self.assertNotEqual(catalog.scan_catalog(self.cfg)[self.video_id][1]["version"], self.pin["version"])
            part = self._part("c")
            with self.assertRaises(store.PinVerifyError):
                self._op("tampered", "r1", {"op": "insert", "part": part})

    def test_path_escape_and_symlink_rejected(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            self._seed()
            outside = self.root / "outside-v1.mp4"
            outside.write_bytes(self.clip.read_bytes())
            escape = copy.deepcopy(self.pin)
            escape["video_id"] = "deadbeefdeadbeef"
            part = self._part("c")
            part["takes"][0]["clip"] = escape
            with self.assertRaises(store.PinVerifyError):
                self._op("escape", "r1", {"op": "insert", "part": part})
            link = self.clip.parent / "linked-v1.mp4"
            try:
                os.symlink(outside, link)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks unavailable")  # pragma: no cover
            cat = catalog.scan_catalog(self.cfg)
            link_meta = next((m for _, m in cat.values() if m["filename"] == "linked-v1.mp4"), None)
            self.assertIsNone(link_meta, "catalog must ignore symlinks")

    def test_foreign_scope_pin_rejected(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            self._seed()
            part = self._part("c")
            part["takes"][0]["clip"]["project_id"] = "another"
            with self.assertRaises(store.StoreError):
                self._op("foreign", "r1", {"op": "insert", "part": part})

    # --- receipts ----------------------------------------------------------
    def _receipt(self, assembly: dict) -> dict:
        receipt = _load_fixture("receipt")
        receipt["assembly_sha256"] = ac.canonical_digest(assembly)
        total = sum(part["frames"] or 0 for part in assembly["placements"])
        ranges = []
        cursor = 0
        for part in assembly["placements"]:
            take = next(t for t in part["takes"] if t["id"] == part["selected"])
            length = part["frames"]
            ranges.append({
                "id": part["id"],
                "start": cursor,
                "end": cursor + length,
                "input_sha256": take["clip"]["sha256"] if take["clip"] else take["recipe_sha256"],
            })
            cursor += length
        receipt["ranges"] = ranges
        receipt["frames"] = total
        runs = [{"frame": 0, "pts": 0, "step": 1}]
        for key in ("master", "review"):
            receipt[key] = copy.deepcopy(_load_fixture("receipt")[key])
            receipt[key]["runs"] = copy.deepcopy(runs)
            receipt[key]["media"]["project_id"] = "demo"
            receipt[key]["media"]["episode_id"] = "pilot"
        return receipt

    def test_attach_build_is_bound_and_never_advances_head(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            self._seed()
            part = self._part("c")
            head = self._op("add-c", "r1", {"op": "insert", "part": part})
            receipt = self._receipt(head)
            result = store.attach_build("demo", "pilot", head["revision_id"], receipt)
            self.assertEqual(result, receipt)
            self.assertEqual(store.head_id("demo", "pilot"), "r2")
            self.assertEqual(store.get_assembly("demo", "pilot", "r1")["placements"][0]["takes"][0]["clip"]["sha256"], self.sha)
            builds = store.list_builds("demo", "pilot", "r2")
            self.assertEqual(len(builds), 1)
            self.assertEqual(builds[0]["job_id"], receipt["job_id"])
            # replay is a no-op
            store.attach_build("demo", "pilot", "r2", receipt)
            self.assertEqual(len(store.list_builds("demo", "pilot", "r2")), 1)

    def test_attach_build_rejects_tampered_or_stale(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            self._seed()
            receipt = self._receipt(store.get_assembly("demo", "pilot"))
            with self.assertRaises(store.Conflict):
                store.attach_build("demo", "pilot", "r1", {**receipt, "frames": 59})
            head = self._op("add-c", "r1", {"op": "insert", "part": self._part("c")})
            with self.assertRaises(store.Conflict):
                store.attach_build("demo", "pilot", head["revision_id"], receipt)
            self.clip.write_bytes(b"changed content with identical size!!!!!!!!!!"[: len(self.clip.read_bytes())])
            with self.assertRaises(store.PinVerifyError):
                store.attach_build("demo", "pilot", "r1", receipt)

    # --- tool surface / guarded registration ------------------------------
    def test_tool_signatures_and_no_write_profile(self) -> None:
        self.assertFalse(tools.writer_enabled())
        self.assertEqual(
            tools.ASSEMBLY_TOOL_NAMES,
            {"assembly_get", "assembly_diff", "assembly_commit", "assembly_attach_build"},
        )
        mod = _load_plugin_module()

        class Ctx:
            def __init__(self) -> None:
                self.tools: dict[str, object] = {}

            def get_config(self, key, default=None):
                return default

            def register_tool(self, *, name, toolset, schema, handler):
                self.tools[name] = handler

            def register_hook(self, name, cb):
                pass

            def register_skill(self, name, path, description=""):
                pass

            def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""):
                pass

        ctx = Ctx()
        mod.register(ctx)
        self.assertFalse(tools.ASSEMBLY_TOOL_NAMES & set(ctx.tools))
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            guarded = Ctx()
            mod.register(guarded)
        self.assertTrue(tools.ASSEMBLY_TOOL_NAMES <= set(guarded.tools))
        with mock.patch.dict(os.environ, {}, clear=True):
            os.environ["HERMES_HOME"] = str(self.home)
            denied = json.loads(guarded.tools["assembly_commit"]({
                "project_id": "demo", "episode_id": "pilot", "operation_id": "x",
                "reason": "Synthetic", "author_card": "c", "fps": {"num": 30, "den": 1}, "ops": [],
            }))
            self.assertIn("error", denied)
            self.assertFalse(store.db_path().exists())

    def test_tool_handlers_commit_get_diff_and_attach(self) -> None:
        class Ctx:
            def __init__(self): self.tools = {}
            def get_config(self, k, d=None): return d
            def register_tool(self, *, name, toolset, schema, handler): self.tools[name] = handler
            def register_hook(self, name, cb): pass
            def register_skill(self, name, path, description=""): pass
            def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""): pass

        mod = _load_plugin_module()
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            ctx = Ctx()
            mod.register(ctx)
            t = ctx.tools
            created = json.loads(t["assembly_commit"]({
                "project_id": "demo", "episode_id": "pilot", "operation_id": "init",
                "reason": "Synthetic", "author_card": "c", "fps": {"num": 30, "den": 1},
                "ops": [{"op": "insert", "part": self._part("a")}],
            }))
            self.assertEqual(created["revision_id"], "r1")
            head = json.loads(t["assembly_get"]({"project_id": "demo", "episode_id": "pilot"}))
            self.assertEqual(head, created)
            changed = self._part("a")
            changed["title"] = "Renamed synthetic scene"
            second = json.loads(t["assembly_commit"]({
                "project_id": "demo", "episode_id": "pilot", "base_id": "r1",
                "operation_id": "rename", "reason": "Synthetic", "author_card": "c",
                "fps": {"num": 30, "den": 1},
                "ops": [{"op": "replace", "part": changed}],
            }))
            self.assertEqual(second["revision_id"], "r2")
            diff = json.loads(t["assembly_diff"]({
                "project_id": "demo", "episode_id": "pilot", "base_id": "r1", "target_id": "r2",
            }))
            self.assertEqual(diff["changes"], [{"id": "a", "fields": ["title"]}])


class ReviewFixRegressionTests(unittest.TestCase):
    """Regressions for the independent review findings on PR #2 @ 4d2c6f7."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.home = self.root / "home"
        self.library = self.root / "library"
        assets = self.library / "projects" / "demo" / "episodes" / "pilot" / "assets"
        assets.mkdir(parents=True)
        self.clip = assets / "main-v1.mp4"
        self.clip.write_bytes(b"synthetic clip bytes for digest\n" * 8)
        env = mock.patch.dict(
            os.environ,
            {
                "HERMES_HOME": str(self.home),
                "HERMES_SCREENING_LIBRARY_ROOT": str(self.library),
            },
        )
        env.start()
        self.addCleanup(env.stop)
        self.cfg = load_screening_config()
        cat = catalog.scan_catalog(self.cfg)
        entry = next((k, m) for k, (_, m) in cat.items() if m["filename"] == "main-v1.mp4")
        self.video_id, self.meta = entry
        self.asset_id = self.meta["asset_id"]
        self.sha = hashlib.sha256(self.clip.read_bytes()).hexdigest()
        self.pin = {
            "project_id": "demo",
            "episode_id": "pilot",
            "asset_id": self.asset_id,
            "video_id": self.video_id,
            "revision": "v1",
            "version": self.meta["version"],
            "sha256": self.sha,
            "role": "source",
        }

    def _part(self, part_id: str) -> dict:
        part = copy.deepcopy(_load_fixture("assembly")["placements"][0])
        part["id"] = part_id
        part["takes"][0]["id"] = "blue"
        part["takes"][0]["clip"] = copy.deepcopy(self.pin)
        part["selected"] = "blue"
        part["frames"] = 60
        part["keyframes"] = [
            {"role": "sample", "image": None, "offset": 10, "take_id": "blue"}
        ]
        return part

    def _seed(self) -> dict:
        return store.commit(
            "demo", "pilot", base_id=None, operation_id="init",
            reason="Synthetic initial assembly", author_card="card-init",
            fps={"num": 30, "den": 1},
            ops=[{"op": "insert", "part": self._part("a")},
                 {"op": "insert", "part": self._part("b")}],
        )

    def _op(self, op_id: str, base_id: str | None, op: Any) -> dict:
        ops = op if isinstance(op, list) else [op]
        return store.commit(
            "demo", "pilot", base_id=base_id, operation_id=op_id,
            reason="Synthetic edit", author_card="card-edit",
            fps={"num": 30, "den": 1}, ops=ops,
        )

    # --- major: diff must report placement reordering -----------------------
    def test_pure_move_to_tail_is_reported_in_diff(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            moved = self._op("mv", base["revision_id"],
                             {"op": "move", "id": "a", "after_id": None})
            self.assertEqual([p["id"] for p in moved["placements"]], ["b", "a"])
            changed = store.diff("demo", "pilot", "r1", "r2")
            self.assertEqual(
                changed,
                {"changes": [
                    {"id": "a", "fields": ["position"]},
                    {"id": "b", "fields": ["position"]},
                ]},
            )

    def test_adjacent_swap_is_reported_in_diff(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            # Swap a and b via a two-op batch; relative order of all ids flips.
            swapped = self._op("swap", base["revision_id"], [
                {"op": "move", "id": "a", "after_id": "b"},
            ])
            self.assertEqual([p["id"] for p in swapped["placements"]], ["b", "a"])
            self.assertEqual(
                store.diff("demo", "pilot", "r1", "r2")["changes"],
                [
                    {"id": "a", "fields": ["position"]},
                    {"id": "b", "fields": ["position"]},
                ],
            )

    def test_unrelated_move_only_reports_shifted_placements(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            self._op("add-c", base["revision_id"],
                     {"op": "insert", "part": self._part("c")})
            moved = self._op("mv-c", "r2",
                             {"op": "move", "id": "c", "after_id": "a"})
            self.assertEqual([p["id"] for p in moved["placements"]], ["a", "c", "b"])
            # a's neighbour changes (b -> c), so all three placements moved.
            self.assertEqual(
                store.diff("demo", "pilot", "r2", "r3")["changes"],
                [
                    {"id": "a", "fields": ["position"]},
                    {"id": "b", "fields": ["position"]},
                    {"id": "c", "fields": ["position"]},
                ],
            )

    def test_insertion_alone_does_not_report_position(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            self._op("add-c", base["revision_id"],
                     {"op": "insert", "part": self._part("c")})
            self.assertEqual(
                store.diff("demo", "pilot", "r1", "r2")["changes"],
                [{"id": "c", "fields": ["presence"]}],
            )

    # --- major: idempotent replay must survive a stale base_id -------------
    def test_replay_with_stale_base_after_head_advanced(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            first = self._op("mv", base["revision_id"],
                             {"op": "move", "id": "a", "after_id": None})
            self._op("other", first["revision_id"],
                     {"op": "insert", "part": self._part("c")})
            # The idempotency key is (scope, operation_id, operation payload),
            # not base_id: a client that re-sends a different base on retry
            # still replays the original revision rather than creating a new
            # one or reporting a false payload conflict.
            for retry_base in (base["revision_id"], "r3", None):
                retried = self._op("mv", retry_base,
                                   {"op": "move", "id": "a", "after_id": None})
                self.assertEqual(retried, first)
            with store.read_conn() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM revisions").fetchone()[0], 3)
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM operations").fetchone()[0], 3)
            # A genuinely changed payload with the same operation_id still conflicts.
            with self.assertRaises(store.Conflict):
                self._op("mv", base["revision_id"],
                         {"op": "move", "id": "b", "after_id": None})
            self.assertEqual(store.head_id("demo", "pilot"), "r3")

    def test_replay_ignores_only_base_id_not_other_payload_fields(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            first = self._op("edit", base["revision_id"], {"op": "remove", "id": "b"})
            for changed_field in ("reason", "author_card", "fps", "ops"):
                kwargs = dict(
                    base_id=base["revision_id"], operation_id="edit",
                    reason="Synthetic edit", author_card="card-edit",
                    fps={"num": 30, "den": 1}, ops=[{"op": "remove", "id": "b"}],
                )
                kwargs[changed_field] = {
                    "reason": "Different synthetic reason",
                    "author_card": "card-other",
                    "fps": {"num": 24, "den": 1},
                    "ops": [{"op": "remove", "id": "a"}],
                }[changed_field]
                with self.assertRaises(store.Conflict, msg=changed_field):
                    store.commit("demo", "pilot", **kwargs)
            self.assertEqual(store.get_assembly("demo", "pilot", "r2"), first)

    # --- nit: write path must reject a symlinked database -------------------
    def test_write_path_rejects_symlinked_database(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            target = self.root / "elsewhere.sqlite3"
            target.write_bytes(b"")
            db = store.db_path()
            db.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.symlink(target, db)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks unavailable")  # pragma: no cover
            with self.assertRaises(store.StoreError):
                self._seed()
            self.assertEqual(target.read_bytes(), b"", "no writes through symlink")

    # --- minor: revision allocation must never regress ---------------------
    def test_allocation_never_regresses_when_head_row_missing(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            second = self._op("second", "r1", {"op": "remove", "id": "b"})
            store.init_db()
            # A damaged/absent head row must not let the counter go backwards:
            # allocation rows still remember r2 for this pinned asset.
            with store._write_tx() as conn:
                conn.execute("DELETE FROM heads WHERE project_id='demo' AND episode_id='pilot'")
                allocated = store._allocate_revision(
                    conn, "demo", "pilot", [self.asset_id]
                )
            self.assertEqual(second["revision_id"], "r2")
            self.assertEqual(allocated, "r3")

    # --- nit: pin uniqueness across catalog scopes -------------------------
    def test_same_video_id_in_foreign_scope_does_not_block_pin(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            cat = catalog.scan_catalog(self.cfg)
            foreign_meta = dict(self.meta)
            foreign_meta.update(project_id="other", episode_id="pilot")
            foreign = dict(cat)
            foreign["synthetic-foreign-key"] = (
                self.clip.parent / "foreign-v1.mp4", foreign_meta
            )
            with mock.patch.object(catalog, "scan_catalog", return_value=foreign):
                added = self._op("add-c", base["revision_id"],
                                 {"op": "insert", "part": self._part("c")})
            self.assertEqual(added["revision_id"], "r2")

    def test_ambiguous_in_scope_pins_fail_closed(self) -> None:
        with mock.patch.dict(os.environ, {store.WRITER_ENV: "1"}):
            base = self._seed()
            cat = catalog.scan_catalog(self.cfg)
            ambiguous = dict(cat)
            # Same video_id but a different version in the same scope: no safe
            # choice exists, so pin verification must fail closed.
            conflicting = dict(self.meta)
            conflicting["version"] = "deadbeef-cafebabe"
            ambiguous_key = next(k for k, (_, m) in cat.items()
                                 if m["id"] == self.video_id)
            ambiguous[ambiguous_key] = (self.clip, conflicting)
            with mock.patch.object(catalog, "scan_catalog", return_value=ambiguous):
                with self.assertRaises(store.PinVerifyError):
                    self._op("ambiguous", base["revision_id"],
                             {"op": "insert", "part": self._part("c")})
            self.assertEqual(store.head_id("demo", "pilot"), "r1")


if __name__ == "__main__":
    unittest.main()
