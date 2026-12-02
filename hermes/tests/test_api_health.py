"""Tests for Hermes GET /health and GET /ready liveness/readiness probes."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from api.app import create_app


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


class _HealthyRedisClient:
    def __init__(self, catalog_payload: str | None) -> None:
        self._catalog_payload = catalog_payload

    def ping(self) -> bool:
        return True

    def get(self, key: str) -> str | None:
        if key == "cache:katalog_kopi":
            return self._catalog_payload
        return None


class _FailingRedisClient:
    def ping(self) -> bool:
        raise RuntimeError("redis://:super-secret-password@redis-preprod:6379/0 refused")

    def get(self, _key: str) -> str | None:
        raise RuntimeError("redis://:super-secret-password@redis-preprod:6379/0 refused")


@pytest.mark.anyio
async def test_health_returns_200_ok(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    app = create_app(db_path=tmp_path / "state.db")

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.get("/health")

    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}


@pytest.mark.anyio
async def test_ready_returns_200_when_redis_session_db_and_catalog_ok(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    catalog_raw = json.dumps({"version": "v1", "items": []})
    app = create_app(
        db_path=tmp_path / "state.db",
        redis_client=_HealthyRedisClient(catalog_raw),
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.get("/ready")

    assert resp.status_code == 200
    assert resp.json() == {
        "status": "ok",
        "checks": {
            "redis": True,
            "session_db": True,
            "catalog_cache": True,
        },
    }


@pytest.mark.anyio
async def test_ready_returns_503_degraded_when_redis_missing_or_catalog_cold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("ROUTER_API_KEY", "sk-secret-router-key-should-not-leak")

    # 1. Redis client missing (None)
    app_no_redis = create_app(db_path=tmp_path / "no_redis.db")
    async with app_no_redis.router.lifespan_context(app_no_redis):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_no_redis),
            base_url="http://test",
        ) as client:
            resp_no_redis = await client.get("/ready")

    assert resp_no_redis.status_code == 503
    assert resp_no_redis.json() == {
        "status": "degraded",
        "checks": {
            "redis": False,
            "session_db": True,
            "catalog_cache": False,
        },
    }

    # 2. Redis healthy but catalog cache cold (None)
    app_cold_catalog = create_app(
        db_path=tmp_path / "cold_catalog.db",
        redis_client=_HealthyRedisClient(None),
    )
    async with app_cold_catalog.router.lifespan_context(app_cold_catalog):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_cold_catalog),
            base_url="http://test",
        ) as client:
            resp_cold = await client.get("/ready")

    assert resp_cold.status_code == 503
    assert resp_cold.json() == {
        "status": "degraded",
        "checks": {
            "redis": True,
            "session_db": True,
            "catalog_cache": False,
        },
    }

    # 3. Redis raises exception -> booleans only, no secret/exception leakage
    app_failing_redis = create_app(
        db_path=tmp_path / "failing_redis.db",
        redis_client=_FailingRedisClient(),
    )
    async with app_failing_redis.router.lifespan_context(app_failing_redis):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_failing_redis),
            base_url="http://test",
        ) as client:
            resp_err = await client.get("/ready")

    assert resp_err.status_code == 503
    body: dict[str, Any] = resp_err.json()
    assert body == {
        "status": "degraded",
        "checks": {
            "redis": False,
            "session_db": True,
            "catalog_cache": False,
        },
    }
    assert all(type(v) is bool for v in body["checks"].values())
    assert "super-secret-password" not in resp_err.text
    assert "sk-secret-router-key-should-not-leak" not in resp_err.text

    # 4. Closed / broken SessionDB -> session_db is False
    app_closed_db = create_app(
        db_path=tmp_path / "closed_db.db",
        redis_client=_HealthyRedisClient(json.dumps({"version": "v1", "items": []})),
    )
    async with app_closed_db.router.lifespan_context(app_closed_db):
        app_closed_db.state.session_db.close()
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_closed_db),
            base_url="http://test",
        ) as client:
            resp_db_err = await client.get("/ready")

    assert resp_db_err.status_code == 503
    assert resp_db_err.json() == {
        "status": "degraded",
        "checks": {
            "redis": True,
            "session_db": False,
            "catalog_cache": True,
        },
    }


def test_preprod_compose_attaches_egress_and_omits_host_ports() -> None:
    compose_path = Path(__file__).resolve().parents[2] / "docker-compose.preprod.yml"
    content = compose_path.read_text(encoding="utf-8")
    hermes_block = content.split("  hermes:\n", 1)[1].split("  n8n:\n", 1)[0]
    assert "rkb_internal" in hermes_block
    assert "rkb_preprod_egress" in hermes_block
    assert "ports:" not in hermes_block
    assert "healthcheck:" in hermes_block
