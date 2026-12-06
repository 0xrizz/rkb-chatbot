"""Unit and contract tests for redacted OTel GenAI telemetry and gateway hook."""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins._rkb_telemetry import emit_otel_event, hash_session_id  # noqa: E402

HANDLER_PATH = (
    Path(__file__).resolve().parents[1] / ".hermes" / "hooks" / "rkb-telemetry" / "handler.py"
)


def _load_handler():
    spec = importlib.util.spec_from_file_location("rkb_telemetry_handler", HANDLER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_emit_otel_event_redacts_pii_and_flags_budget(capsys: pytest.CaptureFixture[str]) -> None:
    event = emit_otel_event(
        operation="chat",
        session_id="rkb:tg:1001:v1",
        duration_ms=850.0,
        model="qwen-2.5",
        input_tokens=12,
        output_tokens=24,
        hook_name="post_llm_call",
        wiki_abstained=False,
        handoff_admin=False,
    )
    out = capsys.readouterr().out.strip()
    assert "\n" not in out
    parsed = json.loads(out)
    assert parsed["gen_ai.operation.name"] == "chat"
    assert parsed["gen_ai.request.model"] == "qwen-2.5"
    assert parsed["gen_ai.usage.input_tokens"] == 12
    assert parsed["gen_ai.usage.output_tokens"] == 24
    assert parsed["rkb.hook.name"] == "post_llm_call"
    assert parsed["rkb.hook.duration_ms"] == 850.0
    assert parsed["rkb.wiki.abstained"] is False
    assert parsed["rkb.handoff_admin"] is False
    assert parsed["rkb.budget_breached"] is True
    assert re.fullmatch(r"[a-f0-9]{16}", parsed["rkb.session_hash"])
    assert "1001" not in out
    assert event["rkb.session_hash"] == parsed["rkb.session_hash"]
    assert "timestamp" in parsed


def test_emit_otel_event_budget_threshold_boundary(capsys: pytest.CaptureFixture[str]) -> None:
    below = emit_otel_event(operation="retrieval", session_id="rkb:tg:42:v1", duration_ms=42.5)
    at_limit = emit_otel_event(operation="execute_tool", session_id="rkb:tg:42:v1", duration_ms=800.0)
    lines = capsys.readouterr().out.strip().splitlines()
    assert len(lines) == 2
    assert below["rkb.budget_breached"] is False
    assert at_limit["rkb.budget_breached"] is True
    assert "gen_ai.usage.input_tokens" not in below
    assert "gen_ai.usage.output_tokens" not in below


def test_hash_session_id_malformed_or_missing_falls_back_safely(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("RKB_TELEMETRY_SALT", "unit-test-salt")
    valid_a = hash_session_id("rkb:tg:1001:v1")
    valid_b = hash_session_id("rkb:tg:1001:v2")
    assert re.fullmatch(r"[a-f0-9]{16}", valid_a)
    assert valid_a == valid_b

    for bad in ("malformed-session", None, "", "rkb:tg:abc:v1"):
        fallback = hash_session_id(bad)
        assert len(fallback) == 16
        assert fallback == "anonymous0000000"


def test_emit_otel_event_error_path_never_crashes_or_leaks_pii(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # Force an internal serialization/type error by passing non-numeric duration_ms
    event = emit_otel_event(
        operation="chat",
        session_id="rkb:tg:99887766:v1",
        duration_ms="not-a-float",  # type: ignore[arg-type]
    )
    out = capsys.readouterr().out.strip()
    assert "99887766" not in out
    parsed = json.loads(out)
    assert parsed["rkb.session_hash"] == "anonymous0000000"
    assert event["rkb.session_hash"] == "anonymous0000000"


@pytest.mark.parametrize(
    ("event_name", "context"),
    [
        ("session:start", {"session_id": "rkb:tg:555123:v1", "user_message": "Rahasia kopi"}),
        (
            "agent:end",
            {
                "session_id": "rkb:tg:555123:v1",
                "duration_ms": 910.0,
                "model": "qwen-2.5",
                "input_tokens": 50,
                "output_tokens": 100,
                "user_message": "Rahasia kopi",
            },
        ),
        ("session:start", None),
        ("agent:end", {"session_id": None, "duration_ms": "bad-value"}),
        ("unknown:event", {"unexpected": object()}),
    ],
)
def test_gateway_hook_handle_is_non_blocking_and_redacts_pii(
    event_name: str,
    context: dict[str, Any] | None,
    capsys: pytest.CaptureFixture[str],
) -> None:
    handler = _load_handler()
    handler.handle(event_name, context)
    out = capsys.readouterr().out.strip()
    assert "555123" not in out
    assert "Rahasia kopi" not in out
    if out:
        parsed = json.loads(out.splitlines()[-1])
        assert "rkb.session_hash" in parsed


def test_gateway_hook_inserts_hermes_home_and_repo_root_on_sys_path() -> None:
    handler = _load_handler()
    hermes_home = str(HANDLER_PATH.resolve().parents[2])
    repo_root = str(HANDLER_PATH.resolve().parents[4])
    assert hermes_home in sys.path
    assert repo_root in sys.path
    assert callable(handler.handle)
