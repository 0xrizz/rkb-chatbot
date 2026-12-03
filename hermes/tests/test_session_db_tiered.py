"""Tests for Tiered SessionDB (WAL/busy_timeout=3000, Recent-N, customer_profiles, 90d TTL)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from session_db import SessionDB


def test_session_db_wal_busy_timeout_3000_and_tiered_schema(tmp_path: Path) -> None:
    db_path = tmp_path / "tiered" / "state.db"
    db = SessionDB(db_path, read_only=False)
    try:
        journal_row = db.conn.execute("PRAGMA journal_mode;").fetchone()
        assert journal_row is not None and str(journal_row[0]).lower() == "wal"

        timeout_row = db.conn.execute("PRAGMA busy_timeout;").fetchone()
        assert timeout_row is not None and int(timeout_row[0]) == 3000

        tables = {
            row[0]
            for row in db.conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
        assert {
            "session_turns",
            "session_turns_fts",
            "customer_profiles",
            "session_summaries",
        } <= tables

        triggers = {
            row[0]
            for row in db.conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'trigger'"
            ).fetchall()
        }
        assert "session_turns_ad" in triggers

        forbidden_columns = {
            "order_id",
            "order_status",
            "payment_status",
            "qris_payload",
            "stock",
            "stock_count",
            "total_idr",
        }
        for table_name in ("session_turns", "customer_profiles", "session_summaries"):
            cols = {
                row[1]
                for row in db.conn.execute(
                    f"PRAGMA table_info({table_name});"
                ).fetchall()
            }
            assert cols.isdisjoint(forbidden_columns)
    finally:
        db.close()

    ro_db = SessionDB(db_path, read_only=True)
    try:
        ro_timeout = ro_db.conn.execute("PRAGMA busy_timeout;").fetchone()
        assert ro_timeout is not None and int(ro_timeout[0]) == 3000
    finally:
        ro_db.close()


def test_get_recent_turns_chronological_window_and_isolation(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path, read_only=False)
    try:
        for idx in range(12):
            role = "user" if idx % 2 == 0 else "assistant"
            db.append_turn("1001", role, f"turn-{idx:02d}")
        db.append_turn("2002", "user", "other-chat-turn")

        recent = db.get_recent_turns("1001", limit=8)
        assert len(recent) == 8
        assert [turn["content"] for turn in recent] == [
            f"turn-{idx:02d}" for idx in range(4, 12)
        ]
        assert all(turn["chat_id"] == "1001" for turn in recent)
        assert [turn["id"] for turn in recent] == sorted(turn["id"] for turn in recent)

        assert db.get_recent_turns("1001", limit=0) == []
        assert db.get_recent_turns("unknown", limit=8) == []
    finally:
        db.close()


def test_profile_upsert_auto_overwrite_and_reset(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path, read_only=False)
    try:
        assert db.get_profile("1001") is None

        db.upsert_profile(
            "1001",
            customer_name="Rizki",
            brew_method="Tubruk",
            flavor_profile="cokelat karamel",
            grind_size="Giling Halus",
            pack_tier="200g",
            last_sku_interest="RKB-ARG-CIKAS",
        )
        db.upsert_profile("2002", customer_name="Sari", brew_method="Espresso")

        profile = db.get_profile("1001")
        assert profile is not None
        assert profile["chat_id"] == "1001"
        assert profile["customer_name"] == "Rizki"
        assert profile["brew_method"] == "Tubruk"
        assert profile["opt_out_proactive"] is False
        assert profile["last_interaction_at"]
        assert profile["updated_at"]

        # Non-None fields overwrite existing values; None fields preserve existing values.
        db.upsert_profile(
            "1001",
            brew_method="V60",
            customer_name=None,
            opt_out_proactive=True,
        )
        updated = db.get_profile("1001")
        assert updated is not None
        assert updated["brew_method"] == "V60"
        assert updated["customer_name"] == "Rizki"
        assert updated["flavor_profile"] == "cokelat karamel"
        assert updated["opt_out_proactive"] is True

        with pytest.raises(ValueError, match="Unsupported profile field"):
            db.upsert_profile("1001", order_status="PAID")

        assert db.reset_profile("1001") is True
        assert db.get_profile("1001") is None
        assert db.reset_profile("1001") is False

        other = db.get_profile("2002")
        assert other is not None and other["brew_method"] == "Espresso"
    finally:
        db.close()

    ro_db = SessionDB(db_path, read_only=True)
    try:
        with pytest.raises(PermissionError, match="RKB_SESSION_READ_ONLY"):
            ro_db.upsert_profile("2002", brew_method="V60")
        with pytest.raises(PermissionError, match="RKB_SESSION_READ_ONLY"):
            ro_db.reset_profile("2002")
    finally:
        ro_db.close()


def test_prune_expired_turns_keeps_fts5_consistent(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    db = SessionDB(db_path, read_only=False)
    try:
        expired_id = db.append_turn("1001", "user", "expired_token_argopuro_old")
        recent_id = db.append_turn("1001", "user", "fresh_token_cikasur_new")

        expired_ts = (datetime.now(UTC) - timedelta(days=91)).isoformat()
        recent_ts = (datetime.now(UTC) - timedelta(days=5)).isoformat()
        with db.conn:
            db.conn.execute(
                "UPDATE session_turns SET created_at = ? WHERE id = ?",
                (expired_ts, expired_id),
            )
            db.conn.execute(
                "UPDATE session_turns SET created_at = ? WHERE id = ?",
                (recent_ts, recent_id),
            )

        deleted = db.prune_expired_turns(ttl_days=90)
        assert deleted == 1

        assert db.search("1001", "expired_token_argopuro_old") == []
        fresh_hits = db.search("1001", "fresh_token_cikasur_new")
        assert len(fresh_hits) == 1
        assert fresh_hits[0]["id"] == recent_id

        # FTS5 external-content integrity-check must succeed with zero corruption.
        db.conn.execute(
            "INSERT INTO session_turns_fts(session_turns_fts) VALUES('integrity-check')"
        )
        remaining_ids = [t["id"] for t in db.get_recent_turns("1001", limit=8)]
        assert remaining_ids == [recent_id]
    finally:
        db.close()

    ro_db = SessionDB(db_path, read_only=True)
    try:
        with pytest.raises(PermissionError, match="RKB_SESSION_READ_ONLY"):
            ro_db.prune_expired_turns(ttl_days=90)
        # Read-only FTS5 query still works cleanly after pruning.
        assert len(ro_db.search("1001", "fresh_token_cikasur_new")) == 1
    finally:
        ro_db.close()
