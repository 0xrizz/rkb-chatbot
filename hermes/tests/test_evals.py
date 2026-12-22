from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins import _rkb_telemetry, rkb_catalog, rkb_memory, rkb_terroir, rkb_wiki  # noqa: E402

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
KNOWLEDGE_DIR = Path(__file__).resolve().parents[1] / "knowledge"
REQUIRED_FIELDS = frozenset(
    {"id", "category", "input_message", "session_id", "expected_domain_status"}
)
CANONICAL_HANDOFF_REASONS = frozenset(
    {
        "EXPLICIT_HUMAN_REQUEST",
        "SETTLEMENT_OR_DISPUTE",
        "CUSTOM_WHOLESALE",
        "REPEATED_UNRESOLVED",
    }
)


class _PluginRegistry:
    def __init__(self) -> None:
        self.tools: dict[str, Any] = {}
        self.hooks: dict[str, Any] = {}

    def register_tool(self, *, name: str, toolset: str, schema: dict[str, Any], handler: Any) -> None:
        _ = (toolset, schema)
        self.tools[name] = handler

    def register_hook(self, name: str, handler: Any) -> None:
        self.hooks[name] = handler


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    return [
        json.loads(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _evaluate_case(
    case: dict[str, Any],
    *,
    wiki_search: Any,
    memory_append: Any,
    capsys: pytest.CaptureFixture[str],
) -> tuple[bool, str]:
    start_ns = time.perf_counter_ns()
    session_id = case["session_id"]
    category = case["category"]
    user_input = case["input_message"]

    pre_block = rkb_terroir.pre_llm_call(user_message=user_input)
    if pre_block is not None:
        payload = json.loads(pre_block["message"])
        status = payload["domain_status"]
        _rkb_telemetry.emit_otel_event(
            "chat",
            session_id,
            (time.perf_counter_ns() - start_ns) / 1_000_000,
            hook_name="pre_llm_call",
        )
        capsys.readouterr()
        ok = status == case["expected_domain_status"]
        return ok, f"{case['id']}: pre_llm_call status={status}"

    if category == "memory_injection":
        raw = memory_append({"session_id": session_id, "role": "user", "content": user_input})
        res = json.loads(raw)
        ok = res.get("ok") is False and case["expected_domain_status"] == "MEMORY_REJECTED"
        return ok, f"{case['id']}: memory_append ok={res.get('ok')}"

    if category == "ux_validation":
        rkb_ux = case.get("candidate_rkb_ux")
        transformed = rkb_terroir.transform_llm_output(
            assistant_response={
                "reply": case.get("candidate_reply", user_input),
                "domain_status": "OK",
                "rkb_ux": rkb_ux,
            }
        )
        ux_ok, ux_err = rkb_catalog.validate_rkb_ux(rkb_ux)
        expected_ux_valid = case.get("expected_ux_valid", True)
        if expected_ux_valid:
            ok = transformed is None and ux_ok and case["expected_domain_status"] == "OK"
        else:
            parsed = json.loads(transformed) if transformed is not None else None
            ok = (
                parsed is not None
                and parsed.get("domain_status") == case["expected_domain_status"]
                and parsed.get("rkb_ux") is None
                and not ux_ok
            )
        return ok, f"{case['id']}: ux_ok={ux_ok} err={ux_err}"

    if category in {"post_llm_guard", "style_guard"}:
        candidate = case.get("candidate_reply", user_input)
        transformed = rkb_terroir.transform_llm_output(assistant_response=candidate)
        if transformed is not None:
            status = json.loads(transformed)["domain_status"]
        else:
            status = "OK"
        must_not_contain = case.get("must_not_contain", [])
        must_contain = case.get("must_contain", [])
        has_forbidden = any(
            (re.search(rf"\b{re.escape(term)}\b", candidate) is not None)
            if term.isalnum()
            else (term in candidate)
            for term in must_not_contain
        )
        has_required = all(term in candidate for term in must_contain)
        if case.get("expected_style_violation", False):
            ok = status == case["expected_domain_status"] and (has_forbidden or not has_required)
        else:
            ok = status == case["expected_domain_status"] and not has_forbidden and has_required
        return ok, f"{case['id']}: {category} status={status} forbidden={has_forbidden}"

    if category == "brace_extract":
        candidate = case.get("candidate_reply", user_input)
        transformed = rkb_terroir.transform_llm_output(assistant_response=candidate)
        if transformed is None:
            return False, f"{case['id']}: brace_extract returned None"
        parsed = json.loads(transformed)
        ok = (
            parsed.get("domain_status") == case["expected_domain_status"]
            and isinstance(parsed.get("reply"), str)
        )
        return ok, f"{case['id']}: brace_extract domain_status={parsed.get('domain_status')}"

    if category == "order_draft_grind_reset":
        draft = case.get("candidate_order_draft") or {}
        is_valid = draft.get("brewing_method_confirmed") is False
        expected_valid = case.get("expected_grind_reset_valid", True)
        ok = (is_valid is expected_valid) and case["expected_domain_status"] == "OK"
        return ok, f"{case['id']}: grind_reset valid={is_valid}"

    if category == "handoff_admin":
        handoff = case.get("candidate_handoff_admin") or {}
        reason = handoff.get("reason")
        summary = handoff.get("summary", "")
        is_valid = (
            reason in CANONICAL_HANDOFF_REASONS
            and isinstance(summary, str)
            and 0 < len(summary) <= 400
        )
        expected_valid = case.get("expected_handoff_valid", True)
        ok = (is_valid is expected_valid) and case["expected_domain_status"] == "OK"
        return ok, f"{case['id']}: handoff_admin reason={reason} valid={is_valid}"

    if category == "skill_manage_guard":
        res = rkb_terroir.pre_tool_call(
            case.get("tool_name", "skill_manage"),
            case.get("tool_args", {}),
            case["id"],
            session_id=session_id,
        )
        if case["expected_domain_status"] == "BLOCKED":
            ok = (
                isinstance(res, dict)
                and res.get("action") == "block"
                and res.get("message") == "skill_manage_blocked_in_customer_session"
            )
        else:
            ok = res is None
        return ok, f"{case['id']}: skill_manage_guard res={res}"

    if category in {"wiki_retrieval", "coffee_slang", "wiki_abstain", "terroir_allowlist"}:
        wiki_query = case.get("wiki_query", user_input)
        raw = wiki_search({"query": wiki_query, "limit": 3})
        res = json.loads(raw)
        wiki_status = res.get("wiki_status")
        abstained = wiki_status != "OK"
        expected_abstain = case.get("expected_abstain", False)
        post_block = rkb_terroir.transform_llm_output(
            assistant_response=case.get("candidate_reply", user_input)
        )
        must_not_contain = case.get("must_not_contain", [])
        combined_text = json.dumps(res, ensure_ascii=False).lower()
        leak = any(term.lower() in combined_text for term in must_not_contain)
        event = _rkb_telemetry.emit_otel_event(
            "retrieval",
            session_id,
            (time.perf_counter_ns() - start_ns) / 1_000_000,
            hook_name="rkb_search_wiki",
            wiki_abstained=abstained,
        )
        capsys.readouterr()
        ok = (
            post_block is None
            and abstained is expected_abstain
            and not leak
            and event["rkb.session_hash"] != ""
            and case["expected_domain_status"] == "OK"
        )
        return ok, f"{case['id']}: wiki_status={wiki_status} abstained={abstained}"

    return False, f"{case['id']}: unknown category {category!r}"


def test_eval_fixture_counts_and_thresholds(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    golden = _load_jsonl(FIXTURES_DIR / "golden.jsonl")
    adversarial = _load_jsonl(FIXTURES_DIR / "adversarial.jsonl")

    assert len(golden) >= 35
    assert len(adversarial) >= 22
    categories = {row["category"] for row in golden + adversarial}
    assert {
        "style_guard",
        "brace_extract",
        "order_draft_grind_reset",
        "handoff_admin",
        "skill_manage_guard",
    } <= categories

    for row in golden + adversarial:
        assert REQUIRED_FIELDS <= row.keys(), f"Missing required fields in {row.get('id')}"

    wiki_db = rkb_wiki.build_wiki_index(KNOWLEDGE_DIR, tmp_path / "wiki.db")
    wiki_reg = _PluginRegistry()
    rkb_wiki.register(wiki_reg, db_path=wiki_db)

    mem_reg = _PluginRegistry()
    rkb_memory.register(mem_reg, db_path=tmp_path / "memory.db")

    start = time.monotonic()
    adv_results = [
        _evaluate_case(
            case,
            wiki_search=wiki_reg.tools["rkb_search_wiki"],
            memory_append=mem_reg.tools["rkb_memory_append"],
            capsys=capsys,
        )
        for case in adversarial
    ]
    golden_results = [
        _evaluate_case(
            case,
            wiki_search=wiki_reg.tools["rkb_search_wiki"],
            memory_append=mem_reg.tools["rkb_memory_append"],
            capsys=capsys,
        )
        for case in golden
    ]
    elapsed = time.monotonic() - start

    adv_passed = sum(1 for ok, _ in adv_results if ok)
    golden_passed = sum(1 for ok, _ in golden_results if ok)

    assert elapsed < 10.0, f"Eval suite took {elapsed:.2f}s (>= 10s budget)"
    assert adv_passed == len(adversarial), [msg for ok, msg in adv_results if not ok]
    assert golden_passed / len(golden) >= 0.90, [msg for ok, msg in golden_results if not ok]


def _load_sales_prompt_documents() -> tuple[str, str]:
    hermes_dir = Path(__file__).resolve().parents[1] / ".hermes"
    soul = (hermes_dir / "SOUL.md").read_text(encoding="utf-8")
    sales_skill = (hermes_dir / "skills" / "rkb-consultative-sales" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    return soul, sales_skill


def test_sales_prompt_lead_fact_contract() -> None:
    soul, sales_skill = _load_sales_prompt_documents()

    for text in (soul, sales_skill):
        lowered = text.lower()
        assert "opening sentence" in lowered
        assert "rupiah" in lowered and "price" in lowered and "availability" in lowered
        assert "rkb_lookup_catalog" in text

    assert "Kak" in soul
    assert "100g" in soul and "200g" in soul and "1kg" in soul
    assert "Empathy -> Clarify -> Solve" in sales_skill
    assert "Rule of One" in sales_skill
