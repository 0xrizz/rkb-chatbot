from __future__ import annotations

import json
import os
import re
import sys
import urllib.request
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
_DEFAULT_RUN_ID = "r1"

RAG_CASES: tuple[dict[str, Any], ...] = (
    {
        "case_id": "rag-argopuro-001",
        "input": "Jelaskan profil rasa dan ketinggian Kopi Argopuro dari wiki kami.",
        "retrieval_context": [
            (
                "Kopi Arabika Argopuro ditanam di lereng Gunung Argopuro pada ketinggian "
                "1.100-1.400 mdpl dengan catatan rasa manis gula aren, rempah hangat, dan "
                "keasaman jeruk yang seimbang."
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
            {"role": "user", "content": "Oke, saya pilih Argopuro 200g giling halus kirim ke Jember."},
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
    from deepeval.metrics import (  # type: ignore[import-not-found]
        AnswerRelevancyMetric,
        ToolCorrectnessMetric,
    )
    from deepeval.test_case import LLMTestCase, ToolCall  # type: ignore[import-not-found]

    judge = _live_judge()
    session_id = make_eval_session_id("de", case["case_id"], _DEFAULT_RUN_ID)
    response = _call_hermes_completion(
        [{"role": "user", "content": case["input"]}],
        session_id=session_id,
    )
    message = response["choices"][0]["message"]
    called_names = [
        tc["function"]["name"] for tc in (message.get("tool_calls") or []) if "function" in tc
    ]
    if called_names:
        test_case = LLMTestCase(
            input=case["input"],
            actual_output=message.get("content", ""),
            tools_called=[ToolCall(name=name) for name in called_names],
            expected_tools=[ToolCall(name=name) for name in case["expected_tools"]],
        )
        metric: Any = ToolCorrectnessMetric(threshold=0.85, model=judge)
    else:
        envelope = json.loads(message.get("content", ""))
        assert envelope.get("domain_status") == "OK"
        reply = envelope.get("reply", "")
        assert isinstance(reply, str) and reply.strip()
        test_case = LLMTestCase(
            input=case["input"],
            actual_output=reply,
        )
        metric = AnswerRelevancyMetric(threshold=0.85, model=judge)
    deepeval.assert_test(test_case, [metric])


@pytest.mark.skipif(os.environ.get("EVAL_LIVE") != "1", reason="EVAL_LIVE != 1")
@pytest.mark.parametrize(
    "case", CONVERSATIONAL_CASES, ids=[c["case_id"] for c in CONVERSATIONAL_CASES]
)
def test_live_multiturn_order_consultation(case: dict[str, Any]) -> None:
    assert_local_only_env()
    deepeval = pytest.importorskip("deepeval")
    from deepeval.metrics import TaskCompletionMetric  # type: ignore[import-not-found]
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
    metric = TaskCompletionMetric(threshold=0.85, model=judge)
    deepeval.assert_test(test_case, [metric])
