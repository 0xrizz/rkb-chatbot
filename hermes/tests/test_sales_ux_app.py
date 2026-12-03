"""Tests for Consultative Sommelier prompt, rkb_ux envelope, SSE capture, and post-turn memory."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import ValidationError

from api.app import create_app
from api.models import MicroCtaButton, RkbUxEnvelope
from session_db import SessionDB


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _make_catalog_redis(
    *,
    active_stock: float = 4.0,
    empty_stock: float = 0.0,
) -> Any:
    """Build an in-memory fake Redis client serving cache:katalog_kopi."""

    class FakeRedis:
        def ping(self) -> bool:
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
                            "tasting_notes": ["berry", "floral"],
                            "rekomendasi_seduh": ["V60", "Aeropress"],
                            "harga_100g_idr": 45000,
                            "harga_200g_idr": 85000,
                            "harga_1kg_idr": 380000,
                            "stok_tersedia_kg": active_stock,
                            "status_aktif": True,
                        },
                        {
                            "sku": "RKB-ARG-WINEY",
                            "nama_produk": "Argopuro Winey",
                            "kategori": "Arabika",
                            "proses_pasca_panen": "Winey",
                            "tasting_notes": ["grape", "fermented"],
                            "rekomendasi_seduh": ["V60"],
                            "harga_100g_idr": 55000,
                            "harga_200g_idr": 100000,
                            "harga_1kg_idr": 420000,
                            "stok_tersedia_kg": empty_stock,
                            "status_aktif": True,
                        },
                    ],
                }
            )

        def mget(self, keys: list[str]) -> list[str | None]:
            stock_map = {
                "stock:RKB-ARG-CIKAS": str(active_stock),
                "stock:RKB-ARG-WINEY": str(empty_stock),
            }
            return [stock_map.get(k) for k in keys]

    return FakeRedis()


def test_micro_cta_and_rkb_ux_envelope_validation() -> None:
    btn = MicroCtaButton(
        label="Lihat Cikasur",
        verb="detail",
        target="RKB-ARG-CIKAS",
        callbackData="detail:RKB-ARG-CIKAS",
    )
    env = RkbUxEnvelope(microCta=[btn], mediaSku="RKB-ARG-CIKAS")
    assert env.fallbackUsed is False
    assert env.editInPlace is False
    assert len(env.microCta) == 1

    # Rejects > 64 UTF-8 bytes even when character count <= 64
    with pytest.raises(ValidationError):
        MicroCtaButton(
            label="Emoji",
            verb="menu",
            callbackData="☕" * 22,  # 22 chars, 66 UTF-8 bytes
        )

    # Rejects extra fields
    with pytest.raises(ValidationError):
        RkbUxEnvelope(microCta=[], extraField="nope")  # type: ignore[call-arg]

    # Rejects > 4 microCta items
    with pytest.raises(ValidationError):
        RkbUxEnvelope(
            microCta=[
                MicroCtaButton(label=f"B{i}", verb="menu", callbackData=f"menu:{i}")
                for i in range(5)
            ]
        )


@pytest.mark.anyio
async def test_sommelier_prompt_wiki_profile_and_recent_turns_injected(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "state.db"
    seed_db = SessionDB(db_path, read_only=False)
    seed_db.upsert_profile(
        "1001",
        customer_name="Budi",
        brew_method="V60",
        flavor_profile="fruity",
    )
    for idx in range(10):
        role = "user" if idx % 2 == 0 else "assistant"
        seed_db.append_turn("1001", role, f"turn-{idx}")
    seed_db.close()

    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["json"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-1",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "Rekomendasi untuk V60 fruity: Argopuro Natural Cikasur.",
                        },
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    app = create_app(
        db_path=db_path,
        http_transport=httpx.MockTransport(handler),
        redis_client=_make_catalog_redis(),
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "user": "1001",
                    "messages": [{"role": "user", "content": "Saran seduh V60 fruity"}],
                },
            )

    assert resp.status_code == 200
    system_contents = "\n".join(
        m["content"] for m in captured["json"]["messages"] if m["role"] == "system"
    )
    assert "Consultative Sommelier" in system_contents
    assert "V60" in system_contents
    assert "Budi" in system_contents
    # recent_N = 8: turns 2..9 present, turns 0..1 excluded from recent window
    assert "turn-9" in system_contents
    assert "turn-2" in system_contents
    assert "turn-0" not in system_contents


@pytest.mark.anyio
async def test_rkb_ux_allowlist_strips_invalid_skus_and_falls_back(
    tmp_path: Path,
) -> None:
    call_count = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal call_count
        call_count += 1
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-ux",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "Ini pilihan kopi Argopuro terbaik.",
                        },
                        "finish_reason": "stop",
                    }
                ],
                "rkb_ux": {
                    "microCta": [
                        {
                            "label": "Detail Cikasur",
                            "verb": "detail",
                            "target": "RKB-ARG-CIKAS",
                            "callbackData": "detail:RKB-ARG-CIKAS",
                        },
                        {
                            "label": "Stok Habis",
                            "verb": "order",
                            "target": "RKB-ARG-WINEY",
                            "callbackData": "order:RKB-ARG-WINEY",
                        },
                        {
                            "label": "SKU Palsu",
                            "verb": "detail",
                            "target": "AGP-OLD-000",
                            "callbackData": "detail:AGP-OLD-000",
                        },
                        {
                            "label": "Verb Ilegal",
                            "verb": "hack",
                            "callbackData": "hack:now",
                        },
                    ],
                    "mediaSku": "AGP-OLD-000",
                    "editInPlace": False,
                    "fallbackUsed": False,
                },
            },
        )

    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
        redis_client=_make_catalog_redis(active_stock=4.0, empty_stock=0.0),
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "user": "1001",
                    "messages": [{"role": "user", "content": "Mau lihat kopi natural"}],
                },
            )

    assert resp.status_code == 200
    assert call_count == 1
    body = resp.json()
    assert "rkb_ux" in body
    assert len(body["rkb_ux"]["microCta"]) == 1
    assert body["rkb_ux"]["microCta"][0]["target"] == "RKB-ARG-CIKAS"
    assert body["rkb_ux"]["mediaSku"] is None
    assert body["rkb_ux"]["fallbackUsed"] is False


@pytest.mark.anyio
async def test_rkb_ux_invalid_or_empty_emits_deterministic_fallback_without_retry(
    tmp_path: Path,
) -> None:
    call_count = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal call_count
        call_count += 1
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-fallback",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Silakan pilih menu."},
                        "finish_reason": "stop",
                    }
                ],
                "rkb_ux": {
                    "microCta": [
                        {
                            "label": "Out of stock",
                            "verb": "order",
                            "target": "RKB-ARG-WINEY",
                            "callbackData": "order:RKB-ARG-WINEY",
                        }
                    ]
                },
            },
        )

    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
        redis_client=_make_catalog_redis(active_stock=4.0, empty_stock=0.0),
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "user": "1001",
                    "messages": [{"role": "user", "content": "Ada kopi apa?"}],
                },
            )

    assert resp.status_code == 200
    assert call_count == 1
    rkb_ux = resp.json()["rkb_ux"]
    assert rkb_ux["fallbackUsed"] is True
    verbs = [b["verb"] for b in rkb_ux["microCta"]]
    assert "menu" in verbs
    assert "brew" in verbs


@pytest.mark.anyio
async def test_reset_preferensi_clears_profile_deterministically(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    seed_db = SessionDB(db_path, read_only=False)
    seed_db.upsert_profile("1001", brew_method="V60", grind_size="Giling Sedang")
    seed_db.close()

    upstream_called = False

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal upstream_called
        upstream_called = True
        return httpx.Response(500)

    app = create_app(
        db_path=db_path,
        http_transport=httpx.MockTransport(handler),
        redis_client=_make_catalog_redis(),
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "user": "1001",
                    "messages": [{"role": "user", "content": "/reset_preferensi"}],
                },
            )

    assert resp.status_code == 200
    assert upstream_called is False
    body = resp.json()
    assert "rkb_ux" in body
    check_db = SessionDB(db_path, read_only=True)
    assert check_db.get_profile("1001") is None
    check_db.close()


@pytest.mark.anyio
async def test_sse_stream_persists_assistant_turn_and_extracts_profile(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "state.db"

    def handler(_request: httpx.Request) -> httpx.Response:
        sse_lines = [
            'data: {"id":"1","choices":[{"index":0,"delta":{"content":"Halo "}}]}\n\n',
            'data: {"id":"1","choices":[{"index":0,"delta":{"content":"V60 Cikasur cocok!"}}]}\n\n',
            "data: [DONE]\n\n",
        ]
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            content="".join(sse_lines).encode("utf-8"),
        )

    app = create_app(
        db_path=db_path,
        http_transport=httpx.MockTransport(handler),
        redis_client=_make_catalog_redis(),
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.post(
                "/v1/chat/completions",
                json={
                    "user": "1001",
                    "stream": True,
                    "messages": [
                        {
                            "role": "user",
                            "content": "Saya suka V60 fruity giling sedang 200g RKB-ARG-CIKAS",
                        }
                    ],
                },
            )

    assert resp.status_code == 200
    assert "V60 Cikasur cocok!" in resp.text

    check_db = SessionDB(db_path, read_only=True)
    turns = check_db.get_recent_turns("1001", limit=8)
    profile = check_db.get_profile("1001")
    check_db.close()

    assistant_turns = [t for t in turns if t["role"] == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0]["content"] == "Halo V60 Cikasur cocok!"
    assert profile is not None
    assert profile["brew_method"] == "V60"
    assert profile["grind_size"] == "Giling Sedang"
    assert profile["pack_tier"] == "200g"
    assert profile["last_sku_interest"] == "RKB-ARG-CIKAS"
