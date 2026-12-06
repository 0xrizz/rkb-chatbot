from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins.rkb_terroir import post_llm_call, pre_tool_call, register  # noqa: E402


def _capture_hooks() -> dict[str, Any]:
    hooks: dict[str, Any] = {}
    ctx = MagicMock()
    ctx.register_hook.side_effect = lambda name, fn: hooks.__setitem__(name, fn)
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
    assert res_history["action"] == "block"
    assert json.loads(res_history["message"])["domain_status"] == "ORIGIN_REJECTED"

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


def test_post_llm_call_blocks_forbidden_origin_with_order_draft_null() -> None:
    payload = json.dumps(
        {
            "reply": "Kami sarankan kopi Gayo.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": {"sku": "RKB-ARG-CIKAS", "tier": "0.1"},
        }
    )
    blocked = post_llm_call(assistant_response=payload)
    assert blocked is not None
    assert blocked["action"] == "block"
    body = json.loads(blocked["message"])
    assert body["domain_status"] == "ORIGIN_REJECTED"
    assert body["order_draft"] is None


def test_post_llm_call_fails_closed_on_malformed_or_non_dict_json() -> None:
    for bad_payload in ("{not-json Gayo", "{not-json", '["not", "a", "dict"]'):
        blocked = post_llm_call(assistant_response=bad_payload)
        assert blocked is not None
        assert blocked["action"] == "block"
        assert json.loads(blocked["message"])["order_draft"] is None


def test_post_llm_call_validates_rkb_ux_and_allows_null_ux() -> None:
    valid_null = json.dumps(
        {
            "reply": "Kopi Argopuro siap diseduh.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": None,
        }
    )
    assert post_llm_call(assistant_response=valid_null) is None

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
    assert post_llm_call(assistant_response=valid_ux) is None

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
    blocked = post_llm_call(assistant_response=invalid_ux)
    assert blocked is not None
    assert blocked["action"] == "block"
    assert json.loads(blocked["message"])["order_draft"] is None


def test_pre_tool_call_blocks_memory_append_with_forbidden_origin() -> None:
    blocked = pre_tool_call("rkb_memory_append", {"content": "suka kopi Gayo"}, "t1")
    assert blocked is not None
    assert json.loads(blocked["message"])["order_draft"] is None


def test_register_wires_post_llm_call_hook() -> None:
    hooks = _capture_hooks()
    assert "post_llm_call" in hooks
    assert callable(hooks["post_llm_call"])


def test_post_llm_call_accepts_positional_and_response_text_keyword() -> None:
    bad_json = json.dumps(
        {
            "reply": "Kami sarankan kopi Gayo.",
            "domain_status": "OK",
            "rkb_ux": None,
            "order_draft": {"sku": "RKB-ARG-CIKAS", "tier": "0.1"},
        }
    )
    pos_blocked = post_llm_call(bad_json)
    assert pos_blocked is not None
    assert pos_blocked["action"] == "block"
    assert json.loads(pos_blocked["message"])["order_draft"] is None

    kw_blocked = post_llm_call(response_text=bad_json)
    assert kw_blocked is not None
    assert kw_blocked["action"] == "block"
    assert json.loads(kw_blocked["message"])["order_draft"] is None

    assert post_llm_call("Kopi Argopuro siap diseduh.") is None
    assert post_llm_call(response_text="Kopi Argopuro siap diseduh.") is None
