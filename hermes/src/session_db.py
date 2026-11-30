"""SQLite WAL + FTS5 SessionDB for multi-turn brewing consultation recall."""

from __future__ import annotations

import re
import sqlite3
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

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
"""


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
            self.conn.execute("PRAGMA busy_timeout=5000;")
        else:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
            self.conn.execute("PRAGMA journal_mode=WAL;")
            self.conn.execute("PRAGMA synchronous=NORMAL;")
            self.conn.execute("PRAGMA busy_timeout=5000;")
            self.conn.executescript(_SCHEMA_SQL)

    def append_turn(self, chat_id: str, role: str, content: str) -> int:
        """Persist a chat turn with UTC ISO timestamp; raises PermissionError if read_only."""
        if self.read_only:
            raise PermissionError("RKB_SESSION_READ_ONLY: cannot write to read-only SessionDB")
        created_at = datetime.now(UTC).isoformat()
        with self._lock:
            with self.conn:
                cursor = self.conn.execute(
                    "INSERT INTO session_turns (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)",
                    (chat_id, role, content, created_at),
                )
            return int(cursor.lastrowid or 0)

    def search(self, chat_id: str, raw_query: str, limit: int = 5) -> list[dict[str, Any]]:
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
            rows = self.conn.execute(sql, (chat_id, safe_query, capped_limit)).fetchall()
            if not rows and " " in safe_query:
                or_query = " OR ".join(safe_query.split(" "))
                rows = self.conn.execute(sql, (chat_id, or_query, capped_limit)).fetchall()
        return [
            {
                "id": row[0],
                "chat_id": row[1],
                "role": row[2],
                "content": row[3],
                "created_at": row[4],
            }
            for row in rows
        ]

    def close(self) -> None:
        """Close the underlying SQLite connection."""
        with self._lock:
            self.conn.close()

    def __enter__(self) -> SessionDB:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
