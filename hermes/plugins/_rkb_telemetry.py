"""Redacted OTel GenAI stdout telemetry helper for RKB Hermes plugins and hooks."""

from __future__ import annotations

import hashlib
import json
import math
import os
import sys
from datetime import UTC, datetime
from typing import Any

from ._rkb_shared import EVAL_SESSION_ID_RE, SESSION_ID_RE

ANONYMOUS_SESSION_HASH = "anonymous0000000"
BUDGET_THRESHOLD_MS = 800.0
_DEFAULT_SALT = "rkb-hermes-default-salt"
_VALID_OPERATIONS = frozenset({"chat", "retrieval", "execute_tool", "invoke_agent"})


def hash_session_id(session_id: str | None) -> str:
    """Return a 16-char salted SHA-256 hex digest of session ID, or anonymous fallback."""
    if not isinstance(session_id, str):
        return ANONYMOUS_SESSION_HASH
    match = SESSION_ID_RE.match(session_id)
    if match is not None:
        preimage_id = match.group(1)
    else:
        eval_match = EVAL_SESSION_ID_RE.match(session_id)
        if eval_match is None:
            return ANONYMOUS_SESSION_HASH
        preimage_id = f"eval:{eval_match.group(1)}"
    salt = os.environ.get("RKB_TELEMETRY_SALT") or _DEFAULT_SALT
    digest = hashlib.sha256(f"{salt}:{preimage_id}".encode("utf-8")).hexdigest()
    return digest[:16]


def _coerce_duration_ms(duration_ms: float) -> float:
    if isinstance(duration_ms, bool) or not isinstance(duration_ms, int | float):
        raise ValueError("duration_ms must be numeric")
    value = float(duration_ms)
    if not math.isfinite(value) or value < 0.0:
        raise ValueError("duration_ms must be finite and non-negative")
    return value


def _write_stdout_line(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, separators=(",", ":"), ensure_ascii=True)
    sys.stdout.write(f"{line}\n")
    sys.stdout.flush()


def emit_otel_event(
    operation: str,
    session_id: str | None,
    duration_ms: float,
    *,
    model: str | None = None,
    input_tokens: int | None = None,
    output_tokens: int | None = None,
    finish_reasons: list[str] | tuple[str, ...] | None = None,
    hook_name: str | None = None,
    wiki_abstained: bool | None = None,
    handoff_admin: bool | None = None,
) -> dict[str, Any]:
    """Emit a single-line redacted RkbOtelGenAiLogEvent JSON record to stdout."""
    try:
        numeric_duration = _coerce_duration_ms(duration_ms)
        op_name = operation if operation in _VALID_OPERATIONS else "chat"
        event: dict[str, Any] = {
            "timestamp": datetime.now(UTC).isoformat(),
            "gen_ai.operation.name": op_name,
            "rkb.session_hash": hash_session_id(session_id),
            "rkb.hook.duration_ms": numeric_duration,
            "rkb.budget_breached": numeric_duration >= BUDGET_THRESHOLD_MS,
        }
        if isinstance(model, str) and model:
            event["gen_ai.request.model"] = model
        if isinstance(input_tokens, int) and not isinstance(input_tokens, bool) and input_tokens >= 0:
            event["gen_ai.usage.input_tokens"] = input_tokens
        if isinstance(output_tokens, int) and not isinstance(output_tokens, bool) and output_tokens >= 0:
            event["gen_ai.usage.output_tokens"] = output_tokens
        if isinstance(finish_reasons, (list, tuple)):
            event["gen_ai.response.finish_reasons"] = [str(reason) for reason in finish_reasons]
        if isinstance(hook_name, str) and hook_name:
            event["rkb.hook.name"] = hook_name
        if isinstance(wiki_abstained, bool):
            event["rkb.wiki.abstained"] = wiki_abstained
        if isinstance(handoff_admin, bool):
            event["rkb.handoff_admin"] = handoff_admin

        _write_stdout_line(event)
        return event
    except Exception:
        fallback: dict[str, Any] = {
            "timestamp": datetime.now(UTC).isoformat(),
            "gen_ai.operation.name": "chat",
            "rkb.session_hash": ANONYMOUS_SESSION_HASH,
            "rkb.hook.duration_ms": 0.0,
            "rkb.budget_breached": False,
        }
        try:
            _write_stdout_line(fallback)
        except Exception:
            pass
        return fallback
