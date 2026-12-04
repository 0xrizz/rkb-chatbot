"""Read-only FTS5 offline Argopuro knowledge vault plugin for Hermes."""

from __future__ import annotations

import json
import os
import re
import sqlite3
from pathlib import Path
from typing import Any

try:
    from tools.registry import tool_error, tool_result  # type: ignore[import-not-found]
except ImportError:

    def tool_result(data: dict[str, Any]) -> str:
        """Local fallback matching hermes-agent tools.registry.tool_result."""
        return json.dumps({"ok": True, **data}, ensure_ascii=False)

    def tool_error(message: str) -> str:
        """Local fallback matching hermes-agent tools.registry.tool_error."""
        return json.dumps({"ok": False, "error": message}, ensure_ascii=False)


_TOKEN_RE = re.compile(r"[0-9A-Za-z_]+")
_DEFAULT_DB_PATH = Path(
    os.environ.get("RKB_WIKI_DB_PATH", "/opt/rkb-hermes/knowledge/wiki.db")
)

_SEARCH_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "query": {
            "type": "string",
            "description": "Search query for the offline Argopuro knowledge vault.",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 10,
            "default": 3,
            "description": "Maximum number of FTS5 excerpts to return (1-10).",
        },
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "required": ["query"],
    "additionalProperties": False,
}


def _extract_title_and_body(raw_text: str, fallback_stem: str) -> tuple[str, str]:
    """Strip optional YAML frontmatter and extract document title + body."""
    body = raw_text
    title = ""
    if raw_text.startswith("---\n"):
        end_idx = raw_text.find("\n---\n", 4)
        if end_idx != -1:
            frontmatter = raw_text[4:end_idx]
            body = raw_text[end_idx + 5 :]
            for line in frontmatter.splitlines():
                if line.startswith("title:"):
                    title = line.split(":", 1)[1].strip().strip("\"'")
                    break
    if not title:
        for line in body.splitlines():
            stripped = line.strip()
            if stripped.startswith("# "):
                title = stripped[2:].strip()
                break
    return title or fallback_stem, body.strip()


def build_wiki_index(knowledge_dir: Path, db_path: Path) -> Path:
    """Build a standalone SQLite FTS5 (unicode61) index from markdown files."""
    knowledge_root = Path(knowledge_dir)
    target_db = Path(db_path)
    target_db.parent.mkdir(parents=True, exist_ok=True)
    if target_db.exists():
        target_db.unlink()

    conn = sqlite3.connect(str(target_db))
    try:
        conn.execute(
            "CREATE VIRTUAL TABLE wiki_fts USING fts5("
            "path, title, body, tokenize='unicode61')"
        )
        if knowledge_root.is_dir():
            for md_file in sorted(knowledge_root.rglob("*.md")):
                rel_path = md_file.relative_to(knowledge_root).as_posix()
                raw_text = md_file.read_text(encoding="utf-8")
                title, body = _extract_title_and_body(raw_text, md_file.stem)
                conn.execute(
                    "INSERT INTO wiki_fts(path, title, body) VALUES (?, ?, ?)",
                    (rel_path, title, body),
                )
        conn.commit()
    finally:
        conn.close()
    return target_db


def _sanitize_fts_query(raw: str) -> str:
    """Extract up to 12 alphanumeric/underscore tokens and quote for FTS5 OR."""
    tokens = _TOKEN_RE.findall(raw)[:12]
    if not tokens:
        return ""
    return " OR ".join(f'"{tok}"' for tok in tokens)


def _clamp_limit(raw_limit: Any) -> int:
    """Clamp requested result limit to [1, 10] with default 3."""
    if raw_limit is None:
        return 3
    try:
        val = int(raw_limit)
    except (TypeError, ValueError):
        return 3
    return max(1, min(val, 10))


def register(ctx: Any, *, db_path: Path | None = None) -> None:
    """Register the read-only rkb_search_wiki tool on the Hermes plugin context."""
    resolved_db = Path(db_path) if db_path is not None else _DEFAULT_DB_PATH

    def rkb_search_wiki(args: dict[str, Any], **_: Any) -> str:
        raw_query = str(args.get("query", ""))
        fts_query = _sanitize_fts_query(raw_query)
        if not fts_query:
            return tool_error("Query contains no searchable alphanumeric tokens.")

        if not resolved_db.exists():
            return tool_error("Offline wiki FTS5 index is not available.")

        limit = _clamp_limit(args.get("limit"))
        conn = sqlite3.connect(f"file:{resolved_db}?mode=ro", uri=True)
        try:
            rows = conn.execute(
                "SELECT path, title, snippet(wiki_fts, 2, '[', ']', '...', 32) "
                "FROM wiki_fts WHERE wiki_fts MATCH ? "
                "ORDER BY bm25(wiki_fts) ASC LIMIT ?",
                (fts_query, limit),
            ).fetchall()
        except sqlite3.Error as exc:
            return tool_error(f"Wiki search failed: {exc}")
        finally:
            conn.close()

        results = [
            {"path": row[0], "title": row[1], "snippet": row[2]} for row in rows
        ]
        return tool_result({"results": results})

    ctx.register_tool(
        name="rkb_search_wiki",
        toolset="rkb_wiki",
        schema={
            "name": "rkb_search_wiki",
            "description": (
                "Search the offline curated Argopuro coffee knowledge vault "
                "(read-only FTS5 fallback; excludes prices and stock)."
            ),
            "parameters": _SEARCH_SCHEMA,
        },
        handler=rkb_search_wiki,
    )
