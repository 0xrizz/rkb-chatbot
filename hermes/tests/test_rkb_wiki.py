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

from hermes.plugins.rkb_wiki import build_wiki_index, register  # noqa: E402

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


def test_telegram_ui_templates_indexed_with_canonical_tiers(tmp_path: Path) -> None:
    tools, _, db_path = _register_wiki(tmp_path)
    search = tools["rkb_search_wiki"]

    res = json.loads(search({"query": "telegram ui template", "limit": 5}))
    assert res["ok"] is True
    template_hits = [
        item for item in res["results"] if item["path"] == "telegram-ui-templates.md"
    ]
    assert template_hits, "Expected telegram-ui-templates.md in FTS5 search results"

    combined_snippets = " ".join(item["snippet"] for item in template_hits)
    for tier in ("100g", "200g", "1kg"):
        assert tier in combined_snippets, f"Missing canonical tier {tier} in snippet"
    assert ":std" not in combined_snippets

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        row = conn.execute(
            "SELECT body FROM wiki_fts WHERE path = ?",
            ("telegram-ui-templates.md",),
        ).fetchone()
    finally:
        conn.close()

    assert row is not None
    body = row[0]
    for tag in ("<b>", "<i>", "<code>", "microCta"):
        assert tag in body
    for tier in ("100g", "200g", "1kg"):
        assert f":{tier}" in body
    assert ":std" not in body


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
        row = conn.execute(
            "SELECT body FROM wiki_fts WHERE path = ?",
            ("brewing-guides.md",),
        ).fetchone()
    finally:
        conn.close()

    assert row is not None
    body = row[0]
    assert "2:15-2:30" in body
    assert "2 menit 15 detik hingga 2 menit 30 detik" in body
    assert "1:14.3" in body
    assert "2 menit 45 detik" not in body

