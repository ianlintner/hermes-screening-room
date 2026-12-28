"""End-to-end test suite for Hermes Screening Room plugin."""
from __future__ import annotations

import asyncio
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent


def _load_plugin_module():
    spec = importlib.util.spec_from_file_location(
        "hermes_screening_room_plugin",
        REPO_ROOT / "__init__.py",
        submodule_search_locations=[str(REPO_ROOT)],
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    import sys

    sys.modules["hermes_screening_room_plugin"] = mod
    spec.loader.exec_module(mod)
    return mod


def _load_router():
    spec = importlib.util.spec_from_file_location(
        "hermes_screening_room_api",
        REPO_ROOT / "dashboard" / "plugin_api.py",
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod.router


def _create_fake_kanban_db(db_path: Path) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            body TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'todo',
            priority TEXT NOT NULL DEFAULT 'normal',
            assignee TEXT,
            idempotency_key TEXT,
            created_at INTEGER NOT NULL DEFAULT 1000,
            completed_at INTEGER,
            result TEXT
        );
        CREATE TABLE task_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            created_at INTEGER NOT NULL DEFAULT 1000
        );
        CREATE TABLE task_comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            author TEXT NOT NULL,
            body TEXT NOT NULL,
            created_at INTEGER NOT NULL DEFAULT 1000
        );
        CREATE TABLE task_links (
            parent_id TEXT NOT NULL,
            child_id TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "INSERT INTO tasks (id, title, body, status, assignee, idempotency_key) VALUES (?, ?, ?, ?, ?, ?)",
        ("t_parent", "[EP01] Render rough cut", "Episode: ep01", "running", "editor", "demo:ep01:10-render"),
    )
    conn.execute("INSERT INTO task_events (task_id, kind) VALUES ('t_parent', 'created')")
    conn.execute(
        "INSERT INTO tasks (id, title, body, status, assignee, idempotency_key) VALUES (?, ?, ?, ?, ?, ?)",
        ("t_gate", "[EP01] Gate 1 final review", "Episode: ep01\nCard: gate-1", "todo", "owner", "demo:ep01:80-publish"),
    )
    conn.execute("INSERT INTO task_events (task_id, kind) VALUES ('t_gate', 'created')")
    conn.execute("INSERT INTO task_links (parent_id, child_id) VALUES ('t_parent', 't_gate')")
    conn.execute(
        "INSERT INTO task_comments (task_id, author, body) VALUES ('t_gate', 'producer', 'Waiting on rough cut')"
    )
    conn.commit()
    conn.close()


class ScreeningRoomTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.hermes_home = self.tmp / "hermes_home"
        self.hermes_home.mkdir(parents=True)
        self._old_env = {k: os.environ.get(k) for k in ("HERMES_HOME", "HERMES_SCREENING_LIBRARY_ROOT", "HERMES_SCREENING_REVIEWS_DB")}
        os.environ["HERMES_HOME"] = str(self.hermes_home)
        os.environ.pop("HERMES_SCREENING_LIBRARY_ROOT", None)
        os.environ.pop("HERMES_SCREENING_REVIEWS_DB", None)

    def tearDown(self) -> None:
        for k, v in self._old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self._tmp.cleanup()

    def test_publish_catalog_and_reviews(self) -> None:
        from screening_room import catalog, config, publisher, reviews

        cfg = config.load_screening_config()
        src1 = self.tmp / "hero-cut.mp4"
        src1.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"A" * 2048)

        res1 = publisher.publish_asset_file(
            cfg,
            source_path=src1,
            project_id="studio-demo",
            episode_id="ep01",
            asset_slug="hero-cut",
            title="Hero Cut",
            note="First pass render.",
        )
        self.assertEqual(res1["revision"], "v1")
        self.assertIn("::screening{", res1["directive"])

        # Publish v2 automatically
        src2 = self.tmp / "hero-cut-next.mp4"
        src2.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"B" * 3072)
        res2 = publisher.publish_asset_file(
            cfg,
            source_path=src2,
            project_id="studio-demo",
            episode_id="ep01",
            asset_slug="hero-cut",
            title="Hero Cut",
            note="Updated audio mix.",
        )
        self.assertEqual(res2["revision"], "v2")
        self.assertEqual(res1["asset_id"], res2["asset_id"])

        # Add feedback then approval on v2
        with self.assertRaises(ValueError):
            reviews.add_review(
                cfg.reviews_db,
                video_id=res2["video_id"],
                version=res2["version"],
                decision="feedback",
                note="",
            )

        fb = reviews.add_review(
            cfg.reviews_db,
            video_id=res2["video_id"],
            version=res2["version"],
            decision="feedback",
            note="Trim 0.5s on intro",
            time_s=12.4,
            reviewer="alex",
        )
        self.assertEqual(fb["time_s"], 12.4)

        snap = catalog.build_hierarchy(cfg)
        self.assertEqual(snap["summary"]["project_count"], 1)
        self.assertEqual(snap["summary"]["episode_count"], 1)
        self.assertEqual(snap["summary"]["asset_count"], 1)
        self.assertEqual(snap["summary"]["revision_count"], 2)
        self.assertEqual(snap["summary"]["feedback_assets"], 1)
        self.assertEqual(snap["assets"][0]["latest_revision"], "v2")
        self.assertEqual(snap["assets"][0]["latest_review"], "feedback")

    def test_symlink_media_rejected(self) -> None:
        from screening_room import catalog, config, kanban_sync

        cfg = config.load_screening_config()
        ep_path, _ = kanban_sync.ensure_episode_folder(cfg.library_root, "demo", "ep01")
        outside = self.tmp / "secret.mp4"
        outside.write_bytes(b"1234567890")
        link = ep_path / "assets" / "escape.mp4"
        link.symlink_to(outside)

        cat = catalog.scan_catalog(cfg)
        self.assertEqual(len(cat), 0)

    def test_kanban_readonly_sync_and_enrichment(self) -> None:
        from screening_room import catalog, config, kanban_sync

        cfg = config.load_screening_config()
        board_db = cfg.kanban_boards_dir / "studio-board" / "kanban.db"
        _create_fake_kanban_db(board_db)

        kanban_sync.ensure_project(cfg.library_root, "studio-demo", title="Studio Demo", kanban_board="studio-board")

        # Seed existing events first (watermark)
        seeded = kanban_sync.sync_kanban_events(
            cfg.library_root,
            boards_dir=cfg.kanban_boards_dir,
            state_path=cfg.kanban_sync_state,
            seed_only=True,
        )
        self.assertEqual(seeded, [])

        # Insert a brand-new EP02 card event on the board
        conn = sqlite3.connect(board_db)
        conn.execute(
            "INSERT INTO tasks (id, title, body, status, idempotency_key) VALUES (?, ?, ?, ?, ?)",
            ("t_ep02", "[EP02] Gate 1 final review", "Episode: ep02", "todo", "demo:ep02:80-publish"),
        )
        conn.execute("INSERT INTO task_events (task_id, kind) VALUES ('t_ep02', 'created')")
        conn.commit()
        conn.close()

        actions = kanban_sync.sync_kanban_events(
            cfg.library_root,
            boards_dir=cfg.kanban_boards_dir,
            state_path=cfg.kanban_sync_state,
            force=True,
        )
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["episode_id"], "ep02")
        self.assertTrue((cfg.library_root / "projects/studio-demo/episodes/ep02/episode.json").is_file())

        # Also check enrichment on EP01
        kanban_sync.ensure_episode_folder(cfg.library_root, "studio-demo", "ep01", kanban_board="studio-board")
        snap = catalog.build_hierarchy(cfg)
        ep01 = next(e for e in snap["episodes"] if e["episode_id"] == "ep01")
        self.assertIsNotNone(ep01["kanban"])
        self.assertEqual(ep01["kanban"]["total_cards"], 2)
        self.assertEqual(ep01["kanban"]["gate_card"]["id"], "t_gate")
        self.assertEqual(len(ep01["kanban"]["gate_card"]["unsatisfied_parents"]), 1)
        self.assertIn("t_gate", snap["kanban_badges"])

    def test_fastapi_router_endpoints_and_range_streaming(self) -> None:
        from screening_room import config, publisher

        cfg = config.load_screening_config()
        vid = self.tmp / "clip.mp4"
        payload = bytes(range(256)) * 64  # 16 KB
        vid.write_bytes(payload)
        img = self.tmp / "thumb.png"
        png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        img.write_bytes(png_bytes)

        pub_v = publisher.publish_asset_file(cfg, source_path=vid, project_id="demo", episode_id="ep01", asset_slug="clip")
        pub_i = publisher.publish_asset_file(cfg, source_path=img, project_id="demo", episode_id="ep01", asset_slug="thumb")

        app = FastAPI()
        app.include_router(_load_router(), prefix="/api/plugins/screening-room")
        client = TestClient(app)

        st = client.get("/api/plugins/screening-room/status")
        self.assertEqual(st.status_code, 200)
        self.assertEqual(st.json()["summary"]["asset_count"], 2)

        # Range 206 streaming
        r206 = client.get(
            f"/api/plugins/screening-room/media/{pub_v['video_id']}?rev={pub_v['version']}",
            headers={"Range": "bytes=0-1023"},
        )
        self.assertEqual(r206.status_code, 206)
        self.assertEqual(r206.headers["content-range"], f"bytes 0-1023/{len(payload)}")
        self.assertEqual(r206.content, payload[:1024])

        # Stale version -> 410
        r410 = client.get(f"/api/plugins/screening-room/media/{pub_v['video_id']}?rev=stale")
        self.assertEqual(r410.status_code, 410)

        # Image data URL endpoint
        r_img = client.get(f"/api/plugins/screening-room/media-data/{pub_i['video_id']}?rev={pub_i['version']}")
        self.assertEqual(r_img.status_code, 200)
        self.assertTrue(r_img.json()["data_url"].startswith("data:image/png;base64,"))

        # Submit review + stale version rejection (409)
        bad_rev = client.post(
            "/api/plugins/screening-room/reviews",
            json={"video_id": pub_v["video_id"], "version": "wrong", "decision": "approved"},
        )
        self.assertEqual(bad_rev.status_code, 409)

        watched = next(
            r for a in client.get("/api/plugins/screening-room/snapshot").json()["assets"] for r in a["revisions"] if r["id"] == pub_v["video_id"]
        )
        ok_rev = client.post(
            "/api/plugins/screening-room/reviews",
            json={"video_id": pub_v["video_id"], "version": pub_v["version"], "fingerprint": watched["fingerprint"],
                  "decision": "approved", "note": "Looks great"},
        )
        self.assertEqual(ok_rev.status_code, 200)
        self.assertEqual(ok_rev.json()["decision"], "approved")

        # Episode gate review
        ok_ep = client.post(
            "/api/plugins/screening-room/episode-reviews",
            json={"project_id": "demo", "episode_id": "ep01", "decision": "approved", "note": "Ship it"},
        )
        self.assertEqual(ok_ep.status_code, 200)
        ep_data = client.get("/api/plugins/screening-room/episodes?project=demo&episode=ep01").json()
        self.assertEqual(ep_data["gate_decision"], "approved")

    def test_post_rejects_bytes_changed_after_the_scan(self) -> None:
        from screening_room import catalog, config, publisher

        cfg = config.load_screening_config()
        src = self.tmp / "clip.mp4"
        src.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"A" * 2048)
        pub = publisher.publish_asset_file(
            cfg, source_path=src, project_id="demo", episode_id="ep01", asset_slug="clip"
        )
        watched = next(
            r
            for a in catalog.build_hierarchy(cfg)["assets"]
            for r in a["revisions"]
            if r["id"] == pub["video_id"]
        )
        app = FastAPI()
        router = _load_router()
        app.include_router(router, prefix="/api/plugins/screening-room")
        real_scan = catalog.scan_catalog
        # The router loads its own copy of the core package.
        sys.modules["hermes_screening_room_api"]._load_core()
        core_catalog = sys.modules["hermes_screening_room_core.catalog"]
        path = Path(pub["file_path"])

        def scan_then_change(scan_cfg):
            out = real_scan(scan_cfg)
            path.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"B" * 2048)
            return out

        with mock.patch.object(catalog, "scan_catalog", side_effect=scan_then_change), mock.patch.object(
            core_catalog, "scan_catalog", side_effect=scan_then_change
        ):
            with TestClient(app) as client:
                response = client.post(
                    "/api/plugins/screening-room/reviews",
                    json={
                        "video_id": pub["video_id"],
                        "version": pub["version"],
                        "fingerprint": watched["fingerprint"],
                        "decision": "approved",
                    },
                )
        self.assertEqual(response.status_code, 409, response.text)

    def test_review_requires_an_explicit_revision_version(self) -> None:
        from screening_room import config, publisher

        cfg = config.load_screening_config()
        src = self.tmp / "clip.mp4"
        src.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"A" * 2048)
        pub = publisher.publish_asset_file(
            cfg, source_path=src, project_id="demo", episode_id="ep01", asset_slug="clip"
        )
        app = FastAPI()
        app.include_router(_load_router(), prefix="/api/plugins/screening-room")
        with TestClient(app) as client:
            response = client.post(
                "/api/plugins/screening-room/reviews",
                json={"video_id": pub["video_id"], "decision": "approved"},
            )
            self.assertEqual(response.status_code, 400)
            self.assertIn("version is required", response.json()["detail"])

    def test_owner_admission_comes_from_host_state_not_the_reviewer_name(self) -> None:
        _load_router()
        plugin_api = sys.modules["hermes_screening_room_api"]
        class State:
            pass
        request = types.SimpleNamespace(state=State())
        self.assertFalse(plugin_api._owner_admitted(request))
        request.state.hosted_http_authenticated = True
        self.assertTrue(plugin_api._owner_admitted(request))
        request.state.hosted_http_authenticated = False
        request.state.native_http_principal = {"capabilities": ["http:owner"]}
        self.assertTrue(plugin_api._owner_admitted(request))
        request.state.native_http_principal = {"capabilities": ["http:read"]}
        self.assertFalse(plugin_api._owner_admitted(request))

    def test_loopback_session_token_is_refused_on_gated_deployment(self) -> None:
        _load_router()
        plugin_api = sys.modules["hermes_screening_room_api"]
        app_state = types.SimpleNamespace(auth_required=True)
        request = types.SimpleNamespace(
            state=types.SimpleNamespace(), app=types.SimpleNamespace(state=app_state),
            client=types.SimpleNamespace(host="127.0.0.1"),
        )
        # CI has no host package installed: stub the module rather than import it.
        fake_host = types.ModuleType("hermes_cli.web_server")
        fake_host._has_valid_session_token = lambda req: True
        with mock.patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.web_server": fake_host}):
            self.assertFalse(plugin_api._owner_admitted(request))
            app_state.auth_required = False
            self.assertTrue(plugin_api._owner_admitted(request))

    def test_ungated_remote_session_peek_is_not_owner_admission(self) -> None:
        """A `session` value on an ungated deployment is a peek, not proof of the owner."""
        _load_router()
        plugin_api = sys.modules["hermes_screening_room_api"]
        app_state = types.SimpleNamespace(auth_required=False)
        # Remote peer presenting a session value on an ungated bind: refused.
        remote = types.SimpleNamespace(
            state=types.SimpleNamespace(session=types.SimpleNamespace(user_id="u")),
            app=types.SimpleNamespace(state=app_state),
            client=types.SimpleNamespace(host="192.168.50.20"),
        )
        self.assertFalse(plugin_api._owner_admitted(remote))
        # Same session from a loopback peer is the local owner.
        loopback = types.SimpleNamespace(
            state=types.SimpleNamespace(session=types.SimpleNamespace(user_id="u")),
            app=types.SimpleNamespace(state=app_state),
            client=types.SimpleNamespace(host="127.0.0.1"),
        )
        self.assertTrue(plugin_api._owner_admitted(loopback))
        # No client at all (in-process / test harness) is never assumed to be local.
        anonymous = types.SimpleNamespace(
            state=types.SimpleNamespace(session=types.SimpleNamespace(user_id="u")),
            app=types.SimpleNamespace(state=app_state),
        )
        self.assertFalse(plugin_api._owner_admitted(anonymous))

    def test_loopback_token_requires_a_loopback_peer(self) -> None:
        _load_router()
        plugin_api = sys.modules["hermes_screening_room_api"]
        fake_host = types.ModuleType("hermes_cli.web_server")
        fake_host._has_valid_session_token = lambda req: True
        app_state = types.SimpleNamespace(auth_required=False)
        with mock.patch.dict(sys.modules, {"hermes_cli": types.ModuleType("hermes_cli"), "hermes_cli.web_server": fake_host}):
            remote = types.SimpleNamespace(
                state=types.SimpleNamespace(), app=types.SimpleNamespace(state=app_state),
                client=types.SimpleNamespace(host="10.0.0.5"),
            )
            self.assertFalse(plugin_api._owner_admitted(remote))
            loopback = types.SimpleNamespace(
                state=types.SimpleNamespace(), app=types.SimpleNamespace(state=app_state),
                client=types.SimpleNamespace(host="::1"),
            )
            self.assertTrue(plugin_api._owner_admitted(loopback))

    def test_gated_verified_session_is_admitted_even_off_loopback(self) -> None:
        _load_router()
        plugin_api = sys.modules["hermes_screening_room_api"]
        request = types.SimpleNamespace(
            state=types.SimpleNamespace(session=types.SimpleNamespace(user_id="u")),
            app=types.SimpleNamespace(state=types.SimpleNamespace(auth_required=True)),
            client=types.SimpleNamespace(host="192.168.50.20"),
        )
        self.assertTrue(plugin_api._owner_admitted(request))

    def test_http_review_without_host_state_is_not_owner_admitted(self) -> None:
        """The HTTP edge is the only place that can set host admission."""
        from screening_room import config, publisher, reviews

        cfg = config.load_screening_config()
        source = self.tmp / "admission-cut.mp4"
        source.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"A" * 2048)
        published = publisher.publish_asset_file(
            cfg, source_path=source, project_id="demo", episode_id="ep01",
            asset_slug="admission-cut", title="Admission Cut", note="First pass.",
        )
        _load_router()
        api = sys.modules["hermes_screening_room_api"]
        app = FastAPI()
        app.include_router(api.router, prefix="/api/plugins/screening-room")
        client = TestClient(app)
        from screening_room import catalog as catalog_mod

        (_, (_, meta)), = [
            item for item in catalog_mod.scan_catalog(cfg).items() if item[0] == published["video_id"]
        ]
        with mock.patch.object(api, "_cfg", return_value=cfg), mock.patch.object(api, "_owner_admitted", return_value=False):
            response = client.post(
                "/api/plugins/screening-room/reviews",
                json={
                    "video_id": published["video_id"], "version": published["version"],
                    "fingerprint": meta["fingerprint"],
                    "decision": "approved", "reviewer": "random viewer",
                },
            )
        self.assertEqual(response.status_code, 200)
        row = reviews.list_reviews(cfg.reviews_db, video_id=published["video_id"])[0]
        self.assertFalse(row["admitted_by_host"])

    def test_review_follow_up_falls_back_to_saved_action(self) -> None:
        """A second lookup (or a slow dispatcher) still reports the Kanban card."""
        _load_router()  # loads dashboard/plugin_api.py as hermes_screening_room_api
        plugin_api = sys.modules["hermes_screening_room_api"]

        action = {"action": "created", "task_id": "t_1", "board": "b", "table": "reviews", "review_id": 7}
        events = mock.MagicMock()
        events.process.return_value = []
        events.action_for.return_value = action
        found = asyncio.run(plugin_api._follow_up(events, object(), "reviews", 7))
        self.assertEqual(found, action)
        events.action_for.assert_called_once_with(mock.ANY, "reviews", 7)

    def test_review_events_module_is_loaded_under_the_core_package(self) -> None:
        _load_router()
        plugin_api = sys.modules["hermes_screening_room_api"]
        core_events = plugin_api._review_events(mock.MagicMock())
        self.assertIs(core_events, sys.modules["hermes_screening_room_core.review_events"])
        # Loading twice must return the same instance, not a second copy.
        self.assertIs(plugin_api._review_events(mock.MagicMock()), core_events)

    def test_wait_instruction_has_no_deadline(self) -> None:
        """A timed park would wake a card (even a renamed OWNER HOLD) with no verdict."""
        plugin_mod = _load_plugin_module()
        tools = {}

        class Ctx:
            def get_config(self, key, default=None):
                return default

            def register_tool(self, *, name, toolset, schema, handler):
                tools[name] = handler

            def register_hook(self, name, cb):
                pass

        plugin_mod.register(Ctx())

        from screening_room import config as config_mod

        library = self.tmp / "library"
        cfg = config_mod.load_screening_config(
            {
                "library_root": str(library),
                "reviews_db": str(self.tmp / "reviews.sqlite3"),
                "kanban_boards_dir": str(self.tmp / "boards"),
                "kanban_sync_state": str(self.tmp / "sync.json"),
                "default_project": "demo",
            }
        )
        from screening_room import kanban_sync

        kanban_sync.ensure_episode_folder(library, "demo", "ep01", kanban_board="board")
        source = self.tmp / "wait-cut.mp4"
        source.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"A" * 2048)
        with mock.patch.object(plugin_mod, "_cfg_from_ctx", return_value=cfg), mock.patch.dict(
            os.environ,
            {"HERMES_KANBAN_BOARD": "board", "HERMES_KANBAN_TASK": "t_pub", "HERMES_KANBAN_HOME": str(self.tmp)},
        ):
            res = json.loads(
                tools["screening_publish_asset"](
                    {"source_path": str(source), "project_id": "demo", "episode_id": "ep01", "asset_slug": "cut"}
                )
            )
        self.assertIn("to_wait_for_verdict", res, res)
        text = res["to_wait_for_verdict"]
        self.assertNotIn("until", text)
        self.assertNotIn("deadline wake", text)
        self.assertIn(f"SCREENING_ROOM_REVIEW:{res['video_id']}", text)
        self.assertIn("no deadline", text)

    def test_plugin_register_surface(self) -> None:
        plugin_mod = _load_plugin_module()
        tools = {}
        hooks = []
        skills = []
        clis = []

        class MockCtx:
            def get_config(self, key, default=None):
                return default

            def register_tool(self, *, name, toolset, schema, handler):
                tools[name] = handler

            def register_hook(self, name, cb):
                hooks.append(name)

            def register_skill(self, name, path, description=""):
                skills.append((name, path))

            def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""):
                clis.append((name, setup_fn, handler_fn))

        plugin_mod.register(MockCtx())
        self.assertEqual(
            set(tools.keys()),
            {
                "screening_list_projects",
                "screening_get_episode",
                "screening_get_timeline",
                "screening_list_reviews",
                "screening_publish_asset",
                "screening_create_episode",
                "screening_sync_kanban",
            },
        )
        self.assertEqual(len(hooks), 6)
        self.assertEqual(hooks.count("on_kanban_dispatch_tick"), 2)
        self.assertEqual(len(skills), 1)
        self.assertEqual(len(clis), 1)

        out = json.loads(tools["screening_create_episode"]({"project_id": "demo", "episode_id": "ep01"}))
        self.assertEqual(out["action"], "created")
        listing = json.loads(tools["screening_list_projects"]({}))
        self.assertEqual(listing["summary"]["episode_count"], 1)


    def test_legacy_standalone_sqlite_schema_compat(self) -> None:
        from screening_room import reviews

        legacy_db = self.tmp / "legacy_reviews.sqlite3"
        conn = sqlite3.connect(legacy_db)
        conn.executescript(
            """
            CREATE TABLE reviews (
                id INTEGER PRIMARY KEY,
                video_id TEXT NOT NULL,
                version TEXT NOT NULL,
                title TEXT NOT NULL,
                decision TEXT NOT NULL CHECK(decision IN ('approved', 'feedback')),
                note TEXT NOT NULL,
                time_s REAL,
                created_utc TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
            );
            CREATE TABLE episode_reviews (
                id INTEGER PRIMARY KEY,
                project_id TEXT NOT NULL,
                episode_id TEXT NOT NULL,
                title TEXT NOT NULL,
                gate_card_id TEXT,
                decision TEXT NOT NULL CHECK(decision IN ('approved', 'feedback')),
                note TEXT NOT NULL,
                created_utc TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
            );
            """
        )
        conn.execute(
            "INSERT INTO reviews (video_id, version, title, decision, note) VALUES ('v1', 'rev1', 'Cut 1', 'approved', 'Good')"
        )
        conn.commit()
        conn.close()

        self.assertEqual(reviews.latest_asset_decisions(legacy_db), {("v1", "rev1"): "approved"})
        rows = reviews.list_reviews(legacy_db, video_id="v1")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["reviewer"], "owner")

        added = reviews.add_review(
            legacy_db,
            video_id="v1",
            version="rev1",
            decision="feedback",
            note="Tighten edit",
            title="Cut 1",
        )
        self.assertEqual(added["decision"], "feedback")
        ep_added = reviews.add_episode_review(
            legacy_db,
            project_id="demo",
            episode_id="ep01",
            decision="approved",
            note="Ready",
            title="EP01",
            gate_card_id="t_gate",
        )
        self.assertEqual(ep_added["decision"], "approved")
        self.assertEqual(reviews.latest_episode_decisions(legacy_db)[("demo", "ep01")]["decision"], "approved")


if __name__ == "__main__":
    unittest.main()
