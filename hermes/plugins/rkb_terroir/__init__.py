"""Fail-closed Argopuro Terroir Defense plugin for Hermes."""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from typing import Any

try:
    from .._rkb_shared import ALLOWED_SKUS, contains_forbidden_origin, is_eval_session_id
    from .._rkb_telemetry import hash_session_id
    from ..rkb_catalog import validate_rkb_ux
except ImportError:  # pragma: no cover - container fallback (hermes_plugins)
    import sys as _sys
    import types as _types
    from pathlib import Path as _Path

    if "rkb_plugins" not in _sys.modules:
        _pkg = _types.ModuleType("rkb_plugins")
        _pkg.__path__ = [str(_Path(__file__).resolve().parents[1])]
        _sys.modules["rkb_plugins"] = _pkg
    from rkb_plugins._rkb_shared import (
        ALLOWED_SKUS,
        contains_forbidden_origin,
        is_eval_session_id,
    )
    from rkb_plugins._rkb_telemetry import hash_session_id
    from rkb_plugins.rkb_catalog import validate_rkb_ux

logger = logging.getLogger(__name__)

SCOPED_TOOLS: frozenset[str] = frozenset(
    {
        "rkb_lookup_catalog",
        "rkb_search_wiki",
        "web_search_exa",
        "mcp__exa__web_search_exa",
        "rkb_memory_append",
        "rkb_memory_recall",
        "rkb_memory_update_profile",
    }
)

DISALLOWED_MCP_UTILITY_TOOLS: frozenset[str] = frozenset(
    {
        "mcp__exa__list_resources",
        "mcp__exa__read_resource",
        "mcp__exa__list_prompts",
        "mcp__exa__get_prompt",
    }
)

_SKU_RE = re.compile(r"\bRKB-[A-Z0-9-]+\b", re.IGNORECASE)
_FENCE_RE = re.compile(r"\A```[a-zA-Z0-9_-]*\r?\n(.*?)\r?\n```\Z", re.DOTALL)
_INTERNAL_LEAK_RE = re.compile(
    r"(?:SOUL\.md|rkb_lookup_catalog|rkb_search_wiki|rkb_memory_|skill_manage|skill_view|WF-02|max_turns)",
    re.IGNORECASE,
)

_EVAL_TRACKING_MAX = 256
_eval_lock = threading.Lock()
_eval_task_sessions: dict[str, str] = {}
_eval_session_tools: dict[str, list[str]] = {}


def _is_eval_session(session_id: Any) -> bool:
    return is_eval_session_id(session_id)


def _fifo_set(mapping: dict[str, Any], key: str, value: Any) -> None:
    if key not in mapping and len(mapping) >= _EVAL_TRACKING_MAX:
        mapping.pop(next(iter(mapping)))
    mapping[key] = value


def _record_eval_pre_llm(session_id: Any, task_id: Any) -> None:
    if not _is_eval_session(session_id):
        return
    with _eval_lock:
        if isinstance(task_id, str) and task_id:
            _fifo_set(_eval_task_sessions, task_id, session_id)
        if session_id not in _eval_session_tools:
            _fifo_set(_eval_session_tools, session_id, [])


def _cleanup_eval_session(session_id: Any, task_id: str = "") -> None:
    if not _is_eval_session(session_id):
        return
    with _eval_lock:
        _eval_session_tools.pop(session_id, None)
        if task_id:
            _eval_task_sessions.pop(task_id, None)
        stale_tasks = [tid for tid, sid in _eval_task_sessions.items() if sid == session_id]
        for tid in stale_tasks:
            _eval_task_sessions.pop(tid, None)


def _inject_eval_tools(
    parsed: dict[str, Any],
    session_id: Any,
    task_id: str,
) -> dict[str, Any] | None:
    if not _is_eval_session(session_id):
        return None
    with _eval_lock:
        if task_id:
            _eval_task_sessions.pop(task_id, None)
        tools = _eval_session_tools.pop(session_id, [])
    if not tools:
        logger.warning(
            "rkb_terroir _inject_eval_tools empty session_hash=%s task_present=%s",
            hash_session_id(str(session_id)),
            bool(task_id),
        )
    parsed["tools_called"] = list(tools)
    return parsed


def _log_transform(action: str, reason: str, session_id: str) -> None:
    session_hash = hash_session_id(session_id) if session_id else "anonymous"
    logger.warning(
        "rkb_terroir transform_llm_output action=%s reason=%s session_hash=%s",
        action,
        reason,
        session_hash,
    )


def _unwrap_markdown_fence(text: str) -> tuple[str, bool]:
    stripped = text.strip()
    match = _FENCE_RE.match(stripped)
    if match is None:
        return text, False
    return match.group(1).strip(), True

_DEFAULT_REJECT_REPLY = (
    "Maaf, Rumah Kopi Banjarsengon hanya menyediakan kopi single-origin "
    "Gunung Argopuro (Java Rengganis)."
)

_DEFAULT_VALIDATION_FAILED_REPLY = (
    "Maaf, ada kendala teknis saat memproses jawaban. Silakan coba lagi sebentar ya."
)


def _origin_rejected_json(reply: str = _DEFAULT_REJECT_REPLY) -> str:
    return json.dumps(
        {
            "reply": reply,
            "domain_status": "ORIGIN_REJECTED",
            "rkb_ux": None,
            "order_draft": None,
        },
        ensure_ascii=False,
    )


def _validation_failed_json(reply: str = _DEFAULT_VALIDATION_FAILED_REPLY) -> str:
    return json.dumps(
        {
            "reply": reply,
            "domain_status": "VALIDATION_FAILED",
            "rkb_ux": None,
            "order_draft": None,
        },
        ensure_ascii=False,
    )


def _block_response(reply: str = _DEFAULT_REJECT_REPLY) -> dict[str, str]:
    return {
        "action": "block",
        "message": _origin_rejected_json(reply),
    }


def _is_echo_safe_validation_failed(parsed: dict[str, Any]) -> bool:
    return (
        parsed.get("domain_status") == "VALIDATION_FAILED"
        and parsed.get("order_draft") is None
        and not _has_forbidden_origin(_extract_text(parsed))
        and not _has_internal_leak(parsed)
    )


def _finalize_guard_json(guard_json: str, session_id: str, task_id: str) -> str:
    if _is_eval_session(session_id):
        parsed = json.loads(guard_json)
        _inject_eval_tools(parsed, session_id, task_id)
        return json.dumps(parsed, ensure_ascii=False)
    _cleanup_eval_session(session_id, task_id)
    return guard_json


def _has_forbidden_origin(text: str) -> bool:
    return contains_forbidden_origin(text) is not None


def _has_non_canonical_sku(text: str) -> bool:
    if not text:
        return False
    return any(match.upper() not in ALLOWED_SKUS for match in _SKU_RE.findall(text))


def _has_internal_leak(obj: dict[str, Any]) -> bool:
    reply = obj.get("reply")
    return isinstance(reply, str) and _INTERNAL_LEAK_RE.search(reply) is not None


def _extract_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return " ".join(_extract_text(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return " ".join(_extract_text(item) for item in value)
    return ""


def _check_payload_item(item: Any) -> bool:
    content = item.get("content", "") if isinstance(item, dict) else item
    text = _extract_text(content)
    return _has_forbidden_origin(text)


def _payload_has_forbidden_origin(payload: Any) -> bool:
    if payload is None:
        return False
    if isinstance(payload, (str, dict)):
        return _check_payload_item(payload)
    if isinstance(payload, (list, tuple)):
        return any(_check_payload_item(item) for item in payload)
    raise TypeError(f"Unsupported message payload type: {type(payload).__name__}")


def pre_llm_call(
    *,
    user_message: Any = None,
    conversation_history: Any = None,
    messages: Any = None,
    **kwargs: Any,
) -> dict[str, str] | None:
    """Fail-closed pre_llm_call hook blocking external coffee origins on current user input."""
    _ = conversation_history
    session_id = kwargs.get("session_id", "")
    task_id = kwargs.get("task_id", "")
    try:
        if user_message is not None:
            if _payload_has_forbidden_origin(user_message):
                return _block_response()
            _record_eval_pre_llm(session_id, task_id)
            return None

        if messages is not None:
            if isinstance(messages, (str, dict)):
                if _payload_has_forbidden_origin(messages):
                    return _block_response()
                _record_eval_pre_llm(session_id, task_id)
                return None
            if not isinstance(messages, (list, tuple)):
                raise TypeError(f"Unsupported messages payload type: {type(messages).__name__}")
            latest_user = next(
                (
                    item
                    for item in reversed(messages)
                    if isinstance(item, dict) and item.get("role") == "user"
                ),
                None,
            )
            if latest_user is not None and _check_payload_item(latest_user):
                return _block_response()
        _record_eval_pre_llm(session_id, task_id)
        return None
    except Exception:
        return _block_response()


def pre_tool_call(
    tool_name: str,
    args: dict[str, Any],
    task_id: str,
    **kwargs: Any,
) -> dict[str, Any] | None:
    """Fast in-memory pre_tool_call hook scoped to catalog, wiki, Exa, and skill_manage."""
    _ = task_id
    if tool_name == "skill_manage":
        raw_sid = str(kwargs.get("session_id") or "").strip()
        if not raw_sid and isinstance(args, dict):
            raw_sid = str(args.get("session_id") or "").strip()
        session_id = raw_sid
        is_customer = session_id.startswith(("rkb:tg:", "rkb:outreach:"))
        is_maintenance = os.environ.get("HERMES_MAINTENANCE_MODE") == "1"
        if is_customer or (not session_id and not is_maintenance):
            return {"action": "block", "message": "skill_manage_blocked_in_customer_session"}
        return None
    if tool_name in DISALLOWED_MCP_UTILITY_TOOLS:
        return {"action": "block", "message": "disallowed_mcp_utility_tool"}
    if tool_name not in SCOPED_TOOLS:
        return None
    try:
        has_unknown_sku = False
        for key, val in args.items():
            text = _extract_text(val)
            if _has_forbidden_origin(text):
                return _block_response()
            if key == "sku" and isinstance(val, str):
                sku = val.strip().upper()
                if sku and sku not in ALLOWED_SKUS:
                    has_unknown_sku = True
            if _has_non_canonical_sku(text):
                has_unknown_sku = True
        if has_unknown_sku:
            return {"action": "block", "message": _validation_failed_json()}
        return None
    except Exception:
        return _block_response()


def post_tool_call(
    tool_name: str,
    args: dict[str, Any] | None = None,
    result: Any = None,
    task_id: str = "",
    duration_ms: int = 0,
    **kwargs: Any,
) -> None:
    """Record tool calls in-memory exclusively for eval sessions."""
    _ = (args, result, duration_ms)
    with _eval_lock:
        raw_sid = kwargs.get("session_id")
        session_id = (
            raw_sid
            if isinstance(raw_sid, str) and raw_sid
            else _eval_task_sessions.get(task_id, "")
        )
        if not _is_eval_session(session_id):
            if not session_id and tool_name in SCOPED_TOOLS:
                logger.warning(
                    "rkb_terroir post_tool_call unresolved_session tool=%s task_present=%s",
                    tool_name,
                    bool(task_id),
                )
            return
        if isinstance(tool_name, str) and tool_name:
            if session_id not in _eval_session_tools:
                _fifo_set(_eval_session_tools, session_id, [])
            _eval_session_tools[session_id].append(tool_name)


def on_session_end(
    session_id: str = "",
    completed: bool = True,
    interrupted: bool = False,
    **kwargs: Any,
) -> None:
    """Clean up eval-only tool tracking state when a session ends."""
    _ = (completed, interrupted, kwargs)
    _cleanup_eval_session(session_id)


def transform_llm_output(
    response_text: Any = None,
    *,
    session_id: str = "",
    model: str = "",
    platform: str = "",
    assistant_response: Any = None,
    **kwargs: Any,
) -> str | None:
    """Fail-closed transform_llm_output hook validating terroir, SKUs, JSON structure, and rkb_ux."""
    _ = (model, platform)
    task_id = str(kwargs.get("task_id", "") or "")
    payload = next(
        (
            candidate
            for candidate in (
                response_text,
                assistant_response,
                kwargs.get("response"),
                kwargs.get("message"),
                kwargs.get("content"),
            )
            if candidate is not None
        ),
        None,
    )
    if payload is None:
        return None

    try:
        if isinstance(payload, dict):
            text = _extract_text(payload)
            if _has_forbidden_origin(text):
                _log_transform("block", "forbidden_origin", session_id)
                return _finalize_guard_json(_origin_rejected_json(), session_id, task_id)
            if _has_non_canonical_sku(text) and not _is_echo_safe_validation_failed(payload):
                _log_transform("block", "non_canonical_sku", session_id)
                return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
            if _has_internal_leak(payload):
                _log_transform("validation_failed", "internal_prompt_leak", session_id)
                return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
            rkb_ux = payload.get("rkb_ux")
            if rkb_ux is not None:
                ok, _ = validate_rkb_ux(rkb_ux)
                if not ok:
                    sanitized = dict(payload)
                    sanitized["rkb_ux"] = None
                    _inject_eval_tools(sanitized, session_id, task_id)
                    _log_transform("strip_rkb_ux", "invalid_rkb_ux", session_id)
                    return json.dumps(sanitized, ensure_ascii=False)
            sanitized = dict(payload)
            if _inject_eval_tools(sanitized, session_id, task_id) is not None:
                return json.dumps(sanitized, ensure_ascii=False)
            return None

        if not isinstance(payload, str):
            _log_transform("block", "non_dict_json", session_id)
            return _finalize_guard_json(_origin_rejected_json(), session_id, task_id)

        unwrapped, fenced = _unwrap_markdown_fence(payload)
        if _has_forbidden_origin(unwrapped):
            _log_transform("block", "forbidden_origin", session_id)
            return _finalize_guard_json(_origin_rejected_json(), session_id, task_id)

        stripped = unwrapped.strip()
        first_brace = stripped.find("{")
        last_brace = stripped.rfind("}")
        has_braces = first_brace != -1 and last_brace > first_brace
        if fenced or stripped.startswith("{") or stripped.startswith("[") or has_braces:
            candidate = stripped[first_brace : last_brace + 1] if has_braces else stripped
            extracted_prose = has_braces and not (
                stripped.startswith("{") and stripped.endswith("}")
            )
            try:
                parsed = json.loads(candidate)
            except ValueError:
                _log_transform("validation_failed", "malformed_json", session_id)
                return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
            if not isinstance(parsed, dict):
                _log_transform("validation_failed", "non_dict_json", session_id)
                return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
            if _has_internal_leak(parsed):
                _log_transform("validation_failed", "internal_prompt_leak", session_id)
                return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
            if _has_non_canonical_sku(unwrapped) and not _is_echo_safe_validation_failed(parsed):
                _log_transform("block", "non_canonical_sku", session_id)
                return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
            rkb_ux = parsed.get("rkb_ux")
            if rkb_ux is not None:
                ok, _ = validate_rkb_ux(rkb_ux)
                if not ok:
                    parsed["rkb_ux"] = None
                    _inject_eval_tools(parsed, session_id, task_id)
                    _log_transform("strip_rkb_ux", "invalid_rkb_ux", session_id)
                    return json.dumps(parsed, ensure_ascii=False)
            if fenced:
                _inject_eval_tools(parsed, session_id, task_id)
                _log_transform("unwrap_fence", "markdown_fence", session_id)
                return json.dumps(parsed, ensure_ascii=False)
            if extracted_prose:
                _inject_eval_tools(parsed, session_id, task_id)
                _log_transform("extract_braces", "prose_wrapped_json", session_id)
                return json.dumps(parsed, ensure_ascii=False)
            if _inject_eval_tools(parsed, session_id, task_id) is not None:
                return json.dumps(parsed, ensure_ascii=False)
            return None
        if _has_non_canonical_sku(unwrapped):
            _log_transform("block", "non_canonical_sku", session_id)
            return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
        if isinstance(session_id, str) and session_id.startswith("rkb:tg:"):
            _log_transform("validation_failed", "plain_text_response", session_id)
            return _finalize_guard_json(_validation_failed_json(), session_id, task_id)
        return None
    except Exception:
        _log_transform("block", "hook_exception", session_id)
        return _finalize_guard_json(_origin_rejected_json(), session_id, task_id)


def register(ctx: Any) -> None:
    """Register rkb_terroir fail-closed hooks on the Hermes plugin context."""
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("post_tool_call", post_tool_call)
    ctx.register_hook("transform_llm_output", transform_llm_output, hold_stream=True)
    ctx.register_hook("on_session_end", on_session_end)
