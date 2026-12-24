from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins.rkb_catalog import ALLOWED_SKUS, register, validate_rkb_ux  # noqa: E402


def test_catalog_lookup_filters_active_canonical_skus() -> None:
    redis_mock = MagicMock()
    redis_mock.get.return_value = json.dumps(
        [
            {"sku": "RKB-ARG-CIKAS", "stok": 5, "status_aktif": True},
            {"sku": "NON-CANONICAL", "stok": 9, "status_aktif": True},
            {"sku": "RKB-ARG-WINEY", "stok": 0, "status_aktif": True},
            {"sku": "RKB-ARG-TAPAI", "stok": 3, "status_aktif": False},
        ]
    )
    tools = {}
    registrations = {}
    ctx = MagicMock()

    def _capture(**kw):
        tools[kw["name"]] = kw["handler"]
        registrations[kw["name"]] = kw

    ctx.register_tool.side_effect = _capture

    register(ctx, redis_client=redis_mock)

    assert "rkb_lookup_catalog" in tools
    reg = registrations["rkb_lookup_catalog"]
    assert set(reg.keys()) == {"name", "toolset", "schema", "handler"}
    assert reg["name"] == "rkb_lookup_catalog"
    assert reg["toolset"] == "rkb_catalog"
    assert reg["schema"]["name"] == "rkb_lookup_catalog"
    assert isinstance(reg["schema"]["description"], str) and reg["schema"]["description"]
    desc_lower = reg["schema"]["description"].lower()
    assert "stock" in desc_lower and "price" in desc_lower
    assert "turn 1" in desc_lower
    assert reg["schema"]["parameters"]["additionalProperties"] is False
    assert callable(reg["handler"])
    res = json.loads(tools["rkb_lookup_catalog"]({}))
    assert [item["sku"] for item in res["items"]] == ["RKB-ARG-CIKAS"]
    assert "RKB-ARG-CIKAS" in ALLOWED_SKUS
    assert "RKB-ARG-TESTER" in ALLOWED_SKUS
    assert len(ALLOWED_SKUS) == 9
    redis_mock.get.assert_called_once_with("cache:katalog_kopi")


def test_catalog_lookup_supports_envelope_and_sku_filter() -> None:
    redis_mock = MagicMock()
    redis_mock.get.return_value = json.dumps(
        {
            "version": 1,
            "items": [
                {"sku": "RKB-ARG-CIKAS", "stok": 5, "status_aktif": True},
                {"sku": "RKB-DRP-ASSORT", "stok": 2, "status_aktif": True},
                {"sku": "RKB-ARG-TESTER", "stok": 5, "harga_100g_idr": 1000, "status_aktif": True},
            ],
        }
    )
    tools = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])

    register(ctx, redis_client=redis_mock)
    res = json.loads(tools["rkb_lookup_catalog"]({"sku": "RKB-DRP-ASSORT"}))
    assert [item["sku"] for item in res["items"]] == ["RKB-DRP-ASSORT"]
    tester_res = json.loads(tools["rkb_lookup_catalog"]({"sku": "RKB-ARG-TESTER"}))
    assert [item["sku"] for item in tester_res["items"]] == ["RKB-ARG-TESTER"]


def test_catalog_lookup_handles_missing_cache_gracefully() -> None:
    redis_mock = MagicMock()
    redis_mock.get.return_value = None
    tools = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])

    register(ctx, redis_client=redis_mock)
    res = json.loads(tools["rkb_lookup_catalog"]({}))
    assert "error" in res


def test_validate_rkb_ux_enforces_bounds_and_skus() -> None:
    ok, err = validate_rkb_ux(
        {
            "editInPlace": False,
            "microCta": [
                {
                    "label": "Pesan Cikasur 100g",
                    "callback_data": "order:RKB-ARG-CIKAS:0.1",
                }
            ],
        }
    )
    assert (ok, err) == (True, None)

    bad_label, reason_label = validate_rkb_ux(
        {
            "editInPlace": False,
            "microCta": [
                {
                    "label": "x" * 41,
                    "callback_data": "order:RKB-ARG-CIKAS:0.1",
                }
            ],
        }
    )
    assert bad_label is False and reason_label is not None

    bad_sku, reason_sku = validate_rkb_ux(
        {
            "editInPlace": False,
            "microCta": [
                {
                    "label": "Bad SKU",
                    "callback_data": "order:GAYO-100:0.1",
                }
            ],
        }
    )
    assert bad_sku is False and reason_sku is not None

    bad_verb, reason_verb = validate_rkb_ux(
        {
            "editInPlace": False,
            "microCta": [
                {
                    "label": "Bad Verb",
                    "callback_data": "delete:RKB-ARG-CIKAS:0.1",
                }
            ],
        }
    )
    assert bad_verb is False and reason_verb is not None

    bad_len, reason_len = validate_rkb_ux(
        {
            "editInPlace": False,
            "microCta": [
                {
                    "label": "Too Long Callback",
                    "callback_data": f"detail:RKB-ARG-CIKAS:{'a' * 50}",
                }
            ],
        }
    )
    assert bad_len is False and reason_len is not None


def test_validate_rkb_ux_enforces_tiers_edit_in_place_and_bytes() -> None:
    ok, err = validate_rkb_ux(
        {
            "editInPlace": True,
            "microCta": [
                {"label": "Pesan 100g", "callback_data": "order:RKB-ARG-CIKAS:0.1"},
                {"label": "Pesan 200g", "callback_data": "order:RKB-ARG-CIKAS:0.2"},
                {"label": "Pesan 1kg", "callback_data": "order:RKB-ARG-CIKAS:1"},
                {"label": "Detail", "callback_data": "detail:RKB-ARG-CIKAS"},
                {"label": "Seduh", "callback_data": "brew:RKB-ARG-CIKAS"},
                {"label": "Gilingan", "callback_data": "grind_size"},
            ],
        }
    )
    assert (ok, err) == (True, None)

    for tier in ("0.1", "0.2", "1", "100g", "200g", "1kg"):
        ok_tier, err_tier = validate_rkb_ux(
            {
                "editInPlace": False,
                "microCta": [
                    {"label": f"Pesan {tier}", "callback_data": f"order:RKB-ARG-CIKAS:{tier}"}
                ],
            }
        )
        assert (ok_tier, err_tier) == (True, None), f"Expected tier {tier} to pass"

    for bad_tier_val in ("std", "0.5", "500g"):
        bad_tier, reason_tier = validate_rkb_ux(
            {
                "editInPlace": False,
                "microCta": [
                    {"label": "Bad Tier", "callback_data": f"order:RKB-ARG-CIKAS:{bad_tier_val}"}
                ],
            }
        )
        assert bad_tier is False and reason_tier is not None

    bad_edit, reason_edit = validate_rkb_ux(
        {
            "editInPlace": "yes",
            "microCta": [],
        }
    )
    assert bad_edit is False and reason_edit is not None

    too_many, reason_many = validate_rkb_ux(
        {
            "editInPlace": True,
            "microCta": [{"label": f"B{i}", "callback_data": "grind_size"} for i in range(7)],
        }
    )
    assert too_many is False and reason_many is not None

    bad_utf8, reason_utf8 = validate_rkb_ux(
        {
            "editInPlace": True,
            "microCta": [{"label": "Emoji", "callback_data": f"detail:RKB-ARG-CIKAS:{'☕' * 20}"}],
        }
    )
    assert bad_utf8 is False and reason_utf8 is not None


def test_resolve_redis_client_uses_shared_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    from hermes.plugins import rkb_catalog

    sentinel = MagicMock()
    monkeypatch.setattr(rkb_catalog, "get_redis_client", lambda: sentinel)
    assert rkb_catalog._resolve_redis_client(None) is sentinel


def test_rkb_catalog_plugin_manifest_exists() -> None:
    manifest = Path(__file__).resolve().parents[1] / "plugins" / "rkb_catalog" / "plugin.yaml"
    assert manifest.exists()
    content = manifest.read_text(encoding="utf-8")
    assert "name: rkb_catalog" in content
    assert "rkb_lookup_catalog" in content


def _register_lookup_tool(redis_client: object):
    tools = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])
    register(ctx, redis_client=redis_client)
    return tools["rkb_lookup_catalog"]


def test_lookup_catalog_reads_stok_tersedia_kg_and_mget_overlay() -> None:
    class _FakeRedisWithMget:
        def __init__(self) -> None:
            self.mget_calls: list[list[str]] = []

        def get(self, key: str) -> str | None:
            if key == "cache:katalog_kopi":
                return json.dumps(
                    {
                        "version": "2026-12-04T00:00:00Z",
                        "ttl_seconds": 300,
                        "source": "Katalog_Kopi",
                        "items": [
                            {"sku": "RKB-ARG-CIKAS", "stok_tersedia_kg": 25, "status_aktif": True},
                            {"sku": "RKB-ARG-TAPAI", "stok_tersedia_kg": 15, "status_aktif": True},
                            {"sku": "RKB-ARG-WINEY", "stok_tersedia_kg": 10, "status_aktif": False},
                            {"sku": "NON-CANONICAL", "stok_tersedia_kg": 9, "status_aktif": True},
                        ],
                    }
                )
            return None

        def mget(self, keys: list[str]) -> list[str | None]:
            self.mget_calls.append(list(keys))
            mapping = {
                "stock:RKB-ARG-CIKAS": "24.60",
                "stock:RKB-ARG-TAPAI": None,
            }
            return [mapping.get(k) for k in keys]

    fake_redis = _FakeRedisWithMget()
    lookup = _register_lookup_tool(fake_redis)
    res = json.loads(lookup({}))

    assert res["count"] == 1
    assert [item["sku"] for item in res["items"]] == ["RKB-ARG-CIKAS"]
    assert res["items"][0]["stok_tersedia_kg"] == 24.6
    assert fake_redis.mget_calls == [["stock:RKB-ARG-CIKAS", "stock:RKB-ARG-TAPAI"]]


def test_lookup_catalog_falls_back_to_stok_when_no_mget() -> None:
    class _FakeRedisNoMget:
        def get(self, key: str) -> str | None:
            if key == "cache:katalog_kopi":
                return json.dumps(
                    [
                        {"sku": "RKB-ARG-CIKAS", "stok_tersedia_kg": 12.5, "status_aktif": True},
                        {"sku": "RKB-ARG-TAPAI", "stok": 4, "status_aktif": True},
                        {"sku": "RKB-ARG-WINEY", "stok_tersedia_kg": True, "status_aktif": True},
                        {"sku": "RKB-ARG-HONEY", "stok_tersedia_kg": "invalid", "status_aktif": True},
                    ]
                )
            return None

    lookup = _register_lookup_tool(_FakeRedisNoMget())
    res = json.loads(lookup({}))

    assert res["count"] == 2
    assert [item["sku"] for item in res["items"]] == ["RKB-ARG-CIKAS", "RKB-ARG-TAPAI"]


@pytest.mark.parametrize(
    ("stock_field", "cached_val", "live_val", "expected_included"),
    [
        ("stok_tersedia_kg", 25, "1.50", True),
        ("stok", 10, "0", False),
        ("stok_tersedia_kg", 10, None, False),
        ("stok_tersedia_kg", 10, "not-a-number", False),
    ],
)
def test_lookup_catalog_mget_schema_fallback_and_stock_boundaries(
    stock_field: str,
    cached_val: int,
    live_val: str | None,
    expected_included: bool,
) -> None:
    class _FakeRedisBoundary:
        def get(self, key: str) -> str | None:
            return json.dumps(
                [
                    {
                        "sku": "RKB-ARG-CIKAS",
                        stock_field: cached_val,
                        "status_aktif": True,
                    }
                ]
            )

        def mget(self, keys: list[str]) -> list[str | None]:
            return [live_val for _ in keys]

    lookup = _register_lookup_tool(_FakeRedisBoundary())
    res = json.loads(lookup({}))

    if expected_included:
        assert res["count"] == 1
        assert res["items"][0]["stok_tersedia_kg"] == 1.5
    else:
        assert res["count"] == 0
        assert res["items"] == []


def test_lookup_catalog_mget_error_fails_closed() -> None:
    class _FakeRedisMgetError:
        def get(self, key: str) -> str | None:
            return json.dumps(
                [{"sku": "RKB-ARG-CIKAS", "stok_tersedia_kg": 10, "status_aktif": True}]
            )

        def mget(self, keys: list[str]) -> list[str | None]:
            raise RuntimeError("redis timeout")

    lookup = _register_lookup_tool(_FakeRedisMgetError())
    res = json.loads(lookup({}))
    assert "error" in res


def test_lookup_schema_omits_sku_enum_and_handler_rejects_unknown_sku() -> None:
    redis_mock = MagicMock()
    registrations: dict[str, dict] = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: registrations.__setitem__(kw["name"], kw)

    register(ctx, redis_client=redis_mock)
    reg = registrations["rkb_lookup_catalog"]
    sku_prop = reg["schema"]["parameters"]["properties"]["sku"]
    assert sku_prop["type"] == "string"
    assert "enum" not in sku_prop
    assert "canonical" in sku_prop["description"].lower()
    assert "rkb" in sku_prop["description"].lower()

    res = json.loads(reg["handler"]({"sku": "RKB-ARG-SUPER99"}))
    assert "error" in res
    assert "RKB-ARG-SUPER99" in res["error"]
    redis_mock.get.assert_not_called()

