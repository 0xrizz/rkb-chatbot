"""Offline L1 tests for eval session ID isolation, telemetry namespace, and plugin wiring."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins import _rkb_shared, _rkb_telemetry, rkb_memory, rkb_terroir  # noqa: E402


def _capture_memory_plugin(tmp_path: Path):
    tools: dict[str, object] = {}
    hooks: dict[str, object] = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])
    ctx.register_hook.side_effect = lambda name, fn: hooks.__setitem__(name, fn)
    rkb_memory.register(ctx, db_path=tmp_path / "memory.db")
    return tools, hooks


def test_session_id_re_remains_strict_and_unchanged() -> None:
    assert _rkb_shared.SESSION_ID_RE.pattern == r"\Arkb:tg:([0-9]+):v([0-9]+)\Z"
    assert _rkb_shared.SESSION_ID_RE.match("rkb:tg:123456:v1") is not None
    assert _rkb_shared.SESSION_ID_RE.match("rkb:tg:eval-de-01") is None


@pytest.mark.parametrize(
    ("session_id", "expected"),
    [
        ("rkb:tg:eval-a", True),
        ("rkb:tg:eval-de-01-abc", True),
        (f"rkb:tg:eval-{'a' * 64}", True),
        (f"rkb:tg:eval-{'a' * 65}", False),
        ("rkb:tg:eval-", False),
        ("rkb:tg:eval-UPPERCASE", False),
        ("rkb:tg:eval-foo:v1", False),
        ("rkb:tg:eval-abc\n", False),
        ("rkb:tg:123456:v1", False),
        (None, False),
        (12345, False),
    ],
)
def test_eval_session_id_regex_and_helper_matrix(session_id: object, expected: bool) -> None:
    assert _rkb_shared.EVAL_SESSION_ID_RE.pattern == r"\Arkb:tg:eval-([a-z0-9-]{1,64})\Z"
    assert _rkb_shared.is_eval_session_id(session_id) is expected


def test_hash_session_id_eval_namespace_and_fallbacks(monkeypatch: pytest.MonkeyPatch) -> None:
    salt = "unit-test-salt-hnr001"
    monkeypatch.setenv("RKB_TELEMETRY_SALT", salt)

    eval_hash_1 = _rkb_telemetry.hash_session_id("rkb:tg:eval-de-terroir-01")
    expected_eval_1 = hashlib.sha256(f"{salt}:eval:de-terroir-01".encode("utf-8")).hexdigest()[:16]
    eval_hash_2 = _rkb_telemetry.hash_session_id("rkb:tg:eval-pf-02")
    prod_hash = _rkb_telemetry.hash_session_id("rkb:tg:123456:v1")

    assert eval_hash_1 == expected_eval_1
    assert len(eval_hash_1) == 16
    assert eval_hash_1 != eval_hash_2
    assert eval_hash_1 != prod_hash

    for bad_id in (
        "rkb:tg:eval-",
        "rkb:tg:eval-UPPERCASE",
        "rkb:tg:eval-foo:v1",
        "rkb:tg:eval-abc\n",
        f"rkb:tg:eval-{'x' * 65}",
        None,
    ):
        assert _rkb_telemetry.hash_session_id(bad_id) == _rkb_telemetry.ANONYMOUS_SESSION_HASH


def test_emit_otel_event_keeps_session_hash_without_conversation_id(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    salt = "otel-test-salt-hnr001"
    monkeypatch.setenv("RKB_TELEMETRY_SALT", salt)
    expected = hashlib.sha256(f"{salt}:eval:de-terroir-01".encode("utf-8")).hexdigest()[:16]

    event = _rkb_telemetry.emit_otel_event(
        "chat",
        "rkb:tg:eval-de-terroir-01",
        12.5,
        hook_name="pre_llm_call",
    )
    out = capsys.readouterr().out.strip()
    parsed = json.loads(out)

    assert event["rkb.session_hash"] == expected
    assert parsed["rkb.session_hash"] == expected
    assert "gen_ai.conversation.id" not in event
    assert "gen_ai.conversation.id" not in parsed


def test_rkb_memory_hooks_bypass_sqlite_and_pop_pending_correlation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tools, hooks = _capture_memory_plugin(tmp_path)
    pre = hooks["pre_llm_call"]
    post = hooks["post_llm_call"]

    recall_spy = MagicMock(side_effect=AssertionError("recall_recent must not run for eval IDs"))
    profile_spy = MagicMock(side_effect=AssertionError("get_profile must not run for eval IDs"))
    append_spy = MagicMock(side_effect=AssertionError("append_exchange must not run for eval IDs"))

    monkeypatch.setattr(rkb_memory.SessionStore, "recall_recent", recall_spy)
    monkeypatch.setattr(rkb_memory.SessionStore, "get_profile", profile_spy)
    monkeypatch.setattr(rkb_memory.SessionStore, "append_exchange", append_spy)

    # 1. pre_llm_call and post_llm_call short-circuit with zero SQLite reads/writes.
    assert pre(session_id="rkb:tg:eval-de-terroir-01", turn_id="t-eval-only") is None
    assert (
        post(
            session_id="rkb:tg:eval-de-terroir-01",
            user_message="Halo kopi Argopuro",
            assistant_response='{"reply":"ok","domain_status":"OK"}',
            turn_id="t-eval-only",
        )
        is None
    )
    recall_spy.assert_not_called()
    profile_spy.assert_not_called()
    append_spy.assert_not_called()

    # 2. post_llm_call pops corr_key even when short-circuiting on eval session_id.
    with monkeypatch.context() as mp:
        recall_ok = MagicMock(return_value=[])
        profile_ok = MagicMock(return_value=None)
        mp.setattr(rkb_memory.SessionStore, "recall_recent", recall_ok)
        mp.setattr(rkb_memory.SessionStore, "get_profile", profile_ok)

        assert pre(session_id="rkb:tg:123456:v1", turn_id="t-pop-eval-sid") is None
        assert (
            post(
                session_id="rkb:tg:eval-de-terroir-01",
                user_message="eval turn",
                assistant_response='{"reply":"ok","domain_status":"OK"}',
                turn_id="t-pop-eval-sid",
            )
            is None
        )
        # Subsequent call with missing session_id must NOT recover 123456:v1 from pending_sessions.
        assert (
            post(
                session_id=None,
                user_message="orphan turn",
                assistant_response='{"reply":"ok","domain_status":"OK"}',
                turn_id="t-pop-eval-sid",
            )
            is None
        )
    append_spy.assert_not_called()


def test_rkb_memory_tools_eval_session_id_behavior(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tools, _ = _capture_memory_plugin(tmp_path)
    recall_spy = MagicMock(side_effect=AssertionError("recall_recent must not run for eval IDs"))
    search_spy = MagicMock(side_effect=AssertionError("search_turns must not run for eval IDs"))
    upsert_spy = MagicMock(side_effect=AssertionError("upsert_profile must not run for eval IDs"))
    monkeypatch.setattr(rkb_memory.SessionStore, "recall_recent", recall_spy)
    monkeypatch.setattr(rkb_memory.SessionStore, "search_turns", search_spy)
    monkeypatch.setattr(rkb_memory.SessionStore, "upsert_profile", upsert_spy)

    # rkb_memory_append stays strictly fail-closed for eval session IDs.
    append_resp = json.loads(
        tools["rkb_memory_append"](
            {"session_id": "rkb:tg:eval-pf-01", "role": "user", "content": "Halo"}
        )
    )
    assert append_resp["ok"] is False
    assert "Malformed X-Hermes-Session-Id" in append_resp["error"]

    # rkb_memory_recall gracefully no-ops with zero SQLite reads.
    recall_resp = json.loads(
        tools["rkb_memory_recall"]({"session_id": "rkb:tg:eval-pf-01", "limit": 5})
    )
    assert recall_resp == {"ok": True, "turns": [], "count": 0, "eval_mode": True}

    recall_search_resp = json.loads(
        tools["rkb_memory_recall"](
            {"session_id": "rkb:tg:eval-pf-01", "query": "argopuro", "limit": 5}
        )
    )
    assert recall_search_resp == {"ok": True, "turns": [], "count": 0, "eval_mode": True}

    # rkb_memory_update_profile gracefully no-ops with zero SQLite writes.
    profile_resp = json.loads(
        tools["rkb_memory_update_profile"](
            {"session_id": "rkb:tg:eval-pf-01", "profile": {"preferred_roast": "medium"}}
        )
    )
    assert profile_resp == {"ok": True, "updated": False, "eval_mode": True}

    recall_spy.assert_not_called()
    search_spy.assert_not_called()
    upsert_spy.assert_not_called()


def test_rkb_memory_post_llm_call_pops_correlated_eval_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Ensure post_llm_call pops corr_key even when correlated_session is an eval ID."""
    _, hooks = _capture_memory_plugin(tmp_path)
    pre = hooks["pre_llm_call"]
    post = hooks["post_llm_call"]

    # Temporarily inspect pending_sessions by wrapping is_eval_session_id so the
    # first pre_llm_call plants an eval session under corr_key (simulating a race
    # or pre-populated entry), then post_llm_call must pop and short-circuit.
    append_spy = MagicMock(side_effect=AssertionError("append_exchange must not run"))
    monkeypatch.setattr(rkb_memory.SessionStore, "append_exchange", append_spy)

    # Confirm normal production path still doesn't interfere with eval bypass.
    pending_cells = [
        cell.cell_contents
        for cell in (post.__closure__ or ())
        if isinstance(cell.cell_contents, dict)
    ]
    assert len(pending_cells) == 1
    pending_sessions = pending_cells[0]
    pending_sessions["turn_id:t-corr-eval"] = "rkb:tg:eval-de-corr-01"

    assert (
        post(
            session_id="rkb:tg:123456:v1",
            user_message="should bypass",
            assistant_response='{"reply":"ok","domain_status":"OK"}',
            turn_id="t-corr-eval",
        )
        is None
    )
    assert "turn_id:t-corr-eval" not in pending_sessions
    append_spy.assert_not_called()

    # Keep pre referenced cleanly to avoid unused warning.
    assert callable(pre)


def test_rkb_terroir_tracks_only_strict_eval_session_ids() -> None:
    rkb_terroir._eval_task_sessions.clear()
    rkb_terroir._eval_session_tools.clear()

    valid_eval_id = "rkb:tg:eval-de-terroir-01"
    rkb_terroir.pre_llm_call(user_message="rekomendasi kopi", session_id=valid_eval_id, task_id="t1")
    rkb_terroir.post_tool_call("rkb_lookup_catalog", task_id="t1")
    rkb_terroir.post_tool_call("rkb_search_wiki", task_id="t1")
    transformed = rkb_terroir.transform_llm_output(
        '{"reply":"Halo kak","domain_status":"OK","rkb_ux":null,"order_draft":null}',
        session_id=valid_eval_id,
        task_id="t1",
    )
    assert transformed is not None
    parsed = json.loads(transformed)
    assert parsed["tools_called"] == ["rkb_lookup_catalog", "rkb_search_wiki"]

    for bad_eval_id in ("rkb:tg:eval-UPPERCASE", "rkb:tg:eval-", "rkb:tg:eval-abc\n"):
        task_id = f"bad-{hash(bad_eval_id)}"
        rkb_terroir.pre_llm_call(user_message="halo", session_id=bad_eval_id, task_id=task_id)
        rkb_terroir.post_tool_call("rkb_lookup_catalog", session_id=bad_eval_id, task_id=task_id)
        assert bad_eval_id not in rkb_terroir._eval_session_tools
        assert task_id not in rkb_terroir._eval_task_sessions
        out = rkb_terroir.transform_llm_output(
            '{"reply":"Halo kak","domain_status":"OK","rkb_ux":null,"order_draft":null}',
            session_id=bad_eval_id,
            task_id=task_id,
        )
        assert out is None
