from __future__ import annotations

import json
import math
import os
from typing import Any

try:
    from tools.registry import tool_error, tool_result  # type: ignore[import-not-found]
except ImportError:

    def tool_result(data: Any) -> str:
        return json.dumps(data, ensure_ascii=False)

    def tool_error(message: str) -> str:
        return json.dumps({"error": message}, ensure_ascii=False)


ALLOWED_SKUS: tuple[str, ...] = (
    "RKB-ARG-CIKAS",
    "RKB-ARG-TAPAI",
    "RKB-ARG-WINEY",
    "RKB-ARG-HONEY",
    "RKB-ARG-FWASH",
    "RKB-ROB-TAPAI",
    "RKB-BLD-RENGG",
    "RKB-DRP-ASSORT",
    "RKB-ARG-TESTER",
)
_ALLOWED_SKU_SET: frozenset[str] = frozenset(ALLOWED_SKUS)
ALLOWED_ACTIONS: frozenset[str] = frozenset({"order", "detail", "brew"})
CATALOG_CACHE_KEY = "cache:katalog_kopi"
MAX_LABEL_CHARS = 40
MAX_CALLBACK_BYTES = 64

_LOOKUP_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "sku": {
            "type": "string",
            "enum": list(ALLOWED_SKUS),
            "description": "Optional canonical RKB SKU filter.",
        },
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "additionalProperties": False,
}


def validate_rkb_ux(payload: Any) -> bool:
    """Validate rkb_ux microCta bounds, action verbs, and canonical SKUs."""
    if not isinstance(payload, dict):
        return False

    micro_ctas = payload.get("microCta")
    if not isinstance(micro_ctas, list):
        return False

    for button in micro_ctas:
        if not isinstance(button, dict):
            return False
        label = button.get("label")
        callback_data = button.get("callback_data")
        if not isinstance(label, str) or not label or len(label) > MAX_LABEL_CHARS:
            return False
        if not isinstance(callback_data, str) or not callback_data:
            return False
        if len(callback_data.encode("utf-8")) > MAX_CALLBACK_BYTES:
            return False

        parts = callback_data.split(":")
        if len(parts) < 2:
            return False
        action, sku = parts[0], parts[1]
        if action not in ALLOWED_ACTIONS or sku not in _ALLOWED_SKU_SET:
            return False

    return True


def _resolve_redis_client(redis_client: Any | None) -> Any:
    if redis_client is not None:
        return redis_client
    import redis

    redis_url = os.environ.get("REDIS_URL", "redis://redis:6379/0")
    return redis.Redis.from_url(redis_url, decode_responses=True)


def _extract_items(raw_payload: Any) -> list[dict[str, Any]]:
    if isinstance(raw_payload, bytes):
        raw_payload = raw_payload.decode("utf-8")
    parsed = json.loads(raw_payload) if isinstance(raw_payload, str) else raw_payload
    if isinstance(parsed, dict):
        items = parsed.get("items", [])
    elif isinstance(parsed, list):
        items = parsed
    else:
        raise ValueError("Catalog cache payload must be a JSON array or object with 'items'")
    if not isinstance(items, list):
        raise ValueError("Catalog 'items' must be a list")
    return [item for item in items if isinstance(item, dict)]


def _parse_numeric_kg(raw: Any) -> float:
    """Parse a non-boolean finite stock value in kg, failing closed to 0.0."""
    if raw is None or isinstance(raw, bool):
        return 0.0
    if isinstance(raw, bytes):
        try:
            raw = raw.decode("utf-8")
        except UnicodeDecodeError:
            return 0.0
    if not isinstance(raw, (int, float, str)):
        return 0.0
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return 0.0
    return value if math.isfinite(value) and value > 0 else 0.0


def _parse_stock_kg(item: dict[str, Any]) -> float:
    """Read stok_tersedia_kg first, falling back to legacy stok only when None."""
    raw = item.get("stok_tersedia_kg")
    if raw is None:
        raw = item.get("stok", 0)
    return _parse_numeric_kg(raw)


def _is_canonical_enabled(item: dict[str, Any]) -> bool:
    sku = item.get("sku")
    return isinstance(sku, str) and sku in _ALLOWED_SKU_SET and item.get("status_aktif") is True


def _is_active_canonical(item: dict[str, Any]) -> bool:
    return _is_canonical_enabled(item) and _parse_stock_kg(item) > 0


def _apply_live_stock_overlay(client: Any, candidates: list[dict[str, Any]]) -> None:
    """Overlay live Redis stock:<SKU> values onto candidate items via a single MGET."""
    mget_fn = getattr(client, "mget", None)
    if not callable(mget_fn) or not candidates:
        return
    live_values = mget_fn([f"stock:{item['sku']}" for item in candidates])
    # Unconfigured MagicMock in legacy unit tests returns a non-sequence mock; skip overlay.
    if not isinstance(live_values, (list, tuple)):
        return
    for idx, item in enumerate(candidates):
        raw_live = live_values[idx] if idx < len(live_values) else None
        item["stok_tersedia_kg"] = _parse_numeric_kg(raw_live)


def register(ctx: Any, *, redis_client: Any | None = None) -> None:
    """Register read-only rkb_lookup_catalog tool on the Hermes plugin context."""

    def rkb_lookup_catalog(args: dict[str, Any] | None = None, **_: Any) -> str:
        params = args or {}
        sku_filter = params.get("sku")
        if sku_filter is not None and sku_filter not in _ALLOWED_SKU_SET:
            return tool_error(f"Non-canonical SKU rejected: {sku_filter}")

        try:
            client = _resolve_redis_client(redis_client)
            raw = client.get(CATALOG_CACHE_KEY)
            if raw is None or raw == "":
                return tool_error(f"Catalog cache unavailable: {CATALOG_CACHE_KEY}")
            items = _extract_items(raw)
            candidates = [
                item
                for item in items
                if _is_canonical_enabled(item)
                and (sku_filter is None or item.get("sku") == sku_filter)
            ]
            _apply_live_stock_overlay(client, candidates)
        except Exception as exc:
            return tool_error(f"Catalog lookup failed: {exc}")

        filtered = [item for item in candidates if _is_active_canonical(item)]
        return tool_result({"items": filtered, "count": len(filtered)})

    ctx.register_tool(
        name="rkb_lookup_catalog",
        toolset="rkb_catalog",
        schema={
            "name": "rkb_lookup_catalog",
            "description": "Read-only lookup of active canonical Rumah Kopi Banjarsengon SKUs from Redis cache.",
            "parameters": _LOOKUP_SCHEMA,
        },
        handler=rkb_lookup_catalog,
    )
