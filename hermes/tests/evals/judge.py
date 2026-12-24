from __future__ import annotations

import asyncio
import ipaddress
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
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

_ALLOWED_PROTOCOLS = frozenset({"openai_chat_completions", "anthropic_messages"})
_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_RKB_INTERNAL_NET = ipaddress.ip_network("172.28.10.0/24")
_ANTHROPIC_VERSION = "2023-06-01"
_DEFAULT_MAX_TOKENS = 2048
_RATE_LIMIT_MAX_ATTEMPTS = 5
_RATE_LIMIT_MAX_DELAY_SECONDS = 30.0


def _parse_retry_after_delay(headers: Any, attempt: int) -> float:
    raw: Any = None
    if headers is not None and hasattr(headers, "get"):
        raw = headers.get("Retry-After")
        if raw is None and hasattr(headers, "items"):
            for key, value in headers.items():
                if str(key).lower() == "retry-after":
                    raw = value
                    break
    if isinstance(raw, (int, float)):
        parsed = float(raw)
        if math.isfinite(parsed) and parsed >= 0:
            return min(parsed, _RATE_LIMIT_MAX_DELAY_SECONDS)
    elif isinstance(raw, str):
        text = raw.strip()
        if text:
            try:
                parsed = float(text)
            except ValueError:
                parsed = math.nan
            if math.isfinite(parsed) and parsed >= 0:
                return min(parsed, _RATE_LIMIT_MAX_DELAY_SECONDS)
    return min(0.5 * (2**attempt), _RATE_LIMIT_MAX_DELAY_SECONDS)

# Allowlist-first deterministic Indonesian PII redaction patterns.
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_ORDER_ID_RE = re.compile(
    r"\b(?:RKB-(?!(?:ARG|ROB|BLD|DRP)-)|INV-)[A-Z0-9]+(?:-[A-Z0-9]+)*\b",
    re.IGNORECASE,
)
_PAYMENT_REF_RE = re.compile(
    r"(\b(?:rekening|rek|virtual\s+account|va|transfer|qris|kartu|card|"
    r"e-?wallet|gopay|ovo|dana|shopeepay|bca|bni|bri|mandiri|bsi|ref(?:erensi)?)"
    r"\s*[:#.\-]?\s*)(?:\d[\s\-]?){9,18}\d",
    re.IGNORECASE,
)
_PHONE_RE = re.compile(r"(?<!\w)(?:\+?62|0)[\s\-]?8(?:[\s\-]?\d){7,12}(?!\w)")
_ADDRESS_RE = re.compile(
    r"\b(?:Jl\.|Jalan|RT/?RW|Kec\.|Kab\.|Desa)\s+[^\n,;]+",
    re.IGNORECASE,
)
_PERSON_RE = re.compile(
    r"(\b(?:a\.n\.|atas\s+nama|penerima\s*:)\s*)"
    r"([A-Z][A-Za-z.'\-]*(?:\s+[A-Z][A-Za-z.'\-]*){0,3})",
    re.IGNORECASE,
)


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
    protocol: str = "openai_chat_completions"
    same_family_override: bool = False
    router_model: str = ""


def is_local_judge_host(base_url: str) -> bool:
    """Return True only for loopback or rkb_internal (172.28.10.0/24) hosts.

    Malformed URLs (hostname is None) fail closed as non-local.
    """
    if not isinstance(base_url, str) or not base_url.strip():
        return False
    try:
        parsed = urllib.parse.urlparse(base_url.strip())
    except ValueError:
        return False
    hostname = parsed.hostname
    if not hostname:
        return False
    normalized = hostname.lower()
    if normalized in _LOCAL_HOSTS:
        return True
    try:
        addr = ipaddress.ip_address(normalized)
    except ValueError:
        return False
    return isinstance(addr, ipaddress.IPv4Address) and addr in _RKB_INTERNAL_NET


def scrub_indonesian_pii(text: str, base_url: str) -> str:
    """Deterministically scrub Indonesian PII before any non-local HTTP egress."""
    if not isinstance(text, str) or not text.strip():
        raise RkbEvalError(
            "RKB_EVAL_PII_SCRUB_ERROR",
            "Judge input text must be a non-empty string",
        )
    if is_local_judge_host(base_url):
        return text
    try:
        redacted = _EMAIL_RE.sub("[Email]", text)
        redacted = _ORDER_ID_RE.sub("[OrderId]", redacted)
        redacted = _PAYMENT_REF_RE.sub(r"\1[PaymentRef]", redacted)
        redacted = _PHONE_RE.sub("[Phone]", redacted)
        redacted = _ADDRESS_RE.sub("[Address]", redacted)
        redacted = _PERSON_RE.sub(r"\1[Person]", redacted)
        return redacted
    except RkbEvalError:
        raise
    except Exception as exc:
        raise RkbEvalError(
            "RKB_EVAL_PII_SCRUB_ERROR",
            f"Indonesian PII scrubber failed: {exc}",
        ) from exc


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


def resolve_judge_config(env: Mapping[str, str] | None = None) -> JudgeConfig:
    """Resolve judge LLM config fail-closed with cross-family separation guard."""
    source = os.environ if env is None else env
    assert_local_only_env(source)

    protocol = source.get("EVAL_JUDGE_PROTOCOL", "").strip() or "openai_chat_completions"
    if protocol not in _ALLOWED_PROTOCOLS:
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            f"Unsupported EVAL_JUDGE_PROTOCOL: {protocol!r}",
        )

    allow_same_family = source.get("ALLOW_SAME_FAMILY_JUDGE", "").strip() == "1"
    eval_model = source.get("EVAL_JUDGE_MODEL", "").strip()
    eval_base_url = source.get("EVAL_JUDGE_BASE_URL", "").strip()
    eval_api_key = source.get("EVAL_JUDGE_API_KEY", "").strip()
    router_model = source.get("ROUTER_MODEL", "").strip()
    router_base_url = source.get("ROUTER_BASE_URL", "").strip()
    router_api_key = source.get("ROUTER_API_KEY", "").strip()

    if not eval_model:
        if not allow_same_family:
            if router_model or router_base_url:
                raise RkbEvalError(
                    "RKB_EVAL_SAME_FAMILY_JUDGE",
                    "Refusing silent fallback to ROUTER_* without ALLOW_SAME_FAMILY_JUDGE=1",
                )
            raise RkbEvalError(
                "RKB_EVAL_PROVIDER_ERROR",
                "Missing EVAL_JUDGE_MODEL",
            )
        model = router_model
    else:
        if router_model and eval_model.lower() == router_model.lower() and not allow_same_family:
            raise RkbEvalError(
                "RKB_EVAL_SAME_FAMILY_JUDGE",
                f"EVAL_JUDGE_MODEL ({eval_model!r}) matches ROUTER_MODEL without ALLOW_SAME_FAMILY_JUDGE=1",
            )
        model = eval_model

    base_url = eval_base_url or router_base_url
    api_key = eval_api_key or router_api_key

    if not model or not base_url:
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            "Missing judge model or base_url",
        )
    if not is_local_judge_host(base_url) and not api_key and not allow_same_family:
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            "Missing EVAL_JUDGE_API_KEY for non-local judge base_url",
        )

    return JudgeConfig(
        model=model,
        base_url=base_url,
        api_key=api_key,
        protocol=protocol,
        same_family_override=allow_same_family,
        router_model=router_model,
    )


def resolve_simulator_config(env: Mapping[str, str] | None = None) -> JudgeConfig:
    """Resolve optional EVAL_SIMULATOR_* config, falling back to EVAL_JUDGE_*."""
    source = os.environ if env is None else env
    base = resolve_judge_config(source)

    protocol = source.get("EVAL_SIMULATOR_PROTOCOL", "").strip() or base.protocol
    if protocol not in _ALLOWED_PROTOCOLS:
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            f"Unsupported EVAL_SIMULATOR_PROTOCOL: {protocol!r}",
        )

    model = source.get("EVAL_SIMULATOR_MODEL", "").strip() or base.model
    base_url = source.get("EVAL_SIMULATOR_BASE_URL", "").strip() or base.base_url
    sim_api_key = source.get("EVAL_SIMULATOR_API_KEY", "").strip()
    sim_netloc = urllib.parse.urlparse(base_url).netloc.lower()
    judge_netloc = urllib.parse.urlparse(base.base_url).netloc.lower()
    if sim_api_key:
        api_key = sim_api_key
    elif sim_netloc and sim_netloc == judge_netloc:
        api_key = base.api_key
    else:
        api_key = ""

    if not is_local_judge_host(base_url) and not api_key and not base.same_family_override:
        raise RkbEvalError(
            "RKB_EVAL_PROVIDER_ERROR",
            "Missing EVAL_SIMULATOR_API_KEY for non-local simulator base_url",
        )

    return JudgeConfig(
        model=model,
        base_url=base_url,
        api_key=api_key,
        protocol=protocol,
        same_family_override=base.same_family_override,
        router_model=base.router_model,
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
    """Stdlib-only DeepEval judge adapter with pre-egress PII scrubbing."""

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

    def _scrub_prompt(self, prompt: str) -> str:
        try:
            return scrub_indonesian_pii(prompt, self._config.base_url)
        except RkbEvalError:
            raise
        except Exception as exc:
            raise RkbEvalError(
                "RKB_EVAL_PII_SCRUB_ERROR",
                f"Indonesian PII scrubber failed: {exc}",
            ) from exc

    def _execute_json_post(
        self,
        url: str,
        headers: dict[str, str],
        payload: dict[str, Any],
        extract_content: Callable[[dict[str, Any]], str],
    ) -> str:
        body = json.dumps(payload).encode("utf-8")
        retryable_http_errors = {
            429: "RKB_EVAL_RATE_LIMITED",
            500: "RKB_EVAL_PROVIDER_TRANSIENT",
            502: "RKB_EVAL_PROVIDER_TRANSIENT",
            503: "RKB_EVAL_PROVIDER_TRANSIENT",
            504: "RKB_EVAL_UPSTREAM_TIMEOUT",
        }

        max_429_attempts = max(self.max_retries + 1, _RATE_LIMIT_MAX_ATTEMPTS)

        for attempt in range(max_429_attempts):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    response_payload = json.loads(resp.read().decode("utf-8"))
                return extract_content(response_payload)
            except urllib.error.HTTPError as exc:
                code = exc.code
                exc_headers = exc.headers
                exc.close()
                error_code = retryable_http_errors.get(code)
                if error_code is None:
                    raise RkbEvalError(
                        "RKB_EVAL_PROVIDER_ERROR",
                        f"Judge provider HTTP {code}",
                    ) from exc
                if code == 429:
                    if attempt < max_429_attempts - 1:
                        time.sleep(_parse_retry_after_delay(exc_headers, attempt))
                        continue
                elif attempt < self.max_retries:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                raise RkbEvalError(
                    error_code,
                    f"Judge provider returned HTTP {code} after {attempt + 1} attempts",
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
                if attempt < self.max_retries:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                if isinstance(exc.reason, TimeoutError):
                    raise RkbEvalError(
                        "RKB_EVAL_UPSTREAM_TIMEOUT",
                        f"Judge request timed out after {attempt + 1} attempts",
                    ) from exc
                raise RkbEvalError(
                    "RKB_EVAL_NETWORK_ERROR",
                    f"Judge transport error after {attempt + 1} attempts: {exc.reason}",
                ) from exc
            except RkbEvalError:
                raise
            except (KeyError, IndexError, TypeError, json.JSONDecodeError) as exc:
                raise RkbEvalError(
                    "RKB_EVAL_JUDGE_SCHEMA_ERROR",
                    f"Malformed provider response envelope: {exc}",
                ) from exc

        raise RkbEvalError("RKB_EVAL_PROVIDER_ERROR", "Exhausted judge retries")

    def _post_chat_completion(self, prompt: str) -> str:
        scrubbed = self._scrub_prompt(prompt)
        url = f"{self._config.base_url.rstrip('/')}/chat/completions"
        headers = {"Content-Type": "application/json"}
        if self._config.api_key:
            headers["Authorization"] = f"Bearer {self._config.api_key}"
        payload = {
            "model": self._config.model,
            "messages": [{"role": "user", "content": scrubbed}],
            "temperature": 0.0,
            "max_tokens": _DEFAULT_MAX_TOKENS,
        }

        def _extract(data: dict[str, Any]) -> str:
            choices = data.get("choices") or []
            content = choices[0]["message"]["content"]
            if not isinstance(content, str):
                raise RkbEvalError(
                    "RKB_EVAL_JUDGE_SCHEMA_ERROR",
                    "Judge completion content is not a string",
                )
            return content

        return self._execute_json_post(url, headers, payload, _extract)

    def _post_anthropic_messages(self, prompt: str) -> str:
        scrubbed = self._scrub_prompt(prompt)
        base = self._config.base_url.rstrip("/")
        url = f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"
        headers = {
            "Content-Type": "application/json",
            "anthropic-version": _ANTHROPIC_VERSION,
        }
        if self._config.api_key:
            headers["x-api-key"] = self._config.api_key
        payload = {
            "model": self._config.model,
            "max_tokens": _DEFAULT_MAX_TOKENS,
            "temperature": 0.0,
            "messages": [{"role": "user", "content": scrubbed}],
        }

        def _extract(data: dict[str, Any]) -> str:
            blocks = data.get("content") or []
            text = blocks[0]["text"]
            if not isinstance(text, str):
                raise RkbEvalError(
                    "RKB_EVAL_JUDGE_SCHEMA_ERROR",
                    "Judge message content[0].text is not a string",
                )
            return text

        return self._execute_json_post(url, headers, payload, _extract)

    def generate(self, prompt: str, schema: type[Any] | None = None) -> Any:
        if self._config.protocol == "anthropic_messages":
            content = self._post_anthropic_messages(prompt)
        else:
            content = self._post_chat_completion(prompt)
        if schema is None:
            return content
        return _validate_with_schema(content, schema)

    async def a_generate(self, prompt: str, schema: type[Any] | None = None) -> Any:
        return await asyncio.to_thread(self.generate, prompt, schema=schema)
