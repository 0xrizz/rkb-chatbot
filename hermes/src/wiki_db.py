"""Read-only SQLite in-memory FTS5 Roastery Wiki loader and search service."""

from __future__ import annotations

import re
import sqlite3
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_KNOWLEDGE_DIR = Path(__file__).resolve().parent.parent / "knowledge"
_HEADING_PATTERN = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_TOKEN_PATTERN = re.compile(r"[0-9A-Za-z_]+")
_MAX_QUERY_TOKENS = 12
_MAX_SEARCH_LIMIT = 10


@dataclass(frozen=True, slots=True)
class WikiChunk:
    """Immutable Markdown wiki section returned by FTS5 BM25 search."""

    source: str
    heading: str
    content: str
    score: float


def sanitize_wiki_query(raw: str) -> str:
    """Extract safe alphanumeric tokens, cap at 12, and quote each for FTS5 MATCH."""
    tokens = _TOKEN_PATTERN.findall(raw)[:_MAX_QUERY_TOKENS]
    if not tokens:
        return ""
    return " ".join(f'"{tok}"' for tok in tokens)


def _parse_markdown_sections(file_path: Path) -> list[tuple[str, str, str]]:
    """Split a Markdown file into non-empty (source, heading, content) section tuples."""
    text = file_path.read_text(encoding="utf-8")
    sections: list[tuple[str, str, str]] = []
    current_heading = file_path.stem
    buffer: list[str] = []

    for line in text.splitlines():
        match = _HEADING_PATTERN.match(line)
        if match:
            body = "\n".join(buffer).strip()
            if body:
                sections.append((file_path.name, current_heading, body))
            current_heading = match.group(2).strip()
            buffer = []
        else:
            buffer.append(line)

    trailing_body = "\n".join(buffer).strip()
    if trailing_body:
        sections.append((file_path.name, current_heading, trailing_body))

    return sections


class WikiDB:
    """Read-only in-memory SQLite FTS5 index over curated roastery Markdown files."""

    def __init__(self, knowledge_dir: Path | str | None = None) -> None:
        self.knowledge_dir = (
            Path(knowledge_dir) if knowledge_dir is not None else DEFAULT_KNOWLEDGE_DIR
        )
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(":memory:", check_same_thread=False)
        self._conn.execute(
            "CREATE VIRTUAL TABLE wiki_chunks_fts USING fts5(source, heading, content);"
        )
        self._index_directory()
        self._conn.execute("PRAGMA query_only = ON;")

    def _index_directory(self) -> None:
        if not self.knowledge_dir.is_dir():
            return

        rows: list[tuple[str, str, str]] = []
        for md_file in sorted(self.knowledge_dir.glob("*.md")):
            if md_file.is_file():
                rows.extend(_parse_markdown_sections(md_file))

        if rows:
            with self._conn:
                self._conn.executemany(
                    "INSERT INTO wiki_chunks_fts (source, heading, content) VALUES (?, ?, ?)",
                    rows,
                )

    def search(self, query: str, limit: int = 3) -> list[WikiChunk]:
        """Search indexed wiki chunks ordered by SQLite FTS5 bm25() ASC (lower = better)."""
        safe_query = sanitize_wiki_query(query)
        if not safe_query or limit <= 0:
            return []

        capped_limit = min(limit, _MAX_SEARCH_LIMIT)
        sql = """
            SELECT source, heading, content, bm25(wiki_chunks_fts) AS score
            FROM wiki_chunks_fts
            WHERE wiki_chunks_fts MATCH ?
            ORDER BY bm25(wiki_chunks_fts) ASC
            LIMIT ?
        """
        with self._lock:
            rows = self._conn.execute(sql, (safe_query, capped_limit)).fetchall()
            if not rows and " " in safe_query:
                or_query = " OR ".join(safe_query.split(" "))
                rows = self._conn.execute(sql, (or_query, capped_limit)).fetchall()

        return [
            WikiChunk(
                source=str(row[0]),
                heading=str(row[1]),
                content=str(row[2]),
                score=float(row[3]),
            )
            for row in rows
        ]

    def close(self) -> None:
        """Close the underlying in-memory SQLite connection."""
        with self._lock:
            self._conn.close()

    def __enter__(self) -> WikiDB:
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()
