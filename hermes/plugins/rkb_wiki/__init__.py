"""Read-only FTS5++ offline Argopuro knowledge vault plugin for Hermes."""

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


_TOKEN_RE = re.compile(r"[0-9A-Za-z_-]+")
_SKU_RE = re.compile(r"^RKB-[A-Z0-9-]+$", re.IGNORECASE)
_HEADING_RE = re.compile(r"^(#{1,3})\s+(.+?)\s*$")
_DEFAULT_DB_PATH = Path(
    os.environ.get("RKB_WIKI_DB_PATH", "/opt/rkb-hermes/knowledge/wiki.db")
)

_ABSTENTION_SCORE_THRESHOLD = -0.5

_SYNONYM_MAP: dict[str, tuple[str, ...]] = {
    "kopsu": ("kopi", "susu"),
    "tubruk": ("tubruk", "seduh", "tradisional"),
    "halus": ("giling", "halus", "espresso", "mokapot", "moka", "tubruk"),
    "kasar": ("giling", "kasar", "french", "press", "cold", "brew"),
    "ongkir": ("ongkos", "kirim"),
    "asam": ("acidity", "cerah", "citrus", "asam"),
    "pahit": ("body", "bold", "cokelat", "pahit"),
    "sour": ("asam", "acidity", "cerah", "citrus"),
    "bitter": ("pahit", "body", "bold", "cokelat"),
    "pourover": ("v60", "seduh", "pour", "manual"),
    "fine": ("halus", "giling", "espresso", "mokapot", "tubruk"),
    "coarse": ("kasar", "giling", "french", "press", "cold", "brew"),
    "milk": ("susu", "kopsu", "kopi", "latte"),
    "sweet": ("manis", "honey", "karamel", "cokelat"),
    "acidity": ("asam", "cerah", "citrus", "fruity"),
    "drip": ("drip", "sachet", "praktis", "seduh"),
    "aeropress": ("aeropress", "inverted", "tekan", "seduh"),
    "v60": ("v60", "pourover", "pour", "filter"),
    "espresso": ("espresso", "9bar", "crema", "kopsu"),
    "mokapot": ("mokapot", "moka", "kompor", "stovetop"),
    "robusta": ("robusta", "fine", "cokelat", "pekat", "kopsu"),
    "arabika": ("arabika", "specialty", "citrus", "floral", "fruity"),
    "blend": ("blend", "rengganis", "racikan", "crema"),
    "winey": ("winey", "siaf", "anaerobic", "anggur", "beri"),
    "honey": ("honey", "madu", "karamel", "mucilage"),
    "natural": ("natural", "fruity", "jammy", "mangga"),
    "wash": ("wash", "full", "clean", "bright", "citrus"),
    "giling": ("giling", "grind", "mikron", "halus", "kasar"),
    "sedang": ("medium", "v60", "kalita", "seduh"),
    "wholebean": ("whole", "bean", "biji", "utuh"),
    "biji": ("biji", "whole", "bean", "utuh", "simpan"),
    "bubuk": ("bubuk", "ground", "giling", "seduh"),
    "cikasur": ("cikasur", "honey", "argopuro"),
    "tapai": ("tapai", "moka", "fermentasi", "kakao"),
    "rengganis": ("rengganis", "java", "blend", "argopuro"),
    "degassing": ("degassing", "resting", "simpan", "sangrai"),
    "simpan": ("simpan", "penyimpanan", "degassing", "freezer", "biji"),
}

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
            "description": "Maximum number of FTS5 chunks to return (1-10).",
        },
        "path_prefix": {
            "type": "string",
            "description": "Optional relative path prefix filter (e.g. 'entities/' or 'concepts/').",
        },
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "required": ["query"],
    "additionalProperties": False,
}


def _parse_frontmatter_and_body(
    raw_text: str, fallback_stem: str
) -> tuple[str, str, str]:
    """Parse YAML frontmatter (title, aliases, tags) and return (title, aliases_text, body)."""
    body = raw_text
    title = ""
    aliases: list[str] = []

    if raw_text.startswith("---\n"):
        end_idx = raw_text.find("\n---\n", 4)
        if end_idx != -1:
            frontmatter = raw_text[4:end_idx]
            body = raw_text[end_idx + 5 :]
            current_list_key: str | None = None
            for line in frontmatter.splitlines():
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.startswith("- ") and current_list_key in ("aliases", "tags"):
                    item = stripped[2:].strip().strip("\"'")
                    if item:
                        aliases.append(item)
                    continue
                current_list_key = None
                if ":" in stripped:
                    key, val = stripped.split(":", 1)
                    key = key.strip()
                    val = val.strip()
                    if key == "title":
                        title = val.strip("\"'")
                    elif key in ("aliases", "tags"):
                        if val == "":
                            current_list_key = key
                        elif val.startswith("[") and val.endswith("]"):
                            for item in val[1:-1].split(","):
                                cleaned = item.strip().strip("\"'")
                                if cleaned:
                                    aliases.append(cleaned)
                        else:
                            cleaned = val.strip("\"'")
                            if cleaned:
                                aliases.append(cleaned)

    if not title:
        for line in body.splitlines():
            stripped = line.strip()
            if stripped.startswith("# "):
                title = stripped[2:].strip()
                break

    return title or fallback_stem, " ".join(aliases), body.strip()


def _chunk_markdown(
    rel_path: str, doc_title: str, body: str
) -> list[dict[str, str]]:
    """Split Markdown at H1/H2/H3 boundaries, merging heading-only fragments."""
    headings: dict[int, str] = {1: doc_title}
    chunks: list[dict[str, str]] = []
    current_lines: list[str] = []
    current_breadcrumb = doc_title

    def _build_breadcrumb() -> str:
        parts = [headings[lvl] for lvl in (1, 2, 3) if lvl in headings and headings[lvl]]
        seen: list[str] = []
        for part in parts:
            if not seen or seen[-1] != part:
                seen.append(part)
        return " > ".join(seen) if seen else doc_title

    def _flush() -> None:
        text = "\n".join(current_lines).strip()
        if not text:
            return
        idx = len(chunks) + 1
        chunks.append(
            {
                "chunk_id": f"{rel_path}#{idx}",
                "path": rel_path,
                "breadcrumb": current_breadcrumb,
                "content": text,
            }
        )

    for line in body.splitlines():
        match = _HEADING_RE.match(line)
        if match:
            _flush()
            current_lines = []
            level = len(match.group(1))
            heading_text = match.group(2).strip()
            headings[level] = heading_text
            for deeper in range(level + 1, 4):
                headings.pop(deeper, None)
            current_breadcrumb = _build_breadcrumb()
        else:
            current_lines.append(line)

    _flush()
    if not chunks and body.strip():
        chunks.append(
            {
                "chunk_id": f"{rel_path}#1",
                "path": rel_path,
                "breadcrumb": doc_title,
                "content": body.strip(),
            }
        )
    return chunks


def build_wiki_index(knowledge_dir: Path, db_path: Path) -> Path:
    """Build a standalone SQLite FTS5++ index from consolidated markdown files."""
    knowledge_root = Path(knowledge_dir)
    target_db = Path(db_path)
    target_db.parent.mkdir(parents=True, exist_ok=True)
    if target_db.exists():
        target_db.unlink()

    conn = sqlite3.connect(str(target_db))
    try:
        conn.execute(
            "CREATE VIRTUAL TABLE wiki_fts USING fts5("
            "title, breadcrumb, aliases, body, path UNINDEXED, chunk_id UNINDEXED, "
            "tokenize=\"unicode61 remove_diacritics 0 tokenchars '-_'\")"
        )
        if knowledge_root.is_dir():
            for md_file in sorted(knowledge_root.rglob("*.md")):
                rel_path = md_file.relative_to(knowledge_root).as_posix()
                if rel_path in {"SCHEMA.md", "index.md"}:
                    continue
                raw_text = md_file.read_text(encoding="utf-8")
                title, aliases_text, body = _parse_frontmatter_and_body(
                    raw_text, md_file.stem
                )
                for chunk in _chunk_markdown(rel_path, title, body):
                    conn.execute(
                        "INSERT INTO wiki_fts(title, breadcrumb, aliases, body, path, chunk_id) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            title,
                            chunk["breadcrumb"],
                            aliases_text,
                            chunk["content"],
                            chunk["path"],
                            chunk["chunk_id"],
                        ),
                    )
        conn.commit()
    finally:
        conn.close()
    return target_db


def _extract_tokens_and_fts_query(raw: str) -> tuple[list[str], str]:
    """Sanitize query tokens, preserve RKB-* SKUs, and expand Indonesian coffee synonyms."""
    raw_tokens: list[str] = []
    expanded: list[str] = []
    seen: set[str] = set()

    for match in _TOKEN_RE.findall(raw)[:12]:
        tok = match.strip("-_")
        if not tok:
            continue
        raw_tokens.append(tok)
        low = tok.lower()
        if low not in seen:
            seen.add(low)
            expanded.append(tok)
        if _SKU_RE.match(tok):
            continue
        for syn in _SYNONYM_MAP.get(low, ()):
            if syn not in seen:
                seen.add(syn)
                expanded.append(syn)

    if not expanded:
        return [], ""
    fts_query = " OR ".join(f'"{tok}"' for tok in expanded[:24])
    return raw_tokens, fts_query


def _clamp_limit(raw_limit: Any) -> int:
    """Clamp requested result limit to [1, 10] with default 3."""
    if raw_limit is None:
        return 3
    try:
        val = int(raw_limit)
    except (TypeError, ValueError):
        return 3
    return max(1, min(val, 10))


def _has_domain_overlap(
    raw_tokens: list[str],
    title: str,
    breadcrumb: str,
    aliases: str,
    body: str,
) -> bool:
    """Check whether any raw query token appears in the top matched chunk fields."""
    haystack = f"{title} {breadcrumb} {aliases} {body}".lower()
    return any(tok.lower() in haystack for tok in raw_tokens)


def register(ctx: Any, *, db_path: Path | None = None) -> None:
    """Register the read-only rkb_search_wiki tool on the Hermes plugin context."""
    resolved_db = Path(db_path) if db_path is not None else _DEFAULT_DB_PATH

    def rkb_search_wiki(args: dict[str, Any], **_: Any) -> str:
        raw_query = str(args.get("query", ""))
        raw_tokens, fts_query = _extract_tokens_and_fts_query(raw_query)
        if not fts_query:
            return tool_error("Query contains no searchable alphanumeric tokens.")

        if not resolved_db.exists():
            return tool_error("Offline wiki FTS5 index is not available.")

        limit = _clamp_limit(args.get("limit"))
        raw_prefix = args.get("path_prefix")
        path_prefix = str(raw_prefix).strip() if raw_prefix is not None else ""

        conn = sqlite3.connect(f"file:{resolved_db}?mode=ro", uri=True)
        try:
            sql = (
                "SELECT path, title, breadcrumb, chunk_id, aliases, body, "
                "snippet(wiki_fts, 3, '[', ']', '...', 32), "
                "bm25(wiki_fts, 8.0, 4.0, 3.0, 1.0) AS score "
                "FROM wiki_fts WHERE wiki_fts MATCH ? "
            )
            params: list[Any] = [fts_query]
            if path_prefix:
                sql += "AND substr(path, 1, length(?)) = ? "
                params.extend([path_prefix, path_prefix])
            sql += "ORDER BY score ASC LIMIT ?"
            params.append(limit)
            rows = conn.execute(sql, params).fetchall()
        except sqlite3.Error as exc:
            return tool_error(f"Wiki search failed: {exc}")
        finally:
            conn.close()

        if not rows:
            return tool_result(
                {
                    "wiki_status": "INSUFFICIENT_CONTEXT",
                    "chunks": [],
                    "results": [],
                    "message": "Konteks tidak ditemukan pada vault pengetahuan RKB.",
                }
            )

        top_row = rows[0]
        top_score = float(top_row[7])
        if top_score > _ABSTENTION_SCORE_THRESHOLD and not _has_domain_overlap(
            raw_tokens, str(top_row[1]), str(top_row[2]), str(top_row[4]), str(top_row[5])
        ):
            return tool_result(
                {
                    "wiki_status": "INSUFFICIENT_CONTEXT",
                    "chunks": [],
                    "results": [],
                    "message": "Skor kecocokan terlalu lemah tanpa irisan istilah domain RKB.",
                }
            )

        chunks = [
            {
                "chunk_id": row[3],
                "path": row[0],
                "breadcrumb": row[2],
                "content": row[5],
                "bm25_score": round(float(row[7]), 6),
            }
            for row in rows
        ]
        results = [
            {
                "path": row[0],
                "title": row[1],
                "breadcrumb": row[2],
                "chunk_id": row[3],
                "snippet": row[6],
                "bm25_score": round(float(row[7]), 6),
            }
            for row in rows
        ]
        return tool_result(
            {
                "wiki_status": "OK",
                "chunks": chunks,
                "results": results,
            }
        )

    ctx.register_tool(
        name="rkb_search_wiki",
        toolset="rkb_wiki",
        schema={
            "name": "rkb_search_wiki",
            "description": (
                "Search the offline Argopuro knowledge vault for terroir, SKU profiles, "
                "brewing recipes, and troubleshooting (read-only FTS5++ BM25; NOT live "
                "prices or stock — use rkb_lookup_catalog for prices/stock)."
            ),
            "parameters": _SEARCH_SCHEMA,
        },
        handler=rkb_search_wiki,
    )
