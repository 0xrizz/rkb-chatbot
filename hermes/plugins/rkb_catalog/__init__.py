from __future__ import annotations

import json
import math
from typing import Any

try:
    from .._rkb_shared import ALLOWED_SKUS, CANONICAL_TIERS, get_redis_client
except ImportError:  # pragma: no cover - container fallback (hermes_plugins)
    import sys as _sys
    import types as _types
    from pathlib import Path as _Path

    if "rkb_plugins" not in _sys.modules:
        _pkg = _types.ModuleType("rkb_plugins")
        _pkg.__path__ = [str(_Path(__file__).resolve().parents[1])]
        _sys.modules["rkb_plugins"] = _pkg
    from rkb_plugins._rkb_shared import ALLOWED_SKUS, CANONICAL_TIERS, get_redis_client

try:
    from tools.registry import tool_error, tool_result  # type: ignore[import-not-found]
except ImportError:

    def tool_result(data: Any) -> str:
        return json.dumps({"ok": True, **data}, ensure_ascii=False)

    def tool_error(message: str) -> str:
        return json.dumps({"error": message}, ensure_ascii=False)


_ALLOWED_SKU_SET: frozenset[str] = ALLOWED_SKUS
ALLOWED_ACTIONS: frozenset[str] = frozenset({"order", "detail", "brew"})
CATALOG_CACHE_KEY = "cache:katalog_kopi"
MAX_LABEL_CHARS = 40
MAX_CALLBACK_BYTES = 64
MAX_MICRO_CTA = 6

_LOOKUP_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "sku": {
            "type": "string",
            "description": (
                f"Optional canonical RKB Argopuro SKU filter (e.g. {', '.join(sorted(ALLOWED_SKUS))}). "
                "Unknown SKUs are rejected fail-closed."
            ),
        },
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "additionalProperties": False,
}


def validate_rkb_ux(payload: Any) -> tuple[bool, str | None]:
    """Validate rkb_ux editInPlace, microCta bounds, action verbs, tiers, and canonical SKUs."""
    if not isinstance(payload, dict):
        return False, "rkb_ux must be a JSON object"

    if not isinstance(payload.get("editInPlace"), bool):
        return False, "rkb_ux.editInPlace must be a boolean"

    micro_ctas = payload.get("microCta")
    if not isinstance(micro_ctas, list):
        return False, "rkb_ux.microCta must be a list"
    if len(micro_ctas) > MAX_MICRO_CTA:
        return False, f"rkb_ux.microCta exceeds max {MAX_MICRO_CTA} buttons"

    for button in micro_ctas:
        if not isinstance(button, dict):
            return False, "microCta item must be an object"
        label = button.get("label")
        callback_data = button.get("callback_data")
        if not isinstance(label, str) or not label or len(label) > MAX_LABEL_CHARS:
            return False, "microCta.label must be 1..40 chars"
        if not isinstance(callback_data, str) or not callback_data:
            return False, "microCta.callback_data must be a non-empty string"
        if len(callback_data.encode("utf-8")) > MAX_CALLBACK_BYTES:
            return False, "microCta.callback_data exceeds 64 UTF-8 bytes"

        if callback_data == "grind_size":
            continue

        parts = callback_data.split(":")
        action = parts[0]
        if action == "order":
            if len(parts) != 3 or parts[1] not in _ALLOWED_SKU_SET or parts[2] not in CANONICAL_TIERS:
                return False, f"Invalid order callback_data: {callback_data}"
        elif action in {"detail", "brew"}:
            if len(parts) != 2 or parts[1] not in _ALLOWED_SKU_SET:
                return False, f"Invalid {action} callback_data: {callback_data}"
        else:
            return False, f"Disallowed callback action: {action}"

    return True, None


def _resolve_redis_client(redis_client: Any | None) -> Any:
    if redis_client is not None:
        return redis_client
    return get_redis_client()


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
            "description": (
                "Read-only lookup of live Redis stock and prices for active canonical "
                "Argopuro SKUs. Call on Turn 1 for pricing, availability, or ordering questions."
            ),
            "parameters": _LOOKUP_SCHEMA,
        },
        handler=rkb_lookup_catalog,
    )
