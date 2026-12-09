"""Unit tests for rkb_wiki offline knowledge vault & read-only FTS5 plugin."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path
from unittest.mock import MagicMock

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from hermes.plugins.rkb_wiki import (  # noqa: E402
    _ABSTENTION_SCORE_THRESHOLD,
    _SYNONYM_MAP,
    _extract_tokens_and_fts_query,
    build_wiki_index,
    register,
)

KNOWLEDGE_DIR = Path(__file__).resolve().parent.parent / "knowledge"


def _register_wiki(tmp_path: Path, knowledge_dir: Path = KNOWLEDGE_DIR):
    db_path = build_wiki_index(knowledge_dir, tmp_path / "wiki.db")
    tools: dict[str, object] = {}
    registrations: dict[str, dict] = {}

    def _capture(**kw):
        tools[kw["name"]] = kw["handler"]
        registrations[kw["name"]] = kw

    ctx = MagicMock()
    ctx.register_tool.side_effect = _capture
    register(ctx, db_path=db_path)
    return tools, registrations, db_path


def test_rkb_search_wiki_returns_argopuro_excerpts(tmp_path: Path) -> None:
    tools, registrations, _ = _register_wiki(tmp_path)
    assert list(tools.keys()) == ["rkb_search_wiki"]
    reg = registrations["rkb_search_wiki"]
    assert set(reg.keys()) == {"name", "toolset", "schema", "handler"}
    assert reg["name"] == "rkb_search_wiki"
    assert reg["toolset"] == "rkb_wiki"
    assert reg["schema"]["name"] == "rkb_search_wiki"
    assert isinstance(reg["schema"]["description"], str) and reg["schema"]["description"]
    desc_lower = reg["schema"]["description"].lower()
    assert "terroir" in desc_lower
    assert "brewing" in desc_lower
    assert "troubleshooting" in desc_lower
    assert "rkb_lookup_catalog" in desc_lower or "not" in desc_lower
    assert reg["schema"]["parameters"]["additionalProperties"] is False
    assert callable(reg["handler"])

    search = tools["rkb_search_wiki"]
    res = json.loads(search({"query": "Cikasur honey process"}))
    assert res["ok"] is True
    assert len(res["results"]) >= 1
    assert any("Cikasur" in item["snippet"] for item in res["results"])
    assert all("path" in item and "title" in item for item in res["results"])


def test_rkb_search_wiki_sanitizes_special_chars_and_handles_empty_tokens(
    tmp_path: Path,
) -> None:
    tools, _, _ = _register_wiki(tmp_path)
    search = tools["rkb_search_wiki"]

    safe = json.loads(search({"query": '"Cikasur" OR (NOT *)'}))
    assert safe["ok"] is True

    empty = json.loads(search({"query": "--- *** !!!"}))
    assert "error" in empty


def test_rkb_search_wiki_missing_db_returns_tool_error(tmp_path: Path) -> None:
    tools: dict[str, object] = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(
        kw["name"], kw["handler"]
    )
    register(ctx, db_path=tmp_path / "missing.db")

    res = json.loads(tools["rkb_search_wiki"]({"query": "Argopuro"}))
    assert "error" in res


def test_rkb_search_wiki_read_only_and_no_mutation_tools(tmp_path: Path) -> None:
    tools, _, db_path = _register_wiki(tmp_path)
    assert "wiki_ingest" not in tools
    assert "wiki_create_page" not in tools

    # Verify the built SQLite DB is readable in ?mode=ro and rejects writes.
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        try:
            conn.execute(
                "INSERT INTO wiki_fts(path, title, body) VALUES ('a', 'b', 'c')"
            )
            raise AssertionError("Expected OperationalError on read-only connection")
        except sqlite3.OperationalError:
            pass
    finally:
        conn.close()


def test_knowledge_vault_behavior_excludes_commercial_terms(tmp_path: Path) -> None:
    tools, _, _ = _register_wiki(tmp_path)
    search = tools["rkb_search_wiki"]

    # Verify all curated vault sections are indexed and searchable
    for query in ("Indeks Vault", "Skema Vault", "Cikasur", "Terroir", "Full Wash"):
        res = json.loads(search({"query": query}))
        assert res["ok"] is True
        assert len(res["results"]) >= 1, f"Expected FTS5 hit for '{query}'"

    # Verify mutable commercial/payment terms are absent from the FTS5 index
    for term in (
        "harga",
        "idr",
        "stok",
        "stock",
        "qris",
        "shopeepay",
        "airpay",
        "rekening",
        "nominal",
        "bayar",
    ):
        res = json.loads(search({"query": term}))
        assert res["ok"] is True
        assert res["results"] == [], f"Unexpected commercial term '{term}' in wiki"


def test_knowledge_vault_consolidation_and_frontmatter_parity(tmp_path: Path) -> None:
    assert not (KNOWLEDGE_DIR / "argopuro-terroir.md").exists()
    assert not (KNOWLEDGE_DIR / "telegram-ui-templates.md").exists()
    assert (KNOWLEDGE_DIR / "concepts" / "argopuro-terroir.md").exists()

    tools, _, db_path = _register_wiki(tmp_path)
    search = tools["rkb_search_wiki"]

    for detail in ("Artaloka Jember", "SIAF", "Tapai Moka", "RKB-ARG-CIKAS"):
        res = json.loads(
            search({"query": detail, "path_prefix": "concepts/", "limit": 3})
        )
        assert res["wiki_status"] == "OK", f"Expected {detail} in concepts/"
        assert any(
            c["path"] == "concepts/argopuro-terroir.md" for c in res["chunks"]
        )

    expected_paths = {
        p.relative_to(KNOWLEDGE_DIR).as_posix()
        for p in KNOWLEDGE_DIR.rglob("*.md")
    }
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        indexed_rows = conn.execute(
            "SELECT DISTINCT path, title, aliases FROM wiki_fts"
        ).fetchall()
    finally:
        conn.close()

    indexed_paths = {row[0] for row in indexed_rows}
    assert indexed_paths == expected_paths
    assert all(row[1] and row[2] for row in indexed_rows)


def test_brewing_guides_match_sca_v60_and_aeropress_parameters(tmp_path: Path) -> None:
    tools, _, db_path = _register_wiki(tmp_path)
    search = tools["rkb_search_wiki"]

    for query in ("V60", "AeroPress"):
        res = json.loads(search({"query": query, "limit": 5}))
        assert res["ok"] is True
        assert any(
            item["path"] == "brewing-guides.md" for item in res["results"]
        ), f"Expected brewing-guides.md hit for '{query}'"

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            "SELECT body FROM wiki_fts WHERE path = ?",
            ("brewing-guides.md",),
        ).fetchall()
    finally:
        conn.close()

    assert rows
    body = "\n".join(row[0] for row in rows)
    assert "2:15-2:30" in body
    assert "2 menit 15 detik hingga 2 menit 30 detik" in body
    assert "1:14.3" in body
    assert "2 menit 45 detik" not in body


def test_wiki_fts5_weighted_bm25_synonyms_and_abstention(tmp_path: Path) -> None:
    tools, _, db_path = _register_wiki(tmp_path)
    search = tools["rkb_search_wiki"]

    slang = json.loads(search({"query": "kopsu halus", "limit": 3}))
    assert slang["ok"] is True
    assert slang["wiki_status"] == "OK"
    assert len(slang["chunks"]) >= 1
    assert "breadcrumb" in slang["chunks"][0]
    assert "chunk_id" in slang["chunks"][0]
    assert isinstance(slang["chunks"][0]["bm25_score"], float)
    assert slang["chunks"][0]["bm25_score"] <= 0.0

    sku = json.loads(search({"query": "RKB-ARG-CIKAS", "limit": 3}))
    assert sku["wiki_status"] == "OK"
    assert len(sku["chunks"]) >= 1

    tubruk = json.loads(search({"query": "seduh tubruk", "limit": 3}))
    assert tubruk["wiki_status"] == "OK"

    scoped = json.loads(
        search({"query": "Cikasur", "limit": 5, "path_prefix": "entities/"})
    )
    assert scoped["wiki_status"] == "OK"
    assert all(chunk["path"].startswith("entities/") for chunk in scoped["chunks"])

    abstain = json.loads(search({"query": "resep nasi goreng spesial"}))
    assert abstain["ok"] is True
    assert abstain["wiki_status"] == "INSUFFICIENT_CONTEXT"
    assert abstain["chunks"] == []
    assert abstain["results"] == []

    abstain_tech = json.loads(search({"query": "quantum blockchain"}))
    assert abstain_tech["wiki_status"] == "INSUFFICIENT_CONTEXT"
    assert abstain_tech["chunks"] == []

    inj = json.loads(search({"query": 'NEAR("a", "b") * "unclosed'}))
    assert inj["ok"] is True
    assert "wiki_status" in inj

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        cols = [
            row[1]
            for row in conn.execute("PRAGMA table_info(wiki_fts)").fetchall()
        ]
    finally:
        conn.close()
    assert cols == ["title", "breadcrumb", "aliases", "body", "path", "chunk_id"]


def test_bilingual_synonym_map_expands_english_coffee_queries() -> None:
    assert _ABSTENTION_SCORE_THRESHOLD == -0.5
    assert len(_SYNONYM_MAP) < 20
    required_keys = {
        "sour",
        "bitter",
        "pourover",
        "fine",
        "coarse",
        "milk",
        "sweet",
        "acidity",
        "drip",
    }
    assert required_keys.issubset(_SYNONYM_MAP.keys())

    _, sour_fts = _extract_tokens_and_fts_query("my v60 tastes sour")
    assert '"asam"' in sour_fts
    assert '"acidity"' in sour_fts

    _, pourover_fts = _extract_tokens_and_fts_query("pourover recipe")
    assert '"v60"' in pourover_fts

    _, milk_fts = _extract_tokens_and_fts_query("coffee with milk")
    assert '"susu"' in milk_fts

