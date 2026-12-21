"""Agent-facing assembly tool handlers.

All signatures carry project_id and episode_id. Callers never receive a grant
from their arguments: the store module enforces the process-environment writer
guard on every write, and registration of the write tools is itself guarded.
"""
from __future__ import annotations

from typing import Any, Mapping

from . import assembly_store as store

ASSEMBLY_TOOL_NAMES = frozenset(
    ("assembly_get", "assembly_diff", "assembly_commit", "assembly_attach_build")
)


def _error(exc: BaseException) -> dict[str, Any]:
    return {"error": f"{type(exc).__name__}: {exc}"}


def assembly_get(
    project_id: str, episode_id: str, revision_id: str | None = None, **_: Any
) -> dict[str, Any]:
    """Read the active head or an immutable revision (read-only, mode=ro)."""
    try:
        return store.get_assembly(project_id, episode_id, revision_id)
    except store.StoreError as exc:
        return _error(exc)


def assembly_diff(
    project_id: str,
    episode_id: str,
    base_id: str,
    target_id: str,
    **_: Any,
) -> dict[str, Any]:
    """Compare two immutable revisions; never mutates the store."""
    try:
        return store.diff(project_id, episode_id, base_id, target_id)
    except store.StoreError as exc:
        return _error(exc)


def assembly_commit(
    project_id: str,
    episode_id: str,
    operation_id: str,
    reason: str,
    author_card: str,
    fps: Mapping[str, Any],
    ops: Any,
    base_id: str | None = None,
    **_: Any,
) -> dict[str, Any]:
    """Apply a bounded operation batch; the server assigns the revision ID."""
    try:
        return store.commit(
            project_id,
            episode_id,
            base_id=base_id,
            operation_id=operation_id,
            reason=reason,
            author_card=author_card,
            fps=fps,
            ops=ops,
        )
    except store.StoreError as exc:
        return _error(exc)


def assembly_attach_build(
    project_id: str,
    episode_id: str,
    revision_id: str,
    receipt: Mapping[str, Any],
    **_: Any,
) -> dict[str, Any]:
    """Attach a validated build receipt to one revision; never advances head."""
    try:
        return store.attach_build(project_id, episode_id, revision_id, receipt)
    except store.StoreError as exc:
        return _error(exc)


def writer_enabled() -> bool:
    """Expose the store guard for registration-time checks."""
    return store.writer_enabled()


TOOL_SCHEMAS: dict[str, dict[str, Any]] = {
    "assembly_get": {
        "name": "assembly_get",
        "description": "Read the head or a pinned assembly revision (read-only).",
        "parameters": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string"},
                "episode_id": {"type": "string"},
                "revision_id": {"type": ["string", "null"], "description": "Omit or null for head."},
            },
            "required": ["project_id", "episode_id"],
        },
    },
    "assembly_diff": {
        "name": "assembly_diff",
        "description": "Compare two immutable assembly revisions.",
        "parameters": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string"},
                "episode_id": {"type": "string"},
                "base_id": {"type": "string"},
                "target_id": {"type": "string"},
            },
            "required": ["project_id", "episode_id", "base_id", "target_id"],
        },
    },
    "assembly_commit": {
        "name": "assembly_commit",
        "description": "Commit a bounded ordered-assembly operation batch (writer-env guarded).",
        "parameters": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string"},
                "episode_id": {"type": "string"},
                "base_id": {"type": ["string", "null"]},
                "operation_id": {"type": "string"},
                "reason": {"type": "string"},
                "author_card": {"type": "string"},
                "fps": {"type": "object", "properties": {"num": {"type": "integer"}, "den": {"type": "integer"}}},
                "ops": {"type": "array", "maxItems": 128},
            },
            "required": ["project_id", "episode_id", "operation_id", "reason", "author_card", "fps", "ops"],
        },
    },
    "assembly_attach_build": {
        "name": "assembly_attach_build",
        "description": "Attach a build receipt to one immutable assembly revision (writer-env guarded).",
        "parameters": {
            "type": "object",
            "properties": {
                "project_id": {"type": "string"},
                "episode_id": {"type": "string"},
                "revision_id": {"type": "string"},
                "receipt": {"type": "object"},
            },
            "required": ["project_id", "episode_id", "revision_id", "receipt"],
        },
    },
}

HANDLERS: dict[str, Any] = {
    "assembly_get": assembly_get,
    "assembly_diff": assembly_diff,
    "assembly_commit": assembly_commit,
    "assembly_attach_build": assembly_attach_build,
}
