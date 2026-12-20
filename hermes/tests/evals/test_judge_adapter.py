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

from hermes.tests.evals.judge import (  # noqa: E402
    JudgeConfig,
    RkbEvalError,
    RkbJudgeLLM,
    assert_local_only_env,
    make_eval_session_id,
    resolve_judge_config,
)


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


def test_resolve_judge_config_prefers_eval_judge_and_falls_back_to_router() -> None:
    cfg = resolve_judge_config(
        {
            "EVAL_JUDGE_MODEL": "judge-model",
            "EVAL_JUDGE_BASE_URL": "https://judge.local/v1",
            "EVAL_JUDGE_API_KEY": "judge-key",
            "ROUTER_MODEL": "router-model",
            "ROUTER_BASE_URL": "https://router.local/v1",
            "ROUTER_API_KEY": "router-key",
        }
    )
    assert cfg == JudgeConfig(
        model="judge-model",
        base_url="https://judge.local/v1",
        api_key="judge-key",
    )

    fallback = resolve_judge_config(
        {
            "EVAL_JUDGE_MODEL": "",
            "EVAL_JUDGE_BASE_URL": "   ",
            "EVAL_JUDGE_API_KEY": "",
            "ROUTER_MODEL": "router-model",
            "ROUTER_BASE_URL": "https://router.local/v1",
            "ROUTER_API_KEY": "router-key",
        }
    )
    assert fallback == JudgeConfig(
        model="router-model",
        base_url="https://router.local/v1",
        api_key="router-key",
    )

    with pytest.raises(RkbEvalError) as exc_info:
        resolve_judge_config({"EVAL_JUDGE_MODEL": "", "ROUTER_BASE_URL": ""})
    assert exc_info.value.code == "RKB_EVAL_PROVIDER_ERROR"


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

    for status_code, expected_code in (
        (429, "RKB_EVAL_RATE_LIMITED"),
        (504, "RKB_EVAL_UPSTREAM_TIMEOUT"),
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
        assert calls == 3
