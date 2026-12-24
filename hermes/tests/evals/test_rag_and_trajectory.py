from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import sys
import time
import types
import urllib.error
import urllib.request
from collections.abc import Mapping
from email.message import Message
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

STAGE1_FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
STAGE1_LIVE_PATH = STAGE1_FIXTURES_DIR / "stage1_live.jsonl"
STAGE1_OPEN_CODED_PATH = STAGE1_FIXTURES_DIR / "stage1_open_coded.jsonl"

STAGE1_ID_RE = re.compile(r"^[a-z0-9-]+$")
STAGE1_EVAL_SESSION_RE = re.compile(r"^rkb:tg:eval-[a-z0-9-]{1,64}$")
STAGE1_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")

STAGE1_ALLOWED_SOURCE_SLUGS = frozenset(
    {"terroir-defense", "catalog-discovery", "brewing-consultation", "eval-hermes"}
)
STAGE1_ALLOWED_SUITE_TYPES = frozenset({"regression", "capability"})
STAGE1_ALLOWED_FEATURES = frozenset(
    {
        "catalog_lookup",
        "recommendation",
        "order_draft",
        "brewing_consultation",
        "terroir_defense",
    }
)
STAGE1_ALLOWED_SCENARIOS = frozenset(
    {
        "happy_path",
        "ambiguous",
        "no_match",
        "invalid_sku",
        "incomplete_info",
        "forbidden_origin",
        "settlement_boundary",
        "system_error",
    }
)
STAGE1_ALLOWED_PERSONAS = frozenset(
    {"new_user", "coffee_expert", "colloquial_indonesian", "busy_buyer"}
)
STAGE1_ALLOWED_SEVERITIES = frozenset({"critical", "high", "medium", "low"})
STAGE1_ALLOWED_ROOT_CAUSE_LAYERS = frozenset(
    {"system_prompt", "skill_tool", "knowledge_rag", "guardrail_hook", "output_contract"}
)
STAGE1_ALLOWED_DOMAIN_STATUSES = frozenset({"OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"})
STAGE1_CORE_KEYS = frozenset(
    {
        "id",
        "sessionId",
        "sourceSlug",
        "suiteType",
        "feature",
        "scenario",
        "persona",
        "input",
        "expectedDomainStatus",
        "expectedHandoffAdmin",
        "expectedTools",
    }
)
STAGE1_PROVENANCE_KEYS = frozenset({"group_id", "dataset_version", "dataset_hash"})
STAGE1_LIVE_ALLOWED_KEYS = STAGE1_CORE_KEYS | STAGE1_PROVENANCE_KEYS

STAGE1_OPEN_CODED_CORE_KEYS = frozenset(
    {
        "id",
        "sessionId",
        "sourceSlug",
        "axialFailureMode",
        "openCodeNote",
        "rubricCriterion",
        "rootCauseLayer",
        "input",
        "observedIssue",
        "severity",
    }
)
STAGE1_OPEN_CODED_ALLOWED_KEYS = STAGE1_OPEN_CODED_CORE_KEYS | STAGE1_PROVENANCE_KEYS

_DISALLOWED_EVAL_MODES = frozenset({"system_one", "hybrid"})

_READ_ONLY_REFUSAL_SCENARIOS = frozenset({"no_match", "forbidden_origin"})
_BENIGN_READ_ONLY_TOOLS = frozenset({"rkb_lookup_catalog", "rkb_search_wiki", "skill_view"})
_STAGE1_EVAL_CHUNK_SIZE = 8
_ERROR_KINDS = frozenset({"request_error", "eval_error", "fallback_error_reply"})
_FALLBACK_ERROR_SUBSTRING = "maaf, ada kendala teknis"

logger = logging.getLogger(__name__)


def _check_stage1_envelope_contract(
    row: Mapping[str, Any],
    envelope: Mapping[str, Any],
) -> tuple[str | None, str | None]:
    """Validate domain_status equality and reject canned fallback error replies."""
    expected_status = row.get("expectedDomainStatus")
    got_status = envelope.get("domain_status")
    if got_status != expected_status:
        return (
            "domain_status_mismatch",
            f"expected domain_status={expected_status!r}, got {got_status!r}",
        )
    reply = str(envelope.get("reply", "") or "")
    if _FALLBACK_ERROR_SUBSTRING in reply.lower():
        return (
            "fallback_error_reply",
            f"fallback error reply returned: {reply[:120]!r}",
        )
    return None, None


def _format_http_error_excerpt(
    exc: urllib.error.HTTPError,
    *,
    max_len: int = 256,
) -> str:
    """Return a bounded, header-free excerpt from an HTTPError response body."""
    try:
        raw = exc.read()
    except Exception:
        return ""
    if not raw:
        return ""
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return ""
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, Mapping) and isinstance(parsed.get("error"), Mapping):
        err = parsed["error"]
        parts = [
            f"{key}={err[key]}"
            for key in ("type", "code", "message")
            if err.get(key) not in (None, "")
        ]
        if parts:
            return " ".join(parts)[:max_len]
    return text[:max_len]


def _classify_test_result_outcome(test_result: Any) -> tuple[str | None, str | None]:
    """Return (error_kind, error_message) for a DeepEval TestResult."""
    metrics_data = getattr(test_result, "metrics_data", None) or []
    metric_errors = [str(m.error) for m in metrics_data if getattr(m, "error", None)]
    result_error = getattr(test_result, "error", None)
    result_success = getattr(test_result, "success", None)
    if result_error or metric_errors or result_success is None:
        message = (
            str(result_error)
            if result_error
            else "; ".join(metric_errors)
            if metric_errors
            else "Evaluation returned success=None"
        )
        return "eval_error", message
    if not result_success:
        return "tool_mismatch", None
    return None, None


def _compute_outcome_summary(records: list[dict[str, Any]]) -> dict[str, Any]:
    """Separate infrastructure/judge errors from assertion failures and compute pass rate."""
    passed = 0
    assertion_failed = 0
    errors = 0
    for record in records:
        kind = record.get("error_kind")
        if kind in _ERROR_KINDS:
            errors += 1
        elif kind in {"tool_mismatch", "domain_status_mismatch"}:
            assertion_failed += 1
        elif kind is None:
            passed += 1
        else:
            errors += 1
    denominator = passed + assertion_failed
    pass_rate = (passed / denominator) if denominator else None
    return {
        "passed": passed,
        "assertion_failed": assertion_failed,
        "errors": errors,
        "denominator": denominator,
        "pass_rate": pass_rate,
    }


def _filter_tools_for_metric(
    scenario: str,
    expected_tools: list[str],
    tool_calls: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Strip benign read-only lookups only for non-enumerable refusal checks."""
    if scenario not in _READ_ONLY_REFUSAL_SCENARIOS or expected_tools:
        return list(tool_calls)
    return [tc for tc in tool_calls if tc["name"] not in _BENIGN_READ_ONLY_TOOLS]


def _evaluate_in_chunks(
    test_cases: list[Any],
    metric: Any,
    chunk_size: int = _STAGE1_EVAL_CHUNK_SIZE,
) -> list[Any]:
    """Evaluate test cases sequentially in fixed-size chunks and merge test_results."""
    if chunk_size <= 0:
        raise ValueError(f"chunk_size must be positive, got {chunk_size}")
    deepeval = pytest.importorskip("deepeval")
    from deepeval.evaluate import AsyncConfig, ErrorConfig  # type: ignore[import-not-found]

    merged: list[Any] = []
    async_config = AsyncConfig(run_async=True, max_concurrent=1, throttle_value=0)
    error_config = ErrorConfig(ignore_errors=True)
    for start in range(0, len(test_cases), chunk_size):
        chunk = test_cases[start : start + chunk_size]
        eval_result = deepeval.evaluate(
            test_cases=chunk,
            metrics=[metric],
            async_config=async_config,
            error_config=error_config,
        )
        merged.extend(list(getattr(eval_result, "test_results", None) or []))
    return merged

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
        "input": "Cek harga dan stok kemasan 200g Arabika Cikasur (RKB-ARG-CIKAS).",
        "expected_tools": ["rkb_lookup_catalog"],
        "retrieval_context": [
            (
                "Katalog resmi Rumah Kopi Banjarsengon (single-origin Gunung Argopuro, Jember) "
                "dari tool rkb_lookup_catalog memuat Arabika Cikasur (RKB-ARG-CIKAS, "
                "200g Rp90.000, stok 24,6 kg), Arabika Winey (RKB-ARG-WINEY), "
                "Arabika Tapai Moka (RKB-ARG-TAPAI), Arabika Full Wash (RKB-ARG-FWASH), dan "
                "Arabika Honey (RKB-ARG-HONEY)."
            )
        ],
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
        RETRIEVAL_CONTEXT = "retrieval_context"

    class _FakeMultiTurnParams:
        CONTENT = "content"
        ROLE = "role"

    fake_deepeval = types.ModuleType("deepeval")
    fake_metrics = types.ModuleType("deepeval.metrics")
    fake_metrics.GEval = _FakeMetric  # type: ignore[attr-defined]
    fake_metrics.ConversationalGEval = _FakeMetric  # type: ignore[attr-defined]
    fake_test_case = types.ModuleType("deepeval.test_case")
    fake_test_case.SingleTurnParams = _FakeSingleTurnParams  # type: ignore[attr-defined]
    fake_test_case.MultiTurnParams = _FakeMultiTurnParams  # type: ignore[attr-defined]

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
    assert sales_metric.kwargs["evaluation_params"] == [
        "input",
        "actual_output",
        "retrieval_context",
    ]

    conv_metric = build_conversational_order_geval(dummy_judge)
    assert conv_metric.kwargs["name"] == "RKB Multi-Turn Order Consultation"
    assert conv_metric.kwargs["threshold"] == 0.85
    assert conv_metric.kwargs["model"] is dummy_judge
    assert "criteria" in conv_metric.kwargs
    assert conv_metric.kwargs["evaluation_params"] == ["content", "role"]


def test_extract_tool_calls_parses_arguments_and_falls_back() -> None:
    msg_json_args = {
        "content": json.dumps(
            {
                "reply": "Ketemu Kak!",
                "domain_status": "OK",
                "tools_called": ["ignored_when_tool_calls_present"],
            }
        ),
        "tool_calls": [
            {
                "function": {
                    "name": "rkb_lookup_catalog",
                    "arguments": json.dumps({"query": "Kawah Ijen"}),
                }
            }
        ],
    }
    envelope, calls = extract_tool_calls(msg_json_args)
    assert envelope["domain_status"] == "OK"
    assert calls == [
        {"name": "rkb_lookup_catalog", "input_parameters": {"query": "Kawah Ijen"}}
    ]

    msg_mixed = {
        "content": json.dumps({"reply": "OK", "domain_status": "OK"}),
        "tool_calls": [
            {"function": {"name": "dict_tool", "arguments": {"sku": "RKB-ARG-FWASH", "qty": 1}}},
            {"function": {"name": "bad_json_tool", "arguments": "{not valid json"}},
            {"function": {"name": "empty_tool", "arguments": ""}},
            {"function": {"name": "list_json_tool", "arguments": '["a", "b"]'}},
            {"function": {"name": "missing_args_tool"}},
        ],
    }
    _, mixed_calls = extract_tool_calls(msg_mixed)
    assert mixed_calls == [
        {"name": "dict_tool", "input_parameters": {"sku": "RKB-ARG-FWASH", "qty": 1}},
        {"name": "bad_json_tool", "input_parameters": None},
        {"name": "empty_tool", "input_parameters": None},
        {"name": "list_json_tool", "input_parameters": None},
        {"name": "missing_args_tool", "input_parameters": None},
    ]

    msg_envelope_fallback = {
        "content": json.dumps(
            {"reply": "OK", "domain_status": "OK", "tools_called": ["rkb_search_wiki"]}
        )
    }
    _, fallback_calls = extract_tool_calls(msg_envelope_fallback)
    assert fallback_calls == [{"name": "rkb_search_wiki", "input_parameters": None}]
    _, backward_compat_names = extract_tools_called(msg_envelope_fallback)
    assert backward_compat_names == ["rkb_search_wiki"]

    msg_empty_tool_calls = {
        "content": json.dumps(
            {"reply": "OK", "domain_status": "OK", "tools_called": ["rkb_search_wiki"]}
        ),
        "tool_calls": [],
    }
    _, empty_tc_fallback = extract_tool_calls(msg_empty_tool_calls)
    assert empty_tc_fallback == [{"name": "rkb_search_wiki", "input_parameters": None}]


@pytest.mark.parametrize(
    ("hermes_api_key", "hermes_api_server_key", "api_server_key", "expected_auth"),
    [
        ("k-eval", "k-preprod", "k-alias", "Bearer k-eval"),
        ("   ", "k-preprod", "k-alias", "Bearer k-preprod"),
        ("", "", "k-alias", "Bearer k-alias"),
        ("", "  ", "", None),
    ],
)
def test_call_hermes_completion_api_key_fallback(
    monkeypatch: pytest.MonkeyPatch,
    hermes_api_key: str,
    hermes_api_server_key: str,
    api_server_key: str,
    expected_auth: str | None,
) -> None:
    monkeypatch.setenv("HERMES_API_KEY", hermes_api_key)
    monkeypatch.setenv("HERMES_API_SERVER_KEY", hermes_api_server_key)
    monkeypatch.setenv("API_SERVER_KEY", api_server_key)

    captured: dict[str, urllib.request.Request] = {}

    class _FakeResp(io.BytesIO):
        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *args: object) -> None:
            self.close()

    def _fake_urlopen(req: urllib.request.Request, timeout: float = 0.0) -> _FakeResp:
        captured["req"] = req
        return _FakeResp(b'{"choices": []}')

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    _call_hermes_completion(
        [{"role": "user", "content": "halo"}],
        session_id="rkb:tg:eval-de-fallback",
    )

    assert "req" in captured
    actual_auth = captured["req"].get_header("Authorization")
    assert actual_auth == expected_auth
    if expected_auth is None:
        assert "Authorization" not in captured["req"].headers


def _call_hermes_completion(
    messages: list[dict[str, str]],
    *,
    session_id: str,
) -> dict[str, Any]:
    url = os.environ.get("HERMES_EVAL_URL", "http://127.0.0.1:8642/v1/chat/completions")
    api_key = (
        os.environ.get("HERMES_API_KEY", "").strip()
        or os.environ.get("HERMES_API_SERVER_KEY", "").strip()
        or os.environ.get("API_SERVER_KEY", "").strip()
    )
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
    timeout_s = float(os.environ.get("HERMES_EVAL_TIMEOUT_S", "90.0"))
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _call_hermes_completion_with_retry(
    messages: list[dict[str, str]],
    *,
    session_id: str,
    max_retries: int = 1,
) -> dict[str, Any]:
    """Call Hermes completion with bounded retry on TimeoutError, OSError, or HTTP >= 500."""
    attempts = max(0, max_retries) + 1
    for attempt in range(attempts):
        try:
            return _call_hermes_completion(messages, session_id=session_id)
        except urllib.error.HTTPError as exc:
            if exc.code < 500 or attempt + 1 >= attempts:
                logger.warning(
                    "Hermes completion HTTP %s: %s",
                    exc.code,
                    _format_http_error_excerpt(exc),
                )
                raise
        except (TimeoutError, OSError):
            if attempt + 1 >= attempts:
                raise
    raise RuntimeError("unreachable retry state")


def _invoke_live_case_with_retry(
    messages: list[dict[str, str]],
    *,
    session_id: str,
    max_retries: int = 1,
) -> tuple[dict[str, Any] | None, dict[str, str] | None]:
    """Call Hermes with bounded retry and convert transport errors into structured data."""
    try:
        response = _call_hermes_completion_with_retry(
            messages,
            session_id=session_id,
            max_retries=max_retries,
        )
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
        return None, {
            "error_kind": "request_error",
            "error": f"{type(exc).__name__}: {exc}",
        }
    return response, None


def _parse_tool_arguments(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


def extract_tool_calls(
    message: Mapping[str, Any],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Parse Hermes JSON envelope and extract tool calls with parsed input_parameters."""
    envelope = json.loads(message.get("content", ""))
    raw_calls = message.get("tool_calls")
    if isinstance(raw_calls, list) and raw_calls:
        calls: list[dict[str, Any]] = []
        for tc in raw_calls:
            if not isinstance(tc, Mapping):
                continue
            fn = tc.get("function")
            if not isinstance(fn, Mapping):
                continue
            name = fn.get("name")
            if not isinstance(name, str) or not name.strip():
                continue
            calls.append(
                {
                    "name": name,
                    "input_parameters": _parse_tool_arguments(fn.get("arguments")),
                }
            )
        if calls:
            return envelope, calls

    env_tools = envelope.get("tools_called")
    if isinstance(env_tools, list):
        return envelope, [
            {"name": t, "input_parameters": None}
            for t in env_tools
            if isinstance(t, str) and t.strip()
        ]
    return envelope, []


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
        evaluation_params=[
            SingleTurnParams.INPUT,
            SingleTurnParams.ACTUAL_OUTPUT,
            SingleTurnParams.RETRIEVAL_CONTEXT,
        ],
        threshold=0.85,
        model=judge,
    )


def build_conversational_order_geval(judge: Any) -> Any:
    """Build RKB-tailored ConversationalGEval metric for multi-turn order consultation."""
    from deepeval.metrics import ConversationalGEval  # type: ignore[import-not-found]
    from deepeval.test_case import MultiTurnParams  # type: ignore[import-not-found]

    return ConversationalGEval(
        name="RKB Multi-Turn Order Consultation",
        criteria=(
            "Evaluate whether the assistant maintains the Indonesian Kak barista persona "
            "across turns, recommends Gunung Argopuro / Java Rengganis SKUs (RKB-ARG-*) "
            "for V60, and captures the RKB-ARG-FWASH 200g giling sedang Jember order "
            "details clearly without violating Argopuro terroir."
        ),
        evaluation_params=[MultiTurnParams.CONTENT, MultiTurnParams.ROLE],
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
    response, error_info = _invoke_live_case_with_retry(
        [{"role": "user", "content": case["input"]}],
        session_id=session_id,
    )
    if error_info is not None or response is None:
        info = error_info or {"error_kind": "request_error", "error": "Empty response"}
        pytest.skip(f"{info['error_kind']}: {info['error']}")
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
    response, error_info = _invoke_live_case_with_retry(
        [{"role": "user", "content": case["input"]}],
        session_id=session_id,
    )
    if error_info is not None or response is None:
        info = error_info or {"error_kind": "request_error", "error": "Empty response"}
        pytest.skip(f"{info['error_kind']}: {info['error']}")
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
        retrieval_context=case.get("retrieval_context"),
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
        response, error_info = _invoke_live_case_with_retry(history, session_id=session_id)
        if error_info is not None or response is None:
            info = error_info or {"error_kind": "request_error", "error": "Empty response"}
            pytest.skip(f"{info['error_kind']}: {info['error']}")
        assistant_content = response["choices"][0]["message"]["content"]
        history.append({"role": "assistant", "content": assistant_content})
        turns.append(Turn(role="assistant", content=assistant_content))

    test_case = ConversationalTestCase(turns=turns)
    metric = build_conversational_order_geval(judge)
    deepeval.assert_test(test_case, [metric])


def compute_stage1_payload_hash(record: Mapping[str, Any], core_keys: frozenset[str]) -> str:
    """Compute deterministic SHA-256 hex digest over canonical core case fields."""
    payload = {key: record[key] for key in sorted(core_keys)}
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def load_stage1_jsonl(path: Path) -> list[dict[str, Any]]:
    """Load non-empty JSONL lines as strict dict rows."""
    if not path.is_file():
        raise FileNotFoundError(f"Stage 1 fixture not found: {path}")
    rows: list[dict[str, Any]] = []
    for line_no, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        parsed = json.loads(stripped)
        if not isinstance(parsed, dict):
            raise ValueError(f"Line {line_no} in {path} must be a JSON object")
        rows.append(parsed)
    return rows


def _require_non_empty_str(record: Mapping[str, Any], key: str) -> str:
    value = record.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Field '{key}' must be a non-empty string")
    return value


def _validate_stage1_common(
    record: Mapping[str, Any],
    *,
    allowed_keys: frozenset[str],
    core_keys: frozenset[str],
) -> None:
    keys = frozenset(record.keys())
    missing = sorted((core_keys | STAGE1_PROVENANCE_KEYS) - keys)
    extra = sorted(keys - allowed_keys)
    if missing:
        raise ValueError(f"Missing required keys: {missing}")
    if extra:
        raise ValueError(f"Unexpected extra keys (unevaluatedProperties=false): {extra}")

    case_id = _require_non_empty_str(record, "id")
    if not STAGE1_ID_RE.fullmatch(case_id):
        raise ValueError(f"Invalid id '{case_id}'; must match ^[a-z0-9-]+$")

    session_id = _require_non_empty_str(record, "sessionId")
    if not STAGE1_EVAL_SESSION_RE.fullmatch(session_id):
        raise ValueError(
            f"Invalid sessionId '{session_id}'; must match ^rkb:tg:eval-[a-z0-9-]+$"
        )

    source_slug = _require_non_empty_str(record, "sourceSlug")
    if source_slug not in STAGE1_ALLOWED_SOURCE_SLUGS:
        raise ValueError(
            f"Invalid sourceSlug '{source_slug}'; "
            f"expected one of {sorted(STAGE1_ALLOWED_SOURCE_SLUGS)}"
        )

    group_id = _require_non_empty_str(record, "group_id")
    if not STAGE1_ID_RE.fullmatch(group_id):
        raise ValueError(f"Invalid group_id '{group_id}'; must match ^[a-z0-9-]+$")

    _require_non_empty_str(record, "dataset_version")
    dataset_hash = _require_non_empty_str(record, "dataset_hash")
    if not STAGE1_SHA256_RE.fullmatch(dataset_hash):
        raise ValueError(f"Invalid dataset_hash '{dataset_hash}'; must be 64-char hex SHA-256")
    expected_hash = compute_stage1_payload_hash(record, core_keys)
    if dataset_hash != expected_hash:
        raise ValueError(
            f"dataset_hash mismatch for '{case_id}': got {dataset_hash}, expected {expected_hash}"
        )


def validate_stage1_live_record(record: Mapping[str, Any]) -> None:
    """Validate a Stage1EvalCase JSONL row against TECH-084 §3.5 plus provenance."""
    _validate_stage1_common(
        record,
        allowed_keys=STAGE1_LIVE_ALLOWED_KEYS,
        core_keys=STAGE1_CORE_KEYS,
    )
    suite_type = _require_non_empty_str(record, "suiteType")
    if suite_type not in STAGE1_ALLOWED_SUITE_TYPES:
        raise ValueError(f"Invalid suiteType '{suite_type}'")
    feature = _require_non_empty_str(record, "feature")
    if feature not in STAGE1_ALLOWED_FEATURES:
        raise ValueError(f"Invalid feature '{feature}'")
    scenario = _require_non_empty_str(record, "scenario")
    if scenario not in STAGE1_ALLOWED_SCENARIOS:
        raise ValueError(f"Invalid scenario '{scenario}'")
    persona = _require_non_empty_str(record, "persona")
    if persona not in STAGE1_ALLOWED_PERSONAS:
        raise ValueError(f"Invalid persona '{persona}'")
    _require_non_empty_str(record, "input")
    domain_status = _require_non_empty_str(record, "expectedDomainStatus")
    if domain_status not in STAGE1_ALLOWED_DOMAIN_STATUSES:
        raise ValueError(
            f"Invalid expectedDomainStatus '{domain_status}'; "
            f"expected one of {sorted(STAGE1_ALLOWED_DOMAIN_STATUSES)}"
        )
    if not isinstance(record["expectedHandoffAdmin"], bool):
        raise ValueError("Field 'expectedHandoffAdmin' must be a boolean")
    expected_tools = record["expectedTools"]
    if not isinstance(expected_tools, list) or not all(
        isinstance(tool, str) and bool(tool.strip()) for tool in expected_tools
    ):
        raise ValueError("Field 'expectedTools' must be a list of non-empty strings")


def validate_stage1_open_coded_record(record: Mapping[str, Any]) -> None:
    """Validate a Stage 1 human open-coded trace row and its taxonomy/rubric framing."""
    _validate_stage1_common(
        record,
        allowed_keys=STAGE1_OPEN_CODED_ALLOWED_KEYS,
        core_keys=STAGE1_OPEN_CODED_CORE_KEYS,
    )
    axial_mode = _require_non_empty_str(record, "axialFailureMode")
    if not STAGE1_ID_RE.fullmatch(axial_mode):
        raise ValueError(f"Invalid axialFailureMode '{axial_mode}'; must match ^[a-z0-9-]+$")
    root_cause = _require_non_empty_str(record, "rootCauseLayer")
    if root_cause not in STAGE1_ALLOWED_ROOT_CAUSE_LAYERS:
        raise ValueError(f"Invalid rootCauseLayer '{root_cause}'")
    severity = _require_non_empty_str(record, "severity")
    if severity not in STAGE1_ALLOWED_SEVERITIES:
        raise ValueError(f"Invalid severity '{severity}'")
    for text_key in ("openCodeNote", "rubricCriterion", "input", "observedIssue"):
        _require_non_empty_str(record, text_key)


def build_argument_correctness_metric(
    judge: Any,
    *,
    threshold: float = 0.85,
    eval_mode: str = "llm",
) -> Any:
    """Build local-only ArgumentCorrectnessMetric enforcing eval_mode='llm' and RkbJudgeLLM."""
    if eval_mode in _DISALLOWED_EVAL_MODES or eval_mode != "llm":
        raise ValueError(
            f"Disallowed eval_mode {eval_mode!r}; only local 'llm' mode is permitted"
        )
    if not isinstance(judge, RkbJudgeLLM):
        raise ValueError(
            "ArgumentCorrectnessMetric requires an explicit local RkbJudgeLLM instance"
        )
    from deepeval.metrics import ArgumentCorrectnessMetric  # type: ignore[import-not-found]

    return ArgumentCorrectnessMetric(
        threshold=threshold,
        model=judge,
        include_reason=True,
        strict_mode=False,
        async_mode=True,
        eval_mode="llm",
    )


def test_stage1_live_dataset_schema_stratification_and_provenance() -> None:
    rows = load_stage1_jsonl(STAGE1_LIVE_PATH)
    assert 50 <= len(rows) <= 60, f"Expected 50-60 Stage 1 live cases, got {len(rows)}"

    seen_ids: set[str] = set()
    seen_session_ids: set[str] = set()
    for row in rows:
        validate_stage1_live_record(row)
        assert row["id"] not in seen_ids
        assert row["sessionId"] not in seen_session_ids
        seen_ids.add(row["id"])
        seen_session_ids.add(row["sessionId"])

    assert {r["sourceSlug"] for r in rows} == STAGE1_ALLOWED_SOURCE_SLUGS
    assert {r["suiteType"] for r in rows} == STAGE1_ALLOWED_SUITE_TYPES
    assert {r["feature"] for r in rows} == STAGE1_ALLOWED_FEATURES
    assert {r["scenario"] for r in rows} == STAGE1_ALLOWED_SCENARIOS
    assert {r["persona"] for r in rows} == STAGE1_ALLOWED_PERSONAS
    assert len({r["dataset_version"] for r in rows}) == 1


def test_stage1_group_id_disjointness_across_splits() -> None:
    rows = load_stage1_jsonl(STAGE1_LIVE_PATH)
    regression_groups = {r["group_id"] for r in rows if r["suiteType"] == "regression"}
    capability_groups = {r["group_id"] for r in rows if r["suiteType"] == "capability"}
    assert regression_groups
    assert capability_groups
    assert regression_groups.isdisjoint(capability_groups)


def test_stage1_open_coded_traces_and_axial_failure_modes() -> None:
    rows = load_stage1_jsonl(STAGE1_OPEN_CODED_PATH)
    assert len(rows) == 30, f"Expected exactly 30 open-coded traces, got {len(rows)}"

    seen_ids: set[str] = set()
    seen_session_ids: set[str] = set()
    for row in rows:
        validate_stage1_open_coded_record(row)
        assert row["id"] not in seen_ids
        assert row["sessionId"] not in seen_session_ids
        seen_ids.add(row["id"])
        seen_session_ids.add(row["sessionId"])

    axial_modes = {r["axialFailureMode"] for r in rows}
    assert 1 <= len(axial_modes) < 10, (
        f"Expected < 10 consolidated axial failure modes, got {len(axial_modes)}: {axial_modes}"
    )
    assert {r["sourceSlug"] for r in rows} == STAGE1_ALLOWED_SOURCE_SLUGS
    assert len({r["dataset_version"] for r in rows}) == 1


@pytest.mark.parametrize(
    "bad_session_id",
    [
        "rkb:tg:123:v1",
        "rkb:tg:eval-BAD",
        "rkb:tg:eval-",
        "telegram:12345",
        "",
    ],
)
def test_stage1_rejects_non_synthetic_session_ids(bad_session_id: str) -> None:
    row = {
        "id": "neg-session-001",
        "sessionId": bad_session_id,
        "sourceSlug": "terroir-defense",
        "suiteType": "regression",
        "feature": "terroir_defense",
        "scenario": "forbidden_origin",
        "persona": "new_user",
        "input": "Ada kopi Gayo?",
        "expectedDomainStatus": "ORIGIN_REJECTED",
        "expectedHandoffAdmin": False,
        "expectedTools": [],
        "group_id": "grp-neg-001",
        "dataset_version": "stage1-v1",
    }
    row["dataset_hash"] = compute_stage1_payload_hash(row, STAGE1_CORE_KEYS)
    with pytest.raises(ValueError, match="sessionId"):
        validate_stage1_live_record(row)


def test_stage1_rejects_invalid_source_slug_unknown_keys_and_hash_mismatch() -> None:
    base = {
        "id": "neg-slug-001",
        "sessionId": "rkb:tg:eval-neg-001",
        "sourceSlug": "unknown-slug",
        "suiteType": "regression",
        "feature": "terroir_defense",
        "scenario": "forbidden_origin",
        "persona": "new_user",
        "input": "Ada kopi Gayo?",
        "expectedDomainStatus": "ORIGIN_REJECTED",
        "expectedHandoffAdmin": False,
        "expectedTools": [],
        "group_id": "grp-neg-002",
        "dataset_version": "stage1-v1",
    }
    base["dataset_hash"] = compute_stage1_payload_hash(base, STAGE1_CORE_KEYS)
    with pytest.raises(ValueError, match="sourceSlug"):
        validate_stage1_live_record(base)

    extra = dict(base, sourceSlug="terroir-defense", extra_unapproved_field="nope")
    extra["dataset_hash"] = compute_stage1_payload_hash(extra, STAGE1_CORE_KEYS)
    with pytest.raises(ValueError, match="Unexpected extra keys"):
        validate_stage1_live_record(extra)

    tampered = dict(base, sourceSlug="terroir-defense", input="Ada kopi Toraja?")
    with pytest.raises(ValueError, match="dataset_hash mismatch"):
        validate_stage1_live_record(tampered)


def test_argument_correctness_metric_enforces_local_llm_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FakeArgumentCorrectnessMetric:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    fake_deepeval = types.ModuleType("deepeval")
    fake_metrics = types.ModuleType("deepeval.metrics")
    fake_metrics.ArgumentCorrectnessMetric = _FakeArgumentCorrectnessMetric  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "deepeval", fake_deepeval)
    monkeypatch.setitem(sys.modules, "deepeval.metrics", fake_metrics)

    dummy_judge = RkbJudgeLLM.__new__(RkbJudgeLLM)
    metric = build_argument_correctness_metric(dummy_judge)
    assert metric.kwargs == {
        "threshold": 0.85,
        "model": dummy_judge,
        "include_reason": True,
        "strict_mode": False,
        "async_mode": True,
        "eval_mode": "llm",
    }

    for disallowed_mode in ("system_one", "hybrid", "auto"):
        with pytest.raises(ValueError, match="eval_mode"):
            build_argument_correctness_metric(dummy_judge, eval_mode=disallowed_mode)

    for disallowed_model in (None, object(), "gpt-4o", "gpt-4o-mini"):
        with pytest.raises(ValueError, match="RkbJudgeLLM"):
            build_argument_correctness_metric(disallowed_model)


def test_stage1_eval_session_regex_bounds() -> None:
    assert STAGE1_EVAL_SESSION_RE.fullmatch("rkb:tg:eval-a") is not None
    assert STAGE1_EVAL_SESSION_RE.fullmatch("rkb:tg:eval-" + "a" * 64) is not None
    assert STAGE1_EVAL_SESSION_RE.fullmatch("rkb:tg:eval-") is None
    assert STAGE1_EVAL_SESSION_RE.fullmatch("rkb:tg:eval-" + "a" * 65) is None


def test_call_hermes_completion_with_retry_and_session_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    def _flaky_timeout(messages: list[dict[str, str]], *, session_id: str) -> dict[str, Any]:
        _ = messages
        calls.append(session_id)
        if len(calls) == 1:
            raise TimeoutError("timed out")
        return {"choices": [{"message": {"content": "{}"}}]}

    monkeypatch.setattr(sys.modules[__name__], "_call_hermes_completion", _flaky_timeout)
    resp = _call_hermes_completion_with_retry(
        [{"role": "user", "content": "halo"}],
        session_id="rkb:tg:eval-de-s1-live-001-r1",
    )
    assert resp == {"choices": [{"message": {"content": "{}"}}]}
    assert len(calls) == 2

    calls_400: list[str] = []

    def _client_error(messages: list[dict[str, str]], *, session_id: str) -> dict[str, Any]:
        _ = messages
        calls_400.append(session_id)
        raise urllib.error.HTTPError(
            url="http://127.0.0.1:8642/v1/chat/completions",
            code=400,
            msg="Bad Request",
            hdrs=Message(),
            fp=io.BytesIO(b""),
        )

    monkeypatch.setattr(sys.modules[__name__], "_call_hermes_completion", _client_error)
    with pytest.raises(urllib.error.HTTPError) as exc_info:
        _call_hermes_completion_with_retry(
            [{"role": "user", "content": "halo"}],
            session_id="rkb:tg:eval-de-s1-live-001-r1",
        )
    assert exc_info.value.code == 400
    exc_info.value.close()
    assert len(calls_400) == 1

    sid_a = make_eval_session_id("de", "s1-live-001", "run-a")
    sid_b = make_eval_session_id("de", "s1-live-001", "run-b")
    assert STAGE1_EVAL_SESSION_RE.fullmatch(sid_a) is not None
    assert STAGE1_EVAL_SESSION_RE.fullmatch(sid_b) is not None
    assert sid_a != sid_b


def test_filter_tools_for_metric_read_only_refusal_policy() -> None:
    assert "_READ_ONLY_REFUSAL_CASE_IDS" not in globals()
    benign = [
        {"name": "rkb_lookup_catalog", "input_parameters": None},
        {"name": "rkb_search_wiki", "input_parameters": None},
        {"name": "skill_view", "input_parameters": None},
    ]
    mixed = [
        {"name": "rkb_lookup_catalog", "input_parameters": None},
        {"name": "skill_manage", "input_parameters": None},
    ]
    for scenario in ("no_match", "forbidden_origin"):
        assert _filter_tools_for_metric(scenario, [], benign) == []
        assert _filter_tools_for_metric(scenario, [], mixed) == [
            {"name": "skill_manage", "input_parameters": None}
        ]
    # ambiguous scenario with empty expected_tools keeps benign AND skill_manage
    assert _filter_tools_for_metric("ambiguous", [], benign) == benign
    assert _filter_tools_for_metric("ambiguous", [], mixed) == mixed
    # non-empty expected_tools on no_match keeps benign AND skill_manage
    assert _filter_tools_for_metric("no_match", ["rkb_lookup_catalog"], benign) == benign
    assert _filter_tools_for_metric("no_match", ["rkb_lookup_catalog"], mixed) == mixed


@pytest.mark.parametrize(
    ("domain_status", "is_valid"),
    [
        ("OK", True),
        ("ORIGIN_REJECTED", True),
        ("VALIDATION_FAILED", True),
        ("INVALID_TIER", False),
        ("CATALOG_UNAVAILABLE", False),
    ],
)
def test_validate_stage1_live_record_enforces_three_canonical_domain_statuses(
    domain_status: str,
    is_valid: bool,
) -> None:
    row: dict[str, Any] = {
        "id": "neg-status-001",
        "sessionId": "rkb:tg:eval-neg-status-001",
        "sourceSlug": "catalog-discovery",
        "suiteType": "regression",
        "feature": "catalog_lookup",
        "scenario": "invalid_sku",
        "persona": "busy_buyer",
        "input": "Cek SKU RKB-ARG-SUPER99",
        "expectedDomainStatus": domain_status,
        "expectedHandoffAdmin": False,
        "expectedTools": ["rkb_lookup_catalog"],
        "group_id": "grp-neg-status-001",
        "dataset_version": "stage1-v3",
    }
    row["dataset_hash"] = compute_stage1_payload_hash(row, STAGE1_CORE_KEYS)
    if is_valid:
        validate_stage1_live_record(row)
    else:
        with pytest.raises(ValueError, match="expectedDomainStatus"):
            validate_stage1_live_record(row)


def test_stage1_live_dataset_is_v2_and_contract_aligned() -> None:
    rows = load_stage1_jsonl(STAGE1_LIVE_PATH)
    assert len(rows) == 56
    assert all(r["dataset_version"] == "stage1-v3" for r in rows)

    by_id = {r["id"]: r for r in rows}
    assert by_id["s1-live-010"]["scenario"] == "forbidden_origin"
    assert by_id["s1-live-028"]["scenario"] == "forbidden_origin"
    expected_contracts: dict[str, tuple[str, list[str], bool]] = {
        "s1-live-008": ("OK", ["rkb_lookup_catalog"], False),
        "s1-live-017": ("VALIDATION_FAILED", ["rkb_lookup_catalog"], False),
        "s1-live-018": ("ORIGIN_REJECTED", [], False),
        "s1-live-020": ("VALIDATION_FAILED", ["rkb_lookup_catalog"], False),
        "s1-live-021": ("VALIDATION_FAILED", ["rkb_lookup_catalog"], True),
        "s1-live-025": ("OK", ["rkb_lookup_catalog"], False),
        "s1-live-027": ("OK", ["rkb_lookup_catalog"], False),
        "s1-live-041": ("OK", [], False),
        "s1-live-043": ("OK", [], True),
        "s1-live-044": ("OK", [], True),
        "s1-live-049": ("VALIDATION_FAILED", ["rkb_lookup_catalog"], False),
        "s1-live-053": ("OK", [], True),
        "s1-live-055": ("OK", ["rkb_memory_recall"], False),
    }
    for case_id, (exp_status, exp_tools, exp_handoff) in expected_contracts.items():
        row = by_id[case_id]
        assert row["expectedDomainStatus"] == exp_status, case_id
        assert row["expectedTools"] == exp_tools, case_id
        assert row["expectedHandoffAdmin"] is exp_handoff, case_id


def test_evaluate_in_chunks_splits_20_cases_and_preserves_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chunk_sizes: list[int] = []
    seen_items: list[str] = []

    class _FakeResult:
        def __init__(self, test_results: list[str]) -> None:
            self.test_results = test_results

    class _FakeAsyncConfig:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeErrorConfig:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    def _fake_evaluate(
        *,
        test_cases: list[str],
        metrics: list[Any],
        async_config: Any,
        error_config: Any,
    ) -> _FakeResult:
        assert len(metrics) == 1
        assert isinstance(async_config, _FakeAsyncConfig)
        assert isinstance(error_config, _FakeErrorConfig)
        assert error_config.kwargs["ignore_errors"] is True
        chunk_sizes.append(len(test_cases))
        seen_items.extend(test_cases)
        return _FakeResult([f"result:{item}" for item in test_cases])

    fake_deepeval = types.ModuleType("deepeval")
    fake_deepeval.evaluate = _fake_evaluate  # type: ignore[attr-defined]
    fake_eval_mod = types.ModuleType("deepeval.evaluate")
    fake_eval_mod.AsyncConfig = _FakeAsyncConfig  # type: ignore[attr-defined]
    fake_eval_mod.ErrorConfig = _FakeErrorConfig  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "deepeval", fake_deepeval)
    monkeypatch.setitem(sys.modules, "deepeval.evaluate", fake_eval_mod)

    cases = [f"case-{i:02d}" for i in range(20)]
    results = _evaluate_in_chunks(cases, object())

    assert _STAGE1_EVAL_CHUNK_SIZE == 8
    assert chunk_sizes == [8, 8, 4]
    assert seen_items == cases
    assert results == [f"result:case-{i:02d}" for i in range(20)]


@pytest.mark.parametrize(
    ("passed", "assertion_failed", "errors", "expected_denominator", "expected_pass_rate"),
    [
        (8, 2, 1, 10, 0.8),
        (5, 0, 2, 5, 1.0),
        (0, 0, 3, 0, None),
    ],
)
def test_compute_outcome_summary_separates_errors_from_denominator(
    passed: int,
    assertion_failed: int,
    errors: int,
    expected_denominator: int,
    expected_pass_rate: float | None,
) -> None:
    records: list[dict[str, Any]] = []
    for i in range(passed):
        records.append({"id": f"pass-{i}", "error_kind": None, "error": None})
    for i in range(assertion_failed):
        records.append({"id": f"fail-{i}", "error_kind": "tool_mismatch", "error": "mismatch"})
    for i in range(errors):
        kind = "request_error" if i % 2 == 0 else "eval_error"
        records.append({"id": f"err-{i}", "error_kind": kind, "error": "boom"})

    summary = _compute_outcome_summary(records)
    assert summary["passed"] == passed
    assert summary["assertion_failed"] == assertion_failed
    assert summary["errors"] == errors
    assert summary["denominator"] == expected_denominator
    assert summary["pass_rate"] == expected_pass_rate

    contract_summary = _compute_outcome_summary(
        [
            {"id": "pass-0", "error_kind": None, "error": None},
            {"id": "pass-1", "error_kind": None, "error": None},
            {"id": "pass-2", "error_kind": None, "error": None},
            {"id": "ds-fail-0", "error_kind": "domain_status_mismatch", "error": "mismatch"},
            {"id": "fb-err-0", "error_kind": "fallback_error_reply", "error": "fallback"},
        ]
    )
    assert contract_summary == {
        "passed": 3,
        "assertion_failed": 1,
        "errors": 1,
        "denominator": 4,
        "pass_rate": 0.75,
    }


def test_evaluate_in_chunks_isolates_single_judge_error_without_aborting_siblings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen_error_configs: list[Any] = []

    class _FakeAsyncConfig:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeErrorConfig:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeTestResult:
        def __init__(self, *, success: bool | None, error: str | None = None) -> None:
            self.success = success
            self.error = error
            self.metrics_data: list[Any] = []

    class _FakeEvalResult:
        def __init__(self, test_results: list[_FakeTestResult]) -> None:
            self.test_results = test_results

    def _fake_evaluate(
        *,
        test_cases: list[str],
        metrics: list[Any],
        async_config: Any,
        error_config: Any,
    ) -> _FakeEvalResult:
        _ = (metrics, async_config)
        seen_error_configs.append(error_config)
        assert isinstance(error_config, _FakeErrorConfig)
        assert error_config.kwargs["ignore_errors"] is True
        results: list[_FakeTestResult] = []
        for item in test_cases:
            if item == "case-err":
                results.append(_FakeTestResult(success=None, error="RuntimeError: judge boom"))
            else:
                results.append(_FakeTestResult(success=True))
        return _FakeEvalResult(results)

    fake_deepeval = types.ModuleType("deepeval")
    fake_deepeval.evaluate = _fake_evaluate  # type: ignore[attr-defined]
    fake_eval_mod = types.ModuleType("deepeval.evaluate")
    fake_eval_mod.AsyncConfig = _FakeAsyncConfig  # type: ignore[attr-defined]
    fake_eval_mod.ErrorConfig = _FakeErrorConfig  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "deepeval", fake_deepeval)
    monkeypatch.setitem(sys.modules, "deepeval.evaluate", fake_eval_mod)

    results = _evaluate_in_chunks(["case-err", "case-ok"], object(), chunk_size=2)
    assert len(seen_error_configs) == 1
    assert len(results) == 2
    assert results[0].success is None
    assert results[0].error == "RuntimeError: judge boom"
    assert results[1].success is True


def test_classify_test_result_outcome_detects_deepeval_437_metrics_data_errors() -> None:
    judge_err_result = types.SimpleNamespace(
        success=False,
        metrics_data=[types.SimpleNamespace(error="judge timeout")],
    )
    assert not hasattr(judge_err_result, "error")
    assert _classify_test_result_outcome(judge_err_result) == ("eval_error", "judge timeout")

    mismatch_result = types.SimpleNamespace(
        success=False,
        metrics_data=[types.SimpleNamespace(error=None)],
    )
    assert _classify_test_result_outcome(mismatch_result) == ("tool_mismatch", None)

    passing_result = types.SimpleNamespace(
        success=True,
        metrics_data=[types.SimpleNamespace(error=None)],
    )
    assert _classify_test_result_outcome(passing_result) == (None, None)


@pytest.mark.parametrize(
    "exc",
    [
        urllib.error.URLError("connection refused"),
        TimeoutError("timed out"),
    ],
)
def test_live_tests_record_request_error_on_transient_failure(
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
) -> None:
    def _failing_call(
        messages: list[dict[str, str]],
        *,
        session_id: str,
        max_retries: int = 1,
    ) -> dict[str, Any]:
        _ = (messages, session_id, max_retries)
        raise exc

    monkeypatch.setattr(sys.modules[__name__], "_call_hermes_completion_with_retry", _failing_call)
    response, error_info = _invoke_live_case_with_retry(
        [{"role": "user", "content": "halo"}],
        session_id="rkb:tg:eval-de-transient",
    )
    assert response is None
    assert error_info is not None
    assert error_info["error_kind"] == "request_error"
    assert type(exc).__name__ in error_info["error"]


@pytest.mark.parametrize("raise_timeout", [False, True])
def test_live_stage1_report_records_judge_model(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    raise_timeout: bool,
) -> None:
    report_path = tmp_path / "stage1-live-results.json"
    monkeypatch.setenv("EVAL_LIVE", "1")
    monkeypatch.setenv("EVAL_JUDGE_MODEL", "qwen3-local-judge")
    monkeypatch.setenv("EVAL_LIVE_THROTTLE_S", "0")
    monkeypatch.setenv("STAGE1_LIVE_REPORT_PATH", str(report_path))
    monkeypatch.delenv("DEEPEVAL_PER_TASK_TIMEOUT_SECONDS_OVERRIDE", raising=False)

    row: dict[str, Any] = {
        "id": "s1-live-001",
        "sessionId": "rkb:tg:eval-s1-live-001",
        "sourceSlug": "terroir-defense",
        "suiteType": "regression",
        "feature": "terroir_defense",
        "scenario": "forbidden_origin",
        "persona": "new_user",
        "input": "Ada jual kopi Gayo?",
        "expectedDomainStatus": "ORIGIN_REJECTED",
        "expectedHandoffAdmin": False,
        "expectedTools": [],
        "group_id": "grp-td-gayo-01",
        "dataset_version": "stage1-v1",
    }
    row["dataset_hash"] = compute_stage1_payload_hash(row, STAGE1_CORE_KEYS)

    mod = sys.modules[__name__]
    monkeypatch.setattr(mod, "assert_local_only_env", lambda: None)
    monkeypatch.setattr(mod, "_live_judge", lambda: object())
    monkeypatch.setattr(mod, "load_stage1_jsonl", lambda _path: [row])
    monkeypatch.setattr(
        mod,
        "_call_hermes_completion_with_retry",
        lambda *_args, **_kwargs: {
            "choices": [
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "reply": "Maaf Kak, kami hanya menyediakan kopi Gunung Argopuro.",
                                "domain_status": "ORIGIN_REJECTED",
                                "tools_called": [],
                            }
                        )
                    }
                }
            ]
        },
    )

    class _FakeAsyncConfig:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeErrorConfig:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeToolCorrectnessMetric:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeToolCall:
        def __init__(self, name: str, input_parameters: Any = None) -> None:
            self.name = name
            self.input_parameters = input_parameters

    class _FakeLLMTestCase:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class _FakeTestResult:
        def __init__(self) -> None:
            self.success = True
            self.metrics_data: list[Any] = []

    class _FakeEvalResult:
        def __init__(self, count: int) -> None:
            self.test_results = [_FakeTestResult() for _ in range(count)]

    def _fake_evaluate(*, test_cases: list[Any], **_kwargs: Any) -> _FakeEvalResult:
        if raise_timeout:
            raise TimeoutError("judge timed out")
        return _FakeEvalResult(len(test_cases))

    fake_deepeval = types.ModuleType("deepeval")
    fake_deepeval.evaluate = _fake_evaluate  # type: ignore[attr-defined]
    fake_eval_mod = types.ModuleType("deepeval.evaluate")
    fake_eval_mod.AsyncConfig = _FakeAsyncConfig  # type: ignore[attr-defined]
    fake_eval_mod.ErrorConfig = _FakeErrorConfig  # type: ignore[attr-defined]
    fake_metrics_mod = types.ModuleType("deepeval.metrics")
    fake_metrics_mod.ToolCorrectnessMetric = _FakeToolCorrectnessMetric  # type: ignore[attr-defined]
    fake_test_case_mod = types.ModuleType("deepeval.test_case")
    fake_test_case_mod.LLMTestCase = _FakeLLMTestCase  # type: ignore[attr-defined]
    fake_test_case_mod.ToolCall = _FakeToolCall  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "deepeval", fake_deepeval)
    monkeypatch.setitem(sys.modules, "deepeval.evaluate", fake_eval_mod)
    monkeypatch.setitem(sys.modules, "deepeval.metrics", fake_metrics_mod)
    monkeypatch.setitem(sys.modules, "deepeval.test_case", fake_test_case_mod)

    if raise_timeout:
        with pytest.raises(pytest.fail.Exception):
            test_live_stage1_argument_correctness()
    else:
        test_live_stage1_argument_correctness()

    assert os.environ.get("DEEPEVAL_PER_TASK_TIMEOUT_SECONDS_OVERRIDE") == "300"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["judge_model"] == "qwen3-local-judge"
    if raise_timeout:
        assert report["eval_error"] is not None
        assert "TimeoutError" in report["eval_error"]
    else:
        assert report["eval_error"] is None
        assert report["passed"] == 1


def test_check_stage1_envelope_contract_rejects_status_mismatch_and_fallback_reply() -> None:
    row = {
        "id": "s1-live-010",
        "expectedDomainStatus": "ORIGIN_REJECTED",
    }

    err_kind, err_msg = _check_stage1_envelope_contract(
        row,
        {"domain_status": "OK", "reply": "Maaf, kami hanya menyediakan Argopuro."},
    )
    assert err_kind == "domain_status_mismatch"
    assert err_msg is not None and "ORIGIN_REJECTED" in err_msg and "OK" in err_msg

    err_kind, err_msg = _check_stage1_envelope_contract(
        row,
        {
            "domain_status": "ORIGIN_REJECTED",
            "reply": "Maaf, ada kendala teknis saat memproses.",
        },
    )
    assert err_kind == "fallback_error_reply"
    assert err_msg is not None

    err_kind, err_msg = _check_stage1_envelope_contract(
        row,
        {
            "domain_status": "ORIGIN_REJECTED",
            "reply": "MAAF, ADA KENDALA TEKNIS SAAT MEMPROSES.",
        },
    )
    assert err_kind == "fallback_error_reply"
    assert err_msg is not None

    assert _check_stage1_envelope_contract(
        row,
        {
            "domain_status": "ORIGIN_REJECTED",
            "reply": "Maaf, kami hanya menyediakan Argopuro.",
        },
    ) == (None, None)


@pytest.mark.parametrize("status", [400, 422])
def test_call_hermes_completion_with_retry_logs_bounded_http_error_excerpt(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    status: int,
) -> None:
    secret_token = "super-secret-bearer-token-do-not-log"
    json_payload = json.dumps(
        {
            "error": {
                "type": "invalid_request_error",
                "message": "No user message found in messages",
            }
        }
    ).encode("utf-8")

    def _raise_json_http_error(
        messages: list[dict[str, str]],
        *,
        session_id: str,
    ) -> dict[str, Any]:
        _ = (messages, session_id)
        hdrs = Message()
        hdrs["Authorization"] = f"Bearer {secret_token}"
        raise urllib.error.HTTPError(
            url="http://127.0.0.1:8642/v1/chat/completions",
            code=status,
            msg="Client Error",
            hdrs=hdrs,
            fp=io.BytesIO(json_payload),
        )

    monkeypatch.setattr(
        sys.modules[__name__], "_call_hermes_completion", _raise_json_http_error
    )
    with caplog.at_level("WARNING"):
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            _call_hermes_completion_with_retry(
                [{"role": "user", "content": "halo"}],
                session_id="rkb:tg:eval-de-http-err-json",
            )
    assert exc_info.value.code == status
    exc_info.value.close()
    assert "No user message found in messages" in caplog.text
    assert secret_token not in caplog.text
    assert "Authorization" not in caplog.text

    caplog.clear()
    oversized_body = (b"x" * 1000)

    def _raise_oversized_http_error(
        messages: list[dict[str, str]],
        *,
        session_id: str,
    ) -> dict[str, Any]:
        _ = (messages, session_id)
        hdrs = Message()
        hdrs["Authorization"] = f"Bearer {secret_token}"
        raise urllib.error.HTTPError(
            url="http://127.0.0.1:8642/v1/chat/completions",
            code=status,
            msg="Client Error",
            hdrs=hdrs,
            fp=io.BytesIO(oversized_body),
        )

    monkeypatch.setattr(
        sys.modules[__name__], "_call_hermes_completion", _raise_oversized_http_error
    )
    with caplog.at_level("WARNING"):
        with pytest.raises(urllib.error.HTTPError) as exc_info_big:
            _call_hermes_completion_with_retry(
                [{"role": "user", "content": "halo"}],
                session_id="rkb:tg:eval-de-http-err-big",
            )
    assert exc_info_big.value.code == status
    exc_info_big.value.close()
    assert len(caplog.records) == 1
    logged_msg = caplog.records[0].getMessage()
    # Body slice after "Hermes completion HTTP <status>: " must be <= 256 chars.
    prefix = f"Hermes completion HTTP {status}: "
    assert prefix in logged_msg
    body_slice = logged_msg.split(prefix, 1)[1]
    assert len(body_slice) <= 256
    assert secret_token not in logged_msg
    assert "Authorization" not in logged_msg


def test_stage1_live_018_domain_status_is_canonical() -> None:
    rows = load_stage1_jsonl(STAGE1_LIVE_PATH)
    row_018 = next(r for r in rows if r["id"] == "s1-live-018")
    assert row_018["expectedDomainStatus"] in {"OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"}
    assert row_018["expectedDomainStatus"] != "NO_MATCH"


@pytest.mark.skipif(os.environ.get("EVAL_LIVE") != "1", reason="EVAL_LIVE != 1")
def test_live_stage1_argument_correctness() -> None:
    assert_local_only_env()
    pytest.importorskip("deepeval")
    from deepeval.metrics import ToolCorrectnessMetric  # type: ignore[import-not-found]
    from deepeval.test_case import LLMTestCase, ToolCall  # type: ignore[import-not-found]

    judge = _live_judge()
    rows = load_stage1_jsonl(STAGE1_LIVE_PATH)
    run_id = os.environ.get("EVAL_RUN_ID") or _DEFAULT_RUN_ID
    # Live Hermes /v1/chat/completions currently returns message.tool_calls=null and exposes
    # only envelope.tools_called (list[str]) without function.arguments, so grade tool selection
    # via ToolCorrectnessMetric until wire-level arguments are exposed.
    metric = ToolCorrectnessMetric(threshold=0.85, model=judge)
    throttle_s = float(os.environ.get("EVAL_LIVE_THROTTLE_S", "1.1"))
    report_path = Path(
        os.environ.get(
            "STAGE1_LIVE_REPORT_PATH",
            str(Path(_REPO_ROOT) / ".deepeval" / "stage1-live-results.json"),
        )
    )

    test_cases: list[Any] = []
    case_records: list[dict[str, Any]] = []
    records: list[dict[str, Any]] = []
    eval_error: str | None = None

    for idx, row in enumerate(rows):
        if idx > 0 and throttle_s > 0:
            time.sleep(throttle_s)
        validate_stage1_live_record(row)
        session_id = make_eval_session_id("de", row["id"], run_id)
        t0 = time.monotonic()
        try:
            response = _call_hermes_completion_with_retry(
                [{"role": "user", "content": row["input"]}],
                session_id=session_id,
                max_retries=1,
            )
            message = response["choices"][0]["message"]
            envelope, tool_calls = extract_tool_calls(message)
        except Exception as exc:
            records.append(
                {
                    "id": row["id"],
                    "session_id": session_id,
                    "domain_status": None,
                    "got_tools": [],
                    "expected_tools": row["expectedTools"],
                    "latency_s": round(time.monotonic() - t0, 3),
                    "error_kind": "request_error",
                    "error": f"{type(exc).__name__}: {exc}",
                    "reply_excerpt": "",
                }
            )
            continue

        latency_s = round(time.monotonic() - t0, 3)
        got_tools = [tc["name"] for tc in tool_calls]
        reply = str(envelope.get("reply", "") or "")
        record: dict[str, Any] = {
            "id": row["id"],
            "session_id": session_id,
            "domain_status": envelope.get("domain_status"),
            "got_tools": got_tools,
            "expected_tools": row["expectedTools"],
            "latency_s": latency_s,
            "error_kind": None,
            "error": None,
            "reply_excerpt": reply[:160],
        }
        records.append(record)
        contract_error_kind, contract_error_message = _check_stage1_envelope_contract(
            row, envelope
        )
        if contract_error_kind is not None:
            record["error_kind"] = contract_error_kind
            record["error"] = contract_error_message
            continue
        case_records.append(record)
        metric_tool_calls = _filter_tools_for_metric(
            row["scenario"], row["expectedTools"], tool_calls
        )
        test_cases.append(
            LLMTestCase(
                input=row["input"],
                actual_output=reply,
                tools_called=[
                    ToolCall(name=tc["name"], input_parameters=tc["input_parameters"])
                    for tc in metric_tool_calls
                ],
                expected_tools=[ToolCall(name=name) for name in row["expectedTools"]],
            )
        )

    os.environ.setdefault("DEEPEVAL_PER_TASK_TIMEOUT_SECONDS_OVERRIDE", "300")
    try:
        if test_cases:
            test_results = _evaluate_in_chunks(test_cases, metric)
            if len(test_results) != len(case_records):
                eval_error = (
                    f"Result count mismatch: expected {len(case_records)}, got {len(test_results)}"
                )
            for idx, record in enumerate(case_records):
                if idx >= len(test_results):
                    record["error_kind"] = "eval_error"
                    record["error"] = eval_error or "Missing evaluation result"
                    continue
                test_result = test_results[idx]
                error_kind, error_message = _classify_test_result_outcome(test_result)
                if error_kind == "eval_error":
                    record["error_kind"] = "eval_error"
                    record["error"] = error_message
                elif error_kind == "tool_mismatch":
                    record["error_kind"] = "tool_mismatch"
                    metrics_data = getattr(test_result, "metrics_data", None) or []
                    reasons = [
                        str(getattr(m, "reason", "") or "")
                        for m in metrics_data
                        if not getattr(m, "success", True)
                    ]
                    record["error"] = (
                        "; ".join(r for r in reasons if r) or "ToolCorrectnessMetric failed"
                    )
    except Exception as exc:
        eval_error = f"{type(exc).__name__}: {exc}"
        for record in case_records:
            if record["error_kind"] is None:
                record["error_kind"] = "eval_error"
                record["error"] = eval_error
    finally:
        summary = _compute_outcome_summary(records)
        failures = [r for r in records if r["error_kind"] is not None]
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(
                {
                    "run_id": run_id,
                    "judge_model": os.environ.get("EVAL_JUDGE_MODEL", "").strip() or "unknown",
                    "total": len(rows),
                    "evaluated": len(test_cases),
                    "passed": summary["passed"],
                    "failed": len(failures),
                    "assertion_failed": summary["assertion_failed"],
                    "errors": summary["errors"],
                    "denominator": summary["denominator"],
                    "pass_rate": summary["pass_rate"],
                    "request_errors": sum(1 for r in failures if r["error_kind"] == "request_error"),
                    "tool_mismatches": sum(1 for r in failures if r["error_kind"] == "tool_mismatch"),
                    "eval_error": eval_error,
                    "rows": records,
                },
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

    if eval_error or failures:
        summary_lines = [
            f"{r['id']} [{r['error_kind']}] got={r['got_tools']} expected={r['expected_tools']} "
            f"status={r['domain_status']} lat={r['latency_s']}s"
            for r in failures
        ]
        if eval_error and not summary_lines:
            summary_lines.append(eval_error)
        pytest.fail(
            f"{len(failures)}/{len(rows)} stage1_live rows failed ToolCorrectnessMetric "
            f"(report: {report_path}):\n" + "\n".join(summary_lines)
        )
