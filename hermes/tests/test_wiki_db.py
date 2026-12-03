"""Unit tests for the read-only SQLite FTS5 Roastery Wiki (RKB-UX-101)."""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

import pytest

from wiki_db import WikiChunk, WikiDB

KNOWLEDGE_DIR = Path(__file__).resolve().parent.parent / "knowledge"


def test_wiki_db_indexes_curated_markdown_and_ranks_bm25_asc() -> None:
    with WikiDB(KNOWLEDGE_DIR) as db:
        hits = db.search("cara seduh V60", limit=3)

    assert 1 <= len(hits) <= 3
    assert all(isinstance(hit, WikiChunk) for hit in hits)
    assert all(hit.source and hit.heading and hit.content for hit in hits)

    scores = [hit.score for hit in hits]
    assert scores == sorted(scores), (
        "SQLite FTS5 bm25() scores must be ordered ASC (lower = better)"
    )
    assert all(score < 0 for score in scores)

    top_text = f"{hits[0].heading} {hits[0].content}".lower()
    assert hits[0].source == "brewing-guides.md"
    assert "v60" in top_text


def test_wiki_db_bm25_asc_ordering_prefers_higher_term_density(tmp_path: Path) -> None:
    (tmp_path / "guide.md").write_text(
        "# Brewing Notes\n\n"
        "## General Water\n"
        "Use clean filtered water for pour over and V60.\n\n"
        "## V60 Precision Recipe\n"
        "The V60 dripper highlights floral acidity. For V60 brewing, rinse the V60 paper filter first.\n",
        encoding="utf-8",
    )

    with WikiDB(tmp_path) as db:
        hits = db.search("V60", limit=3)

    assert len(hits) == 2
    assert hits[0].heading == "V60 Precision Recipe"
    assert hits[1].heading == "General Water"
    assert hits[0].score < hits[1].score


def test_wiki_db_sanitizes_fts5_operators_and_empty_queries(tmp_path: Path) -> None:
    (tmp_path / "notes.md").write_text(
        "# Notes\n\n## Terroir\nNOT OR NEAR V60 kopi Argopuro.\n",
        encoding="utf-8",
    )

    with WikiDB(tmp_path) as db:
        assert db.search("") == []
        assert db.search("   \n\t ") == []
        assert db.search('??? !!! * ^ - ""') == []
        assert db.search("V60", limit=0) == []

        hits = db.search('NOT OR NEAR * ^ " - !!! ???')
        assert len(hits) == 1
        assert hits[0].heading == "Terroir"

        many_tokens = " ".join(["Argopuro"] + [f"extra{i}" for i in range(20)])
        capped_hits = db.search(many_tokens)
        assert len(capped_hits) == 1


def test_wiki_db_or_fallback_for_natural_indonesian_query(tmp_path: Path) -> None:
    (tmp_path / "process.md").write_text(
        "# Pasca Panen\n\n"
        "## Fermentasi SIAF\n"
        "Self-Induced Anaerobic Fermentation berlangsung 72 hingga 120 jam.\n",
        encoding="utf-8",
    )

    with WikiDB(tmp_path) as db:
        hits = db.search("bagaimana proses fermentasi SIAF", limit=3)

    assert len(hits) == 1
    assert hits[0].heading == "Fermentasi SIAF"


def test_wiki_db_missing_or_empty_knowledge_dir_degrades_gracefully(
    tmp_path: Path,
) -> None:
    with WikiDB(tmp_path / "missing_dir") as missing_db:
        assert missing_db.search("V60") == []

    empty_dir = tmp_path / "empty_dir"
    empty_dir.mkdir()
    with WikiDB(empty_dir) as empty_db:
        assert empty_db.search("Argopuro") == []


def test_wiki_db_is_read_only_at_runtime(tmp_path: Path) -> None:
    (tmp_path / "sample.md").write_text(
        "# Sample\n\n## Intro\nArgopuro Java Rengganis.\n",
        encoding="utf-8",
    )

    with WikiDB(tmp_path) as db:
        for forbidden_method in (
            "append",
            "insert",
            "upsert",
            "update",
            "delete",
            "write",
        ):
            assert not hasattr(db, forbidden_method)

        with pytest.raises(sqlite3.OperationalError):
            db._conn.execute(
                "INSERT INTO wiki_chunks_fts(source, heading, content) VALUES ('x', 'y', 'z')"
            )


def test_wiki_db_search_latency_under_5ms() -> None:
    with WikiDB(KNOWLEDGE_DIR) as db:
        # Warm-up query
        db.search("V60")
        start = time.perf_counter()
        iterations = 10
        for _ in range(iterations):
            db.search("cara seduh V60 Argopuro", limit=3)
        avg_ms = ((time.perf_counter() - start) / iterations) * 1000.0

    assert avg_ms < 5.0, f"Expected FTS5 wiki search < 5.0 ms, got {avg_ms:.2f} ms"


def test_curated_knowledge_excludes_prices_stock_and_payment_instructions() -> None:
    with WikiDB(KNOWLEDGE_DIR) as db:
        for commercial_term in (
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
            assert db.search(commercial_term, limit=3) == [], (
                f"Curated wiki must exclude mutable commercial term '{commercial_term}'"
            )

        terroir_hits = db.search("Argopuro Java Rengganis", limit=3)
        assert len(terroir_hits) >= 1
        assert any(hit.source == "argopuro-terroir.md" for hit in terroir_hits)
        terroir_text = " ".join(
            f"{hit.heading} {hit.content}" for hit in terroir_hits
        ).lower()
        assert "argopuro" in terroir_text
        assert "java rengganis" in terroir_text

        ferment_hits = db.search("SIAF Tapai Moka", limit=3)
        assert len(ferment_hits) >= 1
        ferment_text = " ".join(
            f"{hit.heading} {hit.content}" for hit in ferment_hits
        ).lower()
        assert "siaf" in ferment_text
        assert "tapai moka" in ferment_text
