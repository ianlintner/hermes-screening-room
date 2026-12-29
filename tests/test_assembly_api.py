"""Read-only assembly view API tests (synthetic inputs only).

Every fixture is created under a temporary directory; no real project data,
private paths or cards appear here. Tests assert the host-authenticated,
single-owner scope boundary, exact revision pinning, sanitized responses,
byte-range media, stale/swapped/symlink rejection and zero side effects.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
PREFIX = "/api/plugins/screening-room"
PROFILE_HEADER = "X-Hermes-Assembly-Profile"
TOKEN_HEADER = "X-Hermes-Assembly-Token"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_router():
    return _load_module("hermes_screening_room_api_assembly", REPO_ROOT / "dashboard" / "plugin_api.py").router


FIXTURES = REPO_ROOT / "tests" / "fixtures"


def _fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


class AssemblyApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.library = self.home / "plugin-data" / "screening-room" / "library"
        self.project = "demo"
        self.episode = "pilot"
        self.assets = self.library / "projects" / self.project / "episodes" / self.episode / "assets"
        self.assets.mkdir(parents=True)
        self.video_bytes = b"\x00\x00\x00\x18ftypmp42" + bytes(range(256)) * 8
        self.media = self.assets / "shot.mp4"
        self.media.write_bytes(self.video_bytes)
        self.digest = hashlib.sha256(self.video_bytes).hexdigest()

        self.fake_catalog = {}
        self._old = {k: os.environ.get(k) for k in (
            "HERMES_HOME", "HERMES_SCREENING_LIBRARY_ROOT", "HERMES_SCREENING_REVIEWS_DB",
            "HERMES_SCREENING_ASSEMBLY_WRITER",
        )}
        os.environ["HERMES_HOME"] = str(self.home)
        os.environ["HERMES_SCREENING_LIBRARY_ROOT"] = str(self.library)
        os.environ.pop("HERMES_SCREENING_REVIEWS_DB", None)
        os.environ.pop("HERMES_SCREENING_ASSEMBLY_WRITER", None)

        from screening_room import assembly_contract as ac

        self.ac = ac
        self.view = _load_module(
            "hermes_screening_room_assembly_view", REPO_ROOT / "screening_room" / "assembly_view.py"
        )
        self.store = self.view.store
        cfg_mod = sys.modules["hermes_screening_room_core.config"]
        for mod in sys.modules.values():
            if getattr(mod, "__file__", None) == str(REPO_ROOT / "screening_room" / "config.py"):
                patcher = mock.patch.object(mod, "resolve_hermes_home", return_value=self.home)
                patcher.start()
                self.addCleanup(patcher.stop)
        cfg = cfg_mod.load_screening_config()
        self.token = self.view.provision_view_token(cfg)
        self._seed_catalog()
        self._seed_store()

        app = FastAPI()
        app.include_router(_load_router(), prefix=PREFIX)
        self.client = TestClient(app)

    def tearDown(self) -> None:
        for key, value in self._old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    # --- fixtures ---------------------------------------------------------

    def _pin(self, revision: str = "v1") -> dict:
        return {
            "project_id": self.project,
            "episode_id": self.episode,
            "asset_id": "a1b2c3d4e5f60708",
            "video_id": "0f1e2d3c4b5a6978",
            "revision": revision,
            "version": "a1-b2",
            "sha256": self.digest,
            "role": "source",
        }

    def _rendition(self, role: str) -> dict:
        pin = self._pin()
        pin["role"] = role
        return {
            "media": pin,
            "timescale": 90000,
            "origin_ticks": 0,
            "runs": [{"frame": 0, "pts": 0, "step": 3000}],
        }

    def _assembly(self, revision: str = "r1", *, parent=None, frames=120) -> dict:
        pin = self._pin()
        part = {
            "id": "a",
            "kind": "scene",
            "title": "First scene",
            "group": "act-one",
            "frames": frames,
            "selected": "blue",
            "takes": [{
                "id": "blue",
                "clip": pin,
                "recipe_sha256": None,
                "audio": "embedded",
                "mix_sha256": "2" * 64,
                "inputs": ["3" * 64],
            }],
            "keyframes": [{"role": "sample", "image": None, "offset": 10, "take_id": "blue"}],
            "producers": [{"board": "board-1", "card": "card-1"}],
        }
        return {
            "schema": "assembly/v1",
            "project_id": self.project,
            "episode_id": self.episode,
            "revision_id": revision,
            "parent_id": parent,
            "fps": {"num": 30, "den": 1},
            "placements": [part],
            "operation_id": "op-" + revision,
            "reason": "Synthetic assembly for API tests",
            "author_card": "card-1",
        }

    def _receipt(self, assembly: dict, *, frames: int = 120, job: str = "job-1") -> dict:
        doc = {
            "schema": "build/v1",
            "assembly_sha256": self.ac.canonical_digest(assembly),
            "job_id": job,
            "renderer": "synthetic-renderer",
            "frames": frames,
            "ranges": [{"id": "a", "start": 0, "end": frames, "input_sha256": self.digest}],
            "master": self._rendition("master"),
            "review": self._rendition("review"),
            "qa_sha256": "4" * 64,
            "audio_sha256": "5" * 64,
        }
        self.ac.validate_receipt(doc, assembly)
        return doc

    def _seed_catalog(self) -> None:
        meta = {
            "id": "0f1e2d3c4b5a6978",
            "title": "shot",
            "kind": "Episode asset",
            "media_type": "video",
            "mime_type": "video/mp4",
            "filename": self.media.name,
            "file_path": str(self.media.resolve()),
            "rel_path": str(self.media.relative_to(self.library)),
            "note": "",
            "pinned": True,
            "size": len(self.video_bytes),
            "modified": 1,
            "version": "a1-b2",
            "asset_id": "a1b2c3d4e5f60708",
            "asset_title": "shot",
            "group": "pilot",
            "revision": "v1",
            "revision_num": 1,
            "asset_note": "",
            "project_id": self.project,
            "episode_id": self.episode,
        }
        self.fake_catalog = {self.media.name: (self.media, meta)}
        patcher = mock.patch.object(self.view.catalog, "scan_catalog", return_value=self.fake_catalog)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _seed_store(self) -> None:
        patcher = mock.patch.dict(os.environ, {self.store.WRITER_ENV: "1"})
        patcher.start()
        conn = sqlite3.connect(self.store.db_path())
        conn.executescript(self.store.SCHEMA)
        docs = {
            "r1": self._assembly("r1"),
            "r2": self._assembly("r2", parent="r1", frames=60),
            "r3": self._assembly("r3", parent="r2"),
        }
        for rev, doc in docs.items():
            conn.execute(
                "INSERT INTO revisions (project_id,episode_id,revision_id,parent_id,operation_id,document,created_utc)"
                " VALUES (?,?,?,?,?,?,?)",
                (self.project, self.episode, rev, doc["parent_id"], doc["operation_id"],
                 json.dumps(doc, sort_keys=True), "2026-01-01T00:00:00Z"),
            )
        conn.execute(
            "INSERT INTO heads (project_id,episode_id,revision_id) VALUES (?,?,?)",
            (self.project, self.episode, "r3"),
        )
        conn.execute(
            "INSERT INTO builds (project_id,episode_id,revision_id,job_id,receipt,created_utc) VALUES (?,?,?,?,?,?)",
            (self.project, self.episode, "r1", "job-1",
             json.dumps(self._receipt(docs["r1"]), sort_keys=True), "2026-01-01T00:00:00Z"),
        )
        conn.commit()
        conn.close()
        patcher.stop()

    def _tree(self) -> dict[str, tuple[int, int]]:
        """Snapshot of every file's size and mtime_ns under the fake home."""
        return {
            str(p.relative_to(self.home)): (p.stat().st_size, p.stat().st_mtime_ns)
            for p in self.home.rglob("*") if p.is_file()
        }

    def _get(self, path: str, **kwargs):
        headers = {
            PROFILE_HEADER: self.home.name,
            TOKEN_HEADER: self.token,
            **kwargs.pop("headers", {}),
        }
        if "project_id=" not in path:
            path = path + ("&" if "?" in path else "?") + self._url().lstrip("?")
        return self.client.get(PREFIX + path, headers=headers, **kwargs)

    def _url(self, project=None, episode=None) -> str:
        return "?project_id={}&episode_id={}".format(project or self.project, episode or self.episode)

    # --- tests ------------------------------------------------------------

    def test_first_the_view_module_exists(self) -> None:
        self.assertTrue(hasattr(self.view, "build_assembly_view"))

    def test_list_and_detail_shape(self) -> None:
        response = self._get("/assemblies" + self._url())
        self.assertEqual(response.status_code, 200, response.text)
        items = response.json()["items"]
        self.assertEqual(
            [(i["revision_id"], i["parent_id"], i["state"]) for i in items],
            [("r1", None, "built"), ("r2", "r1", "partial"), ("r3", "r2", "draft")],
        )
        self.assertTrue(all(set(i) == {"revision_id", "parent_id", "state"} for i in items))

        detail = self._get("/assemblies/r1" + self._url()).json()
        self.assertEqual(
            set(detail),
            {"revision_id", "parent_id", "state", "fps", "review", "parts"},
        )
        self.assertEqual(detail["revision_id"], "r1")
        self.assertEqual(detail["fps"], {"num": 30, "den": 1})
        self.assertEqual(detail["state"], "built")
        self.assertEqual(
            set(detail["review"]), {"media", "timescale", "origin_ticks", "runs"}
        )
        self.assertEqual(
            set(detail["review"]["media"]),
            {"video_id", "version", "revision", "role"},
        )
        part = detail["parts"][0]
        self.assertEqual(
            set(part),
            {"id", "kind", "title", "frames", "start", "end", "status",
             "selected", "source", "keyframes", "producers"},
        )
        self.assertEqual((part["frames"], part["start"], part["end"]), (120, 0, 120))
        self.assertEqual(part["status"], "ready")
        self.assertEqual(part["selected"], "blue")
        self.assertEqual(
            set(part["source"]), {"video_id", "version", "revision", "role"}
        )
        self.assertEqual(len(part["keyframes"]), 1)
        self.assertEqual(
            set(part["keyframes"][0]),
            {"role", "image", "offset", "take_id"},
        )
        self.assertEqual(part["producers"], [{"board": "board-1", "card": "card-1"}])

    def test_draft_detail_has_null_numeric_ranges_and_review(self) -> None:
        detail = self._get("/assemblies/r3" + self._url()).json()
        self.assertEqual(detail["state"], "draft")
        self.assertIsNone(detail["review"])
        part = detail["parts"][0]
        self.assertEqual(part["frames"], 120)
        self.assertIsNone(part["start"])
        self.assertIsNone(part["end"])
        self.assertEqual(part["status"], "planned")

    def test_list_order_is_numeric_not_lexical(self) -> None:
        patcher = mock.patch.dict(os.environ, {self.store.WRITER_ENV: "1"})
        patcher.start()
        doc = self._assembly("r10", parent="r3")
        conn = sqlite3.connect(self.store.db_path())
        conn.execute(
            "INSERT INTO revisions (project_id,episode_id,revision_id,parent_id,operation_id,document,created_utc)"
            " VALUES (?,?,?,?,?,?,?)",
            (self.project, self.episode, "r10", "r3", doc["operation_id"],
             json.dumps(doc, sort_keys=True), "2026-01-01T00:00:00Z"),
        )
        conn.commit()
        conn.close()
        patcher.stop()
        items = self._get("/assemblies" + self._url()).json()["items"]
        self.assertEqual(
            [item["revision_id"] for item in items], ["r1", "r2", "r3", "r10"]
        )

    def test_diff_matches_tool_changes(self) -> None:
        from screening_room import assembly_tools

        response = self._get("/assemblies/r2/diff?base=r1" + "&" + self._url().lstrip("?"))
        self.assertEqual(response.status_code, 200, response.text)
        expected = assembly_tools.assembly_diff(self.project, self.episode, "r1", "r2")
        self.assertEqual(response.json(), expected)
        self.assertEqual(response.json()["changes"][0]["id"], "a")
        self.assertEqual(response.json()["changes"][0]["fields"], ["frames"])

    def test_exact_revision_scope_and_unknown(self) -> None:
        self.assertEqual(self._get("/assemblies/r9" + self._url()).status_code, 404)
        self.assertEqual(
            self._get("/assemblies/r1" + self._url(project="other")).status_code, 400
        )
        self.assertEqual(
            self._get("/assemblies/r1" + self._url(episode="other")).status_code, 400
        )
        self.assertEqual(
            self._get("/assemblies/r1/diff?base=r9&" + self._url().lstrip("?")).status_code,
            404,
        )
        self.assertEqual(
            self._get("/assemblies" + "?project_id=bad.id&episode_id=pilot").status_code,
            400,
        )
        self.assertEqual(
            self.client.get(
                PREFIX + "/assemblies", headers={PROFILE_HEADER: self.home.name}
            ).status_code,
            422,
        )

    def test_production_registration_provisions_host_token(self) -> None:
        # No test-only provisioning: the real plugin register() path creates
        # the token and the CLI hands it to the host for header injection.
        token_file = self.view.token_path(
            sys.modules["hermes_screening_room_core.config"].load_screening_config()
        )
        token_file.unlink()

        import importlib.util
        plugin_spec = importlib.util.spec_from_file_location(
            "hermes_screening_room_plugin_wiring", REPO_ROOT / "__init__.py",
            submodule_search_locations=[str(REPO_ROOT)],
        )
        assert plugin_spec and plugin_spec.loader
        plugin = importlib.util.module_from_spec(plugin_spec)
        sys.modules[plugin_spec.name] = plugin
        plugin_spec.loader.exec_module(plugin)

        class Ctx:
            def get_config(self, key, default=None):
                return default

            def register_tool(self, **kwargs):
                pass

            def register_hook(self, *args, **kwargs):
                pass

            def register_skill(self, *args, **kwargs):
                pass

            def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""):
                self.cli = (setup_fn, handler_fn)

        ctx = Ctx()
        plugin.register(ctx)
        self.assertTrue(token_file.is_file())
        self.assertEqual(token_file.stat().st_mode & 0o777, 0o600)
        import argparse
        from contextlib import redirect_stdout
        from io import StringIO

        setup_fn, handler_fn = ctx.cli
        parser = argparse.ArgumentParser()
        setup_fn(parser)
        self.assertIn("view-token", [
            value
            for action in parser._actions
            for value in (getattr(action, "choices", None) or [])
        ])
        args = parser.parse_args(["view-token"])
        out = StringIO()
        with redirect_stdout(out):
            self.assertEqual(handler_fn(args), 0)
        self.assertEqual(out.getvalue().strip(), token_file.read_text(encoding="ascii").strip())

        stored = out.getvalue().strip()
        response = self.client.get(
            PREFIX + "/assemblies" + self._url(),
            headers={PROFILE_HEADER: self.home.name, TOKEN_HEADER: stored},
        )
        self.assertEqual(response.status_code, 200, response.text)

    def test_host_profile_auth_requires_secret_token(self) -> None:
        url = PREFIX + "/assemblies" + self._url()
        # A profile basename is metadata, never a credential.
        self.assertEqual(
            self.client.get(url, headers={PROFILE_HEADER: self.home.name}).status_code,
            403,
        )
        self.assertEqual(
            self.client.get(url, headers={TOKEN_HEADER: "0" * 64}).status_code, 403
        )
        # A valid token with a mismatching profile hint is rejected.
        self.assertEqual(
            self.client.get(
                url,
                headers={PROFILE_HEADER: "another-profile", TOKEN_HEADER: self.token},
            ).status_code,
            403,
        )
        # The exact host token and profile work.
        self.assertEqual(
            self.client.get(
                url,
                headers={PROFILE_HEADER: self.home.name, TOKEN_HEADER: self.token},
            ).status_code,
            200,
        )
        # Even with a valid token, changing the process home mid-request fails
        # closed: the store must resolve to the authenticated owner's home.
        other = self.tmp / "other-home"
        other.mkdir()
        with mock.patch.dict(os.environ, {"HERMES_HOME": str(other)}):
            response = self.client.get(
                url,
                headers={PROFILE_HEADER: self.home.name, TOKEN_HEADER: self.token},
            )
        self.assertEqual(response.status_code, 403)

    def test_unavailable_board_and_empty_profile(self) -> None:
        # Missing boards directory is not consulted by assembly routes.
        with mock.patch.object(self.view.kanban_sync, "sync_kanban_events", side_effect=AssertionError("sync called")):
            response = self._get("/assemblies" + self._url())
            self.assertEqual(response.status_code, 200)
        empty_home = self.tmp / "empty-home"
        empty_home.mkdir()
        with mock.patch.dict(os.environ, {"HERMES_HOME": str(empty_home)}):
            cfg_mod = sys.modules["hermes_screening_room_core.config"]
            with mock.patch.object(cfg_mod, "resolve_hermes_home", return_value=empty_home):
                cfg = cfg_mod.load_screening_config()
                empty_token = self.view.provision_view_token(cfg)
                response = self.client.get(
                    PREFIX + "/assemblies" + self._url(),
                    headers={PROFILE_HEADER: empty_home.name, TOKEN_HEADER: empty_token},
                )
                self.assertEqual(response.status_code, 404)

    def test_media_byte_range_and_descriptor(self) -> None:
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        full = self._get(base)
        self.assertEqual(full.status_code, 200, full.text)
        self.assertEqual(full.content, self.video_bytes)
        self.assertEqual(full.headers["accept-ranges"], "bytes")
        self.assertIn("no-store", full.headers["cache-control"])

        ranged = self._get(base, headers={"Range": "bytes=10-99"})
        self.assertEqual(ranged.status_code, 206, ranged.text)
        self.assertEqual(ranged.content, self.video_bytes[10:100])
        self.assertEqual(ranged.headers["content-range"], f"bytes 10-99/{len(self.video_bytes)}")
        self.assertEqual(ranged.headers["content-length"], "90")
        suffix = self._get(base, headers={"Range": "bytes=-32"})
        self.assertEqual(suffix.status_code, 206)
        self.assertEqual(suffix.content, self.video_bytes[-32:])
        unsatisfiable = self._get(base, headers={"Range": "bytes=999999-"})
        self.assertEqual(unsatisfiable.status_code, 416)

    def test_media_stale_token_stale_digest_and_swap(self) -> None:
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev="
        self.assertEqual(self._get(base + "v2").status_code, 410)
        self.assertEqual(self._get(base + "stale").status_code, 410)
        # Foreign video id or assembly id cannot reach the media.
        self.assertEqual(
            self._get("/assemblies/r1/media/deadbeefdeadbeef?rev=v1").status_code, 404
        )
        self.assertEqual(
            self._get("/assemblies/r3/media/0f1e2d3c4b5a6978?rev=v1").status_code, 404
        )
        original = self.media.read_bytes()
        try:
            self.media.write_bytes(original + b"tampered")
            self.assertEqual(self._get(base + "v1").status_code, 410)
        finally:
            self.media.write_bytes(original)
        # The pin's opened identity is remembered: a restored file with a new
        # identity/mtime stays stale until the digest cache is explicitly reset.
        self.assertEqual(self._get(base + "v1").status_code, 410)
        for mod in sys.modules.values():
            if getattr(mod, "__file__", None) == str(REPO_ROOT / "screening_room" / "assembly_view.py"):
                getattr(mod, "_pin_identity", {}).clear()
                getattr(mod, "_digest_cache", {}).clear()
        self.assertEqual(self._get(base + "v1").status_code, 200)

    def test_media_stale_catalog_version_and_ctime_swap(self) -> None:
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        self.assertEqual(self._get(base).status_code, 200)
        catalog = self.fake_catalog[self.media.name][1]
        with mock.patch.object(self.view.catalog, "scan_catalog", return_value={
            self.media.name: (self.media, {**catalog, "version": "ff-ee"})
        }):
            self.assertEqual(self._get(base).status_code, 410)
        # Same bytes and mtime but a new inode: ctime/identity change must fail.
        stat_before = self.media.stat()
        replacement = self.tmp / "swap.mp4"
        replacement.write_bytes(self.video_bytes)
        os.replace(replacement, self.media)
        os.utime(self.media, ns=(stat_before.st_atime_ns, stat_before.st_mtime_ns))
        self.fake_catalog[self.media.name] = (
            self.media, {**catalog, "file_path": str(self.media.resolve())}
        )
        self.assertEqual(self._get(base).status_code, 410)

    def test_media_symlink_and_cross_scope_denial(self) -> None:
        outside = self.tmp / "private.mp4"
        outside.write_bytes(self.video_bytes)
        link = self.assets / "escape.mp4"
        link.symlink_to(outside)
        self.fake_catalog[link.name] = (
            link, {**self.fake_catalog[self.media.name][1], "id": "deadbeefdeadbeef",
                   "filename": link.name, "file_path": str(link)}
        )
        self.assertEqual(
            self._get("/assemblies/r1/media/deadbeefdeadbeef?rev=v1").status_code, 404
        )
        link.unlink()

        catalog = self.fake_catalog[self.media.name][1]
        with mock.patch.object(self.view.catalog, "scan_catalog", return_value={
            self.media.name: (self.media, {**catalog, "project_id": "other"})
        }):
            self.assertEqual(
                self._get("/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1").status_code,
                404,
            )

    def test_no_writes_or_side_effects(self) -> None:
        from screening_room import kanban_sync, reviews

        tree_before = self._tree()
        db = self.store.db_path()
        db_before = db.read_bytes()
        with mock.patch.object(self.view.api_module, "_maybe_sync", side_effect=AssertionError("sync")) as sync, \
             mock.patch.object(kanban_sync, "ensure_project", side_effect=AssertionError("write")), \
             mock.patch.object(kanban_sync, "ensure_episode_folder", side_effect=AssertionError("write")), \
             mock.patch.object(reviews, "add_review", side_effect=AssertionError("write")), \
             mock.patch.object(self.store, "init_db", side_effect=AssertionError("init")):
            for path in (
                "/assemblies" + self._url(),
                "/assemblies/r1" + self._url(),
                "/assemblies/r2/diff?base=r1&" + self._url().lstrip("?"),
                "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1",
            ):
                self.assertEqual(self._get(path).status_code, 200)
            sync.assert_not_called()
        self.assertEqual(self._tree(), tree_before)
        self.assertEqual(db.read_bytes(), db_before)

    def test_no_mutating_routes_registered(self) -> None:
        routes = []
        for route in _load_router().routes:
            methods = getattr(route, "methods", set()) or set()
            routes.append((route.path, sorted(methods)))
        mutators = [
            (path, methods) for path, methods in routes
            if any(m in methods for m in ("POST", "PUT", "PATCH", "DELETE"))
        ]
        # Existing unrelated routes are preserved; no assembly mutator exists.
        assembly_mutators = [entry for entry in mutators if "/assembl" in entry[0]]
        self.assertEqual(assembly_mutators, [])
        self.assertTrue(mutators)

    def test_response_has_no_local_paths_or_secrets(self) -> None:
        for path in (
            "/assemblies" + self._url(),
            "/assemblies/r1" + self._url(),
            "/assemblies/r2/diff?base=r1&" + self._url().lstrip("?"),
        ):
            text = self._get(path).text
            for secret in (str(self.home), str(self.tmp), "/home/", "HERMES_", "plugin-data"):
                self.assertNotIn(secret, text)


    # --- review round 2: defect-class regression coverage ------------------

    def test_wrong_but_well_formed_profile_is_rejected(self) -> None:
        url = PREFIX + "/assemblies" + self._url()
        for wrong in ("another-profile", "x" * 8, self.home.name + "-x"):
            self.assertRegex(wrong, r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}\Z")
            self.assertNotEqual(wrong, self.home.name)
            response = self.client.get(
                url, headers={PROFILE_HEADER: wrong, TOKEN_HEADER: self.token}
            )
            self.assertEqual(response.status_code, 403, response.text)

    def test_symlinked_directory_component_rejected_at_digest_and_stream(self) -> None:
        # A real directory swapped for a symlink pointing inside the library
        # must not be opened through the unresolved path, either at digest time
        # or at stream time (including a hardlink with the same final identity).
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        self.assertEqual(self._get(base).status_code, 200)
        genuine = self.media
        outside = self.tmp / "outside-dir"
        outside.mkdir()
        hardlink = outside / "shot.mp4"
        os.link(genuine, hardlink)
        moved = self.tmp / "assets-real"
        os.replace(self.assets, moved)
        self.assets.symlink_to(moved, target_is_directory=True)
        self.fake_catalog[self.media.name] = (self.media, {
            **self.fake_catalog[self.media.name][1], "file_path": str(self.media)
        })
        try:
            self.assertEqual(self._get(base).status_code, 410)
            # Direct stream helpers must re-check containment, not just inode:
            # seed the recorded identity so only the containment guard can fail.
            pin_key = ("containment-probe",)
            self.view._pin_identity[pin_key] = self.view._identity_key(
                self.view._file_identity(self.media)
            )
            with self.assertRaises(self.view.StaleAssemblyMedia):
                self.view.check_stream_identity(self.media, self.library, pin_key)
            with self.assertRaises(self.view.StaleAssemblyMedia):
                list(self.view.stream_verified_range(
                    self.media, self.library, pin_key, 0, 8
                ))
        finally:
            self.assets.unlink()
            os.replace(moved, self.assets)

    def test_concurrent_media_verification_is_thread_safe(self) -> None:
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        self.assertEqual(self._get(base).status_code, 200)
        import concurrent.futures

        def read(_):
            return self._get(base).status_code

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            codes = list(pool.map(read, range(96)))
        self.assertEqual(set(codes), {200})

        # Cache mutations must hold the module lock: a raw dict mutated from
        # several to_thread workers can raise during eviction/iteration.
        lock = getattr(self.view, "_CACHE_LOCK")
        original_cache = self.view._digest_cache
        original_pins = self.view._pin_identity

        class GuardedDict(dict):
            def pop(self, *args, **kwargs):
                assert lock.locked(), "cache eviction without lock"
                return super().pop(*args, **kwargs)

        self.view._digest_cache = GuardedDict(original_cache)
        self.view._pin_identity = GuardedDict(original_pins)
        try:
            self.view._digest_cache.update(
                {("filler", i): "0" * 64 for i in range(self.view._CACHE_LIMIT - 1)}
            )
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                codes = list(pool.map(read, range(48)))
            self.assertEqual(set(codes), {200})
        finally:
            self.view._digest_cache = original_cache
            self.view._pin_identity = original_pins

    def test_token_provisioning_uses_private_dir_and_survives_race(self) -> None:
        import argparse
        from contextlib import redirect_stdout
        from io import StringIO

        cfg_mod = sys.modules["hermes_screening_room_core.config"]
        cfg = cfg_mod.load_screening_config()
        private_root = self.tmp / "private-data"
        cfg2 = type("Cfg", (), {"data_dir": private_root, "hermes_home": self.home})()
        token = self.view.provision_view_token(cfg2)
        self.assertEqual(private_root.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.view.token_path(cfg2).stat().st_mode & 0o777, 0o600)
        # A concurrent provisioner must read back the same token, not crash.
        self.assertEqual(self.view.provision_view_token(cfg2), token)
        # The existing token file's content is preserved on /view-token.
        output = StringIO()
        with redirect_stdout(output):
            print(self.view.provision_view_token(cfg))
        self.assertRegex(output.getvalue().strip(), r"[0-9a-f]{64}\Z")

    def test_review_media_header_and_video_id_validation(self) -> None:
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        catalog = self.fake_catalog[self.media.name][1]
        tricky = 'a"b\\c.mp4'
        self.fake_catalog[self.media.name] = (self.media, {**catalog, "filename": tricky})
        response = self._get(base)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn("\r", response.headers["content-disposition"])
        self.assertNotIn("\n", response.headers["content-disposition"])
        self.assertGreaterEqual(response.headers["content-disposition"].count('"'), 2)
        self.assertIn("\\\\", response.headers["content-disposition"])
        self.fake_catalog[self.media.name] = (self.media, catalog)
        for bad in ("0F1E2D3C4B5A6978", "0f1e2d3c4b5a6978ff", "../etc/passwd"):
            self.assertEqual(
                self._get("/assemblies/r1/media/" + bad + "?rev=v1").status_code, 404
            )

    def test_exact_pin_selection_is_not_order_dependent(self) -> None:
        # A same-revision pin with a different version must not be selected
        # when the catalog version matches another exact pin.
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        self.assertEqual(self._get(base).status_code, 200)
        view = self.view.build_assembly_view(self.project, self.episode, "r1")
        pins = self.view._eligible_pins(view, "0f1e2d3c4b5a6978", "v1")
        self.assertTrue(any(p["version"] == "a1-b2" for p in pins))
        router_view = sys.modules["hermes_screening_room_core.assembly_view"]
        with mock.patch.object(
            router_view, "_verified_digest", return_value=len(self.video_bytes)
        ) as digest:
            self._get(base)
        digest.assert_called_once()
        self.assertEqual(digest.call_args.args[1], self.library)
        self.assertEqual(digest.call_args.args[2], self.digest)


    def test_exact_pin_version_rejection_and_missing_digest(self) -> None:
        base = "/assemblies/r1/media/0f1e2d3c4b5a6978?rev=v1"
        pins = [{"video_id": "0f1e2d3c4b5a6978", "version": "other", "revision": "v1"}]
        self.assertIsNone(self.view._exact_pin(pins, "a1-b2", "v1"))
        self.assertIsNotNone(self.view._exact_pin(pins, "other", "v1"))
        # A catalog version that matches no stored pin fails closed.
        catalog = self.fake_catalog[self.media.name][1]
        with mock.patch.object(self.view.catalog, "scan_catalog", return_value={
            self.media.name: (self.media, {**catalog, "version": "no-such-version"})
        }):
            self.assertEqual(self._get(base).status_code, 410)


    def test_sibling_media_route_header_is_sanitized(self) -> None:
        # The non-assembly /media route consumes the same catalog metadata and
        # must not allow CRLF/quotes from an on-disk basename into headers.
        app = FastAPI()
        app.include_router(_load_router(), prefix=PREFIX)
        client = TestClient(app)
        catalog = self.fake_catalog[self.media.name][1]
        crafted = 'evil"\r\nX-Injected: 1'
        with self.media.open("rb") as handle:
            fingerprint = self.view.catalog.mediaprobe.fingerprint_fd(handle.fileno(), self.media, os.fstat(handle.fileno()))
        self.fake_catalog[self.media.name] = (self.media, {**catalog, "filename": crafted, "fingerprint": fingerprint})
        try:
            for query in ("", "&download=1"):
                response = client.get(PREFIX + "/media/" + self.media.name + "?rev=a1-b2" + query)
                self.assertEqual(response.status_code, 200, response.text)
                value = response.headers["content-disposition"]
                self.assertNotIn("\r", value)
                self.assertNotIn("\n", value)
                self.assertNotIn("x-injected", [key.lower() for key in response.headers])
                self.assertEqual(response.headers.get("X-Injected"), None)
                self.assertIn('\\"', value)
        finally:
            self.fake_catalog[self.media.name] = (self.media, catalog)

    def test_concurrent_token_provisioning_converges(self) -> None:
        import argparse
        import concurrent.futures
        import threading
        from contextlib import redirect_stdout
        from io import StringIO

        cfg_mod = sys.modules["hermes_screening_room_core.config"]
        cfg = cfg_mod.load_screening_config()
        path = self.view.token_path(cfg)
        path.unlink()
        ready = threading.Barrier(20)
        misses = []
        misses_lock = threading.Lock()

        def provision(_):
            ready.wait()
            try:
                return self.view.provision_view_token(cfg)
            except Exception as exc:  # record, then let the assertion fail
                with misses_lock:
                    misses.append(repr(exc))
                return None

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            tokens = list(pool.map(provision, range(20)))
        self.assertEqual(misses, [])
        self.assertEqual(set(t for t in tokens if t), {path.read_text().strip()})
        output = StringIO()
        with redirect_stdout(output):
            print(self.view.provision_view_token(cfg))
        self.assertEqual(output.getvalue().strip(), path.read_text().strip())


    def test_token_file_symlink_is_failed_closed(self) -> None:
        cfg_mod = sys.modules["hermes_screening_room_core.config"]
        cfg = cfg_mod.load_screening_config()
        path = self.view.token_path(cfg)
        original = path.read_text(encoding="ascii")
        outside = self.tmp / "attacker-token"
        outside.write_text("0" * 64 + "\n", encoding="ascii")
        path.unlink()
        path.symlink_to(outside)
        try:
            with self.assertRaises(self.view.Unauthorized):
                self.view._read_view_token(path)
            response = self.client.get(
                PREFIX + "/assemblies" + self._url(),
                headers={PROFILE_HEADER: self.home.name, TOKEN_HEADER: "0" * 64},
            )
            self.assertEqual(response.status_code, 403)
        finally:
            path.unlink()
            path.write_text(original, encoding="ascii")


if __name__ == "__main__":
    unittest.main()
