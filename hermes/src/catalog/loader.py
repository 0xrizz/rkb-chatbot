"""Read-only Redis loader for cache:katalog_kopi and live stock:{sku} overlay."""

from __future__ import annotations

import math
from typing import Any

from catalog.models import CatalogCacheEnvelope, TerroirProductVO

CATALOG_CACHE_KEY = "cache:katalog_kopi"


class CatalogUnavailableError(Exception):
    """Fail-closed error raised when the Redis catalog cache cannot be read."""

    code: str = "RKB_CATALOG_UNAVAILABLE"
    status: int = 503

    def __init__(self, message: str = "Catalog cache is unavailable") -> None:
        super().__init__(message)


def _decode_redis_value(value: Any) -> str:
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise CatalogUnavailableError("Invalid UTF-8 payload in Redis catalog") from exc
    return str(value)


def load_active_catalog(redis_client: Any) -> list[TerroirProductVO]:
    """Load active canonical SKUs from cache:katalog_kopi and overlay stock:{sku}.

    Never mutates cache:katalog_kopi and never triggers Google Sheets HTTP requests.
    """
    try:
        raw_envelope = redis_client.get(CATALOG_CACHE_KEY)
    except Exception as exc:
        raise CatalogUnavailableError("Failed to read catalog cache from Redis") from exc

    if raw_envelope is None:
        raise CatalogUnavailableError("Catalog cache is cold or expired")

    if isinstance(raw_envelope, (str, bytes)):
        decoded = _decode_redis_value(raw_envelope).strip()
        if not decoded:
            raise CatalogUnavailableError("Catalog cache is empty")
        envelope = CatalogCacheEnvelope.model_validate_json(decoded)
    else:
        envelope = CatalogCacheEnvelope.model_validate(raw_envelope)

    active_items = [item for item in envelope.items if item.status_aktif is True]
    if not active_items:
        return []

    stock_keys = [f"stock:{item.sku}" for item in active_items]
    try:
        raw_stocks = redis_client.mget(stock_keys)
    except Exception as exc:
        raise CatalogUnavailableError("Failed to read live stock balances from Redis") from exc

    hydrated: list[TerroirProductVO] = []
    for item, raw_stock in zip(active_items, raw_stocks, strict=True):
        if raw_stock is None:
            hydrated.append(item)
            continue

        stock_str = _decode_redis_value(raw_stock).strip()
        if not stock_str:
            hydrated.append(item)
            continue

        try:
            parsed_stock = float(stock_str)
        except ValueError as exc:
            raise CatalogUnavailableError(
                f"Invalid stock balance for {item.sku}: {stock_str!r}"
            ) from exc
        if not math.isfinite(parsed_stock) or parsed_stock < 0:
            raise CatalogUnavailableError(
                f"Invalid stock balance for {item.sku}: {stock_str!r}"
            )

        hydrated.append(item.model_copy(update={"stok_tersedia_kg": parsed_stock}))

    return hydrated
