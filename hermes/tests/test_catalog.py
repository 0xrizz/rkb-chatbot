"""Tests for read-only Redis catalog discovery and WF-03 refresh contract."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from catalog import (
    ALLOWED_SKUS,
    CatalogCacheEnvelope,
    CatalogUnavailableError,
    TerroirProductVO,
    load_active_catalog,
)


class FakeRedis:
    """In-memory Redis stub supporting get/mget while tracking any write attempts."""

    def __init__(self, initial: dict[str, str | bytes] | None = None, *, fail_get: bool = False) -> None:
        self._store: dict[str, str | bytes] = dict(initial or {})
        self.set_calls: list[tuple[Any, ...]] = []
        self.get_calls: list[str] = []
        self.mget_calls: list[list[str]] = []
        self._fail_get = fail_get

    def get(self, key: str) -> str | bytes | None:
        self.get_calls.append(key)
        if self._fail_get:
            raise ConnectionError("redis connection timed out")
        return self._store.get(key)

    def mget(self, keys: list[str]) -> list[str | bytes | None]:
        self.mget_calls.append(list(keys))
        return [self._store.get(key) for key in keys]

    def set(self, *args: Any, **kwargs: Any) -> bool:
        self.set_calls.append((args, kwargs))
        return True


def _make_product_payload(
    sku: str = "RKB-ARG-CIKAS",
    *,
    kategori: str = "Arabika",
    harga_100g_idr: int = 40000,
    harga_200g_idr: int | None = 75000,
    harga_1kg_idr: int | None = 320000,
    stok_tersedia_kg: float = 25.0,
    status_aktif: bool = True,
) -> dict[str, Any]:
    return {
        "sku": sku,
        "nama_produk": f"Kopi {sku}",
        "kategori": kategori,
        "proses_pasca_panen": "Natural",
        "cupping_score": 86.5,
        "tasting_notes": ["Blackberry", "Cocoa"],
        "rekomendasi_seduh": ["V60", "Kalita"],
        "harga_100g_idr": harga_100g_idr,
        "harga_200g_idr": harga_200g_idr,
        "harga_1kg_idr": harga_1kg_idr,
        "stok_tersedia_kg": stok_tersedia_kg,
        "status_aktif": status_aktif,
    }


def _make_envelope(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "version": "2026-11-30T00:00:00Z",
        "ttl_seconds": 300,
        "source": "Katalog_Kopi",
        "items": items,
    }


@pytest.fixture
def fake_redis() -> FakeRedis:
    cikas = _make_product_payload("RKB-ARG-CIKAS", stok_tersedia_kg=25.0, status_aktif=True)
    honey = _make_product_payload("RKB-ARG-HONEY", stok_tersedia_kg=10.0, status_aktif=False)
    assort = _make_product_payload(
        "RKB-DRP-ASSORT",
        kategori="Assorted",
        harga_200g_idr=None,
        harga_1kg_idr=None,
        stok_tersedia_kg=5.0,
        status_aktif=True,
    )
    envelope = json.dumps(_make_envelope([cikas, honey, assort]))
    return FakeRedis(
        {
            "cache:katalog_kopi": envelope,
            "stock:RKB-ARG-CIKAS": "12.5",
            "stock:RKB-DRP-ASSORT": "0",
        }
    )


def test_canonical_eight_skus_and_zero_write_discovery(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert ALLOWED_SKUS == (
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
    )

    def _forbid_http(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Google Sheets / external HTTP call is forbidden during catalog reads")

    monkeypatch.setattr("urllib.request.urlopen", _forbid_http)

    before_cache = fake_redis.get("cache:katalog_kopi")
    active_products = load_active_catalog(fake_redis)

    assert [p.sku for p in active_products] == ["RKB-ARG-CIKAS", "RKB-DRP-ASSORT"]
    assert active_products[0].stok_tersedia_kg == 12.5
    # Zero stock for a canonical SKU MUST NOT raise OriginRejectedException.
    assert active_products[1].stok_tersedia_kg == 0.0
    assert fake_redis.set_calls == []
    assert fake_redis.get("cache:katalog_kopi") == before_cache
    assert fake_redis.mget_calls == [["stock:RKB-ARG-CIKAS", "stock:RKB-DRP-ASSORT"]]


def test_nullable_tiers_exclusive_to_drip_assort() -> None:
    drip = TerroirProductVO.model_validate(
        _make_product_payload(
            "RKB-DRP-ASSORT",
            kategori="Assorted",
            harga_200g_idr=None,
            harga_1kg_idr=None,
        )
    )
    assert drip.harga_200g_idr is None
    assert drip.harga_1kg_idr is None

    non_drip_skus = [sku for sku in ALLOWED_SKUS if sku != "RKB-DRP-ASSORT"]
    for sku in non_drip_skus:
        with pytest.raises(ValidationError):
            TerroirProductVO.model_validate(_make_product_payload(sku, harga_200g_idr=None))
        with pytest.raises(ValidationError):
            TerroirProductVO.model_validate(_make_product_payload(sku, harga_1kg_idr=None))


@pytest.mark.parametrize("bad_sku", ["EXT-GAYO-100", "ARG-NAT-250", "RKB-UNKNOWN-1"])
def test_fail_closed_on_unknown_sku_or_extra_key(bad_sku: str) -> None:
    payload = _make_product_payload(bad_sku)
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(payload)

    extra_payload = _make_product_payload("RKB-ARG-CIKAS")
    extra_payload["unexpected_prompt_field"] = "override"
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(extra_payload)

    envelope_with_bad_sku = _make_envelope([_make_product_payload(bad_sku)])
    redis_stub = FakeRedis({"cache:katalog_kopi": json.dumps(envelope_with_bad_sku)})
    with pytest.raises(ValidationError):
        load_active_catalog(redis_stub)
    assert redis_stub.set_calls == []

    envelope_with_extra = _make_envelope([_make_product_payload("RKB-ARG-CIKAS")])
    envelope_with_extra["extra"] = True
    with pytest.raises(ValidationError):
        CatalogCacheEnvelope.model_validate(envelope_with_extra)


def test_fail_closed_on_cold_cache_or_redis_error() -> None:
    cold_redis = FakeRedis({})
    with pytest.raises(CatalogUnavailableError) as exc_info:
        load_active_catalog(cold_redis)
    assert exc_info.value.code == "RKB_CATALOG_UNAVAILABLE"
    assert exc_info.value.status == 503
    assert cold_redis.set_calls == []

    broken_redis = FakeRedis({}, fail_get=True)
    with pytest.raises(CatalogUnavailableError) as err_info:
        load_active_catalog(broken_redis)
    assert err_info.value.code == "RKB_CATALOG_UNAVAILABLE"
    assert err_info.value.status == 503


def test_wf03_refresh_catalog_workflow_contract() -> None:
    wf_path = Path(__file__).resolve().parents[2] / "workflows" / "wf03-refresh-catalog.json"
    assert wf_path.is_file(), f"Missing workflow file: {wf_path}"

    raw_text = wf_path.read_text(encoding="utf-8")
    workflow = json.loads(raw_text)

    assert workflow["active"] is False
    assert "instanceId" not in workflow
    assert "instanceId" not in raw_text
    assert len(workflow["nodes"]) <= 25

    for token in (
        "lock:refresh:katalog_kopi",
        "NX",
        "5000",
        "cache:katalog_kopi",
        "300",
        "redis.call",
    ):
        assert token in raw_text

    connections = workflow["connections"]
    for node in workflow["nodes"]:
        if node.get("onError") == "continueErrorOutput":
            node_conn = connections.get(node["name"], {}).get("main", [])
            assert len(node_conn) >= 2 and node_conn[1], (
                f"Node {node['name']} sets continueErrorOutput without wiring main[1]"
            )
