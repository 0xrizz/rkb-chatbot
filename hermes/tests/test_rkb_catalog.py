from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock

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
    assert reg["schema"]["parameters"]["additionalProperties"] is False
    assert callable(reg["handler"])
    res = json.loads(tools["rkb_lookup_catalog"]({}))
    assert [item["sku"] for item in res["items"]] == ["RKB-ARG-CIKAS"]
    assert "RKB-ARG-CIKAS" in ALLOWED_SKUS
    assert len(ALLOWED_SKUS) == 8
    redis_mock.get.assert_called_once_with("cache:katalog_kopi")


def test_catalog_lookup_supports_envelope_and_sku_filter() -> None:
    redis_mock = MagicMock()
    redis_mock.get.return_value = json.dumps(
        {
            "version": 1,
            "items": [
                {"sku": "RKB-ARG-CIKAS", "stok": 5, "status_aktif": True},
                {"sku": "RKB-DRP-ASSORT", "stok": 2, "status_aktif": True},
            ],
        }
    )
    tools = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])

    register(ctx, redis_client=redis_mock)
    res = json.loads(tools["rkb_lookup_catalog"]({"sku": "RKB-DRP-ASSORT"}))
    assert [item["sku"] for item in res["items"]] == ["RKB-DRP-ASSORT"]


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
    assert (
        validate_rkb_ux(
            {
                "editInPlace": False,
                "microCta": [
                    {
                        "label": "Pesan Cikasur 100g",
                        "callback_data": "order:RKB-ARG-CIKAS:100g",
                    }
                ],
            }
        )
        is True
    )
    assert (
        validate_rkb_ux(
            {
                "editInPlace": False,
                "microCta": [
                    {
                        "label": "x" * 41,
                        "callback_data": "order:RKB-ARG-CIKAS:100g",
                    }
                ],
            }
        )
        is False
    )
    assert (
        validate_rkb_ux(
            {
                "editInPlace": False,
                "microCta": [
                    {
                        "label": "Bad SKU",
                        "callback_data": "order:GAYO-100:100g",
                    }
                ],
            }
        )
        is False
    )
    assert (
        validate_rkb_ux(
            {
                "editInPlace": False,
                "microCta": [
                    {
                        "label": "Bad Verb",
                        "callback_data": "delete:RKB-ARG-CIKAS:100g",
                    }
                ],
            }
        )
        is False
    )
    assert (
        validate_rkb_ux(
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
        is False
    )


def test_rkb_catalog_plugin_manifest_exists() -> None:
    manifest = Path(__file__).resolve().parents[1] / "plugins" / "rkb_catalog" / "plugin.yaml"
    assert manifest.exists()
    content = manifest.read_text(encoding="utf-8")
    assert "name: rkb_catalog" in content
    assert "rkb_lookup_catalog" in content
