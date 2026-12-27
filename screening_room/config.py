"""Profile-safe runtime configuration resolution for Hermes Screening Room.

Never caches HERMES_HOME at import time so multi-profile hosts and test fixtures
can switch profiles cleanly per call.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
from typing import Any, Mapping


PLUGIN_ID = "screening-room"


def resolve_hermes_home() -> Path:
    """Resolve the active Hermes profile home dynamically on every call."""
    env_home = os.environ.get("HERMES_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser()
    try:
        from hermes_state import get_hermes_home  # type: ignore

        return Path(get_hermes_home()).expanduser()
    except Exception:
        return Path.home() / ".hermes"


def _load_profile_plugin_settings(hermes_home: Path) -> dict[str, Any]:
    """Read plugin settings from <hermes_home>/config.yaml when available."""
    try:
        from hermes_cli.config import load_config  # type: ignore

        cfg = load_config()
        if isinstance(cfg, Mapping):
            plugins = cfg.get("plugins")
            if isinstance(plugins, Mapping):
                entries = plugins.get("entries")
                if isinstance(entries, Mapping):
                    entry = entries.get(PLUGIN_ID)
                    if isinstance(entry, Mapping):
                        settings = entry.get("settings")
                        if isinstance(settings, Mapping):
                            return dict(settings)
                        # Some configs place keys directly under entry
                        return {
                            k: v
                            for k, v in entry.items()
                            if k not in {"enabled", "path", "source", "settings"}
                        }
    except Exception:
        pass

    # Fallback: read config.yaml directly if pyyaml is installed
    cfg_path = hermes_home / "config.yaml"
    if cfg_path.is_file():
        try:
            import yaml  # type: ignore

            raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
            if isinstance(raw, Mapping):
                entry = ((raw.get("plugins") or {}).get("entries") or {}).get(PLUGIN_ID) or {}
                if isinstance(entry, Mapping):
                    settings = entry.get("settings")
                    if isinstance(settings, Mapping):
                        return dict(settings)
        except Exception:
            pass
    return {}


def _as_bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in {"1", "true", "yes", "on"}:
            return True
        if low in {"0", "false", "no", "off"}:
            return False
    return default


def _expand_path(raw: Any, fallback: Path) -> Path:
    if isinstance(raw, str) and raw.strip():
        return Path(raw.strip()).expanduser()
    return fallback


@dataclass(frozen=True)
class ScreeningConfig:
    hermes_home: Path
    data_dir: Path
    library_root: Path
    reviews_db: Path
    kanban_boards_dir: Path
    kanban_sync_state: Path
    default_project: str
    default_reviewer: str
    auto_sync_kanban: bool
    scan_legacy_globs: bool
    review_events: bool = True
    review_assignee: str = "default"

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "library_root": str(self.library_root),
            "reviews_db": str(self.reviews_db),
            "kanban_boards_dir": str(self.kanban_boards_dir),
            "default_project": self.default_project,
            "default_reviewer": self.default_reviewer,
            "auto_sync_kanban": self.auto_sync_kanban,
            "scan_legacy_globs": self.scan_legacy_globs,
            "review_events": self.review_events,
            "review_assignee": self.review_assignee,
        }


def load_screening_config(overrides: Mapping[str, Any] | None = None) -> ScreeningConfig:
    """Resolve effective configuration from overrides -> env -> profile config -> defaults."""
    hermes_home = resolve_hermes_home()
    data_dir = hermes_home / "plugin-data" / PLUGIN_ID
    merged: dict[str, Any] = _load_profile_plugin_settings(hermes_home)
    if overrides:
        for k, v in overrides.items():
            if v is not None and v != "":
                merged[k] = v

    env_map = {
        "library_root": os.environ.get("HERMES_SCREENING_LIBRARY_ROOT"),
        "reviews_db": os.environ.get("HERMES_SCREENING_REVIEWS_DB"),
        "kanban_boards_dir": os.environ.get("HERMES_SCREENING_KANBAN_BOARDS_DIR"),
        "default_project": os.environ.get("HERMES_SCREENING_DEFAULT_PROJECT"),
        "default_reviewer": os.environ.get("HERMES_SCREENING_DEFAULT_REVIEWER"),
        "auto_sync_kanban": os.environ.get("HERMES_SCREENING_AUTO_SYNC_KANBAN"),
        "scan_legacy_globs": os.environ.get("HERMES_SCREENING_SCAN_LEGACY_GLOBS"),
        "review_events": os.environ.get("HERMES_SCREENING_REVIEW_EVENTS"),
        "review_assignee": os.environ.get("HERMES_SCREENING_REVIEW_ASSIGNEE"),
    }
    for k, v in env_map.items():
        if v is not None and v.strip() != "":
            merged[k] = v.strip()

    library_root = _expand_path(merged.get("library_root"), data_dir / "library")
    reviews_db = _expand_path(merged.get("reviews_db"), data_dir / "reviews.sqlite3")
    kanban_boards_dir = _expand_path(merged.get("kanban_boards_dir"), hermes_home / "kanban" / "boards")
    kanban_sync_state = data_dir / "kanban_sync_state.json"
    default_project = str(merged.get("default_project") or "").strip()
    default_reviewer = str(merged.get("default_reviewer") or "owner").strip() or "owner"
    auto_sync_kanban = _as_bool(merged.get("auto_sync_kanban"), True)
    scan_legacy_globs = _as_bool(merged.get("scan_legacy_globs"), False)

    return ScreeningConfig(
        hermes_home=hermes_home,
        data_dir=data_dir,
        library_root=library_root,
        reviews_db=reviews_db,
        kanban_boards_dir=kanban_boards_dir,
        kanban_sync_state=kanban_sync_state,
        default_project=default_project,
        default_reviewer=default_reviewer,
        auto_sync_kanban=auto_sync_kanban,
        scan_legacy_globs=scan_legacy_globs,
        review_events=_as_bool(merged.get("review_events"), True),
        review_assignee=str(merged.get("review_assignee") or "default").strip() or "default",
    )
