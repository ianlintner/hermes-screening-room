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
from typing import Any, Mapping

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
    admitted_by_host INTEGER NOT NULL DEFAULT 0,
    client_key TEXT NOT NULL DEFAULT '',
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
    admitted_by_host INTEGER NOT NULL DEFAULT 0,
    client_key TEXT NOT NULL DEFAULT '',
    created_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS episode_reviews_latest ON episode_reviews (project_id, episode_id, id DESC);
CREATE TABLE IF NOT EXISTS reviewed_files (
    video_id TEXT NOT NULL,
    version TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (video_id, version)
);
CREATE TABLE IF NOT EXISTS ledger_marks (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);
"""
# Reviews from this id on keep their stamp in thousandths of a second. Earlier
# ones were rounded to hundredths, which can move a note off its part's start.
EXACT_STAMPS_FROM = "exact_stamps_from"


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
        for table in ("reviews", "episode_reviews"):
            if "client_key" not in _table_columns(conn, table):
                conn.execute(f"ALTER TABLE {table} ADD COLUMN client_key TEXT NOT NULL DEFAULT ''")
            if "admitted_by_host" not in _table_columns(conn, table):
                # Existing rows predate host verification; never grandfather
                # them into being able to resume work.
                conn.execute(f"ALTER TABLE {table} ADD COLUMN admitted_by_host INTEGER NOT NULL DEFAULT 0")
        conn.execute(
            "INSERT OR IGNORE INTO ledger_marks (name, value) SELECT ?, COALESCE(MAX(id), 0) + 1 FROM reviews",
            (EXACT_STAMPS_FROM,),
        )
        conn.commit()
    try:
        os.chmod(db_path, 0o600)
    except OSError:
        pass
    return db_path


def max_id(db_path: Path, table: str) -> int:
    if not db_path.is_file():
        return 0
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, table):
            return 0
        return int(conn.execute(f"SELECT COALESCE(MAX(id), 0) FROM {table}").fetchone()[0])


def _verdict(row: sqlite3.Row) -> dict[str, Any]:
    # Older ledgers lack some columns.
    return {"title": "", "reviewer": "owner", "note": "", "time_s": None, "client_key": "", "admitted_by_host": 0, **dict(row)}


def rows_after(db_path: Path, table: str, after: int) -> list[dict[str, Any]]:
    """Verdicts newer than *after*, oldest first. *table* is a fixed internal name."""
    if not db_path.is_file():
        return []
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, table):
            return []
        rows = conn.execute(f"SELECT * FROM {table} WHERE id > ? ORDER BY id", (after,)).fetchall()
    return [_verdict(r) for r in rows]


def rows_by_id(db_path: Path, table: str, ids: list[int]) -> dict[int, dict[str, Any]]:
    """Specific verdicts by id; *table* is a fixed internal name."""
    wanted = sorted({int(i) for i in ids if isinstance(i, int) and not isinstance(i, bool)})
    if not wanted or not db_path.is_file():
        return {}
    placeholders = ", ".join("?" for _ in wanted)
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, table):
            return {}
        rows = conn.execute(f"SELECT * FROM {table} WHERE id IN ({placeholders})", wanted).fetchall()
    return {int(r["id"]): _verdict(r) for r in rows}


def previous_verdict(db_path: Path, table: str, row: dict[str, Any]) -> dict[str, Any] | None:
    """Any earlier verdict on the same subject, not just the adjacent one.

    An A/B/A sequence must not escape retry suppression: the first A is still
    the same client request as the third, even with a different verdict in
    between.
    """
    token = str(row.get("client_key") or "").strip()
    if token:
        # Any earlier row with the same token is a retry, even if other
        # verdicts on the subject arrived in between.
        with closing(_connect(db_path)) as conn:
            found = conn.execute(
                f"SELECT * FROM {table} WHERE client_key = ? AND id < ? ORDER BY id DESC LIMIT 1",
                (token[:200], row["id"]),
            ).fetchone()
        return _verdict(found) if found else None
    keys = ("video_id", "version") if table == "reviews" else ("project_id", "episode_id")
    where = " AND ".join(f"{k} = ?" for k in keys)
    with closing(_connect(db_path)) as conn:
        found = conn.execute(
            f"SELECT * FROM {table} WHERE {where} AND id < ? ORDER BY id DESC LIMIT 1",
            (*(row[k] for k in keys), row["id"]),
        ).fetchone()
    return _verdict(found) if found else None


def find_client_key(
    db_path: Path, table: str, client_key: str, *, admitted: bool | None = None
) -> dict[str, Any] | None:
    """Look up an explicit retry token across the whole ledger.

    ``admitted`` narrows the match to the same authority class: an anonymous
    retry must not suppress an owner-admitted verdict (or vice versa).
    """
    token = str(client_key or "").strip()
    if not token or not Path(db_path).is_file():
        return None
    clauses = ["client_key = ?"]
    params: list[Any] = [token[:200]]
    if admitted is not None:
        clauses.append("admitted_by_host = ?")
        params.append(1 if admitted else 0)
    with closing(_connect(db_path)) as conn:
        columns = _table_columns(conn, table)
        if not columns:
            return None
        # A pre-upgrade ledger has neither column yet: no row can carry this
        # token, so this is a miss rather than an OperationalError (HTTP 500).
        if "client_key" not in columns or (admitted is not None and "admitted_by_host" not in columns):
            return None
        found = conn.execute(
            f"SELECT * FROM {table} WHERE {' AND '.join(clauses)} ORDER BY id ASC LIMIT 1", params
        ).fetchone()
    return _verdict(found) if found else None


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
            SELECT id, video_id, version, decision, note, created_utc
            FROM reviews
            WHERE id IN (SELECT MAX(id) FROM reviews GROUP BY video_id, version)
            """
        ).fetchall()
    return {
        (r["video_id"], r["version"]): {
            "id": r["id"],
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
    """The latest revision's own verdict, or None.

    A revision is identified by its ledger key: the video id and the
    ``<mtime_ns:x>-<size:x>`` fingerprint of that exact file. README: the
    review state is "the latest revision's own verdict, or none yet", and "a
    later cut ... stays in the queue". A rewritten file at the same path is a
    new cut even when its byte count happens to match, so a verdict recorded
    for another fingerprint (or for a revision label) never applies to it and
    that cut stays open.

    A verdict recorded later for the same key is already the latest row:
    ``latest_asset_reviews`` (the source of ``reviews``) reduces by insert
    order. Malformed inputs degrade to no verdict rather than raising.
    """
    if not isinstance(asset, dict) or not isinstance(reviews, dict):
        return None
    video_id = asset.get("latest_id") or asset.get("id")
    if not isinstance(video_id, str) or not video_id:
        return None
    version = asset.get("latest_version")
    if not isinstance(version, str) or not version:
        return None
    return reviews.get((video_id, version))


def exact_stamps_from(db_path: Path) -> int | None:
    """The first review id whose stamp was not rounded to hundredths, or None when there is none yet."""
    if not db_path.is_file():
        return None
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, "ledger_marks"):
            return None
        row = conn.execute("SELECT value FROM ledger_marks WHERE name = ?", (EXACT_STAMPS_FROM,)).fetchone()
    return int(row["value"]) if row else None


def reviewed_files(db_path: Path) -> dict[tuple[str, str], str]:
    """What each reviewed file held when it was reviewed: ``(video_id, version) -> fingerprint``."""
    if not db_path.is_file():
        return {}
    with closing(_connect(db_path)) as conn:
        if not _table_columns(conn, "reviewed_files"):
            return {}
        rows = conn.execute("SELECT video_id, version, fingerprint FROM reviewed_files").fetchall()
    return {(r["video_id"], r["version"]): r["fingerprint"] for r in rows}


def record_files(db_path: Path, files: Mapping[tuple[str, str], str]) -> None:
    """Remember reviewed files. The first record of a version stands."""
    if not files:
        return
    init_db(db_path)
    with closing(_connect(db_path)) as conn:
        conn.executemany(
            "INSERT OR IGNORE INTO reviewed_files (video_id, version, fingerprint) VALUES (?, ?, ?)",
            [(video_id, version, fingerprint) for (video_id, version), fingerprint in files.items()],
        )
        conn.commit()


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
        admitted_expr = "admitted_by_host" if "admitted_by_host" in cols else "0 AS admitted_by_host"
        client_expr = "client_key" if "client_key" in cols else "'' AS client_key"
        rows = conn.execute(
            f"""
            SELECT id, video_id, version, {title_expr}, decision, note, time_s, {rev_expr}, created_utc,
                   {admitted_expr}, {client_expr}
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
        admitted_expr = "admitted_by_host" if "admitted_by_host" in cols else "0 AS admitted_by_host"
        client_expr = "client_key" if "client_key" in cols else "'' AS client_key"
        rows = conn.execute(
            f"""
            SELECT id, project_id, episode_id, {title_expr}, decision, note, {rev_expr}, created_utc,
                   {admitted_expr}, {client_expr}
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
        parsed_time = round(val, 3)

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
    client_key: str = "",
    host_admitted: bool = False,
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
        if "client_key" in cols:
            values["client_key"] = client_key[:200]
        if "admitted_by_host" in cols:
            values["admitted_by_host"] = 1 if host_admitted else 0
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
        "client_key": client_key[:200],
        "admitted_by_host": bool(host_admitted),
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
    client_key: str = "",
    host_admitted: bool = False,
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
        if "client_key" in cols:
            values["client_key"] = client_key[:200]
        if "admitted_by_host" in cols:
            values["admitted_by_host"] = 1 if host_admitted else 0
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
        "client_key": client_key[:200],
        "admitted_by_host": bool(host_admitted),
        "created_utc": created,
    }
