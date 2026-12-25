from __future__ import annotations

import asyncio
import io
import json
import re
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[3])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.tests.evals import judge as judge_mod  # noqa: E402
from hermes.tests.evals.judge import (  # noqa: E402
    JudgeConfig,
    RkbEvalError,
    RkbJudgeLLM,
    assert_local_only_env,
    is_local_judge_host,
    make_eval_session_id,
    resolve_judge_config,
    resolve_simulator_config,
    scrub_indonesian_pii,
)

_LOCAL_ENV = {"DEEPEVAL_TELEMETRY_OPT_OUT": "1"}


@dataclass(frozen=True)
class _VerdictSchema:
    verdict: str

    @classmethod
    def model_validate_json(cls, raw: str) -> _VerdictSchema:
        data = json.loads(raw)
        if not isinstance(data, dict) or not isinstance(data.get("verdict"), str):
            raise ValueError("Missing required string field: verdict")
        return cls(verdict=data["verdict"])


class _FakeHTTPResponse:
    def __init__(self, payload: dict[str, Any]) -> None:
        self._body = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> _FakeHTTPResponse:
        return self

    def __exit__(self, *args: object) -> None:
        return None


def test_resolve_judge_config_prefers_eval_judge_and_enforces_local_only_env() -> None:
    cfg = resolve_judge_config(
        {
            **_LOCAL_ENV,
            "EVAL_JUDGE_MODEL": "claude-sonnet-5",
            "EVAL_JUDGE_BASE_URL": "https://judge.example.com/v1",
            "EVAL_JUDGE_API_KEY": "judge-key",
            "ROUTER_MODEL": "router-model",
            "ROUTER_BASE_URL": "https://router.local/v1",
            "ROUTER_API_KEY": "router-key",
        }
    )
    assert cfg.model == "claude-sonnet-5"
    assert cfg.base_url == "https://judge.example.com/v1"
    assert cfg.api_key == "judge-key"
    assert cfg.protocol == "openai_chat_completions"
    assert cfg.same_family_override is False
    assert cfg.router_model == "router-model"

    with pytest.raises(RkbEvalError) as exc_missing_optout:
        resolve_judge_config(
            {
                "EVAL_JUDGE_MODEL": "claude-sonnet-5",
                "EVAL_JUDGE_BASE_URL": "http://127.0.0.1:8080/v1",
            }
        )
    assert exc_missing_optout.value.code == "RKB_EVAL_PROVIDER_ERROR"

    with pytest.raises(RkbEvalError) as exc_confident:
        resolve_judge_config(
            {
                **_LOCAL_ENV,
                "CONFIDENT_API_KEY": "confident-secret",
                "EVAL_JUDGE_MODEL": "claude-sonnet-5",
                "EVAL_JUDGE_BASE_URL": "http://127.0.0.1:8080/v1",
            }
        )
    assert exc_confident.value.code == "RKB_EVAL_PROVIDER_ERROR"

    with pytest.raises(RkbEvalError) as exc_missing_all:
        resolve_judge_config({**_LOCAL_ENV, "EVAL_JUDGE_MODEL": "", "ROUTER_BASE_URL": ""})
    assert exc_missing_all.value.code == "RKB_EVAL_PROVIDER_ERROR"


def test_resolve_judge_config_fails_closed_on_same_family_or_silent_fallback() -> None:
    with pytest.raises(RkbEvalError) as exc_fallback:
        resolve_judge_config(
            {
                **_LOCAL_ENV,
                "EVAL_JUDGE_MODEL": "",
                "EVAL_JUDGE_BASE_URL": "   ",
                "ROUTER_MODEL": "router-model",
                "ROUTER_BASE_URL": "http://127.0.0.1:8080/v1",
                "ROUTER_API_KEY": "router-key",
            }
        )
    assert exc_fallback.value.code == "RKB_EVAL_SAME_FAMILY_JUDGE"

    with pytest.raises(RkbEvalError) as exc_same_model:
        resolve_judge_config(
            {
                **_LOCAL_ENV,
                "EVAL_JUDGE_MODEL": "  Router-Model  ",
                "EVAL_JUDGE_BASE_URL": "http://127.0.0.1:8080/v1",
                "ROUTER_MODEL": "router-model",
            }
        )
    assert exc_same_model.value.code == "RKB_EVAL_SAME_FAMILY_JUDGE"

    allowed = resolve_judge_config(
        {
            **_LOCAL_ENV,
            "ALLOW_SAME_FAMILY_JUDGE": "1",
            "EVAL_JUDGE_MODEL": "",
            "EVAL_JUDGE_BASE_URL": "",
            "ROUTER_MODEL": "router-model",
            "ROUTER_BASE_URL": "http://127.0.0.1:8080/v1",
            "ROUTER_API_KEY": "router-key",
        }
    )
    assert allowed.model == "router-model"
    assert allowed.base_url == "http://127.0.0.1:8080/v1"
    assert allowed.api_key == "router-key"
    assert allowed.same_family_override is True


def test_resolve_judge_config_reuses_router_gateway_for_distinct_model() -> None:
    cfg = resolve_judge_config(
        {
            **_LOCAL_ENV,
            "EVAL_JUDGE_MODEL": "claude-sonnet-5",
            "ROUTER_MODEL": "gpt-4o-mini",
            "ROUTER_BASE_URL": "https://gw.example.com/v1",
            "ROUTER_API_KEY": "sk-router",
        }
    )
    assert cfg.model == "claude-sonnet-5"
    assert cfg.base_url == "https://gw.example.com/v1"
    assert cfg.api_key == "sk-router"
    assert cfg.same_family_override is False

    with pytest.raises(RkbEvalError) as exc_missing_key:
        resolve_judge_config(
            {
                **_LOCAL_ENV,
                "EVAL_JUDGE_MODEL": "claude-sonnet-5",
                "ROUTER_MODEL": "gpt-4o-mini",
                "ROUTER_BASE_URL": "https://gw.example.com/v1",
            }
        )
    assert exc_missing_key.value.code == "RKB_EVAL_PROVIDER_ERROR"


def test_is_local_judge_host_classification_and_malformed_url_fail_closed() -> None:
    for local_url in (
        "http://127.0.0.1:8080/v1",
        "http://localhost:4000/v1",
        "http://[::1]:8080/v1",
        "http://172.28.10.5:8642/v1",
    ):
        assert is_local_judge_host(local_url) is True

    for non_local_url in (
        "https://judge.example.com/v1",
        "https://api.anthropic.com",
        "http://172.28.11.5:8642/v1",
        "not-a-valid-url",
        "",
    ):
        assert is_local_judge_host(non_local_url) is False


def test_scrub_indonesian_pii_replaces_typed_placeholders_on_non_local_and_malformed_urls() -> None:
    raw = (
        "Kontak +6281234567890 atau 0812-3456-7890, email budi@example.id, "
        "order RKB-2026-001 dan INV-99, rekening 123456789012, "
        "alamat Jl. Argopuro 12 Jember, a.n. Budi"
    )
    for url in ("https://judge.example.com/v1", "not-a-valid-url"):
        scrubbed = scrub_indonesian_pii(raw, url)
        assert "[Phone]" in scrubbed
        assert "+6281234567890" not in scrubbed
        assert "0812-3456-7890" not in scrubbed
        assert "[Email]" in scrubbed
        assert "budi@example.id" not in scrubbed
        assert "[OrderId]" in scrubbed
        assert "RKB-2026-001" not in scrubbed
        assert "INV-99" not in scrubbed
        assert "[PaymentRef]" in scrubbed
        assert "123456789012" not in scrubbed
        assert "[Address]" in scrubbed
        assert "Jl. Argopuro 12 Jember" not in scrubbed
        assert "[Person]" in scrubbed
        assert "Budi" not in scrubbed

    assert scrub_indonesian_pii(raw, "http://127.0.0.1:8080/v1") == raw


def test_scrub_indonesian_pii_preserves_public_skus_and_redacts_order_ids() -> None:
    sku_text = "RKB-ARG-FWASH RKB-ARG-CIKAS RKB-ROB-TAPAI RKB-BLD-RENGG RKB-DRP-ASSORT"
    assert (
        scrub_indonesian_pii(sku_text, "https://router.classai.id/v1") == sku_text
    )

    mixed = (
        "RKB-ARG-FWASH RKB-ROB-TAPAI RKB-ORD-12345 "
        "RKB-EVAL-ORD-0001 INV-2026-001 rkb-ord-555 inv-99"
    )
    assert (
        scrub_indonesian_pii(mixed, "https://router.classai.id/v1")
        == "RKB-ARG-FWASH RKB-ROB-TAPAI [OrderId] [OrderId] [OrderId] [OrderId] [OrderId]"
    )


def test_scrubber_error_fails_closed_with_zero_outbound_http_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="claude-sonnet-5",
            base_url="https://judge.example.com/v1",
            api_key="test-key",
        )
    )
    calls = 0

    def _forbid_urlopen(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        raise AssertionError("urlopen must not be called when scrubber fails")

    def _boom(_text: str, _base_url: str) -> str:
        raise ValueError("regex boom")

    monkeypatch.setattr(urllib.request, "urlopen", _forbid_urlopen)
    monkeypatch.setattr(judge_mod, "scrub_indonesian_pii", _boom)

    with pytest.raises(RkbEvalError) as exc_info:
        judge.generate("Evaluate +6281234567890")
    assert exc_info.value.code == "RKB_EVAL_PII_SCRUB_ERROR"
    assert calls == 0


def test_assert_local_only_env_blocks_cloud_telemetry() -> None:
    assert_local_only_env({"DEEPEVAL_TELEMETRY_OPT_OUT": "1"})
    assert_local_only_env({"DEEPEVAL_TELEMETRY_OPT_OUT": "1", "CONFIDENT_API_KEY": ""})

    with pytest.raises(RkbEvalError):
        assert_local_only_env({})

    with pytest.raises(RkbEvalError):
        assert_local_only_env({"DEEPEVAL_TELEMETRY_OPT_OUT": "0"})

    with pytest.raises(RkbEvalError):
        assert_local_only_env(
            {"DEEPEVAL_TELEMETRY_OPT_OUT": "1", "CONFIDENT_API_KEY": "confident-secret"}
        )


def test_make_eval_session_id_matches_contract() -> None:
    sid = make_eval_session_id("de", "rag-001", "r1")
    assert sid == "rkb:tg:eval-de-rag-001-r1"
    assert re.fullmatch(r"^rkb:tg:eval-de-[a-z0-9-]+$", sid)

    for bad_args in [
        ("de", "RAG_001", "r1"),
        ("de", "rag 001", "r1"),
        ("de", "", "r1"),
        ("pf", "rag-001", "r1"),
    ]:
        with pytest.raises(ValueError):
            make_eval_session_id(*bad_args)


def test_openai_chat_completions_scrubs_sends_params_and_no_silent_404_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: list[urllib.request.Request] = []

    def _fake_urlopen(req: urllib.request.Request, timeout: float = 0) -> _FakeHTTPResponse:
        _ = timeout
        captured.append(req)
        return _FakeHTTPResponse(
            {"choices": [{"message": {"content": '{"verdict": "yes"}'}}]}
        )

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="claude-sonnet-5",
            base_url="https://judge.example.com/v1",
            api_key="test-key",
            protocol="openai_chat_completions",
        )
    )
    prompt = "Customer +6281234567890, budi@example.id, Jl. Argopuro 12 Jember"
    result = judge.generate(prompt, schema=_VerdictSchema)
    assert result == _VerdictSchema(verdict="yes")
    assert len(captured) == 1
    req = captured[0]
    assert req.full_url == "https://judge.example.com/v1/chat/completions"
    assert req.get_header("Authorization") == "Bearer test-key"
    body = json.loads((req.data or b"{}").decode("utf-8"))
    assert body["model"] == "claude-sonnet-5"
    assert body["temperature"] == 0.0
    assert body["max_tokens"] == 2048
    sent_content = body["messages"][0]["content"]
    assert "[Phone]" in sent_content
    assert "[Email]" in sent_content
    assert "[Address]" in sent_content
    assert "+6281234567890" not in sent_content

    calls_404: list[str] = []

    def _raise_404(req_404: urllib.request.Request, timeout: float = 0) -> Any:
        _ = timeout
        calls_404.append(req_404.full_url)
        raise urllib.error.HTTPError(
            url=req_404.full_url,
            code=404,
            msg="Not Found",
            hdrs=None,  # type: ignore[arg-type]
            fp=io.BytesIO(b"not found"),
        )

    monkeypatch.setattr(urllib.request, "urlopen", _raise_404)
    with pytest.raises(RkbEvalError) as exc_info:
        judge.generate("Evaluate")
    assert exc_info.value.code == "RKB_EVAL_PROVIDER_ERROR"
    assert calls_404 == ["https://judge.example.com/v1/chat/completions"]


def test_anthropic_messages_protocol_headers_body_and_parsing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: list[urllib.request.Request] = []

    def _fake_urlopen(req: urllib.request.Request, timeout: float = 0) -> _FakeHTTPResponse:
        _ = timeout
        captured.append(req)
        return _FakeHTTPResponse(
            {"content": [{"type": "text", "text": '```json\n{"verdict": "no"}\n```'}]}
        )

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="claude-sonnet-5",
            base_url="https://judge.example.com",
            api_key="anth-key",
            protocol="anthropic_messages",
        )
    )
    res = judge.generate("Evaluate budi@example.id", schema=_VerdictSchema)
    assert res == _VerdictSchema(verdict="no")
    assert len(captured) == 1
    req = captured[0]
    assert req.full_url == "https://judge.example.com/v1/messages"
    assert req.get_header("X-api-key") == "anth-key"
    assert req.get_header("Anthropic-version") == "2023-06-01"
    body = json.loads((req.data or b"{}").decode("utf-8"))
    assert body["model"] == "claude-sonnet-5"
    assert body["max_tokens"] == 2048
    assert body["temperature"] == 0.0
    assert "[Email]" in body["messages"][0]["content"]
    assert "budi@example.id" not in body["messages"][0]["content"]


def test_rkb_judge_llm_strips_markdown_fences_and_validates_schema(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        )
    )
    assert judge.get_model_name() == "test-judge"
    assert judge.load_model() is judge

    fenced_payload = {
        "choices": [{"message": {"content": '```json\n{"verdict": "yes"}\n```'}}]
    }
    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda *_args, **_kwargs: _FakeHTTPResponse(fenced_payload),
    )
    result = judge.generate("Evaluate this", schema=_VerdictSchema)
    assert result == _VerdictSchema(verdict="yes")

    async_result = asyncio.run(
        judge.a_generate("Evaluate this", schema=_VerdictSchema)
    )
    assert async_result == _VerdictSchema(verdict="yes")


def test_rkb_judge_llm_raises_schema_error_on_invalid_json_or_missing_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        )
    )

    for bad_content in ("not json", "{}", "   "):
        payload = {"choices": [{"message": {"content": bad_content}}]}
        monkeypatch.setattr(
            urllib.request,
            "urlopen",
            lambda *_args, _p=payload, **_kwargs: _FakeHTTPResponse(_p),
        )
        with pytest.raises(RkbEvalError) as exc_info:
            judge.generate("Evaluate this", schema=_VerdictSchema)
        assert exc_info.value.code == "RKB_EVAL_JUDGE_SCHEMA_ERROR"


def test_rkb_judge_llm_retries_and_maps_rate_limit_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        ),
        max_retries=2,
    )

    def _http_error(code: int) -> urllib.error.HTTPError:
        return urllib.error.HTTPError(
            url="http://127.0.0.1:4000/v1/chat/completions",
            code=code,
            msg="err",
            hdrs=None,  # type: ignore[arg-type]
            fp=io.BytesIO(b"error"),
        )

    monkeypatch.setattr(time, "sleep", lambda _s: None)

    for status_code, expected_code, expected_calls in (
        (429, "RKB_EVAL_RATE_LIMITED", 5),
        (504, "RKB_EVAL_UPSTREAM_TIMEOUT", 3),
    ):
        calls = 0

        def _raise_http(*_args: Any, _code: int = status_code, **_kwargs: Any) -> Any:
            nonlocal calls
            calls += 1
            raise _http_error(_code)

        monkeypatch.setattr(urllib.request, "urlopen", _raise_http)
        with pytest.raises(RkbEvalError) as exc_info:
            judge.generate("Evaluate")
        assert exc_info.value.code == expected_code
        assert calls == expected_calls


def test_rkb_judge_llm_429_respects_numeric_retry_after_and_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        ),
        max_retries=2,
    )
    sleeps: list[float] = []
    calls = 0

    def _urlopen(*_args: Any, **_kwargs: Any) -> _FakeHTTPResponse:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise urllib.error.HTTPError(
                url="http://127.0.0.1:4000/v1/chat/completions",
                code=429,
                msg="Too Many Requests",
                hdrs={"Retry-After": "2"},  # type: ignore[arg-type]
                fp=io.BytesIO(b"rate limited"),
            )
        return _FakeHTTPResponse({"choices": [{"message": {"content": '{"verdict": "yes"}'}}]})

    monkeypatch.setattr(time, "sleep", sleeps.append)
    monkeypatch.setattr(urllib.request, "urlopen", _urlopen)

    result = judge.generate("Evaluate", schema=_VerdictSchema)
    assert result == _VerdictSchema(verdict="yes")
    assert calls == 2
    assert sleeps == [2.0]


def test_rkb_judge_llm_429_caps_retry_after_and_stops_after_5_attempts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        ),
        max_retries=2,
    )
    sleeps: list[float] = []
    calls = 0

    def _always_429(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        raise urllib.error.HTTPError(
            url="http://127.0.0.1:4000/v1/chat/completions",
            code=429,
            msg="Too Many Requests",
            hdrs={"Retry-After": "999"},  # type: ignore[arg-type]
            fp=io.BytesIO(b"rate limited"),
        )

    monkeypatch.setattr(time, "sleep", sleeps.append)
    monkeypatch.setattr(urllib.request, "urlopen", _always_429)

    with pytest.raises(RkbEvalError) as exc_info:
        judge.generate("Evaluate")
    assert exc_info.value.code == "RKB_EVAL_RATE_LIMITED"
    assert calls == 5
    assert len(sleeps) == 4
    assert all(0 < delay <= 30.0 for delay in sleeps)


@pytest.mark.parametrize("status_code", [500, 502, 503])
def test_rkb_judge_llm_retries_transient_5xx_and_recovers(
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        ),
        max_retries=2,
    )
    sleeps: list[float] = []
    calls = 0

    def _urlopen(*_args: Any, **_kwargs: Any) -> _FakeHTTPResponse:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise urllib.error.HTTPError(
                url="http://127.0.0.1:4000/v1/chat/completions",
                code=status_code,
                msg="transient",
                hdrs=None,  # type: ignore[arg-type]
                fp=io.BytesIO(b"error"),
            )
        return _FakeHTTPResponse({"choices": [{"message": {"content": '{"verdict": "yes"}'}}]})

    monkeypatch.setattr(time, "sleep", sleeps.append)
    monkeypatch.setattr(urllib.request, "urlopen", _urlopen)

    result = judge.generate("Evaluate", schema=_VerdictSchema)
    assert result == _VerdictSchema(verdict="yes")
    assert calls == 2
    assert sleeps == [0.5]


def test_rkb_judge_llm_retries_non_timeout_url_error_and_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        ),
        max_retries=2,
    )
    sleeps: list[float] = []
    calls = 0

    def _urlopen(*_args: Any, **_kwargs: Any) -> _FakeHTTPResponse:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise urllib.error.URLError(ConnectionResetError("reset"))
        return _FakeHTTPResponse({"choices": [{"message": {"content": '{"verdict": "yes"}'}}]})

    monkeypatch.setattr(time, "sleep", sleeps.append)
    monkeypatch.setattr(urllib.request, "urlopen", _urlopen)

    result = judge.generate("Evaluate", schema=_VerdictSchema)
    assert result == _VerdictSchema(verdict="yes")
    assert calls == 2
    assert sleeps == [0.5]


@pytest.mark.parametrize(
    ("failure_kind", "expected_code", "expected_calls"),
    [
        (429, "RKB_EVAL_RATE_LIMITED", 5),
        (500, "RKB_EVAL_PROVIDER_TRANSIENT", 3),
        (502, "RKB_EVAL_PROVIDER_TRANSIENT", 3),
        (503, "RKB_EVAL_PROVIDER_TRANSIENT", 3),
        (504, "RKB_EVAL_UPSTREAM_TIMEOUT", 3),
        ("url_error", "RKB_EVAL_NETWORK_ERROR", 3),
        (400, "RKB_EVAL_PROVIDER_ERROR", 1),
        (401, "RKB_EVAL_PROVIDER_ERROR", 1),
        (403, "RKB_EVAL_PROVIDER_ERROR", 1),
        (404, "RKB_EVAL_PROVIDER_ERROR", 1),
    ],
)
def test_rkb_judge_llm_retry_eligibility_and_error_code_matrix(
    monkeypatch: pytest.MonkeyPatch,
    failure_kind: int | str,
    expected_code: str,
    expected_calls: int,
) -> None:
    judge = RkbJudgeLLM(
        config=JudgeConfig(
            model="test-judge",
            base_url="http://127.0.0.1:4000/v1",
            api_key="test-key",
        ),
        max_retries=2,
    )
    sleeps: list[float] = []
    calls = 0

    def _raise(*_args: Any, **_kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        if failure_kind == "url_error":
            raise urllib.error.URLError(ConnectionResetError("reset"))
        raise urllib.error.HTTPError(
            url="http://127.0.0.1:4000/v1/chat/completions",
            code=int(failure_kind),
            msg="err",
            hdrs=None,  # type: ignore[arg-type]
            fp=io.BytesIO(b"error"),
        )

    monkeypatch.setattr(time, "sleep", sleeps.append)
    monkeypatch.setattr(urllib.request, "urlopen", _raise)

    with pytest.raises(RkbEvalError) as exc_info:
        judge.generate("Evaluate")
    assert exc_info.value.code == expected_code
    assert calls == expected_calls
    if failure_kind == 429:
        expected_sleeps = [min(0.5 * (2**i), 30.0) for i in range(expected_calls - 1)]
    else:
        expected_sleeps = [0.5 * (i + 1) for i in range(expected_calls - 1)]
    assert sleeps == expected_sleeps


def test_resolve_simulator_config_prefers_eval_simulator_env() -> None:
    env = {
        **_LOCAL_ENV,
        "EVAL_JUDGE_MODEL": "judge-default",
        "EVAL_JUDGE_BASE_URL": "https://judge.example.com/v1",
        "EVAL_JUDGE_API_KEY": "judge-key",
        "EVAL_JUDGE_PROTOCOL": "openai_chat_completions",
        "EVAL_SIMULATOR_MODEL": "sim-model",
        "EVAL_SIMULATOR_BASE_URL": "https://sim.example.com",
        "EVAL_SIMULATOR_API_KEY": "sim-key",
        "EVAL_SIMULATOR_PROTOCOL": "anthropic_messages",
    }
    sim_cfg = resolve_simulator_config(env)
    judge_cfg = resolve_judge_config(env)

    assert sim_cfg.model == "sim-model"
    assert sim_cfg.base_url == "https://sim.example.com"
    assert sim_cfg.api_key == "sim-key"
    assert sim_cfg.protocol == "anthropic_messages"

    assert judge_cfg.model == "judge-default"
    assert judge_cfg.base_url == "https://judge.example.com/v1"
    assert judge_cfg.api_key == "judge-key"
    assert judge_cfg.protocol == "openai_chat_completions"


def test_resolve_simulator_config_falls_back_to_eval_judge_when_unset() -> None:
    env = {
        **_LOCAL_ENV,
        "EVAL_JUDGE_MODEL": "judge-default",
        "EVAL_JUDGE_BASE_URL": "https://judge.example.com/v1",
        "EVAL_JUDGE_API_KEY": "judge-key",
        "EVAL_JUDGE_PROTOCOL": "anthropic_messages",
    }
    assert resolve_simulator_config(env) == resolve_judge_config(env)

    with pytest.raises(RkbEvalError) as exc_info:
        resolve_simulator_config(
            {
                "EVAL_JUDGE_MODEL": "judge-default",
                "EVAL_JUDGE_BASE_URL": "http://127.0.0.1:8080/v1",
            }
        )
    assert exc_info.value.code == "RKB_EVAL_PROVIDER_ERROR"


@pytest.mark.parametrize(
    ("sim_model", "expected_model"),
    [
        ("sim-alt-model", "sim-alt-model"),
        ("", "judge-default"),
        ("   ", "judge-default"),
    ],
)
def test_resolve_simulator_config_partial_and_whitespace_fallback(
    sim_model: str,
    expected_model: str,
) -> None:
    env = {
        **_LOCAL_ENV,
        "EVAL_JUDGE_MODEL": "judge-default",
        "EVAL_JUDGE_BASE_URL": "https://judge.example.com/v1",
        "EVAL_JUDGE_API_KEY": "judge-key",
        "EVAL_SIMULATOR_MODEL": sim_model,
    }
    cfg = resolve_simulator_config(env)
    assert cfg.model == expected_model
    assert cfg.base_url == "https://judge.example.com/v1"
    assert cfg.api_key == "judge-key"
    assert cfg.protocol == "openai_chat_completions"


def test_resolve_simulator_config_blocks_invalid_protocol_and_missing_nonlocal_key() -> None:
    with pytest.raises(RkbEvalError) as exc_proto:
        resolve_simulator_config(
            {
                **_LOCAL_ENV,
                "EVAL_JUDGE_MODEL": "judge-default",
                "EVAL_JUDGE_BASE_URL": "http://127.0.0.1:8080/v1",
                "EVAL_SIMULATOR_PROTOCOL": "grpc_invalid",
            }
        )
    assert exc_proto.value.code == "RKB_EVAL_PROVIDER_ERROR"

    with pytest.raises(RkbEvalError) as exc_nonlocal_key:
        resolve_simulator_config(
            {
                **_LOCAL_ENV,
                "EVAL_JUDGE_MODEL": "judge-default",
                "EVAL_JUDGE_BASE_URL": "http://127.0.0.1:8080/v1",
                "EVAL_SIMULATOR_BASE_URL": "https://sim.example.com/v1",
            }
        )
    assert exc_nonlocal_key.value.code == "RKB_EVAL_PROVIDER_ERROR"


def test_resolve_simulator_config_same_host_falls_back_to_judge_api_key() -> None:
    cfg_unset = resolve_simulator_config(
        {
            **_LOCAL_ENV,
            "EVAL_JUDGE_MODEL": "judge-default",
            "EVAL_JUDGE_BASE_URL": "https://Judge.Example.com/v1",
            "EVAL_JUDGE_API_KEY": "judge-secret",
        }
    )
    assert cfg_unset.api_key == "judge-secret"

    cfg_same_host = resolve_simulator_config(
        {
            **_LOCAL_ENV,
            "EVAL_JUDGE_MODEL": "judge-default",
            "EVAL_JUDGE_BASE_URL": "https://Judge.Example.com/v1",
            "EVAL_JUDGE_API_KEY": "judge-secret",
            "EVAL_SIMULATOR_BASE_URL": "https://judge.example.com/v2",
        }
    )
    assert cfg_same_host.api_key == "judge-secret"


def test_resolve_simulator_config_cross_host_non_local_does_not_leak_judge_key() -> None:
    with pytest.raises(RkbEvalError) as exc_info:
        resolve_simulator_config(
            {
                **_LOCAL_ENV,
                "EVAL_JUDGE_MODEL": "judge-default",
                "EVAL_JUDGE_BASE_URL": "https://judge.example.com/v1",
                "EVAL_JUDGE_API_KEY": "judge-secret",
                "EVAL_SIMULATOR_BASE_URL": "https://sim.other.example.com/v1",
            }
        )
    assert exc_info.value.code == "RKB_EVAL_PROVIDER_ERROR"


def test_resolve_simulator_config_cross_host_local_uses_empty_api_key() -> None:
    cfg = resolve_simulator_config(
        {
            **_LOCAL_ENV,
            "EVAL_JUDGE_MODEL": "judge-default",
            "EVAL_JUDGE_BASE_URL": "https://judge.example.com/v1",
            "EVAL_JUDGE_API_KEY": "judge-secret",
            "EVAL_SIMULATOR_BASE_URL": "http://127.0.0.1:9999/v1",
            "EVAL_SIMULATOR_API_KEY": "   ",
        }
    )
    assert cfg.api_key == ""


def test_rkb_eval_error_supports_empty_prompt_code() -> None:
    err = RkbEvalError("RKB_EVAL_EMPTY_PROMPT", "prompt must not be blank")
    assert err.code == "RKB_EVAL_EMPTY_PROMPT"
    assert err.message == "prompt must not be blank"
