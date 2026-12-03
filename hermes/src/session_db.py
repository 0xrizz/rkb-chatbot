"""SQLite WAL + FTS5 SessionDB for multi-turn brewing consultation recall."""

from __future__ import annotations

import re
import sqlite3
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

_PROFILE_FIELDS = frozenset(
    {
        "customer_name",
        "brew_method",
        "flavor_profile",
        "grind_size",
        "pack_tier",
        "last_sku_interest",
        "opt_out_proactive",
        "last_interaction_at",
        "updated_at",
    }
)

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS session_turns (
    id INTEGER PRIMARY KEY,
    chat_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS session_turns_fts USING fts5(
    content,
    content='session_turns',
    content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS session_turns_ai AFTER INSERT ON session_turns BEGIN
    INSERT INTO session_turns_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS session_turns_au AFTER UPDATE ON session_turns BEGIN
    INSERT INTO session_turns_fts(session_turns_fts, rowid, content)
    VALUES('delete', old.id, old.content);
    INSERT INTO session_turns_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS session_turns_ad AFTER DELETE ON session_turns BEGIN
    INSERT INTO session_turns_fts(session_turns_fts, rowid, content)
    VALUES('delete', old.id, old.content);
END;

CREATE TABLE IF NOT EXISTS customer_profiles (
    chat_id TEXT PRIMARY KEY,
    customer_name TEXT,
    brew_method TEXT,
    flavor_profile TEXT,
    grind_size TEXT,
    pack_tier TEXT,
    last_sku_interest TEXT,
    opt_out_proactive INTEGER DEFAULT 0,
    last_interaction_at TEXT,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS session_summaries (
    chat_id TEXT PRIMARY KEY,
    summary TEXT,
    updated_at TEXT
);
"""


def _row_to_turn(row: tuple[Any, ...]) -> dict[str, Any]:
    return {
        "id": row[0],
        "chat_id": row[1],
        "role": row[2],
        "content": row[3],
        "created_at": row[4],
    }


def sanitize_fts5_query(raw: str) -> str:
    """Tokenize alphanumeric terms, cap at 12, and double-quote each for safe FTS5 MATCH."""
    tokens = re.findall(r"[0-9A-Za-z_]+", raw)[:12]
    if not tokens:
        return ""
    return " ".join(f'"{tok}"' for tok in tokens)


class SessionDB:
    """SQLite WAL + FTS5 turn storage with ?mode=ro read-only guard."""

    def __init__(self, db_path: Path | str, read_only: bool = False) -> None:
        self.db_path = Path(db_path)
        self.read_only = read_only
        self._lock = threading.Lock()
        if read_only:
            uri = f"file:{self.db_path.resolve().as_posix()}?mode=ro"
            self.conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
            self.conn.execute("PRAGMA busy_timeout=3000;")
        else:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
            self.conn.execute("PRAGMA journal_mode=WAL;")
            self.conn.execute("PRAGMA synchronous=NORMAL;")
            self.conn.execute("PRAGMA busy_timeout=3000;")
            self.conn.executescript(_SCHEMA_SQL)

    def _require_writable(self) -> None:
        if self.read_only:
            raise PermissionError(
                "RKB_SESSION_READ_ONLY: cannot write to read-only SessionDB"
            )

    def append_turn(self, chat_id: str, role: str, content: str) -> int:
        """Persist a chat turn with UTC ISO timestamp; raises PermissionError if read_only."""
        self._require_writable()
        created_at = datetime.now(UTC).isoformat()
        with self._lock:
            with self.conn:
                cursor = self.conn.execute(
                    "INSERT INTO session_turns (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)",
                    (chat_id, role, content, created_at),
                )
            return int(cursor.lastrowid or 0)

    def get_recent_turns(self, chat_id: str, limit: int = 8) -> list[dict[str, Any]]:
        """Return the latest `limit` turns for `chat_id` in chronological order."""
        if limit <= 0:
            return []
        sql = """
            SELECT id, chat_id, role, content, created_at
            FROM session_turns
            WHERE chat_id = ?
            ORDER BY id DESC
            LIMIT ?
        """
        with self._lock:
            rows = self.conn.execute(sql, (chat_id, limit)).fetchall()
        return [_row_to_turn(row) for row in reversed(rows)]

    def upsert_profile(self, chat_id: str, **fields: Any) -> None:
        """Insert or update customer profile, overwriting only non-None fields."""
        self._require_writable()
        unknown = sorted(set(fields) - _PROFILE_FIELDS)
        if unknown:
            raise ValueError(f"Unsupported profile field(s): {', '.join(unknown)}")

        now_iso = datetime.now(UTC).isoformat()
        payload: dict[str, Any] = {k: v for k, v in fields.items() if v is not None}
        if "opt_out_proactive" in payload:
            payload["opt_out_proactive"] = int(bool(payload["opt_out_proactive"]))
        payload.setdefault("last_interaction_at", now_iso)
        payload.setdefault("updated_at", now_iso)

        columns = ["chat_id", *payload.keys()]
        placeholders = ", ".join("?" for _ in columns)
        col_list = ", ".join(columns)
        update_clause = ", ".join(f"{col} = excluded.{col}" for col in payload)
        sql = (
            f"INSERT INTO customer_profiles ({col_list}) VALUES ({placeholders}) "
            f"ON CONFLICT(chat_id) DO UPDATE SET {update_clause}"
        )
        values = [chat_id, *payload.values()]
        with self._lock:
            with self.conn:
                self.conn.execute(sql, values)

    def get_profile(self, chat_id: str) -> dict[str, Any] | None:
        """Return the customer profile dict for `chat_id`, or None if absent."""
        sql = """
            SELECT
                chat_id,
                customer_name,
                brew_method,
                flavor_profile,
                grind_size,
                pack_tier,
                last_sku_interest,
                opt_out_proactive,
                last_interaction_at,
                updated_at
            FROM customer_profiles
            WHERE chat_id = ?
        """
        with self._lock:
            row = self.conn.execute(sql, (chat_id,)).fetchone()
        if row is None:
            return None
        return {
            "chat_id": row[0],
            "customer_name": row[1],
            "brew_method": row[2],
            "flavor_profile": row[3],
            "grind_size": row[4],
            "pack_tier": row[5],
            "last_sku_interest": row[6],
            "opt_out_proactive": bool(row[7]),
            "last_interaction_at": row[8],
            "updated_at": row[9],
        }

    def reset_profile(self, chat_id: str) -> bool:
        """Delete the customer profile for `chat_id`; return True if a row was removed."""
        self._require_writable()
        with self._lock:
            with self.conn:
                cursor = self.conn.execute(
                    "DELETE FROM customer_profiles WHERE chat_id = ?",
                    (chat_id,),
                )
            return bool(cursor.rowcount and cursor.rowcount > 0)

    def prune_expired_turns(self, ttl_days: int = 90) -> int:
        """Delete session_turns (and summaries) older than `ttl_days`; return deleted turn count."""
        self._require_writable()
        cutoff = (datetime.now(UTC) - timedelta(days=ttl_days)).isoformat()
        with self._lock:
            with self.conn:
                cursor = self.conn.execute(
                    "DELETE FROM session_turns WHERE julianday(created_at) < julianday(?)",
                    (cutoff,),
                )
                self.conn.execute(
                    "DELETE FROM session_summaries WHERE julianday(updated_at) < julianday(?)",
                    (cutoff,),
                )
            return int(cursor.rowcount or 0)

    def search(
        self, chat_id: str, raw_query: str, limit: int = 5
    ) -> list[dict[str, Any]]:
        """Recall up to 5 matching turns for chat_id using sanitized FTS5 BM25 ranking."""
        safe_query = sanitize_fts5_query(raw_query)
        if not safe_query or limit <= 0:
            return []
        capped_limit = min(limit, 5)
        sql = """
            SELECT t.id, t.chat_id, t.role, t.content, t.created_at
            FROM session_turns_fts f
            JOIN session_turns t ON t.id = f.rowid
            WHERE t.chat_id = ? AND session_turns_fts MATCH ?
            ORDER BY rank
            LIMIT ?
        """
        with self._lock:
            rows = self.conn.execute(
                sql, (chat_id, safe_query, capped_limit)
            ).fetchall()
            if not rows and " " in safe_query:
                or_query = " OR ".join(safe_query.split(" "))
                rows = self.conn.execute(
                    sql, (chat_id, or_query, capped_limit)
                ).fetchall()
        return [_row_to_turn(row) for row in rows]

    def close(self) -> None:
        """Close the underlying SQLite connection."""
        with self._lock:
            self.conn.close()

    def __enter__(self) -> SessionDB:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
