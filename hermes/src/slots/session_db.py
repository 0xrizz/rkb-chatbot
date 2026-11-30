"""Slots-scoped SessionDB adapter wrapping session_db.SessionDB with busy_timeout=3000."""

from __future__ import annotations

from pathlib import Path

from session_db import SessionDB as _BaseSessionDB
from session_db import sanitize_fts5_query


class SessionDB(_BaseSessionDB):
    """SQLite WAL + FTS5 SessionDB enforcing busy_timeout=3000 and exposing journal_mode()."""

    def __init__(
        self,
        db_path: Path | str,
        read_only: bool = False,
        busy_timeout: int = 3000,
    ) -> None:
        super().__init__(db_path=db_path, read_only=read_only)
        self.busy_timeout = int(busy_timeout)
        with self._lock:
            self.conn.execute(f"PRAGMA busy_timeout={self.busy_timeout};")

    def journal_mode(self) -> str:
        """Return the active SQLite journal_mode in lowercase (e.g. 'wal')."""
        with self._lock:
            row = self.conn.execute("PRAGMA journal_mode;").fetchone()
        return str(row[0]).lower() if row is not None else ""


__all__ = ["SessionDB", "sanitize_fts5_query"]
