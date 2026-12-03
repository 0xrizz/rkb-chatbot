"""Tests for Hermes environment wiring (REDIS_URL, ROUTER_API_KEY, ROUTER_MODEL)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import redis

from api.app import DEFAULT_ROUTER_MODEL, create_app


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _make_mock_transport(captured: dict[str, Any]) -> httpx.MockTransport:
    """Create a MockTransport that records the outbound request and returns a valid completion."""

    def handler(request: httpx.Request) -> httpx.Response:
        captured["headers"] = dict(request.headers)
        captured["json"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-test",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Siap, sedia Argopuro."},
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    return httpx.MockTransport(handler)


def test_default_router_model_constant() -> None:
    assert DEFAULT_ROUTER_MODEL == "gemini 4 hydrogen low"


@pytest.mark.anyio
async def test_unset_redis_url_falls_back_gracefully(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    captured: dict[str, Any] = {}
    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=_make_mock_transport(captured),
    )

    async with app.router.lifespan_context(app):
        assert app.state.redis_client is None
        assert app.state.router_model == DEFAULT_ROUTER_MODEL
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "model": DEFAULT_ROUTER_MODEL,
                    "messages": [{"role": "user", "content": "Halo kopi Argopuro"}],
                },
            )

    assert resp.status_code == 200
    assert captured["json"]["model"] == DEFAULT_ROUTER_MODEL


@pytest.mark.anyio
async def test_redis_url_pings_at_startup_and_binds_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    ping_count = 0

    class FakeRedisClient:
        def ping(self) -> bool:
            nonlocal ping_count
            ping_count += 1
            return True

        def get(self, key: str) -> str | None:
            if key != "cache:katalog_kopi":
                return None
            return json.dumps(
                {
                    "version": "v1",
                    "ttl_seconds": 300,
                    "source": "Katalog_Kopi",
                    "items": [
                        {
                            "sku": "RKB-ARG-CIKAS",
                            "nama_produk": "Argopuro Natural Cikasur",
                            "kategori": "Arabika",
                            "proses_pasca_panen": "Natural",
                            "harga_100g_idr": 45000,
                            "harga_200g_idr": 85000,
                            "harga_1kg_idr": 380000,
                            "stok_tersedia_kg": 5.0,
                            "status_aktif": True,
                        }
                    ],
                }
            )

        def mget(self, keys: list[str]) -> list[str | None]:
            return ["5.0" if key == "stock:RKB-ARG-CIKAS" else None for key in keys]

    fake_client = FakeRedisClient()

    def fake_from_url(url: str, **kwargs: Any) -> FakeRedisClient:
        calls.append((url, kwargs))
        return fake_client

    monkeypatch.setenv("REDIS_URL", "redis://redis-preprod:6379/0")
    monkeypatch.setattr(redis.Redis, "from_url", staticmethod(fake_from_url))

    captured: dict[str, Any] = {}
    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=_make_mock_transport(captured),
    )

    assert calls == [
        (
            "redis://redis-preprod:6379/0",
            {
                "decode_responses": True,
                "socket_connect_timeout": 0.5,
                "socket_timeout": 1.0,
            },
        )
    ]
    assert ping_count == 0

    async with app.router.lifespan_context(app):
        assert ping_count == 1
        assert app.state.redis_client is fake_client
        assert app.state.redis_reachable is True
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "model": DEFAULT_ROUTER_MODEL,
                    "messages": [{"role": "user", "content": "Ada stok kopi?"}],
                },
            )

    assert resp.status_code == 200
    system_msgs = [
        m["content"] for m in captured["json"]["messages"] if m["role"] == "system"
    ]
    assert any("RKB-ARG-CIKAS" in content for content in system_msgs)


@pytest.mark.anyio
async def test_unreachable_redis_url_starts_cleanly_and_ready_reports_503(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class UnreachableRedisClient:
        def ping(self) -> bool:
            raise redis.ConnectionError("Connection refused")

    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:19999/0")
    monkeypatch.setattr(
        redis.Redis,
        "from_url",
        staticmethod(lambda _url, **_kwargs: UnreachableRedisClient()),
    )

    app = create_app(db_path=tmp_path / "state.db")

    async with app.router.lifespan_context(app):
        assert app.state.redis_reachable is False
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            ready_resp = await client.get("/ready")

    assert ready_resp.status_code == 503
    ready_body = ready_resp.json()
    assert ready_body["status"] == "degraded"
    assert ready_body["checks"]["redis"] is False


@pytest.mark.anyio
async def test_router_api_key_and_model_forwarded_from_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("ROUTER_API_KEY", "  sk-preprod-secret-123  ")
    monkeypatch.setenv("ROUTER_MODEL", "  gemini-2.5-flash  ")

    captured: dict[str, Any] = {}
    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=_make_mock_transport(captured),
    )

    async with app.router.lifespan_context(app):
        assert app.state.router_model == "gemini-2.5-flash"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "model": "gemini-2.5-flash",
                    "messages": [{"role": "user", "content": "Halo"}],
                },
            )

    assert resp.status_code == 200
    assert captured["headers"].get("authorization") == "Bearer sk-preprod-secret-123"
    assert captured["json"]["model"] == "gemini-2.5-flash"


@pytest.mark.anyio
async def test_blank_router_api_key_omits_authorization_header(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("ROUTER_API_KEY", "   ")
    monkeypatch.delenv("ROUTER_MODEL", raising=False)

    captured: dict[str, Any] = {}
    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=_make_mock_transport(captured),
        router_api_key=None,
    )

    async with app.router.lifespan_context(app):
        assert app.state.router_model == DEFAULT_ROUTER_MODEL
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "model": DEFAULT_ROUTER_MODEL,
                    "messages": [{"role": "user", "content": "Halo"}],
                },
            )

    assert resp.status_code == 200
    assert "authorization" not in captured["headers"]
    assert captured["json"]["model"] == DEFAULT_ROUTER_MODEL


@pytest.mark.anyio
@pytest.mark.parametrize("incoming_model", [None, "gemini hydrogen low"])
async def test_configured_router_model_governs_outbound_requests(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    incoming_model: str | None,
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("ROUTER_MODEL", "gemini 4 hydrogen low")

    captured: dict[str, Any] = {}
    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=_make_mock_transport(captured),
    )

    body: dict[str, Any] = {"messages": [{"role": "user", "content": "Halo"}]}
    if incoming_model is not None:
        body["model"] = incoming_model

    async with app.router.lifespan_context(app):
        assert app.state.router_model == "gemini 4 hydrogen low"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post("/v1/chat/completions", json=body)

    assert resp.status_code == 200
    assert captured["json"]["model"] == "gemini 4 hydrogen low"
