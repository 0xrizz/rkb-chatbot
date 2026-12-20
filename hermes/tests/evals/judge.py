from __future__ import annotations

import asyncio
import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

try:
    from deepeval.models import DeepEvalBaseLLM as _DeepEvalBaseLLM  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - default offline venv has no deepeval

    class _DeepEvalBaseLLM:  # type: ignore[no-redef]
        def __init__(self, model: str | None = None, *args: Any, **kwargs: Any) -> None:
            _ = (args, kwargs)
            self.model_name = model or ""


_SESSION_ID_RE = re.compile(r"^rkb:tg:eval-de-[a-z0-9-]+$")
_SEGMENT_RE = re.compile(r"^[a-z0-9-]+$")
_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*\n?(.*?)\n?\s*```\s*$", re.DOTALL | re.IGNORECASE)


class RkbEvalError(RuntimeError):
    """Structured evaluation error with deterministic RKB_EVAL_* code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


@dataclass(frozen=True)
class JudgeConfig:
    model: str
    base_url: str
    api_key: str


def _first_non_empty(env: Mapping[str, str], *keys: str) -> str:
    for key in keys:
        val = env.get(key, "").strip()
        if val:
            return val
    return ""


def resolve_judge_config(env: Mapping[str, str] | None = None) -> JudgeConfig:
    """Resolve judge LLM config, preferring EVAL_JUDGE_* over ROUTER_*."""
    source = os.environ if env is None else env
    model = _first_non_empty(source, "EVAL_JUDGE_MODEL", "ROUTER_MODEL")
    base_url = _first_non_empty(source, "EVAL_JUDGE_BASE_URL", "ROUTER_BASE_URL")
    api_key = _first_non_empty(source, "EVAL_JUDGE_API_KEY", "ROUTER_API_KEY")

    if not model or not base_url:
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            "Missing judge model or base_url (set EVAL_JUDGE_* or ROUTER_*)",
        )
    return JudgeConfig(model=model, base_url=base_url, api_key=api_key)


def assert_local_only_env(env: Mapping[str, str] | None = None) -> None:
    """Ensure DeepEval telemetry is opted out and no Confident Cloud key is set."""
    source = os.environ if env is None else env
    if source.get("DEEPEVAL_TELEMETRY_OPT_OUT", "").strip() != "1":
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            "DEEPEVAL_TELEMETRY_OPT_OUT must be '1' for local-only evals",
        )
    if source.get("CONFIDENT_API_KEY", "").strip():
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            "CONFIDENT_API_KEY must be unset/empty for local-only evals",
        )


def make_eval_session_id(suite: str, case_id: str, run_id: str) -> str:
    """Build a synthetic eval session ID matching ^rkb:tg:eval-de-[a-z0-9-]+$."""
    if suite != "de":
        raise ValueError(f"Unsupported suite {suite!r}; expected 'de'")
    if not _SEGMENT_RE.fullmatch(case_id) or not _SEGMENT_RE.fullmatch(run_id):
        raise ValueError(
            f"case_id ({case_id!r}) and run_id ({run_id!r}) must match ^[a-z0-9-]+$"
        )
    session_id = f"rkb:tg:eval-{suite}-{case_id}-{run_id}"
    if not _SESSION_ID_RE.fullmatch(session_id):
        raise ValueError(f"Invalid eval session id: {session_id!r}")
    return session_id


def _strip_json_fences(raw: str) -> str:
    text = raw.strip()
    match = _FENCE_RE.match(text)
    if match:
        text = match.group(1).strip()
    if not text.startswith("{"):
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            text = text[start : end + 1]
    return text


def _validate_with_schema(raw_content: str, schema: type[Any]) -> Any:
    cleaned = _strip_json_fences(raw_content)
    if not cleaned:
        raise RkbEvalError("RKB_EVAL_JUDGE_SCHEMA_ERROR", "Empty judge response")
    try:
        if hasattr(schema, "model_validate_json"):
            return schema.model_validate_json(cleaned)
        parsed = json.loads(cleaned)
        if hasattr(schema, "model_validate"):
            return schema.model_validate(parsed)
        return schema(**parsed)
    except RkbEvalError:
        raise
    except Exception as exc:
        raise RkbEvalError(
            "RKB_EVAL_JUDGE_SCHEMA_ERROR",
            f"Judge response failed schema validation: {exc}",
        ) from exc


class RkbJudgeLLM(_DeepEvalBaseLLM):
    """Local OpenAI-compatible DeepEval judge adapter using urllib.request."""

    def __init__(
        self,
        config: JudgeConfig | None = None,
        *,
        timeout: float = 60.0,
        max_retries: int = 2,
    ) -> None:
        self._config = config if config is not None else resolve_judge_config()
        self.timeout = timeout
        self.max_retries = max_retries
        super().__init__(model=self._config.model)

    def get_model_name(self) -> str:
        return self._config.model

    def load_model(self) -> RkbJudgeLLM:
        return self

    def _post_chat_completion(self, prompt: str) -> str:
        url = f"{self._config.base_url.rstrip('/')}/chat/completions"
        headers = {"Content-Type": "application/json"}
        if self._config.api_key:
            headers["Authorization"] = f"Bearer {self._config.api_key}"
        body = json.dumps(
            {
                "model": self._config.model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.0,
            }
        ).encode("utf-8")

        for attempt in range(self.max_retries + 1):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                choices = payload.get("choices") or []
                content = choices[0]["message"]["content"]
                if not isinstance(content, str):
                    raise RkbEvalError(
                        "RKB_EVAL_JUDGE_SCHEMA_ERROR",
                        "Judge completion content is not a string",
                    )
                return content
            except urllib.error.HTTPError as exc:
                code = exc.code
                exc.close()
                if code == 429:
                    if attempt < self.max_retries:
                        time.sleep(0.5 * (attempt + 1))
                        continue
                    raise RkbEvalError(
                        "RKB_EVAL_RATE_LIMITED",
                        f"Judge provider returned HTTP 429 after {attempt + 1} attempts",
                    ) from exc
                if code == 504:
                    if attempt < self.max_retries:
                        time.sleep(0.5 * (attempt + 1))
                        continue
                    raise RkbEvalError(
                        "RKB_EVAL_UPSTREAM_TIMEOUT",
                        f"Judge provider returned HTTP 504 after {attempt + 1} attempts",
                    ) from exc
                raise RkbEvalError(
                    "RKB_EVAL_PROVIDER_ERROR",
                    f"Judge provider HTTP {code}",
                ) from exc
            except TimeoutError as exc:
                if attempt < self.max_retries:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                raise RkbEvalError(
                    "RKB_EVAL_UPSTREAM_TIMEOUT",
                    f"Judge request timed out after {attempt + 1} attempts",
                ) from exc
            except urllib.error.URLError as exc:
                if isinstance(exc.reason, TimeoutError):
                    if attempt < self.max_retries:
                        time.sleep(0.5 * (attempt + 1))
                        continue
                    raise RkbEvalError(
                        "RKB_EVAL_UPSTREAM_TIMEOUT",
                        f"Judge request timed out after {attempt + 1} attempts",
                    ) from exc
                raise RkbEvalError(
                    "RKB_EVAL_PROVIDER_ERROR",
                    f"Judge transport error: {exc.reason}",
                ) from exc
            except RkbEvalError:
                raise
            except (KeyError, IndexError, TypeError, json.JSONDecodeError) as exc:
                raise RkbEvalError(
                    "RKB_EVAL_JUDGE_SCHEMA_ERROR",
                    f"Malformed provider response envelope: {exc}",
                ) from exc

        raise RkbEvalError("RKB_EVAL_PROVIDER_ERROR", "Exhausted judge retries")

    def generate(self, prompt: str, schema: type[Any] | None = None) -> Any:
        content = self._post_chat_completion(prompt)
        if schema is None:
            return content
        return _validate_with_schema(content, schema)

    async def a_generate(self, prompt: str, schema: type[Any] | None = None) -> Any:
        return await asyncio.to_thread(self.generate, prompt, schema)
