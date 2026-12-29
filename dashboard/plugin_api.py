"""FastAPI router for Hermes Screening Room, mounted at ``/api/plugins/screening-room/``.

Provides:
- Read endpoints for status, projects, episodes, assets, revisions, Kanban badges,
  and append-only review feeds.
- Write endpoints for human review decisions (asset revisions & episode gates),
  creating projects/episodes, and triggering read-only Kanban sync.
- HTTP Range-capable media streaming (`/media/{video_id}`) for Web Dashboard
  and direct browser playback with strict containment & version checks.
- Base64 data-URL image preview endpoint (`/media-data/{video_id}`) so Desktop
  plugins work seamlessly on local, remote, and OAuth gateways without raw
  bridge access.
- Read-only episode timeline (`/timeline`): the cut, its parts and the notes
  pinned to it, built from the catalog and review ledger alone.
- WebSocket `/events` hub for live updates alongside `broadcast_plugin_event`.
"""
from __future__ import annotations

import asyncio
import base64
import importlib
import importlib.util
import ipaddress
import logging
import os
from pathlib import Path
import re
import sys
from typing import Any, BinaryIO, Iterator

from fastapi import APIRouter, Body, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse

PLUGIN_DIR = Path(__file__).resolve().parent.parent
MAX_IMAGE_DATA_URL_BYTES = 16 * 1024 * 1024
log = logging.getLogger(__name__)


def _load_core():
    """Import screening_room package from PLUGIN_DIR cleanly even under file-loaded routers."""
    pkg_name = "hermes_screening_room_core"
    if pkg_name not in sys.modules:
        pkg_dir = PLUGIN_DIR / "screening_room"
        spec = importlib.util.spec_from_file_location(
            pkg_name,
            pkg_dir / "__init__.py",
            submodule_search_locations=[str(pkg_dir)],
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Could not load screening_room from {pkg_dir}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[pkg_name] = mod
        spec.loader.exec_module(mod)

    def _sub(name: str):
        full = f"{pkg_name}.{name}"
        if full not in sys.modules:
            spec = importlib.util.spec_from_file_location(full, PLUGIN_DIR / "screening_room" / f"{name}.py")
            if spec is None or spec.loader is None:
                raise RuntimeError(f"Could not load {full}")
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full] = mod
            spec.loader.exec_module(mod)
        return sys.modules[full]

    return _sub("config"), _sub("reviews"), _sub("kanban_sync"), _sub("catalog")


def _review_events(cfg: Any) -> Any:
    _load_core()
    # Load the events module the same way _load_core loads its siblings: by
    # explicit file path under the core package name. importlib.import_module
    # would depend on sys.path and could create a second module instance
    # sharing the same on-disk cursor, doubling in-process bookkeeping.
    name = "hermes_screening_room_core.review_events"
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / "screening_room" / "review_events.py")
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Could not load {name}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
    mod = sys.modules[name]
    try:
        mod.ensure_cursor(cfg)  # before the write, so the new verdict counts as new
    except Exception:
        log.warning("screening-room: review event cursor setup failed", exc_info=True)
    return mod


def _duplicate_review(
    reviews_mod: Any, cfg: Any, table: str, body: dict[str, Any], admitted: bool
) -> dict[str, Any] | None:
    """Return the existing verdict for an exact retry, before writing a new row.

    The token lookup spans the whole ledger and respects authority class; a
    retry must return the original row's follow-up, not create a second one.
    """
    token = str(body.get("client_idempotency_key") or "").strip()[:200]
    if not token:
        return None
    return reviews_mod.find_client_key(cfg.reviews_db, table, token, admitted=admitted)


async def _follow_up(events: Any, cfg: Any, table: str, review_id: int) -> dict[str, Any] | None:
    """Hand the saved verdict to Kanban now. The review stands even if this fails."""
    try:
        actions = await asyncio.to_thread(events.process, cfg)
        found = next((a for a in actions if a["table"] == table and a["review_id"] == review_id), None)
        return found or events.action_for(cfg, table, review_id)
    except Exception:
        log.warning("screening-room: review follow-up failed", exc_info=True)
        return None


def _is_loopback_peer(request: Request) -> bool:
    """True only for a connection directly from a loopback address."""
    client = getattr(request, "client", None)
    host = str(getattr(client, "host", "") or "")
    if not host:
        return False
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _owner_admitted(request: Request) -> bool:
    """Only host-computed authentication can authorize privileged follow-up.

    The gateway's in-process mount does not always set the hosted/native
    flags, so also accept the two checks the host itself uses on POST routes:
    a verified gated session and a validated loopback session token.
    ``reviewer`` in the body is display data and is never consulted.
    """
    state = getattr(request, "state", None)
    if state is None:
        return False
    if getattr(state, "hosted_http_authenticated", False):
        return True
    principal = getattr(state, "native_http_principal", None)
    if principal is not None:
        caps = getattr(principal, "capabilities", None)
        if caps is None and isinstance(principal, dict):
            caps = principal.get("capabilities")
        if caps is None or "http:owner" in set(caps):
            return True
    app_state = getattr(getattr(request, "app", None), "state", None)
    gated = bool(app_state is not None and getattr(app_state, "auth_required", False))
    if getattr(state, "session", None) is not None:
        # In gated mode the host's middleware verified the session. On an
        # ungated deployment a session value is only a "signed in" peek and a
        # deployment can be bound to a non-loopback interface; require an
        # owner principal (already handled above) or a loopback peer.
        return gated or _is_loopback_peer(request)
    if gated:
        return False
    # A loopback session token is only meaningful in loopback mode and only
    # from a loopback peer: the host refuses it on gated deployments, and a
    # remote client on an ungated deployment must not be treated as the owner.
    if not _is_loopback_peer(request):
        return False
    try:
        from hermes_cli.web_server import _has_valid_session_token  # type: ignore

        return bool(_has_valid_session_token(request))
    except Exception:
        return False


def _reviewer_from(body: dict[str, Any], cfg: Any) -> str:
    """A display name is data, not proof of release authority."""
    return str(body.get("reviewer") or cfg.default_reviewer).strip()[:120] or cfg.default_reviewer


class _EventHub:
    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    async def broadcast(self, event: str, payload: dict[str, Any] | None = None) -> None:
        frame = {"event": event, **(payload or {})}
        dead: list[WebSocket] = []
        for ws in list(self._clients):
            try:
                await ws.send_json(frame)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._clients.discard(ws)
        try:
            from hermes_cli.plugin_events import broadcast_plugin_event  # type: ignore

            broadcast_plugin_event("screening-room", event, payload or {})
        except Exception:
            pass


_hub = _EventHub()
router = APIRouter()
log = logging.getLogger(__name__)

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_CHUNK_SIZE = 1024 * 256


def _content_disposition(filename: Any, mode: str = "inline") -> str:
    """Build a single-line Content-Disposition from untrusted catalog names."""
    safe_name = "".join(
        char for char in str(filename) if 32 <= ord(char) < 127
    ).replace("\\", "\\\\").replace('"', '\\"')
    return f'{mode}; filename="{safe_name}"'


def _cfg():
    config_mod, _, _, _ = _load_core()
    return config_mod.load_screening_config()


def _load_timeline():
    """Load the episode timeline module once, via the same core package."""
    _load_core()
    full = "hermes_screening_room_core.timeline"
    if full not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            full, PLUGIN_DIR / "screening_room" / "timeline.py"
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Could not load {full}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[full] = mod
        spec.loader.exec_module(mod)
    return sys.modules[full]


def _load_view():
    """Load the read-only assembly view module once, via the same core package."""
    full = "hermes_screening_room_core.assembly_view"
    if full not in sys.modules:
        spec = importlib.util.spec_from_file_location(
            full, PLUGIN_DIR / "screening_room" / "assembly_view.py"
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Could not load {full}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[full] = mod
        spec.loader.exec_module(mod)
    return sys.modules[full]


def _assembly_profile(view, cfg, request) -> None:
    """Require the host-injected single-owner profile on every assembly GET."""
    try:
        view._profile(cfg, request)
    except view.Unauthorized as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


def _view_http_error(view, exc) -> HTTPException:
    """Map view errors to stable HTTP statuses without leaking local paths."""
    if isinstance(exc, view.Unauthorized):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, view.InvalidScope):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, view.ProfileUnavailable):
        return HTTPException(status_code=404, detail="Assembly profile is not available")
    if isinstance(exc, view.UnknownAssembly):
        return HTTPException(status_code=404, detail="Assembly not found")
    if isinstance(exc, view.StaleAssemblyMedia):
        return HTTPException(status_code=410, detail="Pinned media is stale")
    return HTTPException(status_code=400, detail="Invalid assembly request")


def _view_call(view, fn, *args, **kwargs):
    """Run a read-only view function and translate its guarded errors."""
    try:
        return fn(*args, **kwargs)
    except view.ViewError as exc:
        raise _view_http_error(view, exc) from exc
    except view.store.NotFound as exc:
        raise HTTPException(status_code=404, detail="Assembly not found") from exc


def _maybe_sync(
    cfg: Any, *, force: bool = False, board: str | None = None, failed: list[dict[str, str]] | None = None
) -> list[dict[str, Any]]:
    """Sync linked boards. A page load never fails on a board; a caller that passes ``failed`` learns which did."""
    if not force and not cfg.auto_sync_kanban:
        return []
    _, _, kanban_mod, _ = _load_core()
    try:
        return kanban_mod.sync_kanban_events(
            cfg.library_root,
            boards_dir=cfg.kanban_boards_dir,
            state_path=cfg.kanban_sync_state,
            board_filter=board,
            force=force,
            failed=failed,
        )
    except Exception as exc:
        if failed is not None:
            failed.append({"board": board or "", "error": str(exc)[:200]})
        return []


@router.get("/status")
async def get_status() -> dict[str, Any]:
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    await asyncio.to_thread(_maybe_sync, cfg)
    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    return {
        "ok": True,
        "plugin": "screening-room",
        "config": cfg.to_public_dict(),
        "summary": snap["summary"],
        "library_exists": cfg.library_root.is_dir(),
        "reviews_db_exists": cfg.reviews_db.is_file(),
    }


@router.get("/snapshot")
async def get_snapshot() -> dict[str, Any]:
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    await asyncio.to_thread(_maybe_sync, cfg)
    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    return {
        "config": cfg.to_public_dict(),
        "summary": snap["summary"],
        "projects": snap["projects"],
        "episodes": snap["episodes"],
        "assets": snap["assets"],
        "kanban_badges": snap["kanban_badges"],
    }


@router.get("/projects")
async def list_projects() -> list[dict[str, Any]]:
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    await asyncio.to_thread(_maybe_sync, cfg)
    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    return snap["projects"]


@router.post("/projects")
async def create_project(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    _, _, kanban_mod, _ = _load_core()
    cfg = _cfg()
    project_id = str(body.get("project_id") or "").strip()
    title = str(body.get("title") or "").strip() or None
    description = str(body.get("description") or "").strip()
    kanban_board = str(body.get("kanban_board") or "").strip() or None
    try:
        proj_path, action = await asyncio.to_thread(
            kanban_mod.ensure_project,
            cfg.library_root,
            project_id,
            title=title,
            description=description,
            kanban_board=kanban_board,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await _hub.broadcast("updated", {"reason": "project_created", "project_id": project_id})
    return {"action": action, "project_id": project_id, "folder": str(proj_path)}


@router.get("/episodes")
async def list_episodes(
    project: str | None = Query(default=None),
    episode: str | None = Query(default=None),
) -> Any:
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    await asyncio.to_thread(_maybe_sync, cfg)
    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    eps = snap["episodes"]
    if project:
        eps = [e for e in eps if e["project_id"] == project]
    if episode:
        eps = [e for e in eps if e["episode_id"] == episode]
        if not eps:
            raise HTTPException(status_code=404, detail="Episode not found")
        return eps[0]
    return eps


@router.post("/episodes")
async def create_episode(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    _, _, kanban_mod, _ = _load_core()
    cfg = _cfg()
    project_id = str(body.get("project_id") or cfg.default_project or "").strip()
    episode_id = str(body.get("episode_id") or "").strip()
    if not project_id or not episode_id:
        raise HTTPException(status_code=400, detail="project_id and episode_id are required")
    try:
        ep_path, action = await asyncio.to_thread(
            kanban_mod.ensure_episode_folder,
            cfg.library_root,
            project_id,
            episode_id,
            title=str(body.get("title") or "").strip() or None,
            code=str(body.get("code") or "").strip() or None,
            kind=str(body.get("kind") or "Episode").strip() or "Episode",
            description=str(body.get("description") or "").strip() or None,
            kanban_board=str(body.get("kanban_board") or "").strip() or None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await _hub.broadcast(
        "updated",
        {"reason": "episode_created", "project_id": project_id, "episode_id": episode_id},
    )
    return {
        "action": action,
        "project_id": project_id,
        "episode_id": episode_id,
        "folder": str(ep_path),
        "assets_dir": str(ep_path / "assets"),
    }


@router.get("/assets")
async def list_assets(
    project: str | None = Query(default=None),
    episode: str | None = Query(default=None),
) -> list[dict[str, Any]]:
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    rows = snap["assets"]
    if project:
        rows = [a for a in rows if a["project_id"] == project]
    if episode:
        rows = [a for a in rows if a["episode_id"] == episode]
    return rows


@router.get("/timeline")
async def get_timeline(
    project: str = Query(...),
    episode: str = Query(...),
    video: str | None = Query(default=None),
) -> dict[str, Any]:
    """One episode as a timeline: its cut, parts, bound clips and timed notes.

    Read-only, and independent of the versioned assembly store: it is built
    from the catalog and the review ledger, which this router already serves.
    """
    timeline_mod = _load_timeline()
    cfg = _cfg()
    try:
        return await asyncio.to_thread(
            timeline_mod.build_episode_timeline, cfg, project, episode, video_id=video or None
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/kanban-badges")
async def get_kanban_badges() -> dict[str, Any]:
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    return {"badges": snap["kanban_badges"]}


@router.get("/reviews")
async def get_reviews(
    video: str | None = Query(default=None),
    videos: str | None = Query(default=None),
    version: str | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=2000),
) -> list[dict[str, Any]]:
    _, reviews_mod, _, _ = _load_core()
    cfg = _cfg()
    video_ids = [v.strip() for v in videos.split(",") if v.strip()] if videos else None
    return await asyncio.to_thread(
        reviews_mod.list_reviews,
        cfg.reviews_db,
        video_id=video,
        video_ids=video_ids,
        version=version,
        limit=limit,
    )


@router.post("/reviews")
async def post_review(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    _, reviews_mod, _, catalog_mod = _load_core()
    cfg = _cfg()
    video_id = str(body.get("video_id") or "").strip()
    version = str(body.get("version") or "").strip()
    fingerprint = str(body.get("fingerprint") or "").strip()
    if not video_id:
        raise HTTPException(status_code=400, detail="video_id is required")
    if not version:
        # The verdict must name the bytes the reviewer actually saw; stamping
        # the current version here would let an old approval act on new bytes.
        raise HTTPException(status_code=400, detail="version is required for a media review")

    cat = await asyncio.to_thread(catalog_mod.scan_catalog, cfg)
    item = cat.get(video_id)
    if not item:
        raise HTTPException(status_code=404, detail="Media asset revision not found")
    _, meta = item
    if (version and version != meta["version"]) or (fingerprint and fingerprint != meta["fingerprint"]):
        raise HTTPException(
            status_code=409,
            detail="Media file changed on disk; reload before submitting review.",
        )
    # Another file can have the same date and size, so both have to be named.
    if not version or not fingerprint:
        raise HTTPException(status_code=400, detail="version and fingerprint of the watched file are required; reload Screening Room")
    # The scan's fingerprint is cached; re-read now so bytes swapped between
    # the scan and this POST never get stamped with the verdict.
    path = item[0]
    _, _, kanban_mod, _ = _load_core()

    def _fresh_matches() -> bool:
        fd = kanban_mod.open_contained(path, cfg.library_root)
        if fd is None:
            return False
        try:
            return catalog_mod.mediaprobe.fingerprint_fd(fd, path, os.fstat(fd), fresh=True) == fingerprint
        finally:
            os.close(fd)

    if not await asyncio.to_thread(_fresh_matches):
        raise HTTPException(
            status_code=409,
            detail="Media file changed on disk; reload before submitting review.",
        )

    events = _review_events(cfg)
    admitted = _owner_admitted(request)
    duplicate = _duplicate_review(reviews_mod, cfg, "reviews", body, admitted)
    if duplicate is not None:
        return {
            **duplicate,
            "followup": events.action_for(cfg, "reviews", duplicate["id"]),
            "duplicate": True,
        }
    try:
        reviews_mod.validate_review_payload(
            decision=body.get("decision"), note=body.get("note", ""), time_s=body.get("time_s"),
            reviewer=body.get("reviewer") or cfg.default_reviewer,
        )
        await asyncio.to_thread(catalog_mod.remember_reviewed_files, cfg, cat, video_id)
        row = await asyncio.to_thread(
            reviews_mod.add_review,
            cfg.reviews_db,
            video_id=video_id,
            version=meta["version"],
            decision=body.get("decision"),
            note=body.get("note", ""),
            time_s=body.get("time_s"),
            reviewer=_reviewer_from(body, cfg),
            source=str(body.get("source") or "hermes-ui"),
            title=meta.get("title", ""),
            client_key=str(body.get("client_idempotency_key") or "").strip()[:200],
            host_admitted=admitted,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    await _hub.broadcast(
        "review.created",
        {
            "video_id": video_id,
            "asset_id": meta["asset_id"],
            "project_id": meta["project_id"],
            "episode_id": meta["episode_id"],
            "decision": row["decision"],
        },
    )
    followup = await _follow_up(events, cfg, "reviews", row["id"])
    return {**row, "followup": followup}


@router.get("/episode-reviews")
async def get_episode_reviews(
    project: str | None = Query(default=None),
    episode: str | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=2000),
) -> list[dict[str, Any]]:
    _, reviews_mod, _, _ = _load_core()
    cfg = _cfg()
    return await asyncio.to_thread(
        reviews_mod.list_episode_reviews,
        cfg.reviews_db,
        project_id=project,
        episode_id=episode,
        limit=limit,
    )


@router.post("/episode-reviews")
async def post_episode_review(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    _, reviews_mod, _, catalog_mod = _load_core()
    cfg = _cfg()
    project_id = str(body.get("project_id") or "").strip()
    episode_id = str(body.get("episode_id") or "").strip()
    if not project_id or not episode_id:
        raise HTTPException(status_code=400, detail="project_id and episode_id are required")

    snap = await asyncio.to_thread(catalog_mod.build_hierarchy, cfg)
    ep_match = next((e for e in snap["episodes"] if e["project_id"] == project_id and e["episode_id"] == episode_id), None)
    if not ep_match:
        raise HTTPException(status_code=404, detail="Episode not found")

    events = _review_events(cfg)
    admitted = _owner_admitted(request)
    duplicate = _duplicate_review(reviews_mod, cfg, "episode_reviews", body, admitted)
    if duplicate is not None:
        return {
            **duplicate,
            "followup": events.action_for(cfg, "episode_reviews", duplicate["id"]),
            "duplicate": True,
        }
    try:
        row = await asyncio.to_thread(
            reviews_mod.add_episode_review,
            cfg.reviews_db,
            project_id=project_id,
            episode_id=episode_id,
            decision=body.get("decision"),
            note=body.get("note", ""),
            reviewer=_reviewer_from(body, cfg),
            source=str(body.get("source") or "hermes-ui"),
            title=ep_match.get("title", ""),
            gate_card_id=((ep_match.get("kanban") or {}).get("gate_card") or {}).get("id"),
            client_key=str(body.get("client_idempotency_key") or "").strip()[:200],
            host_admitted=admitted,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    await _hub.broadcast(
        "episode_review.created",
        {"project_id": project_id, "episode_id": episode_id, "decision": row["decision"]},
    )
    followup = await _follow_up(events, cfg, "episode_reviews", row["id"])
    return {**row, "followup": followup}


@router.post("/sync-kanban")
async def sync_kanban(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
    cfg = _cfg()
    board = str((body or {}).get("board") or "").strip() or None
    failed: list[dict[str, str]] = []
    actions = await asyncio.to_thread(_maybe_sync, cfg, force=True, board=board, failed=failed)
    if actions:
        await _hub.broadcast("updated", {"reason": "kanban_sync", "count": len(actions)})
    return {"synced": len(actions), "actions": actions, "failed": failed}


@router.get("/media-data/{video_id}")
async def get_media_data_url(
    video_id: str,
    rev: str | None = Query(default=None),
) -> dict[str, Any]:
    """Return a base64 data URL for image assets (works over any Desktop gateway transport)."""
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    cat = await asyncio.to_thread(catalog_mod.scan_catalog, cfg)
    item = cat.get(video_id)
    if not item:
        raise HTTPException(status_code=404, detail="Media not found")
    path, meta = item
    if rev and rev != meta["version"]:
        raise HTTPException(status_code=410, detail="Stale media version; refresh catalog")
    if meta["media_type"] != "image":
        raise HTTPException(status_code=400, detail="media-data endpoint is for image assets only")
    if meta["size"] > MAX_IMAGE_DATA_URL_BYTES:
        raise HTTPException(status_code=413, detail="Image exceeds 16 MB inline preview limit")

    def read() -> bytes:
        with _open_media(cfg, path, meta) as handle:
            return handle.read(MAX_IMAGE_DATA_URL_BYTES)

    raw = await asyncio.to_thread(read)
    b64 = base64.b64encode(raw).decode("ascii")
    return {
        "video_id": video_id,
        "mime_type": meta["mime_type"],
        "data_url": f"data:{meta['mime_type']};base64,{b64}",
    }


def _open_media(cfg: Any, path: Path, meta: dict[str, Any]) -> BinaryIO:
    """Open the exact file the catalog described, wherever its name points by now."""
    _, _, kanban_mod, catalog_mod = _load_core()
    fd = kanban_mod.open_contained(path, cfg.library_root)
    if fd is None:
        raise HTTPException(status_code=404, detail="Media not found")
    if catalog_mod.mediaprobe.fingerprint_fd(fd, path, os.fstat(fd)) != meta["fingerprint"]:
        os.close(fd)
        raise HTTPException(status_code=410, detail="Stale media version; refresh catalog")
    handle = os.fdopen(fd, "rb")
    handle.seek(0)
    return handle


@router.get("/media/{video_id}")
async def stream_media(
    video_id: str,
    request: Request,
    rev: str | None = Query(default=None),
    file: str | None = Query(default=None),
    download: bool = Query(default=False),
):
    """Stream media with HTTP 206 Range support for video/audio scrubbing in Web UI."""
    _, _, _, catalog_mod = _load_core()
    cfg = _cfg()
    cat = await asyncio.to_thread(catalog_mod.scan_catalog, cfg)
    item = cat.get(video_id)
    if not item:
        raise HTTPException(status_code=404, detail="Media not found")
    path, meta = item
    if (rev and rev != meta["version"]) or (file and file != meta["fingerprint"]):
        raise HTTPException(status_code=410, detail="Stale media version; refresh catalog")

    mime = meta["mime_type"]
    disposition = _content_disposition(
        meta["filename"], "attachment" if download else "inline"
    )
    file_size = meta["size"]

    def send(handle: BinaryIO, start: int, length: int) -> Iterator[bytes]:
        with handle:
            handle.seek(start)
            while length > 0:
                chunk = handle.read(min(_CHUNK_SIZE, length))
                if not chunk:
                    break
                length -= len(chunk)
                yield chunk

    headers = {"Accept-Ranges": "bytes", "Content-Disposition": disposition, "Cache-Control": "no-store"}
    range_header = request.headers.get("range")
    if not range_header:
        handle = await asyncio.to_thread(_open_media, cfg, path, meta)
        return StreamingResponse(send(handle, 0, file_size), media_type=mime, headers={**headers, "Content-Length": str(file_size)})

    m = _RANGE_RE.match(range_header.strip())
    if not m:
        raise HTTPException(status_code=416, detail="Invalid Range header")

    start_s, end_s = m.group(1), m.group(2)
    if start_s == "" and end_s == "":
        raise HTTPException(status_code=416, detail="Empty Range header")

    if start_s == "":
        suffix = int(end_s)
        start = max(0, file_size - suffix)
        end = file_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else file_size - 1

    if start >= file_size or start > end:
        raise HTTPException(
            status_code=416,
            detail="Requested Range Not Satisfiable",
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    end = min(end, file_size - 1)
    content_length = end - start + 1

    handle = await asyncio.to_thread(_open_media, cfg, path, meta)
    return StreamingResponse(
        send(handle, start, content_length),
        status_code=206,
        media_type=mime,
        headers={**headers, "Content-Range": f"bytes {start}-{end}/{file_size}", "Content-Length": str(content_length)},
    )


@router.get("/assemblies")
async def list_assemblies(
    request: Request,
    project_id: str = Query(...),
    episode_id: str = Query(...),
) -> dict[str, Any]:
    """List pinned revisions in a scope for the human read-only timeline."""
    view = _load_view()
    cfg = _cfg()
    _assembly_profile(view, cfg, request)
    items = await asyncio.to_thread(
        _view_call, view, view.list_assembly_views, project_id, episode_id
    )
    return {"items": items}


@router.get("/assemblies/{revision_id}")
async def get_assembly_view(
    revision_id: str,
    request: Request,
    project_id: str = Query(...),
    episode_id: str = Query(...),
) -> dict[str, Any]:
    """Return one pinned revision as a sanitized, read-only timeline."""
    view = _load_view()
    cfg = _cfg()
    _assembly_profile(view, cfg, request)
    return await asyncio.to_thread(
        _view_call, view, view.build_assembly_view, project_id, episode_id, revision_id
    )


@router.get("/assemblies/{revision_id}/diff")
async def get_assembly_diff(
    revision_id: str,
    request: Request,
    base: str = Query(...),
    project_id: str = Query(...),
    episode_id: str = Query(...),
) -> dict[str, Any]:
    """Expose the exact agent-tool diff for two immutable revisions."""
    view = _load_view()
    cfg = _cfg()
    _assembly_profile(view, cfg, request)
    return await asyncio.to_thread(
        _view_call, view, view.diff_view, project_id, episode_id, base, revision_id
    )


@router.get("/assemblies/{revision_id}/media/{video_id}")
async def stream_assembly_media(
    revision_id: str,
    video_id: str,
    request: Request,
    rev: str | None = Query(default=None),
    project_id: str = Query(...),
    episode_id: str = Query(...),
):
    """Stream one exact pinned member from a scoped, verified file descriptor."""
    view = _load_view()
    cfg = _cfg()
    _assembly_profile(view, cfg, request)
    path, meta, file_size, pin_key = await asyncio.to_thread(
        _view_call, view, view.resolve_assembly_media,
        project_id, episode_id, revision_id, video_id, rev, cfg,
    )
    mime = meta["mime_type"]
    disposition = _content_disposition(meta["filename"])
    common_headers = {
        "Accept-Ranges": "bytes",
        "Content-Disposition": disposition,
        "Cache-Control": "no-store",
    }
    range_header = request.headers.get("range")
    if not range_header:
        start, end = 0, file_size - 1
    else:
        match = _RANGE_RE.match(range_header.strip())
        if not match:
            raise HTTPException(status_code=416, detail="Invalid Range header")
        start_s, end_s = match.group(1), match.group(2)
        if not start_s and not end_s:
            raise HTTPException(status_code=416, detail="Empty Range header")
        if not start_s:
            start = max(0, file_size - int(end_s))
            end = file_size - 1
        else:
            start = int(start_s)
            end = int(end_s) if end_s else file_size - 1
        if start >= file_size or start > end:
            raise HTTPException(
                status_code=416,
                detail="Requested Range Not Satisfiable",
                headers={"Content-Range": f"bytes */{file_size}"},
            )
        end = min(end, file_size - 1)
    content_length = end - start + 1

    await asyncio.to_thread(
        _view_call, view, view.check_stream_identity, path, cfg.library_root, pin_key
    )
    return StreamingResponse(
        view.stream_verified_range(path, cfg.library_root, pin_key, start, content_length),
        status_code=206 if range_header else 200,
        media_type=mime,
        headers={
            **common_headers,
            **({"Content-Range": f"bytes {start}-{end}/{file_size}"} if range_header else {}),
            "Content-Length": str(content_length),
        },
    )


def _socket_authorized(websocket: WebSocket) -> bool:
    """The host's own check of a socket's credential, the one its core sockets use.

    The host's plugin gate does not make it on a loopback dashboard, where the
    HTTP routes do ask for the session token. Without that check the socket
    stays closed, and the pages fall back to refreshing on a timer.
    """
    try:
        from hermes_cli.web_server_chat import _ws_auth_ok  # type: ignore

        return bool(_ws_auth_ok(websocket))
    except Exception:
        log.warning("screening-room: event socket refused, the host's credential check failed", exc_info=True)
        return False


@router.websocket("/events")
async def ws_events(websocket: WebSocket) -> None:
    if not _socket_authorized(websocket):
        await websocket.close(code=1008)
        return
    await _hub.connect(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        _hub.disconnect(websocket)
    except Exception:
        _hub.disconnect(websocket)
