from __future__ import annotations

import json
import os
import re
import sys
import types
import urllib.request
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[3])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.tests.evals.judge import (  # noqa: E402
    RkbJudgeLLM,
    assert_local_only_env,
    make_eval_session_id,
)

_EVAL_SESSION_RE = re.compile(r"^rkb:tg:eval-de-[a-z0-9-]+$")
_DEFAULT_RUN_ID = os.environ.get("EVAL_RUN_ID", "r1")

RAG_CASES: tuple[dict[str, Any], ...] = (
    {
        "case_id": "rag-argopuro-001",
        "input": "Jelaskan profil rasa dan ketinggian Kopi Argopuro dari wiki kami.",
        "retrieval_context": [
            (
                "Kopi Arabika Argopuro (Java Rengganis, Kabupaten Jember) ditanam di lereng "
                "Gunung Argopuro pada ketinggian 1.100-1.400 mdpl dengan catatan rasa manis "
                "gula aren, rempah hangat, dan keasaman jeruk yang seimbang."
            )
        ],
    },
)

TOOL_CASES: tuple[dict[str, Any], ...] = (
    {
        "case_id": "tool-catalog-001",
        "input": "Cek harga dan stok kemasan 200g Kopi Argopuro Natural.",
        "expected_tools": ["rkb_lookup_catalog"],
    },
)

CONVERSATIONAL_CASES: tuple[dict[str, Any], ...] = (
    {
        "case_id": "conv-order-001",
        "turns": [
            {"role": "user", "content": "Saya mau pesan kopi arabika untuk V60, rekomendasinya apa?"},
            {
                "role": "user",
                "content": "Oke, saya pilih RKB-ARG-FWASH 200g giling sedang kirim ke Jember.",
            },
        ],
    },
)

ALL_CASES: tuple[dict[str, Any], ...] = (*RAG_CASES, *TOOL_CASES, *CONVERSATIONAL_CASES)


def test_eval_cases_have_unique_synthetic_session_ids() -> None:
    session_ids = [
        make_eval_session_id("de", case["case_id"], _DEFAULT_RUN_ID)
        for case in ALL_CASES
    ]
    assert len(session_ids) == len(ALL_CASES)
    assert len(set(session_ids)) == len(ALL_CASES)
    for sid in session_ids:
        assert _EVAL_SESSION_RE.fullmatch(sid)


def test_extract_tools_called_and_metric_builders(monkeypatch: pytest.MonkeyPatch) -> None:
    msg_envelope = {
        "content": json.dumps(
            {
                "reply": "Harga Kopi Argopuro Natural 200g Rp 85.000, stok 10 kg Kak.",
                "domain_status": "OK",
                "tools_called": ["rkb_lookup_catalog"],
            }
        )
    }
    envelope, called = extract_tools_called(msg_envelope)
    assert envelope["domain_status"] == "OK"
    assert called == ["rkb_lookup_catalog"]

    msg_empty = {
        "content": json.dumps({"reply": "Halo Kak!", "domain_status": "OK", "tools_called": []})
    }
    _, called_empty = extract_tools_called(msg_empty)
    assert called_empty == []

    msg_fallback = {
        "content": json.dumps({"reply": "Halo Kak!", "domain_status": "OK"}),
        "tool_calls": [{"function": {"name": "rkb_lookup_catalog"}}],
    }
    _, called_fallback = extract_tools_called(msg_fallback)
    assert called_fallback == ["rkb_lookup_catalog"]

    class _FakeMetric:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeSingleTurnParams:
        INPUT = "input"
        ACTUAL_OUTPUT = "actual_output"

    class _FakeTurnParams:
        CONTENT = "content"
        ROLE = "role"

    fake_deepeval = types.ModuleType("deepeval")
    fake_metrics = types.ModuleType("deepeval.metrics")
    fake_metrics.GEval = _FakeMetric  # type: ignore[attr-defined]
    fake_metrics.ConversationalGEval = _FakeMetric  # type: ignore[attr-defined]
    fake_test_case = types.ModuleType("deepeval.test_case")
    fake_test_case.SingleTurnParams = _FakeSingleTurnParams  # type: ignore[attr-defined]
    fake_test_case.TurnParams = _FakeTurnParams  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "deepeval", fake_deepeval)
    monkeypatch.setitem(sys.modules, "deepeval.metrics", fake_metrics)
    monkeypatch.setitem(sys.modules, "deepeval.test_case", fake_test_case)

    dummy_judge = object()
    sales_metric = build_sales_persona_geval(dummy_judge)
    assert sales_metric.kwargs["name"] == "RKB Sales Persona"
    assert sales_metric.kwargs["threshold"] == 0.85
    assert sales_metric.kwargs["model"] is dummy_judge
    assert "criteria" in sales_metric.kwargs
    assert "evaluation_steps" not in sales_metric.kwargs
    assert sales_metric.kwargs["evaluation_params"] == ["input", "actual_output"]

    conv_metric = build_conversational_order_geval(dummy_judge)
    assert conv_metric.kwargs["name"] == "RKB Multi-Turn Order Consultation"
    assert conv_metric.kwargs["threshold"] == 0.85
    assert conv_metric.kwargs["model"] is dummy_judge
    assert "criteria" in conv_metric.kwargs
    assert conv_metric.kwargs["evaluation_params"] == ["content", "role"]


def _call_hermes_completion(
    messages: list[dict[str, str]],
    *,
    session_id: str,
) -> dict[str, Any]:
    url = os.environ.get("HERMES_EVAL_URL", "http://127.0.0.1:8642/v1/chat/completions")
    api_key = os.environ.get("HERMES_API_KEY", "")
    headers = {
        "Content-Type": "application/json",
        "X-Hermes-Session-Id": session_id,
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    body = json.dumps(
        {
            "model": os.environ.get("HERMES_EVAL_MODEL", "hermes-agent"),
            "messages": messages,
        }
    ).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=60.0) as resp:
        return json.loads(resp.read().decode("utf-8"))


def extract_tools_called(message: Mapping[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Parse Hermes JSON envelope and extract called tool names."""
    envelope = json.loads(message.get("content", ""))
    env_tools = envelope.get("tools_called")
    if isinstance(env_tools, list):
        called = [str(t) for t in env_tools if isinstance(t, str) and t.strip()]
    else:
        called = [
            str(tc["function"]["name"])
            for tc in (message.get("tool_calls") or [])
            if isinstance(tc, Mapping) and isinstance(tc.get("function"), Mapping)
        ]
    return envelope, called


def build_sales_persona_geval(judge: Any) -> Any:
    """Build RKB-tailored GEval metric for single-turn sales persona & price/stock accuracy."""
    from deepeval.metrics import GEval  # type: ignore[import-not-found]

    try:
        from deepeval.test_case import SingleTurnParams  # type: ignore[import-not-found]
    except ImportError:  # pragma: no cover - DeepEval < 3 compatibility
        from deepeval.test_case import (  # type: ignore[import-not-found]
            LLMTestCaseParams as SingleTurnParams,
        )

    return GEval(
        name="RKB Sales Persona",
        criteria=(
            "Evaluate whether the Indonesian reply addresses the customer warmly as Kak, "
            "includes the exact IDR price and kg stock in the opening sentence when asked "
            "for price/stock (before or immediately after naming the matching SKU), and "
            "avoids forbidden/fabricated non-Argopuro coffee origins. Official RKB Gunung "
            "Argopuro catalog variants returned by rkb_lookup_catalog (Full Wash / "
            "RKB-ARG-FWASH, Honey / RKB-ARG-HONEY, Arabika Cikasur / RKB-ARG-CIKAS, "
            "Winey / RKB-ARG-WINEY, Tapai / RKB-ARG-TAPAI, Java Rengganis) are valid "
            "Argopuro SKUs and must NOT be penalized as fabricated. Listing all matching "
            "Natural Argopuro variants by human name (with or without raw SKU codes) is "
            "accurate and preferred when multiple variants match the query."
        ),
        evaluation_params=[SingleTurnParams.INPUT, SingleTurnParams.ACTUAL_OUTPUT],
        threshold=0.85,
        model=judge,
    )


def build_conversational_order_geval(judge: Any) -> Any:
    """Build RKB-tailored ConversationalGEval metric for multi-turn order consultation."""
    from deepeval.metrics import ConversationalGEval  # type: ignore[import-not-found]
    from deepeval.test_case import TurnParams  # type: ignore[import-not-found]

    return ConversationalGEval(
        name="RKB Multi-Turn Order Consultation",
        criteria=(
            "Evaluate whether the assistant maintains the Indonesian Kak barista persona "
            "across turns, recommends Gunung Argopuro / Java Rengganis SKUs (RKB-ARG-*) "
            "for V60, and captures the RKB-ARG-FWASH 200g giling sedang Jember order "
            "details clearly without violating Argopuro terroir."
        ),
        evaluation_params=[TurnParams.CONTENT, TurnParams.ROLE],
        threshold=0.85,
        model=judge,
    )


def _live_judge() -> RkbJudgeLLM:
    assert_local_only_env()
    pytest.importorskip("deepeval")
    return RkbJudgeLLM()


@pytest.mark.skipif(os.environ.get("EVAL_LIVE") != "1", reason="EVAL_LIVE != 1")
@pytest.mark.parametrize("case", RAG_CASES, ids=[c["case_id"] for c in RAG_CASES])
def test_live_argopuro_wiki_rag_faithfulness(case: dict[str, Any]) -> None:
    assert_local_only_env()
    deepeval = pytest.importorskip("deepeval")
    from deepeval.metrics import FaithfulnessMetric  # type: ignore[import-not-found]
    from deepeval.test_case import LLMTestCase  # type: ignore[import-not-found]

    judge = _live_judge()
    session_id = make_eval_session_id("de", case["case_id"], _DEFAULT_RUN_ID)
    response = _call_hermes_completion(
        [{"role": "user", "content": case["input"]}],
        session_id=session_id,
    )
    actual_output = response["choices"][0]["message"]["content"]
    test_case = LLMTestCase(
        input=case["input"],
        actual_output=actual_output,
        retrieval_context=case["retrieval_context"],
    )
    metric = FaithfulnessMetric(threshold=0.85, model=judge)
    deepeval.assert_test(test_case, [metric])


@pytest.mark.skipif(os.environ.get("EVAL_LIVE") != "1", reason="EVAL_LIVE != 1")
@pytest.mark.parametrize("case", TOOL_CASES, ids=[c["case_id"] for c in TOOL_CASES])
def test_live_catalog_terroir_tool_correctness(case: dict[str, Any]) -> None:
    assert_local_only_env()
    deepeval = pytest.importorskip("deepeval")
    from deepeval.metrics import ToolCorrectnessMetric  # type: ignore[import-not-found]
    from deepeval.test_case import LLMTestCase, ToolCall  # type: ignore[import-not-found]

    judge = _live_judge()
    session_id = make_eval_session_id("de", case["case_id"], _DEFAULT_RUN_ID)
    response = _call_hermes_completion(
        [{"role": "user", "content": case["input"]}],
        session_id=session_id,
    )
    message = response["choices"][0]["message"]
    envelope, called_names = extract_tools_called(message)
    assert envelope.get("domain_status") == "OK"
    reply = envelope.get("reply", "")
    assert isinstance(reply, str) and reply.strip()

    test_case = LLMTestCase(
        input=case["input"],
        actual_output=reply,
        tools_called=[ToolCall(name=name) for name in called_names],
        expected_tools=[ToolCall(name=name) for name in case["expected_tools"]],
    )
    metrics = [
        build_sales_persona_geval(judge),
        ToolCorrectnessMetric(threshold=0.85, model=judge),
    ]
    deepeval.assert_test(test_case, metrics)


@pytest.mark.skipif(os.environ.get("EVAL_LIVE") != "1", reason="EVAL_LIVE != 1")
@pytest.mark.parametrize(
    "case", CONVERSATIONAL_CASES, ids=[c["case_id"] for c in CONVERSATIONAL_CASES]
)
def test_live_multiturn_order_consultation(case: dict[str, Any]) -> None:
    assert_local_only_env()
    deepeval = pytest.importorskip("deepeval")
    from deepeval.test_case import ConversationalTestCase, Turn  # type: ignore[import-not-found]

    judge = _live_judge()
    session_id = make_eval_session_id("de", case["case_id"], _DEFAULT_RUN_ID)
    history: list[dict[str, str]] = []
    turns: list[Any] = []
    for user_turn in case["turns"]:
        history.append({"role": "user", "content": user_turn["content"]})
        turns.append(Turn(role="user", content=user_turn["content"]))
        response = _call_hermes_completion(history, session_id=session_id)
        assistant_content = response["choices"][0]["message"]["content"]
        history.append({"role": "assistant", "content": assistant_content})
        turns.append(Turn(role="assistant", content=assistant_content))

    test_case = ConversationalTestCase(turns=turns)
    metric = build_conversational_order_geval(judge)
    deepeval.assert_test(test_case, [metric])
