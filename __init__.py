"""Hermes Screening Room — private media review & approval room plugin.

Unified Hermes plugin providing:
- Agent tools for inspecting projects, episodes, assets, and review decisions,
  creating episode folders, syncing linked Kanban boards, and publishing new
  media revisions atomically.
- Kanban lifecycle hooks that automatically provision episode drop folders when
  new episode cards appear on linked boards and notify the Desktop UI.
- FastAPI backend (`dashboard/plugin_api.py`) mounted at `/api/plugins/screening-room/`.
- Native Hermes Desktop page + Kanban card badges + inline `::screening{...}`
  transcript review cards (`desktop/plugin.js`).
- Hermes Web Dashboard tab (`dashboard/dist/index.js`).

Human-owner creative gate invariant:
  Agent tools can inspect review decisions and publish cuts for review, but
  never forge human owner approvals. Approvals and feedback are recorded by
  human reviewers in the Desktop or Web UI.
"""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

from .screening_room import (
    assembly_tools,
    assembly_view,
    catalog,
    kanban_sync,
    publisher,
    review_events,
    reviews,
    timeline,
)
from .screening_room.config import PLUGIN_ID, load_screening_config

log = logging.getLogger(__name__)
_SKILL_PATH = Path(__file__).resolve().parent / "skills" / "screening-room" / "SKILL.md"


def _emit_desktop_update(kind: str, payload: dict[str, Any] | None = None) -> None:
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event  # type: ignore

        broadcast_plugin_event(PLUGIN_ID, kind, payload or {})
    except Exception:
        pass


def _cfg_from_ctx(ctx: Any):
    overrides: dict[str, Any] = {}
    if hasattr(ctx, "get_config"):
        for key in (
            "library_root",
            "reviews_db",
            "kanban_boards_dir",
            "default_project",
            "default_reviewer",
            "auto_sync_kanban",
            "scan_legacy_globs",
            "review_events",
            "review_assignee",
        ):
            try:
                val = ctx.get_config(key, None)
            except TypeError:
                try:
                    raw = ctx.get_config()
                    val = raw.get(key) if isinstance(raw, dict) else None
                except Exception:
                    val = None
            except Exception:
                val = None
            if val is not None and val != "":
                overrides[key] = val
    return load_screening_config(overrides)


def _sync_boards(
    ctx: Any, board: str | None = None, *, force: bool = False, failed: list[dict[str, str]] | None = None
) -> list[dict[str, Any]]:
    cfg = _cfg_from_ctx(ctx)
    if not force and not cfg.auto_sync_kanban:
        return []
    try:
        actions = kanban_sync.sync_kanban_events(
            cfg.library_root,
            boards_dir=cfg.kanban_boards_dir,
            state_path=cfg.kanban_sync_state,
            board_filter=board,
            force=force,
            failed=failed,
        )
        if actions:
            _emit_desktop_update("updated", {"reason": "kanban_sync", "count": len(actions)})
        return actions
    except Exception as exc:
        log.debug("screening-room: kanban sync failed", exc_info=True)
        if failed is not None:
            failed.append({"board": board or "", "error": str(exc)[:200]})
        return []


def _record_origin(cfg: Any, video_id: str) -> None:
    """Note the card or chat publishing a revision, so its verdict can return to it."""
    try:
        try:
            from tools.kanban_tools import _resolve_notify_target  # type: ignore

            notify = _resolve_notify_target()
        except Exception:
            notify = None
        review_events.record_origin(
            cfg,
            video_id,
            board=os.environ.get("HERMES_KANBAN_BOARD") or None,
            task_id=os.environ.get("HERMES_KANBAN_TASK") or None,
            notify=notify,
        )
    except Exception:
        log.warning("screening-room: could not record the publisher of %s", video_id, exc_info=True)


def _episode_project(cfg: Any, snap: dict[str, Any], args: dict[str, Any], episode_id: str) -> tuple[str, str]:
    """``(project_id, problem)`` for an episode named without its project.

    The default project wins when it has the episode; otherwise the episode
    must be in one project only.
    """
    named = str(args.get("project_id") or "").strip()
    if named:
        return named, ""
    owners = [e["project_id"] for e in snap["episodes"] if e["episode_id"] == episode_id]
    if cfg.default_project in owners:
        return cfg.default_project, ""
    if len(owners) == 1:
        return owners[0], ""
    if not owners:
        return "", f"Episode {episode_id!r} not found"
    return "", f"project_id is required: {len(owners)} projects have an episode {episode_id!r}"


def register(ctx: Any) -> None:
    """Register Screening Room tools, Kanban hooks, CLI command, and skill."""
    # Provision the host capability for the read-only assembly view. This is
    # the only production write of the token file; GET routes only read it.
    try:
        assembly_view.provision_view_token(_cfg_from_ctx(ctx))
    except Exception as exc:  # pragma: no cover - registration must stay alive
        log.warning("assembly view token provisioning failed: %s", exc)

    try:
        review_events.ensure_cursor(_cfg_from_ctx(ctx))
    except Exception as exc:  # pragma: no cover - registration must stay alive
        log.warning("review event cursor setup failed: %s", exc)

    # --- Agent Tools ---

    def _tool_list_projects(args: dict[str, Any], **kwargs: Any) -> str:
        cfg = _cfg_from_ctx(ctx)
        if cfg.auto_sync_kanban:
            _sync_boards(ctx)
        snap = catalog.build_hierarchy(cfg)
        return json.dumps(
            {
                "summary": snap["summary"],
                "projects": snap["projects"],
                "library_root": str(cfg.library_root),
            },
            indent=2,
        )

    def _tool_get_episode(args: dict[str, Any], **kwargs: Any) -> str:
        cfg = _cfg_from_ctx(ctx)
        episode_id = str(args.get("episode_id") or "").strip()
        if not episode_id:
            return json.dumps({"error": "episode_id is required"})
        snap = catalog.build_hierarchy(cfg)
        project_id, problem = _episode_project(cfg, snap, args, episode_id)
        if problem:
            return json.dumps({"error": problem})
        for episode in snap["episodes"]:
            if episode["episode_id"] == episode_id and episode["project_id"] == project_id:
                return json.dumps(episode, indent=2)
        return json.dumps({"error": f"Episode not found: {project_id}/{episode_id}"})

    def _tool_get_timeline(args: dict[str, Any], **kwargs: Any) -> str:
        cfg = _cfg_from_ctx(ctx)
        episode_id = str(args.get("episode_id") or "").strip()
        if not episode_id:
            return json.dumps({"error": "episode_id is required"})
        snap = catalog.build_hierarchy(cfg)
        project_id, problem = _episode_project(cfg, snap, args, episode_id)
        if problem:
            return json.dumps({"error": problem})
        try:
            view = timeline.build_episode_timeline(
                cfg, project_id, episode_id, video_id=str(args.get("video_id") or "").strip() or None, snap=snap
            )
        except LookupError as exc:
            return json.dumps({"error": str(exc)})
        return json.dumps(view, indent=2)

    def _tool_list_reviews(args: dict[str, Any], **kwargs: Any) -> str:
        cfg = _cfg_from_ctx(ctx)
        scope = str(args.get("scope") or "assets").strip().lower()
        limit = int(args.get("limit") or 50)
        if scope == "episodes":
            rows = reviews.list_episode_reviews(
                cfg.reviews_db,
                project_id=args.get("project_id") or None,
                episode_id=args.get("episode_id") or None,
                limit=limit,
            )
            return json.dumps({"scope": "episodes", "reviews": rows}, indent=2)
        rows = reviews.list_reviews(
            cfg.reviews_db,
            video_id=args.get("video_id") or None,
            version=args.get("version") or None,
            limit=limit,
        )
        return json.dumps({"scope": "assets", "reviews": rows}, indent=2)

    def _tool_publish_asset(args: dict[str, Any], **kwargs: Any) -> str:
        cfg = _cfg_from_ctx(ctx)
        project_id = str(args.get("project_id") or cfg.default_project or "").strip()
        episode_id = str(args.get("episode_id") or "").strip()
        source_path = str(args.get("source_path") or "").strip()
        if not project_id or not episode_id or not source_path:
            return json.dumps({"error": "source_path, project_id, and episode_id are required"})
        try:
            res = publisher.publish_asset_file(
                cfg,
                source_path=source_path,
                project_id=project_id,
                episode_id=episode_id,
                asset_slug=args.get("asset_slug") or None,
                title=args.get("title") or None,
                note=args.get("note") or None,
                revision=args.get("revision") or None,
                subgroup=args.get("subgroup") or None,
                part=args.get("part") or None,
            )
            if res.get("video_id"):
                _record_origin(cfg, res["video_id"])
                board_target = os.environ.get("HERMES_KANBAN_BOARD") or ""
                if cfg.review_events and board_target and os.environ.get("HERMES_KANBAN_TASK"):
                    projects = kanban_sync.load_projects(cfg.library_root)
                    manifests = kanban_sync.load_episode_manifests(cfg.library_root, projects)
                    episode_meta = manifests.get((project_id, episode_id), {})
                    project_meta = next((p for p in projects if p["project_id"] == project_id), {})
                    linked = episode_meta.get("kanban_board") or project_meta.get("kanban_board")
                    if linked == board_target:
                        # No deadline: a timed park is woken by the dispatcher
                        # with no verdict, and would also wake a card someone
                        # renamed OWNER HOLD. The review tick reconciles a
                        # park that lands after its verdict was handled, so the
                        # canonical park reason below is all the card needs.
                        # Schedule, not block: a second block routes to triage
                        # and would break publish/feedback.
                        reason = f"{review_events.REVIEW_MARK}{res['video_id']}"
                        res["to_wait_for_verdict"] = (
                            f"Call screening_list_reviews(video_id='{res['video_id']}', "
                            f"version='{res['version']}') first. Ignore rows for other versions or "
                            "rows not admitted by the host. If there is no current verdict, "
                            f"kanban_schedule(reason='{reason}') with no deadline and end your turn: "
                            "an admitted verdict resumes this card automatically on the dispatcher "
                            "tick, including one given just before you parked. Only a park that "
                            "names this video_id is resumed by its verdict. Never rename the card "
                            "to or from OWNER HOLD, and never treat a review as a publish order."
                        )
            _emit_desktop_update(
                "updated",
                {"reason": "asset_published", "project_id": project_id, "episode_id": episode_id},
            )
            return json.dumps(res, indent=2)
        except Exception as exc:
            return json.dumps({"error": str(exc)})

    def _tool_create_episode(args: dict[str, Any], **kwargs: Any) -> str:
        cfg = _cfg_from_ctx(ctx)
        project_id = str(args.get("project_id") or cfg.default_project or "").strip()
        episode_id = str(args.get("episode_id") or "").strip()
        if not project_id or not episode_id:
            return json.dumps({"error": "project_id and episode_id are required"})
        try:
            ep_path, action = kanban_sync.ensure_episode_folder(
                cfg.library_root,
                project_id,
                episode_id,
                title=args.get("title") or None,
                code=args.get("code") or None,
                kind=str(args.get("kind") or "Episode"),
                description=args.get("description") or None,
                kanban_board=args.get("kanban_board") or None,
            )
            _emit_desktop_update(
                "updated",
                {"reason": "episode_created", "project_id": project_id, "episode_id": episode_id},
            )
            return json.dumps(
                {
                    "action": action,
                    "project_id": project_id,
                    "episode_id": episode_id,
                    "folder": str(ep_path),
                    "assets_dir": str(ep_path / "assets"),
                },
                indent=2,
            )
        except Exception as exc:
            return json.dumps({"error": str(exc)})

    def _tool_sync_kanban(args: dict[str, Any], **kwargs: Any) -> str:
        board = str(args.get("board") or "").strip() or None
        failed: list[dict[str, str]] = []
        actions = _sync_boards(ctx, board=board, force=True, failed=failed)
        return json.dumps({"synced": len(actions), "actions": actions, "failed": failed}, indent=2)

    ctx.register_tool(
        name="screening_list_projects",
        toolset="screening_room",
        schema={
            "name": "screening_list_projects",
            "description": "List all Screening Room projects, episodes, asset counts, and approval progress.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
        handler=_tool_list_projects,
    )

    ctx.register_tool(
        name="screening_get_episode",
        toolset="screening_room",
        schema={
            "name": "screening_get_episode",
            "description": "Get full Screening Room details for an episode: assets, revisions, review status, gate history, and Kanban pipeline.",
            "parameters": {
                "type": "object",
                "properties": {
                    "project_id": {"type": "string", "description": "Project slug (optional if the default project has this episode, or only one project does)."},
                    "episode_id": {"type": "string", "description": "Episode or collection slug (e.g. 'ep01')."},
                },
                "required": ["episode_id"],
            },
        },
        handler=_tool_get_episode,
    )

    ctx.register_tool(
        name="screening_get_timeline",
        toolset="screening_room",
        schema={
            "name": "screening_get_timeline",
            "description": "Read one episode as a timeline: the cut under review, the parts (scenes, chapter cards, intro/outro) it is made of with start/end times, the clip bound to each part, and every timestamped review note mapped to the part it falls in. Read-only.",
            "parameters": {
                "type": "object",
                "properties": {
                    "project_id": {"type": "string", "description": "Project slug (optional if the default project has this episode, or only one project does)."},
                    "episode_id": {"type": "string", "description": "Episode or collection slug (e.g. 'ep01')."},
                    "video_id": {"type": "string", "description": "Optional revision ID of the cut to lay out; defaults to the episode's main video."},
                },
                "required": ["episode_id"],
            },
        },
        handler=_tool_get_timeline,
    )

    ctx.register_tool(
        name="screening_list_reviews",
        toolset="screening_room",
        schema={
            "name": "screening_list_reviews",
            "description": "Read human review decisions and timestamped feedback from the Screening Room SQLite ledger.",
            "parameters": {
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "enum": ["assets", "episodes"], "description": "Whether to read asset revision reviews or episode gate reviews."},
                    "video_id": {"type": "string", "description": "Optional asset revision ID filter (for scope='assets')."},
                    "version": {"type": "string", "description": "Optional revision version hash filter."},
                    "project_id": {"type": "string", "description": "Optional project slug filter (for scope='episodes')."},
                    "episode_id": {"type": "string", "description": "Optional episode slug filter (for scope='episodes')."},
                    "limit": {"type": "integer", "description": "Maximum rows to return (default 50)."},
                },
                "required": [],
            },
        },
        handler=_tool_list_reviews,
    )

    ctx.register_tool(
        name="screening_publish_asset",
        toolset="screening_room",
        schema={
            "name": "screening_publish_asset",
            "description": "Atomically copy a rendered video, audio, or image file into an episode's Screening Room assets/ folder as the next revision (v1, v2, ...). Pass `part` to load a clip into that part of the episode timeline. Returns an inline ::screening{...} directive for chat.",
            "parameters": {
                "type": "object",
                "properties": {
                    "source_path": {"type": "string", "description": "Absolute or ~/ path to the media file to publish."},
                    "project_id": {"type": "string", "description": "Target project slug."},
                    "episode_id": {"type": "string", "description": "Target episode slug."},
                    "asset_slug": {"type": "string", "description": "Optional canonical asset stem for grouping revisions (e.g. 'main-cut')."},
                    "title": {"type": "string", "description": "Optional human-readable asset title."},
                    "note": {"type": "string", "description": "Optional revision changelog or review prompt for the human reviewer."},
                    "revision": {"type": "string", "description": "Optional explicit revision label (e.g. 'v2'); auto-increments when omitted."},
                    "subgroup": {"type": "string", "description": "Optional subfolder slug inside assets/ (e.g. 'audio', 'thumbnails')."},
                    "part": {"type": "string", "description": "Optional timeline part id this file is the clip of (e.g. 'scene_03', as listed by screening_get_timeline). The clip then plays in that part's slot on the episode timeline; it also names the asset when asset_slug is omitted."},
                },
                "required": ["source_path", "episode_id"],
            },
        },
        handler=_tool_publish_asset,
    )

    ctx.register_tool(
        name="screening_create_episode",
        toolset="screening_room",
        schema={
            "name": "screening_create_episode",
            "description": "Create or update a Screening Room project/episode drop folder and episode.json manifest.",
            "parameters": {
                "type": "object",
                "properties": {
                    "project_id": {"type": "string", "description": "Project slug (lowercase, hyphens/underscores)."},
                    "episode_id": {"type": "string", "description": "Episode or collection slug."},
                    "title": {"type": "string", "description": "Display title."},
                    "code": {"type": "string", "description": "Short code badge (e.g. 'EP01')."},
                    "kind": {"type": "string", "description": "'Episode' or 'Collection'."},
                    "description": {"type": "string", "description": "Short summary or creative question."},
                    "kanban_board": {"type": "string", "description": "Optional linked Hermes Kanban board slug."},
                },
                "required": ["project_id", "episode_id"],
            },
        },
        handler=_tool_create_episode,
    )

    ctx.register_tool(
        name="screening_sync_kanban",
        toolset="screening_room",
        schema={
            "name": "screening_sync_kanban",
            "description": "Read-only sync of linked Hermes Kanban boards to auto-provision episode folders for newly created episode cards.",
            "parameters": {
                "type": "object",
                "properties": {
                    "board": {"type": "string", "description": "Optional single Kanban board slug to sync."},
                },
                "required": [],
            },
        },
        handler=_tool_sync_kanban,
    )

    # --- Guarded versioned-assembly toolset ---
    # Registration itself is gated: in a normal agent/host profile no assembly
    # tool exists at all. Only a trusted isolated orchestration process that
    # sets HERMES_SCREENING_ASSEMBLY_WRITER=1 can mount the toolset; write
    # handlers independently re-check the same process-environment guard.
    if assembly_tools.writer_enabled():
        for _name in sorted(assembly_tools.ASSEMBLY_TOOL_NAMES):
            _handler = assembly_tools.HANDLERS[_name]

            def _assembly_handler(args: Any = None, *, _fn: Any = _handler, **kwargs: Any) -> str:
                payload: dict[str, Any] = dict(args) if isinstance(args, dict) else {}
                payload.update(kwargs)
                return json.dumps(_fn(**payload), indent=2)

            ctx.register_tool(
                name=_name,
                toolset="screening_assembly",
                schema=assembly_tools.TOOL_SCHEMAS[_name],
                handler=_assembly_handler,
            )

    # --- Kanban Lifecycle Hooks ---

    def _on_post_tool_call(tool_name: str = "", args: Any = None, result: Any = None, **kwargs: Any) -> None:
        if tool_name == "kanban_create":
            board = args.get("board") if isinstance(args, dict) else None
            _sync_boards(ctx, board=board, force=True)

    def _on_kanban_event(**kwargs: Any) -> None:
        board = kwargs.get("board") if isinstance(kwargs.get("board"), str) else None
        _sync_boards(ctx, board=board, force=False)

    def _on_review_tick(dry_run: bool = False, **kwargs: Any) -> None:
        # Catches verdicts the review endpoints could not act on themselves.
        if dry_run:
            return
        try:
            if review_events.process(_cfg_from_ctx(ctx)):
                _emit_desktop_update("updated", {"reason": "review_followup"})
        except Exception:
            log.warning("screening-room: review follow-up failed", exc_info=True)

    ctx.register_hook("on_kanban_dispatch_tick", _on_review_tick)
    ctx.register_hook("post_tool_call", _on_post_tool_call)
    ctx.register_hook("on_kanban_dispatch_tick", _on_kanban_event)
    ctx.register_hook("kanban_task_completed", _on_kanban_event)
    ctx.register_hook("kanban_task_blocked", _on_kanban_event)
    ctx.register_hook("on_kanban_task_updated", _on_kanban_event)

    # --- Bundled Agent Skill ---
    if hasattr(ctx, "register_skill") and _SKILL_PATH.is_file():
        ctx.register_skill(
            "screening-room",
            _SKILL_PATH,
            description="Publish media revisions, inspect human approval status, and emit ::screening review cards.",
        )

    # --- CLI Subcommand ---
    if hasattr(ctx, "register_cli_command"):
        def _cli_setup(subparser: Any) -> None:
            subparser.add_argument(
                "action",
                nargs="?",
                default="status",
                choices=["status", "sync", "view-token"],
                help="Action to run (status, sync, or view-token).",
            )
            subparser.add_argument(
                "--board",
                default=None,
                help="Optional Kanban board slug when running 'sync'.",
            )

        def _cli_handler(args: Any) -> int:
            action = getattr(args, "action", "status") or "status"
            cfg = _cfg_from_ctx(ctx)
            if action == "view-token":
                # Host operator retrieves the capability to inject as
                # X-Hermes-Assembly-Token on read-only assembly requests.
                print(assembly_view.provision_view_token(cfg))
                return 0
            if action == "sync":
                board = getattr(args, "board", None) or None
                actions = _sync_boards(ctx, board=board, force=True)
                print(json.dumps({"synced": len(actions), "actions": actions}, indent=2))
                return 0
            snap = catalog.build_hierarchy(cfg)
            print(json.dumps({"config": cfg.to_public_dict(), "summary": snap["summary"]}, indent=2))
            return 0

        ctx.register_cli_command(
            "screening-room",
            help="Inspect Screening Room status or sync linked Kanban boards.",
            setup_fn=_cli_setup,
            handler_fn=_cli_handler,
        )
