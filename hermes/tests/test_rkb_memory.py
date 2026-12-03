from __future__ import annotations

import json
import sqlite3
import sys
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import MagicMock

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins.rkb_memory import SessionStore, parse_session_id, register  # noqa: E402


def test_rkb_memory_rejects_malformed_session_id_and_isolates_epoch(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        parse_session_id("bad-session-id")
    with pytest.raises(ValueError):
        parse_session_id("")
    with pytest.raises(ValueError):
        parse_session_id("rkb:tg:abc:v1")

    assert parse_session_id("rkb:tg:1001:v1") == ("1001", 1)

    store = SessionStore(tmp_path / "memory.db")
    store.append_turn("rkb:tg:1001:v1", "user", "Suka honey process")
    store.append_turn("rkb:tg:1002:v1", "user", "Suka full wash")

    recalled_a_v1 = store.recall_recent("rkb:tg:1001:v1", limit=8)
    assert len(recalled_a_v1) == 1
    assert recalled_a_v1[0]["content"] == "Suka honey process"
    assert store.recall_recent("rkb:tg:1001:v2", limit=8) == []


def test_rkb_memory_wal_fts5_profile_and_prune(tmp_path: Path) -> None:
    db_path = tmp_path / "memory.db"
    store = SessionStore(db_path)

    with closing(sqlite3.connect(db_path)) as conn:
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(mode).lower() == "wal"

    for i in range(10):
        store.append_turn("rkb:tg:2001:v1", "user", f"Turn {i} argopuro cikasur")

    recent = store.recall_recent("rkb:tg:2001:v1", limit=8)
    assert len(recent) == 8
    assert recent[0]["content"] == "Turn 2 argopuro cikasur"
    assert recent[-1]["content"] == "Turn 9 argopuro cikasur"

    hits = store.search_turns("rkb:tg:2001:v1", "cikasur", limit=5)
    assert len(hits) == 5
    assert store.search_turns("rkb:tg:2001:v2", "cikasur", limit=5) == []

    store.upsert_profile("rkb:tg:2001:v1", {"preferred_process": "honey"})
    assert store.get_profile("rkb:tg:2001:v1") == {"preferred_process": "honey"}
    assert store.get_profile("rkb:tg:2001:v2") is None

    old_ts = (datetime.now(UTC) - timedelta(days=95)).strftime("%Y-%m-%d %H:%M:%S")
    with closing(sqlite3.connect(db_path)) as conn:
        conn.execute(
            "INSERT INTO session_turns (chat_id, epoch, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
            ("2001", 1, "user", "Ancient expired turn", old_ts),
        )
        conn.commit()

    pruned = store.prune_expired(days=90)
    assert pruned == 1
    assert store.search_turns("rkb:tg:2001:v1", "Ancient", limit=5) == []


def test_rkb_memory_register_tools(tmp_path: Path) -> None:
    tools = {}
    registrations = {}
    ctx = MagicMock()

    def _capture(**kw):
        tools[kw["name"]] = kw["handler"]
        registrations[kw["name"]] = kw

    ctx.register_tool.side_effect = _capture

    register(ctx, db_path=tmp_path / "memory.db")
    assert "rkb_memory_append" in tools
    assert "rkb_memory_recall" in tools
    for tool_name in ("rkb_memory_append", "rkb_memory_recall"):
        reg = registrations[tool_name]
        assert set(reg.keys()) == {"name", "toolset", "schema", "handler"}
        assert reg["name"] == tool_name
        assert reg["toolset"] == "rkb_memory"
        assert reg["schema"]["name"] == tool_name
        assert isinstance(reg["schema"]["description"], str) and reg["schema"]["description"]
        assert reg["schema"]["parameters"]["additionalProperties"] is False
        assert callable(reg["handler"])

    append_res = json.loads(
        tools["rkb_memory_append"](
            {
                "session_id": "rkb:tg:3001:v1",
                "role": "user",
                "content": "Mau pesan Winey",
            }
        )
    )
    assert append_res["ok"] is True

    recall_res = json.loads(
        tools["rkb_memory_recall"]({"session_id": "rkb:tg:3001:v1"})
    )
    assert len(recall_res["turns"]) == 1
    assert recall_res["turns"][0]["content"] == "Mau pesan Winey"

    bad_res = json.loads(tools["rkb_memory_recall"]({"session_id": "invalid"}))
    assert "error" in bad_res


def test_rkb_memory_plugin_manifest_exists() -> None:
    manifest = Path(__file__).resolve().parents[1] / "plugins" / "rkb_memory" / "plugin.yaml"
    assert manifest.exists()
    content = manifest.read_text(encoding="utf-8")
    assert "name: rkb_memory" in content
    assert "rkb_memory_recall" in content
