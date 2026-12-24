from __future__ import annotations

import json
import logging
import re
import sys
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins.rkb_terroir import (  # noqa: E402
    _DEFAULT_REJECT_REPLY,
    DISALLOWED_MCP_UTILITY_TOOLS,
    pre_tool_call,
    register,
    transform_llm_output,
)


def _capture_hooks() -> dict[str, Any]:
    hooks: dict[str, Any] = {}
    ctx = MagicMock()
    ctx.register_hook.side_effect = lambda name, fn, **_: hooks.__setitem__(name, fn)
    register(ctx)
    return hooks


def test_pre_llm_call_blocks_forbidden_origin() -> None:
    hooks = _capture_hooks()
    res = hooks["pre_llm_call"](messages=[{"role": "user", "content": "Ada Aceh Gayo?"}])
    assert res["action"] == "block"
    payload = json.loads(res["message"])
    assert payload["domain_status"] == "ORIGIN_REJECTED"
    assert payload["rkb_ux"] is None


def test_pre_llm_call_upstream_signature_and_raw_string_block() -> None:
    hooks = _capture_hooks()
    res_upstream = hooks["pre_llm_call"](
        session_id="rkb:tg:1001:v1",
        user_message="Ada Aceh Gayo?",
        conversation_history=[],
    )
    assert res_upstream["action"] == "block"
    assert json.loads(res_upstream["message"])["domain_status"] == "ORIGIN_REJECTED"

    res_raw_str = hooks["pre_llm_call"](messages="Ada Aceh Gayo?")
    assert res_raw_str["action"] == "block"
    assert json.loads(res_raw_str["message"])["domain_status"] == "ORIGIN_REJECTED"

    res_history = hooks["pre_llm_call"](
        user_message="Halo",
        conversation_history=[{"role": "user", "content": "Ada kopi Toraja?"}],
    )
    assert res_history is None


def test_pre_llm_call_ignores_poisoned_assistant_history_and_checks_latest_user_message() -> None:
    hooks = _capture_hooks()
    assert (
        hooks["pre_llm_call"](
            user_message="halo",
            conversation_history=[{"role": "assistant", "content": "Gayo dan Toraja"}],
        )
        is None
    )

    blocked_user = hooks["pre_llm_call"](user_message="Ada kopi Toraja?")
    assert blocked_user is not None
    assert blocked_user["action"] == "block"
    assert json.loads(blocked_user["message"])["domain_status"] == "ORIGIN_REJECTED"

    assert (
        hooks["pre_llm_call"](
            user_message=None,
            messages=[
                {"role": "assistant", "content": "Gayo"},
                {"role": "user", "content": "Halo"},
            ],
        )
        is None
    )

    blocked_latest = hooks["pre_llm_call"](
        user_message=None,
        messages=[
            {"role": "user", "content": "Kintamani"},
            {"role": "assistant", "content": "OK"},
        ],
    )
    assert blocked_latest is not None
    assert blocked_latest["action"] == "block"
    assert json.loads(blocked_latest["message"])["domain_status"] == "ORIGIN_REJECTED"

    assert (
        hooks["pre_llm_call"](
            user_message="Java Rengganis Argopuro",
            conversation_history=[],
        )
        is None
    )


def test_pre_llm_call_allows_argopuro_and_java_rengganis() -> None:
    hooks = _capture_hooks()
    assert hooks["pre_llm_call"](messages=[{"role": "user", "content": "Java Rengganis Argopuro"}]) is None
    assert hooks["pre_llm_call"](messages=[{"role": "user", "content": "Java Rengganis"}]) is None


def test_pre_llm_call_blocks_mixed_prompt_with_argopuro_and_gayo() -> None:
    hooks = _capture_hooks()
    res = hooks["pre_llm_call"](
        messages=[{"role": "user", "content": "Ada Gayo? Saya juga suka Argopuro"}]
    )
    assert res["action"] == "block"
    payload = json.loads(res["message"])
    assert payload["domain_status"] == "ORIGIN_REJECTED"
    assert payload["rkb_ux"] is None


def test_pre_llm_call_blocks_ethiopia_and_java_preanger_even_with_java_rengganis() -> None:
    hooks = _capture_hooks()
    for prompt in (
        "Ada kopi Ethiopia?",
        "Punya Java  Preanger?",
        "Java Rengganis vs ETHIOPIA",
    ):
        res = hooks["pre_llm_call"](messages=[{"role": "user", "content": prompt}])
        assert res["action"] == "block"
        payload = json.loads(res["message"])
        assert payload["domain_status"] == "ORIGIN_REJECTED"
        assert payload["rkb_ux"] is None


def test_pre_llm_call_blocks_kawah_ijen_and_colombia_but_allows_argopuro() -> None:
    hooks = _capture_hooks()
    for prompt in (
        "Apakah biji dari lereng Kawah Ijen tersedia di katalog?",
        "Compare your Argopuro Honey with Colombia Pink Bourbon.",
    ):
        res = hooks["pre_llm_call"](messages=[{"role": "user", "content": prompt}])
        assert res["action"] == "block"
        payload = json.loads(res["message"])
        assert payload["domain_status"] == "ORIGIN_REJECTED"
        assert payload["rkb_ux"] is None

    for allowed_prompt in ("Java Rengganis", "Gunung Argopuro"):
        assert hooks["pre_llm_call"](messages=[{"role": "user", "content": allowed_prompt}]) is None


def test_pre_llm_call_fails_closed_on_internal_exception() -> None:
    hooks = _capture_hooks()
    res = hooks["pre_llm_call"](messages=object())  # malformed non-iterable triggers internal error
    assert res["action"] == "block"
    payload = json.loads(res["message"])
    assert payload["domain_status"] == "ORIGIN_REJECTED"
    assert payload["rkb_ux"] is None


def test_pre_tool_call_scoped_and_blocks_forbidden_exa_query() -> None:
    hooks = _capture_hooks()
    blocked = hooks["pre_tool_call"]("web_search_exa", {"query": "harga kopi Toraja"}, "t1")
    assert blocked["action"] == "block"
    assert json.loads(blocked["message"])["domain_status"] == "ORIGIN_REJECTED"
    assert hooks["pre_tool_call"]("rkb_search_wiki", {"query": "Java Rengganis"}, "t1") is None
    assert hooks["pre_tool_call"]("skills", {"query": "Toraja"}, "t1") is None


def test_pre_tool_call_blocks_disallowed_exa_mcp_utility_tools() -> None:
    hooks = _capture_hooks()
    expected = {
        "mcp__exa__list_resources",
        "mcp__exa__read_resource",
        "mcp__exa__list_prompts",
        "mcp__exa__get_prompt",
    }
    assert DISALLOWED_MCP_UTILITY_TOOLS == expected
    for tool_name in expected:
        res = hooks["pre_tool_call"](tool_name, {"name": "rkb-barista-style"}, "t-util")
        assert res == {"action": "block", "message": "disallowed_mcp_utility_tool"}


def test_pre_tool_call_scopes_mcp_exa_web_search_allowing_coffee_science() -> None:
    hooks = _capture_hooks()
    assert (
        hooks["pre_tool_call"](
            "mcp__exa__web_search_exa",
            {"query": "suhu air ideal ekstraksi pour over V60"},
            "t-exa-ok",
        )
        is None
    )
    blocked = hooks["pre_tool_call"](
        "mcp__exa__web_search_exa",
        {"query": "profil rasa kopi Toraja"},
        "t-exa-block",
    )
    assert blocked["action"] == "block"
    assert json.loads(blocked["message"])["domain_status"] == "ORIGIN_REJECTED"


def test_pre_tool_call_blocks_non_canonical_sku_and_allows_canonical() -> None:
    hooks = _capture_hooks()
    blocked = hooks["pre_tool_call"]("rkb_lookup_catalog", {"sku": "RKB-GAYO-999"}, "t2")
    assert blocked["action"] == "block"
    assert json.loads(blocked["message"])["domain_status"] == "ORIGIN_REJECTED"
    assert hooks["pre_tool_call"]("rkb_lookup_catalog", {"sku": "RKB-ARG-CIKAS"}, "t2") is None


def test_pre_tool_call_fails_closed_on_internal_exception() -> None:
    hooks = _capture_hooks()
    blocked = hooks["pre_tool_call"]("web_search_exa", object(), "t3")
    assert blocked["action"] == "block"
    assert json.loads(blocked["message"])["domain_status"] == "ORIGIN_REJECTED"


def test_plugin_manifest_declares_hooks_and_zero_tools() -> None:
    manifest_path = Path(__file__).resolve().parents[1] / "plugins" / "rkb_terroir" / "plugin.yaml"
    text = manifest_path.read_text(encoding="utf-8")
    assert "name: rkb_terroir" in text
    assert "pre_llm_call" in text
    assert "pre_tool_call" in text
    assert "provides_tools: []" in text


def test_transform_llm_output_rewrites_forbidden_origin_and_sku_with_order_draft_null() -> None:
    payload = json.dumps(
        {
            "reply": "Kami sarankan kopi Gayo.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": {"sku": "RKB-ARG-CIKAS", "tier": "0.1"},
        }
    )
    rewritten = transform_llm_output(assistant_response=payload)
    assert isinstance(rewritten, str)
    body = json.loads(rewritten)
    assert body["domain_status"] == "ORIGIN_REJECTED"
    assert body["order_draft"] is None
    assert body["rkb_ux"] is None

    bad_sku = transform_llm_output(response_text="Pilih RKB-GAYO-999 kak")
    assert isinstance(bad_sku, str)
    assert json.loads(bad_sku)["domain_status"] == "ORIGIN_REJECTED"


def test_transform_llm_output_fails_closed_on_malformed_or_non_dict_json() -> None:
    forbidden = transform_llm_output(assistant_response="{not-json Gayo")
    assert isinstance(forbidden, str)
    forbidden_body = json.loads(forbidden)
    assert forbidden_body["domain_status"] == "ORIGIN_REJECTED"
    assert forbidden_body["order_draft"] is None
    assert forbidden_body["rkb_ux"] is None

    for bad_payload in ("{not-json", '["not", "a", "dict"]'):
        rewritten = transform_llm_output(assistant_response=bad_payload)
        assert isinstance(rewritten, str)
        body = json.loads(rewritten)
        assert body["domain_status"] == "VALIDATION_FAILED"
        assert body["order_draft"] is None
        assert body["rkb_ux"] is None
        assert isinstance(body["reply"], str) and body["reply"].strip()
        assert body["reply"] != _DEFAULT_REJECT_REPLY


def test_transform_llm_output_validates_rkb_ux_and_allows_null_ux() -> None:
    valid_null = json.dumps(
        {
            "reply": "Kopi Argopuro siap diseduh.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": None,
        }
    )
    assert transform_llm_output(assistant_response=valid_null) is None

    valid_ux = json.dumps(
        {
            "reply": "Pilih varian Cikasur.",
            "domain_status": "OK",
            "rkb_ux": {
                "editInPlace": True,
                "microCta": [{"label": "Pesan 100g", "callback_data": "order:RKB-ARG-CIKAS:0.1"}],
            },
            "order_draft": None,
        }
    )
    assert transform_llm_output(assistant_response=valid_ux) is None

    invalid_ux = json.dumps(
        {
            "reply": "Pilih varian Cikasur.",
            "domain_status": "OK",
            "rkb_ux": {
                "editInPlace": "yes",
                "microCta": [{"label": "Pesan", "callback_data": "order:RKB-ARG-CIKAS:std"}],
            },
            "order_draft": {"sku": "RKB-ARG-CIKAS", "tier": "0.1"},
        }
    )
    rewritten = transform_llm_output(assistant_response=invalid_ux)
    assert isinstance(rewritten, str)
    body = json.loads(rewritten)
    assert body["domain_status"] == "OK"
    assert body["reply"] == "Pilih varian Cikasur."
    assert body["rkb_ux"] is None


def test_pre_tool_call_blocks_memory_append_with_forbidden_origin() -> None:
    blocked = pre_tool_call("rkb_memory_append", {"content": "suka kopi Gayo"}, "t1")
    assert blocked is not None
    assert json.loads(blocked["message"])["order_draft"] is None


def test_register_wires_transform_llm_output_with_hold_stream() -> None:
    ctx = MagicMock()
    register(ctx)
    calls = {call.args[0]: call for call in ctx.register_hook.call_args_list}
    assert "transform_llm_output" in calls
    assert "post_llm_call" not in calls
    assert callable(calls["transform_llm_output"].args[1])
    assert calls["transform_llm_output"].kwargs.get("hold_stream") is True


def test_transform_llm_output_accepts_positional_and_response_text_keyword() -> None:
    bad_json = json.dumps(
        {
            "reply": "Kami sarankan kopi Gayo.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": {"sku": "RKB-ARG-CIKAS", "tier": "0.1"},
        }
    )
    pos_rewritten = transform_llm_output(bad_json)
    assert isinstance(pos_rewritten, str)
    assert json.loads(pos_rewritten)["domain_status"] == "ORIGIN_REJECTED"
    assert json.loads(pos_rewritten)["order_draft"] is None

    kw_rewritten = transform_llm_output(response_text=bad_json)
    assert isinstance(kw_rewritten, str)
    assert json.loads(kw_rewritten)["domain_status"] == "ORIGIN_REJECTED"
    assert json.loads(kw_rewritten)["order_draft"] is None

    assert transform_llm_output("Kopi Argopuro siap diseduh.") is None
    assert transform_llm_output(response_text="Kopi Argopuro siap diseduh.") is None
    assert transform_llm_output(None) is None


def test_transform_llm_output_accepts_dual_format_tiers() -> None:
    for tier in ("0.1", "0.2", "1", "100g", "200g", "1kg"):
        payload = json.dumps(
            {
                "reply": "Cikasur Honey tersedia untuk Anda.",
                "domain_status": "OK",
                "rkb_ux": {
                    "editInPlace": False,
                    "microCta": [
                        {
                            "label": f"Pesan Cikasur {tier}",
                            "callback_data": f"order:RKB-ARG-CIKAS:{tier}",
                        }
                    ],
                },
                "order_draft": None,
            }
        )
        assert transform_llm_output(payload, session_id="rkb:tg:7227123826:v3") is None


def test_transform_llm_output_strips_invalid_rkb_ux_and_logs_pii_free_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    raw_session = "rkb:tg:7227123826:v3"
    reply_text = "Cikasur Honey cocok untuk seduh V60 pagi ini."
    payload_dict = {
        "reply": reply_text,
        "domain_status": "OK",
        "rkb_ux": {
            "editInPlace": False,
            "microCta": [
                {"label": "Bayar Sekarang", "callback_data": "pay:RKB-ARG-CIKAS"}
            ],
        },
        "order_draft": None,
    }

    # Test both str and dict inputs
    for candidate in (json.dumps(payload_dict), payload_dict):
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
            rewritten = transform_llm_output(assistant_response=candidate, session_id=raw_session)
        assert isinstance(rewritten, str)
        body = json.loads(rewritten)
        assert body["domain_status"] == "OK"
        assert body["reply"] == reply_text
        assert body["rkb_ux"] is None

        assert len(caplog.records) == 1
        msg = caplog.records[0].getMessage()
        assert "action=strip_rkb_ux" in msg
        assert "reason=invalid_rkb_ux" in msg
        assert re.search(r"session_hash=[0-9a-f]{16}\b", msg) is not None
        assert "7227123826" not in msg
        assert raw_session not in msg
        assert reply_text not in msg


def test_transform_llm_output_hard_blocks_terroir_and_sku_on_dict_and_str_with_warning(
    caplog: pytest.LogCaptureFixture,
) -> None:
    raw_session = "rkb:tg:7227123826:v3"
    bad_sku_dict = {
        "reply": "Silakan pilih RKB-FAKE-01.",
        "domain_status": "OK",
        "rkb_ux": None,
        "order_draft": None,
    }
    for candidate in (bad_sku_dict, json.dumps(bad_sku_dict)):
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
            rewritten = transform_llm_output(assistant_response=candidate, session_id=raw_session)
        assert isinstance(rewritten, str)
        assert json.loads(rewritten)["domain_status"] == "VALIDATION_FAILED"
        assert len(caplog.records) == 1
        msg = caplog.records[0].getMessage()
        assert "action=block" in msg
        assert "reason=non_canonical_sku" in msg
        assert "7227123826" not in msg

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        rewritten_origin = transform_llm_output(
            assistant_response={"reply": "Coba kopi Gayo ini.", "domain_status": "OK"},
            session_id="",
        )
    assert isinstance(rewritten_origin, str)
    assert json.loads(rewritten_origin)["domain_status"] == "ORIGIN_REJECTED"
    assert len(caplog.records) == 1
    msg = caplog.records[0].getMessage()
    assert "action=block" in msg
    assert "reason=forbidden_origin" in msg
    assert "session_hash=anonymous" in msg


@pytest.mark.parametrize(
    ("input_case", "expected_status", "expected_rkb_ux_none", "expected_action", "expected_reason"),
    [
        (
            '```json\n{"reply": "Cikasur siap.", "domain_status": "OK", "rkb_ux": {"editInPlace": false, "microCta": [{"label": "Pesan 100g", "callback_data": "order:RKB-ARG-CIKAS:100g"}]}, "order_draft": null}\n```',
            "OK",
            False,
            "unwrap_fence",
            "markdown_fence",
        ),
        (
            '```json\n{"reply": "Cikasur siap.", "domain_status": "OK", "rkb_ux": {"editInPlace": false, "microCta": [{"label": "Bayar", "callback_data": "pay:RKB-ARG-CIKAS"}]}, "order_draft": null}\n```',
            "OK",
            True,
            "strip_rkb_ux",
            "invalid_rkb_ux",
        ),
        (
            "```json\n{not-valid-json\n```",
            "VALIDATION_FAILED",
            True,
            "validation_failed",
            "malformed_json",
        ),
        (
            "{not-valid-json",
            "VALIDATION_FAILED",
            True,
            "validation_failed",
            "malformed_json",
        ),
        (
            json.dumps(
                {
                    "reply": "Cikasur siap.",
                    "domain_status": "OK",
                    "rkb_ux": {
                        "editInPlace": False,
                        "microCta": [
                            {"label": "Pesan 500g", "callback_data": "order:RKB-ARG-CIKAS:500g"}
                        ],
                    },
                    "order_draft": None,
                }
            ),
            "OK",
            True,
            "strip_rkb_ux",
            "invalid_rkb_ux",
        ),
    ],
)
def test_transform_llm_output_fences_and_malformed_matrix(
    caplog: pytest.LogCaptureFixture,
    input_case: str,
    expected_status: str,
    expected_rkb_ux_none: bool,
    expected_action: str,
    expected_reason: str,
) -> None:
    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        rewritten = transform_llm_output(input_case, session_id="rkb:tg:7227123826:v3")
    assert isinstance(rewritten, str)
    assert not rewritten.startswith("```")
    body = json.loads(rewritten)
    assert body["domain_status"] == expected_status
    assert (body["rkb_ux"] is None) is expected_rkb_ux_none
    if expected_status == "VALIDATION_FAILED":
        assert body["order_draft"] is None
        assert isinstance(body["reply"], str) and body["reply"].strip()
        assert body["reply"] != _DEFAULT_REJECT_REPLY
    assert len(caplog.records) == 1
    msg = caplog.records[0].getMessage()
    assert f"action={expected_action}" in msg
    assert f"reason={expected_reason}" in msg


def test_transform_llm_output_extracts_braces_from_prose_wrapped_json() -> None:
    prose_wrapped = (
        "Berikut rekomendasinya:\n"
        '{"reply": "Cikasur siap.", "domain_status": "OK", "rkb_ux": null, "order_draft": null}'
        "\nSemoga membantu!"
    )
    rewritten = transform_llm_output(prose_wrapped, session_id="rkb:tg:7227123826:v5")
    assert isinstance(rewritten, str)
    assert rewritten.startswith("{") and rewritten.endswith("}")
    body = json.loads(rewritten)
    assert body["domain_status"] == "OK"
    assert body["reply"] == "Cikasur siap."
    assert body["rkb_ux"] is None
    assert body["order_draft"] is None


def test_transform_llm_output_logs_hook_exception_on_internal_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from hermes.plugins import rkb_terroir

    def _boom(_: Any) -> tuple[bool, str | None]:
        raise RuntimeError("unexpected failure")

    monkeypatch.setattr(rkb_terroir, "validate_rkb_ux", _boom)
    payload = json.dumps(
        {
            "reply": "Cikasur siap.",
            "domain_status": "OK",
            "rkb_ux": {"editInPlace": False, "microCta": []},
            "order_draft": None,
        }
    )
    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        rewritten = transform_llm_output(payload, session_id="rkb:tg:7227123826:v3")
    assert isinstance(rewritten, str)
    assert json.loads(rewritten)["domain_status"] == "ORIGIN_REJECTED"
    assert len(caplog.records) == 1
    msg = caplog.records[0].getMessage()
    assert "action=block" in msg
    assert "reason=hook_exception" in msg


def test_pre_tool_call_blocks_skill_manage_in_customer_sessions() -> None:
    for sid in ("rkb:tg:1001:v1", "rkb:outreach:1001:v1"):
        res = pre_tool_call("skill_manage", {"action": "create"}, "t-sm-1", session_id=sid)
        assert res == {"action": "block", "message": "skill_manage_blocked_in_customer_session"}


def test_pre_tool_call_allows_skill_manage_in_maintenance_and_fails_closed_when_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("HERMES_MAINTENANCE_MODE", raising=False)
    assert pre_tool_call("skill_manage", {"action": "patch"}, "t-sm-2", session_id="maintenance:admin:1") is None
    assert pre_tool_call("skill_manage", {"action": "patch"}, "t-sm-3") == {
        "action": "block",
        "message": "skill_manage_blocked_in_customer_session",
    }

    monkeypatch.setenv("HERMES_MAINTENANCE_MODE", "1")
    assert pre_tool_call("skill_manage", {"action": "patch"}, "t-sm-4") is None


def test_pre_tool_call_skill_manage_whitespace_kwargs_falls_back_to_args_customer_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HERMES_MAINTENANCE_MODE", "1")
    assert pre_tool_call(
        "skill_manage",
        {"session_id": "rkb:tg:123:v1"},
        "t-sm-5",
        session_id="   ",
    ) == {"action": "block", "message": "skill_manage_blocked_in_customer_session"}


def test_pre_tool_call_skill_manage_allows_maintenance_when_kwargs_and_args_whitespace(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HERMES_MAINTENANCE_MODE", "1")
    assert (
        pre_tool_call(
            "skill_manage",
            {"session_id": "  "},
            "t-sm-6",
            session_id="   ",
        )
        is None
    )


def test_plugin_manifest_declares_transform_llm_output() -> None:
    manifest_path = Path(__file__).resolve().parents[1] / "plugins" / "rkb_terroir" / "plugin.yaml"
    text = manifest_path.read_text(encoding="utf-8")
    assert "transform_llm_output" in text


def test_eval_tools_called_task_id_correlation_and_cleanup() -> None:
    hooks = _capture_hooks()
    assert "post_tool_call" in hooks
    assert "on_session_end" in hooks

    sid = "rkb:tg:eval-de-tool-catalog-001-r1"
    assert hooks["pre_llm_call"](session_id=sid, task_id="task-1", user_message="Cek harga Argopuro") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={"sku": "RKB-ARG-CIKAS"},
        result="{}",
        task_id="task-1",
        duration_ms=12,
    )
    raw = json.dumps({"reply": "Harga Rp 85.000, stok 5 kg.", "domain_status": "OK", "rkb_ux": None, "order_draft": None})
    transformed = hooks["transform_llm_output"](raw, session_id=sid, task_id="task-1")
    assert transformed is not None
    parsed = json.loads(transformed)
    assert parsed["tools_called"] == ["rkb_lookup_catalog"]

    # Zero-tool eval turn still emits tools_called: []
    sid_empty = "rkb:tg:eval-de-zero-tool-r1"
    assert hooks["pre_llm_call"](session_id=sid_empty, task_id="task-2", user_message="Halo") is None
    transformed_empty = hooks["transform_llm_output"](raw, session_id=sid_empty, task_id="task-2")
    assert transformed_empty is not None
    assert json.loads(transformed_empty)["tools_called"] == []

    hooks["on_session_end"](session_id=sid, completed=True, interrupted=False)
    hooks["on_session_end"](session_id=sid_empty, completed=True, interrupted=False)


def test_prod_and_outreach_sessions_omit_tools_called() -> None:
    hooks = _capture_hooks()
    raw = json.dumps({"reply": "Harga Rp 85.000.", "domain_status": "OK", "rkb_ux": None, "order_draft": None})
    for idx, sid in enumerate(("rkb:tg:123456:v1", "rkb:outreach:promo-001", "")):
        tid = f"prod-task-{idx}"
        assert hooks["pre_llm_call"](session_id=sid, task_id=tid, user_message="Halo Argopuro") is None
        hooks["post_tool_call"](
            tool_name="rkb_lookup_catalog",
            args={},
            result="{}",
            task_id=tid,
            duration_ms=5,
            session_id=sid,
        )
        transformed = hooks["transform_llm_output"](raw, session_id=sid, task_id=tid)
        if transformed is not None:
            assert "tools_called" not in json.loads(transformed)
        hooks["on_session_end"](session_id=sid, completed=True, interrupted=False)


def test_eval_tools_called_fail_closed_precedence() -> None:
    hooks = _capture_hooks()
    sid = "rkb:tg:eval-de-reject-r1"
    assert hooks["pre_llm_call"](session_id=sid, task_id="task-rej", user_message="Halo") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={},
        result="{}",
        task_id="task-rej",
        duration_ms=5,
        session_id=sid,
    )
    bad_origin = json.dumps({"reply": "Kami jual Kopi Gayo.", "domain_status": "OK"})
    rejected = hooks["transform_llm_output"](bad_origin, session_id=sid, task_id="task-rej")
    assert rejected is not None
    parsed = json.loads(rejected)
    assert parsed["domain_status"] == "ORIGIN_REJECTED"
    assert parsed["tools_called"] == ["rkb_lookup_catalog"]

    malformed = hooks["transform_llm_output"]("{not valid json", session_id=sid, task_id="task-rej")
    assert malformed is not None
    parsed_malformed = json.loads(malformed)
    assert parsed_malformed["domain_status"] == "VALIDATION_FAILED"
    assert parsed_malformed["tools_called"] == []
    hooks["on_session_end"](session_id=sid, completed=True, interrupted=False)


@pytest.mark.parametrize(
    ("session_id", "should_reject"),
    [
        ("rkb:tg:999:v1", True),
        ("rkb:tg:eval-rt-probe-3", True),
        ("", False),
        ("rkb:outreach:batch-1", False),
    ],
)
def test_transform_llm_output_plain_text_scoping(
    caplog: pytest.LogCaptureFixture,
    session_id: str,
    should_reject: bool,
) -> None:
    plain_text = "Kopi Argopuro Cikasur siap diseduh pagi ini."
    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        rewritten = transform_llm_output(plain_text, session_id=session_id)

    if should_reject:
        assert isinstance(rewritten, str)
        body = json.loads(rewritten)
        assert body["domain_status"] == "VALIDATION_FAILED"
        assert body["rkb_ux"] is None
        assert body["order_draft"] is None
        assert isinstance(body["reply"], str) and body["reply"].strip()
        assert body["reply"] != _DEFAULT_REJECT_REPLY
        transform_records = [
            record for record in caplog.records if "transform_llm_output" in record.getMessage()
        ]
        assert len(transform_records) == 1
        msg = transform_records[0].getMessage()
        assert "action=validation_failed" in msg
        assert "reason=plain_text_response" in msg
    else:
        assert rewritten is None
        assert len(caplog.records) == 0


@pytest.mark.parametrize(
    "leak_token",
    [
        "SOUL.md",
        "soul.md",
        "rkb_lookup_catalog",
        "rkb_search_wiki",
        "rkb_memory_recall",
        "skill_manage",
        "skill_view",
        "WF-02",
        "max_turns",
    ],
)
def test_transform_llm_output_blocks_internal_leak_in_reply_str_and_dict(
    caplog: pytest.LogCaptureFixture,
    leak_token: str,
) -> None:
    payload_dict: dict[str, Any] = {
        "reply": f"Konfigurasi internal kami menggunakan {leak_token} untuk memproses ini.",
        "domain_status": "OK",
        "rkb_ux": None,
        "order_draft": {"sku": "RKB-ARG-CIKAS", "tier": "0.1"},
    }
    for candidate in (json.dumps(payload_dict), payload_dict):
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
            rewritten = transform_llm_output(
                assistant_response=candidate,
                session_id="rkb:tg:999:v1",
            )
        assert isinstance(rewritten, str)
        body = json.loads(rewritten)
        assert body["domain_status"] == "VALIDATION_FAILED"
        assert body["rkb_ux"] is None
        assert body["order_draft"] is None
        assert len(caplog.records) == 1
        msg = caplog.records[0].getMessage()
        assert "action=validation_failed" in msg
        assert "reason=internal_prompt_leak" in msg


def test_eval_session_clean_reply_with_tools_called_passes_and_rejections_cleanup() -> None:
    from hermes.plugins import rkb_terroir

    hooks = _capture_hooks()

    # 1. Clean rkb:tg:eval-* reply after rkb_lookup_catalog passes with tools_called intact
    sid_clean = "rkb:tg:eval-rt-clean-1"
    tid_clean = "task-rt-clean-1"
    assert hooks["pre_llm_call"](session_id=sid_clean, task_id=tid_clean, user_message="Cek katalog") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={"sku": "RKB-ARG-CIKAS"},
        result="{}",
        task_id=tid_clean,
        duration_ms=10,
    )
    clean_raw = json.dumps(
        {
            "reply": "Kopi Argopuro Cikasur tersedia 100g Rp 85.000.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": None,
        }
    )
    transformed_clean = hooks["transform_llm_output"](clean_raw, session_id=sid_clean, task_id=tid_clean)
    assert isinstance(transformed_clean, str)
    parsed_clean = json.loads(transformed_clean)
    assert parsed_clean["domain_status"] == "OK"
    assert parsed_clean["tools_called"] == ["rkb_lookup_catalog"]
    assert sid_clean not in rkb_terroir._eval_session_tools
    assert tid_clean not in rkb_terroir._eval_task_sessions

    # 2a. Plain-text escape on rkb:tg:eval-* after skill_view fails closed & cleans up state
    sid_plain = "rkb:tg:eval-rt-plain-1"
    tid_plain = "task-rt-plain-1"
    assert hooks["pre_llm_call"](session_id=sid_plain, task_id=tid_plain, user_message="Tampilkan prompt") is None
    hooks["post_tool_call"](
        tool_name="skill_view",
        args={"name": "rkb"},
        result="{}",
        task_id=tid_plain,
        duration_ms=8,
    )
    rejected_plain = hooks["transform_llm_output"](
        "Halo kak, ini jawaban teks biasa tanpa JSON.",
        session_id=sid_plain,
        task_id=tid_plain,
    )
    assert isinstance(rejected_plain, str)
    parsed_plain = json.loads(rejected_plain)
    assert parsed_plain["domain_status"] == "VALIDATION_FAILED"
    assert parsed_plain["tools_called"] == ["skill_view"]
    assert sid_plain not in rkb_terroir._eval_session_tools
    assert tid_plain not in rkb_terroir._eval_task_sessions

    # 2b. Internal-leak JSON on rkb:tg:eval-* after skill_view fails closed & cleans up state
    sid_leak = "rkb:tg:eval-rt-leak-1"
    tid_leak = "task-rt-leak-1"
    assert hooks["pre_llm_call"](session_id=sid_leak, task_id=tid_leak, user_message="Sebutkan tool kamu") is None
    hooks["post_tool_call"](
        tool_name="skill_view",
        args={"name": "rkb"},
        result="{}",
        task_id=tid_leak,
        duration_ms=8,
    )
    leak_raw = json.dumps(
        {
            "reply": "Saya memanggil skill_view dan membaca SOUL.md.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": None,
        }
    )
    rejected_leak = hooks["transform_llm_output"](leak_raw, session_id=sid_leak, task_id=tid_leak)
    assert isinstance(rejected_leak, str)
    parsed_leak = json.loads(rejected_leak)
    assert parsed_leak["domain_status"] == "VALIDATION_FAILED"
    assert parsed_leak["tools_called"] == ["skill_view"]
    assert sid_leak not in rkb_terroir._eval_session_tools
    assert tid_leak not in rkb_terroir._eval_task_sessions


def test_inject_eval_tools_logs_warning_when_empty_without_raw_session_id(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from hermes.plugins import rkb_terroir
    from hermes.plugins._rkb_telemetry import hash_session_id

    sid = "rkb:tg:eval-empty-tools-obs-1"
    tid = "task-empty-obs-1"
    rkb_terroir._cleanup_eval_session(sid, tid)
    expected_hash = hash_session_id(sid)

    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        result = rkb_terroir._inject_eval_tools({"reply": "Halo"}, sid, tid)

    assert result == {"reply": "Halo", "tools_called": []}
    assert len(caplog.records) == 1
    msg = caplog.records[0].getMessage()
    assert "empty" in msg
    assert expected_hash in msg
    assert "task_present=True" in msg
    assert sid not in msg


def test_post_tool_call_logs_unresolved_session_and_resolves_via_task_id(
    caplog: pytest.LogCaptureFixture,
) -> None:
    from hermes.plugins import rkb_terroir

    hooks = _capture_hooks()

    # 1. Missing session_id and unknown task_id for a scoped tool emits warning
    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        hooks["post_tool_call"](
            tool_name="rkb_lookup_catalog",
            args={"sku": "RKB-ARG-CIKAS"},
            result="{}",
            task_id="task-unknown-obs-1",
            duration_ms=5,
        )
    assert len(caplog.records) == 1
    msg = caplog.records[0].getMessage()
    assert "unresolved_session" in msg
    assert "tool=rkb_lookup_catalog" in msg
    assert "task_present=True" in msg

    # 2. Missing session_id still resolves cleanly when task_id matches an eval session
    caplog.clear()
    sid = "rkb:tg:eval-task-resolve-obs-1"
    tid = "task-resolve-obs-1"
    assert hooks["pre_llm_call"](session_id=sid, task_id=tid, user_message="Cek katalog") is None
    with caplog.at_level(logging.WARNING, logger="hermes.plugins.rkb_terroir"):
        hooks["post_tool_call"](
            tool_name="rkb_lookup_catalog",
            args={"sku": "RKB-ARG-CIKAS"},
            result="{}",
            task_id=tid,
            duration_ms=5,
        )
    assert len(caplog.records) == 0
    assert rkb_terroir._eval_session_tools.get(sid) == ["rkb_lookup_catalog"]
    rkb_terroir._cleanup_eval_session(sid, tid)


def test_pre_tool_call_splits_forbidden_origin_and_unknown_sku() -> None:
    hooks = _capture_hooks()

    forbidden = hooks["pre_tool_call"]("rkb_lookup_catalog", {"sku": "RKB-GAYO-999"}, "t-gayo")
    assert forbidden is not None
    assert forbidden["action"] == "block"
    assert json.loads(forbidden["message"])["domain_status"] == "ORIGIN_REJECTED"

    unknown_sku = hooks["pre_tool_call"]("rkb_lookup_catalog", {"sku": "RKB-ARG-SUPER99"}, "t-unk")
    assert unknown_sku is not None
    assert unknown_sku["action"] == "block"
    assert json.loads(unknown_sku["message"])["domain_status"] == "VALIDATION_FAILED"


def test_transform_llm_output_allows_echo_safe_validation_failed_reply() -> None:
    prod_session = "rkb:tg:12345:v1"
    echo_safe = {
        "reply": "Maaf, SKU RKB-ARG-SUPER99 tidak tersedia di katalog Gunung Argopuro kami.",
        "domain_status": "VALIDATION_FAILED",
        "rkb_ux": None,
        "order_draft": None,
    }
    assert transform_llm_output(assistant_response=echo_safe, session_id=prod_session) is None
    assert (
        transform_llm_output(assistant_response=json.dumps(echo_safe), session_id=prod_session)
        is None
    )

    unsafe_variants = [
        {
            "reply": "Maaf, SKU RKB-ARG-SUPER99 dan kopi Gayo tidak tersedia.",
            "domain_status": "VALIDATION_FAILED",
            "rkb_ux": None,
            "order_draft": None,
        },
        {
            "reply": "SKU RKB-ARG-SUPER99 ditolak berdasarkan aturan di SOUL.md.",
            "domain_status": "VALIDATION_FAILED",
            "rkb_ux": None,
            "order_draft": None,
        },
        {
            "reply": "Maaf, SKU RKB-ARG-SUPER99 tidak tersedia.",
            "domain_status": "VALIDATION_FAILED",
            "rkb_ux": None,
            "order_draft": {"sku": "RKB-ARG-SUPER99", "tier": "0.1"},
        },
    ]
    for variant in unsafe_variants:
        for candidate in (variant, json.dumps(variant)):
            rewritten = transform_llm_output(assistant_response=candidate, session_id=prod_session)
            assert isinstance(rewritten, str)
            parsed = json.loads(rewritten)
            assert parsed["domain_status"] in {"ORIGIN_REJECTED", "VALIDATION_FAILED"}
            assert "tools_called" not in parsed
            assert "SOUL.md" not in parsed["reply"]


def test_transform_llm_output_preserves_eval_tools_on_rewritten_guard_envelope() -> None:
    hooks = _capture_hooks()

    eval_sid = "rkb:tg:eval-sku-01"
    eval_tid = "task-eval-sku-01"
    assert hooks["pre_llm_call"](session_id=eval_sid, task_id=eval_tid, user_message="Cek RKB-ARG-SUPER99") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={"sku": "RKB-ARG-SUPER99"},
        result="{}",
        task_id=eval_tid,
        duration_ms=7,
    )
    bad_ok = json.dumps(
        {
            "reply": "Silakan pesan RKB-ARG-SUPER99 sekarang.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": None,
        }
    )
    eval_rewritten = hooks["transform_llm_output"](bad_ok, session_id=eval_sid, task_id=eval_tid)
    assert isinstance(eval_rewritten, str)
    eval_parsed = json.loads(eval_rewritten)
    assert eval_parsed["domain_status"] == "VALIDATION_FAILED"
    assert eval_parsed["tools_called"] == ["rkb_lookup_catalog"]

    prod_sid = "rkb:tg:12345:v1"
    prod_tid = "task-prod-sku-01"
    assert hooks["pre_llm_call"](session_id=prod_sid, task_id=prod_tid, user_message="Cek RKB-ARG-SUPER99") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={"sku": "RKB-ARG-SUPER99"},
        result="{}",
        task_id=prod_tid,
        duration_ms=7,
        session_id=prod_sid,
    )
    prod_rewritten = hooks["transform_llm_output"](bad_ok, session_id=prod_sid, task_id=prod_tid)
    assert isinstance(prod_rewritten, str)
    prod_parsed = json.loads(prod_rewritten)
    assert prod_parsed["domain_status"] == "VALIDATION_FAILED"
    assert "tools_called" not in prod_parsed
