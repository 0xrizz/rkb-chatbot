"""Fail-closed Argopuro Terroir Defense plugin for Hermes."""

from __future__ import annotations

import json
import re
from typing import Any

FORBIDDEN_ORIGINS: tuple[str, ...] = (
    "gayo",
    "toraja",
    "kintamani",
    "mandailing",
    "flores",
    "bali",
    "papua",
    "wamena",
    "temanggung",
    "garut",
    "ciwidey",
    "kerinci",
    "sidikalang",
)

EXEMPT_TERMS: tuple[str, ...] = (
    "argopuro",
    "rengganis",
    "cikasur",
    "banjarsengon",
)

SCOPED_TOOLS: frozenset[str] = frozenset(
    {
        "rkb_lookup_catalog",
        "rkb_search_wiki",
        "web_search_exa",
    }
)

ALLOWED_SKUS: frozenset[str] = frozenset(
    {
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
    }
)

_FORBIDDEN_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(term) for term in FORBIDDEN_ORIGINS) + r")\b",
    re.IGNORECASE,
)
_EXEMPT_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(term) for term in EXEMPT_TERMS) + r")\b",
    re.IGNORECASE,
)
_SKU_RE = re.compile(r"\bRKB-[A-Z0-9-]+\b", re.IGNORECASE)

_DEFAULT_REJECT_REPLY = (
    "Maaf, Rumah Kopi Banjarsengon hanya menyediakan kopi single-origin "
    "Gunung Argopuro (Java Rengganis)."
)


def _block_response(reply: str = _DEFAULT_REJECT_REPLY) -> dict[str, str]:
    return {
        "action": "block",
        "message": json.dumps(
            {
                "reply": reply,
                "domain_status": "ORIGIN_REJECTED",
                "rkb_ux": None,
            },
            ensure_ascii=False,
        ),
    }


def _has_forbidden_origin(text: str) -> bool:
    if not text:
        return False
    return bool(_FORBIDDEN_RE.search(text) and not _EXEMPT_RE.search(text))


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


def pre_llm_call(*, messages: Any = None, **_: Any) -> dict[str, str] | None:
    """Fail-closed pre_llm_call hook blocking external coffee origins."""
    try:
        if messages is None:
            return None
        for msg in messages:
            content = msg.get("content", "") if isinstance(msg, dict) else msg
            text = _extract_text(content)
            if _has_forbidden_origin(text):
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


def register(ctx: Any) -> None:
    """Register rkb_terroir fail-closed hooks on the Hermes plugin context."""
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("pre_tool_call", pre_tool_call)
