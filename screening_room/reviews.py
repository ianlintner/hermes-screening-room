"""Append-only SQLite review ledger for Hermes Screening Room.

Records human creative decisions (approved / feedback) for both individual asset
revisions and episode-level review gates. Automatically adapts to both newly
initialized plugin databases and pre-existing standalone Screening Room SQLite
databases (WAL mode).
"""
from __future__ import annotations

from contextlib import closing
import math
import os
from pathlib import Path
import sqlite3
import time
from typing import Any

DECISIONS = ("approved", "feedback")
MAX_NOTE = 4000
MAX_REVIEWER = 64

SCHEMA = """
CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL,
    version TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'feedback')),
    note TEXT NOT NULL DEFAULT '',
    time_s REAL,
    reviewer TEXT NOT NULL DEFAULT 'owner',
    peer_ip TEXT NOT NULL DEFAULT 'desktop',
    created_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_latest ON reviews (video_id, version, id DESC);
CREATE TABLE IF NOT EXISTS episode_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    gate_card_id TEXT,
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'feedback')),
    note TEXT NOT NULL DEFAULT '',
    reviewer TEXT NOT NULL DEFAULT 'owner',
    peer_ip TEXT NOT NULL DEFAULT 'desktop',
    created_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS episode_reviews_latest ON episode_reviews (project_id, episode_id, id DESC);
"""


def utc_now() -> str:
    # Sub-second precision keeps a decision made just before a file arrived
    # distinguishable from one made in the same second, while still being an
    # ISO timestamp that older readers can parse.
    now = time.time()
    seconds = int(now)
    return f"{time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(seconds))}.{int((now - seconds) * 1_000_000):06d}Z"


def _connect(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=5)
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.row_factory = sqlite3.Row
    return conn


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {str(r[1]) for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def init_db(db_path: Path) -> Path:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(_connect(db_path)) as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
        conn.commit()
    try:
        os.chmod(db_path, 0o600)
    except OSError:
        pass
    return db_path


def latest_asset_decisions(db_path: Path) -> dict[tuple[str, str], str]:
    if not db_path.is_file():
        return {}
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, "reviews"):
            return {}
        rows = conn.execute(
            """
            SELECT video_id, version, decision
            FROM reviews
            WHERE id IN (SELECT MAX(id) FROM reviews GROUP BY video_id, version)
            """
        ).fetchall()
    return {(r["video_id"], r["version"]): r["decision"] for r in rows}


def latest_asset_reviews(
    db_path: Path,
) -> dict[tuple[str, str], dict[str, Any]]:
    """Each revision's latest verdict, note and time read as one record.

    Reading the verdict and the feedback time in separate queries can observe
    an approval committed in between and hide feedback that was standing when
    the snapshot began.
    """
    if not db_path.is_file():
        return {}
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, "reviews"):
            return {}
        rows = conn.execute(
            """
            SELECT video_id, version, decision, note, created_utc
            FROM reviews
            WHERE id IN (SELECT MAX(id) FROM reviews GROUP BY video_id, version)
            """
        ).fetchall()
    return {
        (r["video_id"], r["version"]): {
            "decision": r["decision"],
            "note": r["note"] or "",
            "created_utc": r["created_utc"],
        }
        for r in rows
    }


def open_feedback_times(db_path: Path) -> dict[tuple[str, str], str]:
    """Compatibility wrapper: when each revision's standing feedback was given."""
    return {
        key: row["created_utc"]
        for key, row in latest_asset_reviews(db_path).items()
        if row["decision"] == "feedback" and row["note"].strip()
    }


def resolve_asset_review(
    asset: dict[str, Any],
    reviews: dict[tuple[str, str], Any],
) -> Any:
    """Find a revision's review even when its on-disk version changed.

    ``version`` is a fingerprint of mtime and size. A plain copy, rsync, tar
    extraction or editor save can change that fingerprint while leaving the
    cut itself identical. Reviews are stored under the version the reviewer
    saw, so an exact lookup can miss standing feedback and close work that
    still needs attention. Prefer the exact revision, then the stable revision
    label, then the newest feedback recorded for this video.
    """
    video_id = asset.get("latest_id") or asset.get("id")
    exact = reviews.get((video_id, asset.get("latest_version")))
    if exact is not None:
        return exact
    for key in (asset.get("latest_revision"), asset.get("revision")):
        if isinstance(key, str) and key:
            found = reviews.get((video_id, key))
            if found is not None:
                return found
    # Only fall back for a video with no exact match: an orphaned feedback
    # record is better than silently losing a request for changes. A plain
    # copy keeps the byte count and only changes mtime, so keep that narrow
    # case. A genuinely new cut at the same path has a different size and is
    # new work: it must not inherit the previous cut's feedback. Never reach
    # past a newer decision either: a later approval settled the older note.
    expected_size = asset.get("latest_size")
    if expected_size is not None:
        try:
            expected_size = int(expected_size)
        except (TypeError, ValueError):
            expected_size = None
    candidates = []
    for (vid, version), row in reviews.items():
        if vid != video_id:
            continue
        decision = row.get("decision") if isinstance(row, dict) else row
        if decision != "feedback":
            continue
        if expected_size is not None:
            size_part = str(version).rsplit("-", 1)[-1]
            try:
                if int(size_part, 16) != expected_size:
                    continue
            except (TypeError, ValueError):
                continue
        candidates.append((str(version), row))
    if not candidates:
        return None
    # Ledger versions are hex mtime fingerprints, so their sort order is the
    # order the files were stamped. Prefer the most recent matching feedback
    # and drop it if any approved decision for this video came later.
    candidates.sort(key=lambda pair: pair[0])
    version, newest = candidates[-1]
    for (vid, other_version), row in reviews.items():
        if vid != video_id or str(other_version) <= version:
            continue
        decision = row.get("decision") if isinstance(row, dict) else row
        if decision == "approved":
            return None
    return newest


def latest_episode_decisions(db_path: Path) -> dict[tuple[str, str], dict[str, Any]]:
    if not db_path.is_file():
        return {}
    with closing(_connect(db_path)) as conn:
        cols = _table_columns(conn, "episode_reviews")
        if not cols:
            return {}
        rev_expr = "reviewer" if "reviewer" in cols else "'owner' AS reviewer"
        rows = conn.execute(
            f"""
            SELECT id, project_id, episode_id, decision, note, {rev_expr}, created_utc
            FROM episode_reviews
            WHERE id IN (SELECT MAX(id) FROM episode_reviews GROUP BY project_id, episode_id)
            """
        ).fetchall()
    return {(r["project_id"], r["episode_id"]): dict(r) for r in rows}


def list_reviews(
    db_path: Path,
    *,
    video_id: str | None = None,
    video_ids: list[str] | None = None,
    version: str | None = None,
    limit: int = 500,
) -> list[dict[str, Any]]:
    if not db_path.is_file():
        return []
    clauses: list[str] = []
    params: list[Any] = []
    if video_id:
        clauses.append("video_id = ?")
        params.append(video_id)
    elif video_ids:
        placeholders = ",".join("?" for _ in video_ids)
        clauses.append(f"video_id IN ({placeholders})")
        params.extend(video_ids)
    if version:
        clauses.append("version = ?")
        params.append(version)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    bounded = max(1, min(int(limit), 2000))
    params.append(bounded)
    with closing(_connect(db_path)) as conn:
        cols = _table_columns(conn, "reviews")
        if not cols:
            return []
        rev_expr = "reviewer" if "reviewer" in cols else "'owner' AS reviewer"
        title_expr = "title" if "title" in cols else "'' AS title"
        rows = conn.execute(
            f"""
            SELECT id, video_id, version, {title_expr}, decision, note, time_s, {rev_expr}, created_utc
            FROM reviews
            {where}
            ORDER BY id DESC
            LIMIT ?
            """,
            params,
        ).fetchall()
    return [dict(r) for r in rows]


def list_episode_reviews(
    db_path: Path,
    *,
    project_id: str | None = None,
    episode_id: str | None = None,
    limit: int = 500,
) -> list[dict[str, Any]]:
    if not db_path.is_file():
        return []
    clauses: list[str] = []
    params: list[Any] = []
    if project_id:
        clauses.append("project_id = ?")
        params.append(project_id)
    if episode_id:
        clauses.append("episode_id = ?")
        params.append(episode_id)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    bounded = max(1, min(int(limit), 2000))
    params.append(bounded)
    with closing(_connect(db_path)) as conn:
        cols = _table_columns(conn, "episode_reviews")
        if not cols:
            return []
        rev_expr = "reviewer" if "reviewer" in cols else "'owner' AS reviewer"
        title_expr = "title" if "title" in cols else "'' AS title"
        rows = conn.execute(
            f"""
            SELECT id, project_id, episode_id, {title_expr}, decision, note, {rev_expr}, created_utc
            FROM episode_reviews
            {where}
            ORDER BY id DESC
            LIMIT ?
            """,
            params,
        ).fetchall()
    return [dict(r) for r in rows]


def validate_review_payload(
    *,
    decision: Any,
    note: Any = "",
    time_s: Any = None,
    reviewer: Any = "owner",
) -> tuple[str, str, float | None, str]:
    if decision not in DECISIONS:
        raise ValueError("decision must be 'approved' or 'feedback'")
    if note is None:
        note_str = ""
    elif isinstance(note, str):
        note_str = note.strip()
    else:
        raise ValueError("note must be a string")
    if len(note_str) > MAX_NOTE:
        raise ValueError(f"note exceeds maximum length ({MAX_NOTE} chars)")
    if decision == "feedback" and not note_str:
        raise ValueError("feedback decision requires a non-empty note")

    parsed_time: float | None = None
    if time_s is not None and time_s != "":
        if isinstance(time_s, bool) or not isinstance(time_s, (int, float)):
            raise ValueError("time_s must be a non-negative number")
        val = float(time_s)
        if not math.isfinite(val) or val < 0:
            raise ValueError("time_s must be a finite non-negative number")
        parsed_time = round(val, 2)

    rev_str = str(reviewer or "owner").strip() or "owner"
    if len(rev_str) > MAX_REVIEWER:
        rev_str = rev_str[:MAX_REVIEWER]

    return decision, note_str, parsed_time, rev_str


def add_review(
    db_path: Path,
    *,
    video_id: str,
    version: str,
    decision: str,
    note: str = "",
    time_s: float | None = None,
    reviewer: str = "owner",
    source: str = "desktop",
    title: str = "",
) -> dict[str, Any]:
    init_db(db_path)
    dec, note_str, parsed_time, rev_str = validate_review_payload(
        decision=decision, note=note, time_s=time_s, reviewer=reviewer
    )
    created = utc_now()
    with closing(_connect(db_path)) as conn:
        cols = _table_columns(conn, "reviews")
        values: dict[str, Any] = {
            "video_id": video_id,
            "version": version,
            "decision": dec,
            "note": note_str,
            "time_s": parsed_time,
            "created_utc": created,
        }
        if "title" in cols:
            values["title"] = title or video_id
        if "reviewer" in cols:
            values["reviewer"] = rev_str
        if "peer_ip" in cols:
            values["peer_ip"] = source[:64]
        col_names = list(values.keys())
        placeholders = ", ".join("?" for _ in col_names)
        cur = conn.execute(
            f"INSERT INTO reviews ({', '.join(col_names)}) VALUES ({placeholders})",
            [values[c] for c in col_names],
        )
        conn.commit()
        row_id = int(cur.lastrowid or 0)
    return {
        "id": row_id,
        "video_id": video_id,
        "version": version,
        "title": title or video_id,
        "decision": dec,
        "note": note_str,
        "time_s": parsed_time,
        "reviewer": rev_str,
        "created_utc": created,
    }


def add_episode_review(
    db_path: Path,
    *,
    project_id: str,
    episode_id: str,
    decision: str,
    note: str = "",
    reviewer: str = "owner",
    source: str = "desktop",
    title: str = "",
    gate_card_id: str | None = None,
) -> dict[str, Any]:
    init_db(db_path)
    dec, note_str, _, rev_str = validate_review_payload(
        decision=decision, note=note, time_s=None, reviewer=reviewer
    )
    created = utc_now()
    with closing(_connect(db_path)) as conn:
        cols = _table_columns(conn, "episode_reviews")
        values: dict[str, Any] = {
            "project_id": project_id,
            "episode_id": episode_id,
            "decision": dec,
            "note": note_str,
            "created_utc": created,
        }
        if "title" in cols:
            values["title"] = title or f"{project_id}/{episode_id}"
        if "gate_card_id" in cols:
            values["gate_card_id"] = gate_card_id
        if "reviewer" in cols:
            values["reviewer"] = rev_str
        if "peer_ip" in cols:
            values["peer_ip"] = source[:64]
        col_names = list(values.keys())
        placeholders = ", ".join("?" for _ in col_names)
        cur = conn.execute(
            f"INSERT INTO episode_reviews ({', '.join(col_names)}) VALUES ({placeholders})",
            [values[c] for c in col_names],
        )
        conn.commit()
        row_id = int(cur.lastrowid or 0)
    return {
        "id": row_id,
        "project_id": project_id,
        "episode_id": episode_id,
        "title": title or f"{project_id}/{episode_id}",
        "decision": dec,
        "note": note_str,
        "reviewer": rev_str,
        "created_utc": created,
    }
