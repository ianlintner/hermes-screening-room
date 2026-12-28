"""Check this plugin inside a real ``hermes dashboard``, without and with a sign-in.

    <hermes-agent>/venv/bin/python tests/host/check_dashboard.py

The unit tests stand in for the host; this asks the host itself. It needs an
installed Hermes (``hermes`` on PATH) and its Python, so CI does not run it. It
uses a throwaway home, library and account, and listens on loopback addresses
only: 127.0.0.2 is not on the host's own loopback list, which turns the sign-in
on without opening anything to the network.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

import httpx
import websockets

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(REPO_ROOT), str(REPO_ROOT / "tests")]
API = "/api/plugins/screening-room"
FAILED: list[str] = []


def check(name: str, ok: bool, detail: object = "") -> None:
    print(f"  {'ok  ' if ok else 'FAIL'} {name}{f'  ({detail})' if detail != '' else ''}")
    if not ok:
        FAILED.append(name)


def seed(home: Path, source: Path) -> dict:
    """One published cut, and one built assembly that pins it."""
    from screening_room import assembly_contract, assembly_view, catalog, config, publisher
    from test_assembly_api import AssemblyApiTests
    from test_timeline import make_mp4

    cfg = config.load_screening_config()
    source.write_bytes(make_mp4(60.0, padding=300_000))
    pub = publisher.publish_asset_file(cfg, source_path=source, project_id="demo", episode_id="pilot", asset_slug="main-cut")
    _, meta = catalog.scan_catalog(cfg)[pub["video_id"]]
    data = Path(pub["file_path"]).read_bytes()

    maker = object.__new__(AssemblyApiTests)  # only for its document builders
    maker.project, maker.episode = "demo", "pilot"
    maker.digest, maker.ac = hashlib.sha256(data).hexdigest(), assembly_contract
    maker._pin = lambda revision="v1": {
        "project_id": "demo", "episode_id": "pilot", "asset_id": pub["asset_id"], "video_id": pub["video_id"],
        "revision": meta["revision"], "version": meta["version"], "sha256": maker.digest, "role": "source",
    }
    doc = maker._assembly("r1")
    token = assembly_view.provision_view_token(cfg)
    with sqlite3.connect(assembly_view.store.db_path()) as conn:
        conn.executescript(assembly_view.store.SCHEMA)
        conn.execute(
            "INSERT INTO revisions (project_id,episode_id,revision_id,parent_id,operation_id,document,created_utc) VALUES (?,?,?,?,?,?,?)",
            ("demo", "pilot", "r1", None, doc["operation_id"], json.dumps(doc, sort_keys=True), "2026-01-01T00:00:00Z"))
        conn.execute("INSERT INTO heads (project_id,episode_id,revision_id) VALUES ('demo','pilot','r1')")
        conn.execute(
            "INSERT INTO builds (project_id,episode_id,revision_id,job_id,receipt,created_utc) VALUES (?,?,?,?,?,?)",
            ("demo", "pilot", "r1", "job-1", json.dumps(maker._receipt(doc), sort_keys=True), "2026-01-01T00:00:00Z"))
    return {"video": pub["video_id"], "meta": meta, "data": data, "assembly_token": token, "profile": home.name}


async def dial(url: str) -> str:
    try:
        async with websockets.connect(url, open_timeout=10):
            return "open"
    except (websockets.InvalidStatus, websockets.ConnectionClosed, websockets.InvalidHandshake):
        return "refused"


async def exercise(base: str, client: httpx.AsyncClient, ticket, item: dict) -> None:
    """``client`` is signed in; ``ticket()`` makes the query credential the host's own ``buildWsUrl`` adds."""
    socket_url = base.replace("http", "ws", 1) + API + "/events"
    check("socket with the host's credential opens", await dial(f"{socket_url}?{await ticket()}") == "open")
    for label, query in (("no credential", ""), ("a wrong token", "?token=wrong"), ("a wrong ticket", "?ticket=wrong")):
        check(f"socket with {label} is refused", await dial(socket_url + query) == "refused")

    meta = item["meta"]
    review = {"video_id": item["video"], "version": meta["version"], "decision": "feedback", "note": "host check"}
    async with websockets.connect(f"{socket_url}?{await ticket()}") as events:
        stale = await client.post(f"{API}/reviews", json={**review, "fingerprint": "0" * 32})
        check("a review of another file is refused", stale.status_code == 409, stale.status_code)
        saved = await client.post(f"{API}/reviews", json={**review, "fingerprint": meta["fingerprint"]})
        check("a review is saved", saved.status_code == 200, saved.status_code)
        event = json.loads(await asyncio.wait_for(events.recv(), 10))["event"]
        check("and reaches the socket", event == "review.created", event)

    data, part = item["data"], {"Range": "bytes=1000-1999"}
    url = f"{API}/media/{item['video']}?rev={meta['version']}&file={meta['fingerprint']}"
    res = await client.get(url, headers=part)
    check("media answers a byte range", (res.status_code, res.content) == (206, data[1000:2000]), res.headers.get("content-range"))
    res = await client.get(url)
    check("media is served whole", (res.status_code, res.content) == (200, data), len(res.content))

    preview = f"{API}/assemblies/r1/media/{item['video']}?rev={meta['revision']}&project_id=demo&episode_id=pilot"
    own = {"X-Hermes-Assembly-Token": item["assembly_token"], "X-Hermes-Assembly-Profile": item["profile"]}
    res = await client.get(preview, headers={**own, **part})
    check("assembly preview with both credentials plays", (res.status_code, res.content) == (206, data[1000:2000]), res.status_code)
    res = await client.get(preview, headers=part)
    check("assembly preview without its own token is refused", res.status_code in (401, 403), res.status_code)
    async with httpx.AsyncClient(base_url=base) as stranger:
        for label, target, headers in (("media", url, {}), ("assembly preview", preview, own), ("snapshot", f"{API}/snapshot", {})):
            res = await stranger.get(target, headers=headers)
            check(f"{label} without the session is refused", res.status_code in (401, 403), res.status_code)


async def run(mode: str, item: dict, env: dict[str, str]) -> None:
    print(f"{mode}:")
    host = "127.0.0.2" if mode == "signed in" else "127.0.0.1"
    with socket.socket() as probe:
        probe.bind((host, 0))
        port = probe.getsockname()[1]
    env = dict(env)
    password = secrets.token_urlsafe(24)
    if mode == "signed in":
        env.update(HERMES_DASHBOARD_BASIC_AUTH_USERNAME="check", HERMES_DASHBOARD_BASIC_AUTH_PASSWORD=password,
                   HERMES_DASHBOARD_BASIC_AUTH_SECRET=secrets.token_urlsafe(32))
    else:
        env["HERMES_DASHBOARD_SESSION_TOKEN"] = secrets.token_urlsafe(32)
    log = Path(env["HERMES_HOME"]) / f"check-{port}.log"
    with log.open("wb") as out:
        server = subprocess.Popen(
            ["hermes", "dashboard", "--host", host, "--port", str(port), "--skip-build", "--no-open", "--isolated"],
            env=env, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
    base = f"http://{host}:{port}"
    try:
        async with httpx.AsyncClient(base_url=base, timeout=30) as client:
            deadline = time.monotonic() + 90
            while True:
                try:
                    await client.get("/")
                    break
                except httpx.TransportError:
                    if server.poll() is not None or time.monotonic() > deadline:
                        raise SystemExit(f"the dashboard did not start:\n{log.read_text(errors='replace')[-2000:]}") from None
                    await asyncio.sleep(0.5)
            if mode == "signed in":
                res = await client.post("/auth/password-login", json={
                    "provider": "basic", "username": "check", "password": password, "next": "/"}, headers={"Origin": base})
                check("signs in", res.status_code == 200, res.status_code)

                async def ticket() -> str:
                    minted = await client.post("/api/auth/ws-ticket", headers={"Origin": base})
                    return "ticket=" + minted.json()["ticket"]
            else:
                token = env["HERMES_DASHBOARD_SESSION_TOKEN"]
                client.headers["X-Hermes-Session-Token"] = token

                async def ticket() -> str:
                    return "token=" + token
            await exercise(base, client, ticket, item)
    finally:
        os.killpg(server.pid, signal.SIGTERM)
        try:
            server.wait(15)
        except subprocess.TimeoutExpired:
            os.killpg(server.pid, signal.SIGKILL)
            server.wait()


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="screening-room-host-") as tmp:
        home = Path(tmp) / "check-home"
        (home / "plugins").mkdir(parents=True)
        (home / "plugins/screening-room").symlink_to(REPO_ROOT)
        (home / "config.yaml").write_text("plugins:\n  enabled:\n    - screening-room\n")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("HERMES_", "SCREENING_"))}
        env.update(HERMES_HOME=str(home), HERMES_KANBAN_HOME=str(home / "kanban"))
        for key in [k for k in os.environ if k.startswith("HERMES_")]:
            del os.environ[key]
        os.environ.update(HERMES_HOME=str(home), HERMES_KANBAN_HOME=str(home / "kanban"))
        item = seed(home, Path(tmp) / "cut.mp4")
        for mode in ("without a sign-in", "signed in"):
            asyncio.run(run(mode, item, env))
    print(f"{len(FAILED)} failed" if FAILED else "all passed")
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
