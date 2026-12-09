"""Fail-closed Argopuro Terroir Defense plugin for Hermes."""

from __future__ import annotations

import json
import re
from typing import Any

try:
    from .._rkb_shared import ALLOWED_SKUS, contains_forbidden_origin
    from ..rkb_catalog import validate_rkb_ux
except ImportError:  # pragma: no cover - container fallback (hermes_plugins)
    import sys as _sys
    import types as _types
    from pathlib import Path as _Path

    if "rkb_plugins" not in _sys.modules:
        _pkg = _types.ModuleType("rkb_plugins")
        _pkg.__path__ = [str(_Path(__file__).resolve().parents[1])]
        _sys.modules["rkb_plugins"] = _pkg
    from rkb_plugins._rkb_shared import ALLOWED_SKUS, contains_forbidden_origin
    from rkb_plugins.rkb_catalog import validate_rkb_ux

SCOPED_TOOLS: frozenset[str] = frozenset(
    {
        "rkb_lookup_catalog",
        "rkb_search_wiki",
        "web_search_exa",
        "rkb_memory_append",
        "rkb_memory_recall",
    }
)

_SKU_RE = re.compile(r"\bRKB-[A-Z0-9-]+\b", re.IGNORECASE)

_DEFAULT_REJECT_REPLY = (
    "Maaf, Rumah Kopi Banjarsengon hanya menyediakan kopi single-origin "
    "Gunung Argopuro (Java Rengganis)."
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


def _block_response(reply: str = _DEFAULT_REJECT_REPLY) -> dict[str, str]:
    return {
        "action": "block",
        "message": _origin_rejected_json(reply),
    }


def _has_forbidden_origin(text: str) -> bool:
    return contains_forbidden_origin(text) is not None


def _has_non_canonical_sku(text: str) -> bool:
    if not text:
        return False
    return any(match.upper() not in ALLOWED_SKUS for match in _SKU_RE.findall(text))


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
    _ = (conversation_history, kwargs)
    try:
        if user_message is not None:
            if _payload_has_forbidden_origin(user_message):
                return _block_response()
            return None

        if messages is not None:
            if isinstance(messages, (str, dict)):
                if _payload_has_forbidden_origin(messages):
                    return _block_response()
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
        return None
    except Exception:
        return _block_response()


def pre_tool_call(
    tool_name: str,
    args: dict[str, Any],
    task_id: str,
    **_: Any,
) -> dict[str, str] | None:
    """Fast in-memory pre_tool_call hook scoped to catalog, wiki, and Exa tools."""
    _ = task_id
    if tool_name not in SCOPED_TOOLS:
        return None
    try:
        for key, val in args.items():
            if key == "sku" and isinstance(val, str):
                sku = val.strip().upper()
                if sku and sku not in ALLOWED_SKUS:
                    return _block_response()
            text = _extract_text(val)
            if _has_forbidden_origin(text) or _has_non_canonical_sku(text):
                return _block_response()
        return None
    except Exception:
        return _block_response()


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
    _ = (session_id, model, platform)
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
            if _has_forbidden_origin(text) or _has_non_canonical_sku(text):
                return _origin_rejected_json()
            rkb_ux = payload.get("rkb_ux")
            if rkb_ux is not None:
                ok, _ = validate_rkb_ux(rkb_ux)
                if not ok:
                    return _origin_rejected_json()
            return None

        if not isinstance(payload, str):
            return _origin_rejected_json()

        if _has_forbidden_origin(payload) or _has_non_canonical_sku(payload):
            return _origin_rejected_json()

        stripped = payload.strip()
        if stripped.startswith("{") or stripped.startswith("["):
            parsed = json.loads(stripped)
            if not isinstance(parsed, dict):
                return _origin_rejected_json()
            rkb_ux = parsed.get("rkb_ux")
            if rkb_ux is not None:
                ok, _ = validate_rkb_ux(rkb_ux)
                if not ok:
                    return _origin_rejected_json()
        return None
    except Exception:
        return _origin_rejected_json()


def register(ctx: Any) -> None:
    """Register rkb_terroir fail-closed hooks on the Hermes plugin context."""
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("transform_llm_output", transform_llm_output, hold_stream=True)
