"""Tests for /v1/chat/completions, SessionDB WAL FTS5, and OrderSlotPayload grinding gate."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import ValidationError

from api import app as default_app
from api import create_app
from api.models import ChatCompletionRequest, ChatMessage, OrderSlotPayload
from catalog import CatalogUnavailableError
from session_db import SessionDB, sanitize_fts5_query
from terroir import GUARDRAIL_DIRECTIVE, OriginRejectedException


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def test_session_db_wal_mode_triggers_and_cross_chat_isolation(tmp_path: Path) -> None:
    db_path = tmp_path / "nested" / "state.db"
    db = SessionDB(db_path, read_only=False)
    try:
        mode = db.conn.execute("PRAGMA journal_mode;").fetchone()
        assert mode is not None and str(mode[0]).lower() == "wal"

        row_id = db.append_turn("1001", "user", "Saya suka V60 floral citrus")
        db.append_turn("2002", "user", "Saya suka V60 floral citrus untuk chat lain")

        hits_1001 = db.search("1001", "V60")
        assert len(hits_1001) == 1
        assert hits_1001[0]["id"] == row_id
        assert hits_1001[0]["chat_id"] == "1001"
        assert "V60" in hits_1001[0]["content"]

        # Cross-chat isolation: 2002 search must not return 1001 turns and vice versa.
        hits_2002 = db.search("2002", "V60")
        assert len(hits_2002) == 1
        assert hits_2002[0]["chat_id"] == "2002"
        assert db.search("3003", "V60") == []

        # AFTER UPDATE trigger must remove old token and index new token.
        with db.conn:
            db.conn.execute(
                "UPDATE session_turns SET content = ? WHERE id = ?",
                ("Sekarang saya pilih Tubruk pekat", row_id),
            )
        assert db.search("1001", "V60") == []
        updated_hits = db.search("1001", "Tubruk")
        assert len(updated_hits) == 1
        assert updated_hits[0]["id"] == row_id

        # AFTER DELETE trigger must remove row from FTS5 index.
        with db.conn:
            db.conn.execute("DELETE FROM session_turns WHERE id = ?", (row_id,))
        assert db.search("1001", "Tubruk") == []
    finally:
        db.close()


def test_session_db_fts5_sanitization_and_readonly_guard(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    writer = SessionDB(db_path, read_only=False)
    try:
        writer.append_turn("1001", "user", "NOT OR NEAR V60 kopi argopuro")
    finally:
        writer.close()

    assert sanitize_fts5_query('NOT OR NEAR * ^ " - !!! ???') == '"NOT" "OR" "NEAR"'
    assert sanitize_fts5_query("!!! ???") == ""
    many_tokens = " ".join(f"tok{i}" for i in range(20))
    assert len(sanitize_fts5_query(many_tokens).split()) == 12

    ro_db = SessionDB(db_path, read_only=True)
    try:
        # Punctuation-only query short-circuits without OperationalError.
        assert ro_db.search("1001", "!!! ???") == []
        # Operator-laden query completes safely without OperationalError.
        hits = ro_db.search("1001", 'NOT OR NEAR * ^ " - !!! ???')
        assert len(hits) == 1

        with pytest.raises(PermissionError, match="RKB_SESSION_READ_ONLY"):
            ro_db.append_turn("1001", "user", "blocked write")
    finally:
        ro_db.close()


@pytest.mark.parametrize(
    ("grind_size", "brewing_method", "confirmed", "should_pass"),
    [
        ("Biji Utuh", None, False, True),
        ("Giling Sedang", "V60", False, False),
        ("Giling Sedang", None, True, False),
        ("Giling Halus", "Tubruk", True, True),
    ],
)
def test_order_slot_payload_grinding_gate(
    grind_size: str,
    brewing_method: str | None,
    confirmed: bool,
    should_pass: bool,
) -> None:
    payload: dict[str, Any] = {
        "sku": "RKB-ARG-CIKAS",
        "grind_size": grind_size,
        "brewing_method": brewing_method,
        "brewing_method_confirmed": confirmed,
    }
    if should_pass:
        slot = OrderSlotPayload.model_validate(payload)
        assert slot.grind_size == grind_size
    else:
        with pytest.raises(ValidationError):
            OrderSlotPayload.model_validate(payload)


def test_order_slot_payload_with_grind_size_resets_confirmation_and_extra_forbid() -> None:
    confirmed = OrderSlotPayload(
        sku="RKB-ARG-FWASH",
        grind_size="Giling Sedang",
        brewing_method="V60",
        brewing_method_confirmed=True,
    )
    changed = confirmed.with_grind_size("Giling Halus")
    assert changed.grind_size == "Giling Halus"
    assert changed.brewing_method_confirmed is False

    # Re-validation MUST fail until brewing_method_confirmed is re-confirmed.
    with pytest.raises(ValidationError):
        OrderSlotPayload.model_validate(changed.model_dump())

    # Same grind size keeps confirmation intact.
    unchanged = confirmed.with_grind_size("Giling Sedang")
    assert unchanged.brewing_method_confirmed is True

    # ConfigDict(extra="forbid") & AllowedSku checks.
    with pytest.raises(ValidationError) as exc_extra:
        ChatMessage.model_validate({"role": "user", "content": "Halo", "extra": 1})
    assert any(err["type"] == "extra_forbidden" for err in exc_extra.value.errors())

    with pytest.raises(ValidationError) as exc_req:
        ChatCompletionRequest.model_validate(
            {
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "unexpected": True,
            }
        )
    assert any(err["type"] == "extra_forbidden" for err in exc_req.value.errors())

    with pytest.raises(ValidationError) as exc_sku:
        OrderSlotPayload.model_validate(
            {
                "sku": "EXT-GAYO-100",
                "grind_size": "Biji Utuh",
                "brewing_method_confirmed": False,
            }
        )
    assert any(err["type"] == "literal_error" for err in exc_sku.value.errors())


@pytest.mark.anyio
async def test_chat_completions_json_injects_terroir_and_fts5_recall(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    captured_requests: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_requests.append(body)
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-test-json",
                "object": "chat.completion",
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "Kami rekomendasikan Argopuro Cikasur untuk V60.",
                        },
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    transport = httpx.MockTransport(handler)
    test_app = create_app(
        db_path=db_path,
        router_base_url="http://host.docker.internal:20128/v1",
        http_transport=transport,
    )
    assert default_app is not None

    # Seed prior turn before startup or via writable SessionDB inside lifespan.
    seed_db = SessionDB(db_path, read_only=False)
    seed_db.append_turn("1001", "user", "Saya biasa seduh pakai V60")
    seed_db.close()

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Ada kopi Gayo untuk V60?"}],
                "stream": False,
                "user": "1001",
            },
        )

    assert resp.status_code == 200
    data = resp.json()
    assert data["choices"][0]["finish_reason"] == "stop"

    assert len(captured_requests) == 1
    sent_messages = captured_requests[0]["messages"]
    system_contents = [m["content"] for m in sent_messages if m["role"] == "system"]
    assert any(GUARDRAIL_DIRECTIVE in content for content in system_contents)
    assert any("V60" in content for content in system_contents)


@pytest.mark.anyio
async def test_chat_completions_sse_stream_returns_done(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    sse_payload = (
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Argopuro "},"finish_reason":null}]}\n\n'
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
        "data: [DONE]\n\n"
    ).encode("utf-8")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            content=sse_payload,
        )

    test_app = create_app(
        db_path=db_path,
        http_transport=httpx.MockTransport(handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Rekomendasi V60 Argopuro"}],
                "stream": True,
                "user": "1001",
            },
        )

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/event-stream")
    assert '"finish_reason":"stop"' in resp.text or '"finish_reason": "stop"' in resp.text
    assert "data: [DONE]" in resp.text


@pytest.mark.anyio
async def test_chat_completions_upstream_timeout_returns_504(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"

    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("9router upstream timed out after 4000ms", request=request)

    test_app = create_app(
        db_path=db_path,
        http_transport=httpx.MockTransport(timeout_handler),
        request_timeout_seconds=4.0,
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": False,
            },
        )

    assert resp.status_code == 504
    body = resp.json()
    assert body["code"] == "RKB_UPSTREAM_TIMEOUT"
    assert body["status"] == 504


@pytest.mark.anyio
async def test_origin_rejected_exception_handler_returns_422(tmp_path: Path) -> None:
    test_app = create_app(db_path=tmp_path / "state.db")

    @test_app.get("/_test/reject-origin")
    async def _reject() -> None:
        raise OriginRejectedException(requested="EXT-GAYO-100", trace_id="trace-422")

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.get("/_test/reject-origin")

    assert resp.status_code == 422
    assert resp.json() == {
        "error": "origin_rejected",
        "code": "RKB_ORIGIN_REJECTED",
        "status": 422,
        "requested": "EXT-GAYO-100",
        "detail": "Origin or SKU 'EXT-GAYO-100' is not in the canonical Argopuro catalog.",
        "traceId": "trace-422",
    }


class _SlowMultiChunkStream(httpx.AsyncByteStream):
    def __init__(self, chunks: list[bytes], delay_per_chunk: float) -> None:
        self._chunks = chunks
        self._delay_per_chunk = delay_per_chunk

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self._chunks:
            await asyncio.sleep(self._delay_per_chunk)
            yield chunk


@pytest.mark.anyio
async def test_chat_completions_wall_clock_timeout_json_multi_chunk(tmp_path: Path) -> None:
    async def handler(request: httpx.Request) -> httpx.Response:
        # 3 chunks * 0.03s = 0.09s total > 0.05s deadline, though each read is < 0.05s.
        return httpx.Response(
            200,
            headers={"Content-Type": "application/json"},
            stream=_SlowMultiChunkStream(
                [b'{"id":"1",', b'"choices":[],', b'"model":"x"}'],
                delay_per_chunk=0.03,
            ),
        )

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
        request_timeout_seconds=0.05,
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": False,
            },
        )

    assert resp.status_code == 504
    assert resp.json() == {
        "error": "upstream_timeout",
        "code": "RKB_UPSTREAM_TIMEOUT",
        "status": 504,
    }


@pytest.mark.anyio
async def test_chat_completions_wall_clock_timeout_sse_pre_header_and_mid_stream(
    tmp_path: Path,
) -> None:
    async def pre_header_slow_handler(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.08)
        return httpx.Response(200, content=b"data: [DONE]\n\n")

    pre_header_app = create_app(
        db_path=tmp_path / "pre.db",
        http_transport=httpx.MockTransport(pre_header_slow_handler),
        request_timeout_seconds=0.05,
    )

    async with (
        pre_header_app.router.lifespan_context(pre_header_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=pre_header_app),
            base_url="http://testserver",
        ) as client,
    ):
        pre_resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    assert pre_resp.status_code == 504
    assert pre_resp.json()["code"] == "RKB_UPSTREAM_TIMEOUT"

    async def mid_stream_slow_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            stream=_SlowMultiChunkStream(
                [
                    b'data: {"choices":[{"delta":{"content":"Halo "}}]}\n\n',
                    b'data: {"choices":[{"delta":{"content":"Argopuro"}}]}\n\n',
                    b"data: [DONE]\n\n",
                ],
                delay_per_chunk=0.03,
            ),
        )

    mid_app = create_app(
        db_path=tmp_path / "mid.db",
        http_transport=httpx.MockTransport(mid_stream_slow_handler),
        request_timeout_seconds=0.05,
    )

    async with (
        mid_app.router.lifespan_context(mid_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=mid_app),
            base_url="http://testserver",
        ) as client,
    ):
        mid_resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    assert mid_resp.status_code == 200
    assert "RKB_UPSTREAM_TIMEOUT" in mid_resp.text
    assert "data: [DONE]" in mid_resp.text


@pytest.mark.anyio
async def test_chat_completions_non_json_upstream_body_returns_502(tmp_path: Path) -> None:
    def html_502_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            502,
            headers={"Content-Type": "text/html"},
            text="<html><body>502 Bad Gateway</body></html>",
        )

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(html_502_handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": False,
            },
        )

    assert resp.status_code == 502
    assert resp.json() == {
        "error": "upstream_invalid_response",
        "code": "RKB_UPSTREAM_INVALID_RESPONSE",
        "status": 502,
    }


@pytest.mark.anyio
async def test_chat_completions_connect_error_returns_502(tmp_path: Path) -> None:
    def connect_error_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("Connection refused", request=request)

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(connect_error_handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp_json = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": False,
            },
        )
        resp_sse = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    expected = {
        "error": "upstream_error",
        "code": "RKB_UPSTREAM_ERROR",
        "status": 502,
    }
    assert resp_json.status_code == 502
    assert resp_json.json() == expected
    assert resp_sse.status_code == 502
    assert resp_sse.json() == expected


@pytest.mark.anyio
async def test_chat_completions_sse_upstream_error_status_not_masked_as_200(
    tmp_path: Path,
) -> None:
    def upstream_503_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            503,
            headers={"Content-Type": "text/plain"},
            text="Service Unavailable",
        )

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(upstream_503_handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    assert resp.status_code == 503
    assert resp.json() == {
        "error": "upstream_error",
        "code": "RKB_UPSTREAM_ERROR",
        "status": 503,
    }


class _StubRedis:
    def __init__(self, store: dict[str, str | bytes]) -> None:
        self._store = dict(store)

    def get(self, key: str) -> str | bytes | None:
        return self._store.get(key)

    def mget(self, keys: list[str]) -> list[str | bytes | None]:
        return [self._store.get(key) for key in keys]


def _warm_catalog_redis() -> _StubRedis:
    envelope = {
        "version": "2026-11-30T00:00:00Z",
        "ttl_seconds": 300,
        "source": "Katalog_Kopi",
        "items": [
            {
                "sku": "RKB-ARG-CIKAS",
                "nama_produk": "Argopuro Cikasur Natural",
                "kategori": "Arabika",
                "proses_pasca_panen": "Natural",
                "cupping_score": 87.0,
                "tasting_notes": ["Blackberry", "Winey"],
                "rekomendasi_seduh": ["V60", "Aeropress"],
                "harga_100g_idr": 45000,
                "harga_200g_idr": 85000,
                "harga_1kg_idr": 360000,
                "stok_tersedia_kg": 10.0,
                "status_aktif": True,
            }
        ],
    }
    return _StubRedis(
        {
            "cache:katalog_kopi": json.dumps(envelope),
            "stock:RKB-ARG-CIKAS": "4.5",
        }
    )


def test_session_db_multi_token_or_fallback_and_thread_safety(tmp_path: Path) -> None:
    db_path = tmp_path / "concurrent.db"
    db = SessionDB(db_path, read_only=False)
    try:
        db.append_turn("1001", "user", "Argopuro Cikasur natural")
        db.append_turn("2002", "user", "Cikasur espresso untuk chat lain")

        # Multi-token query without full AND match falls back to OR within chat_id=1001 only.
        hits = db.search("1001", "Cikasur espresso")
        assert len(hits) == 1
        assert hits[0]["chat_id"] == "1001"

        def _worker(idx: int) -> int:
            turn_id = db.append_turn("thread-chat", "user", f"Seduh V60 putaran {idx}")
            _ = db.search("thread-chat", "V60")
            return turn_id

        with ThreadPoolExecutor(max_workers=8) as pool:
            ids = list(pool.map(_worker, range(32)))
        assert len(set(ids)) == 32
    finally:
        db.close()


def test_order_slot_payload_is_frozen_and_validates_new_grind() -> None:
    slot = OrderSlotPayload(
        sku="RKB-ARG-FWASH",
        grind_size="Giling Sedang",
        brewing_method="V60",
        brewing_method_confirmed=True,
    )
    with pytest.raises(ValidationError):
        slot.grind_size = "Giling Halus"  # type: ignore[misc]

    with pytest.raises(ValidationError):
        slot.with_grind_size("InvalidGrind")  # type: ignore[arg-type]


@pytest.mark.anyio
async def test_chat_completions_catalog_grounding_and_redirect_skus(tmp_path: Path) -> None:
    captured_requests: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_requests.append(body)
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-grounded",
                "object": "chat.completion",
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "Silakan coba RKB-ARG-CIKAS atau RKB-ARG-WINEY.",
                        },
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
        redis_client=_warm_catalog_redis(),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Ada kopi Gayo?"}],
                "stream": False,
                "user": "1001",
            },
        )

    assert resp.status_code == 200
    system_msgs = [m["content"] for m in captured_requests[0]["messages"] if m["role"] == "system"]
    joined_sys = "\n".join(system_msgs)
    assert GUARDRAIL_DIRECTIVE in joined_sys
    assert "RKB-ARG-CIKAS" in joined_sys
    assert "RKB-ARG-WINEY" in joined_sys
    assert "4.5" in joined_sys
    assert "45000" in joined_sys

    ro_db = SessionDB(tmp_path / "state.db", read_only=True)
    try:
        rows = ro_db.conn.execute(
            "SELECT role, content FROM session_turns WHERE chat_id = ? ORDER BY id",
            ("1001",),
        ).fetchall()
    finally:
        ro_db.close()
    assert rows == [
        ("user", "Ada kopi Gayo?"),
        ("assistant", "Silakan coba RKB-ARG-CIKAS atau RKB-ARG-WINEY."),
    ]


@pytest.mark.anyio
async def test_chat_completions_cold_catalog_returns_503(tmp_path: Path) -> None:
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json={})

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
        redis_client=_StubRedis({}),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Ada kopi apa saja?"}],
                "stream": False,
                "user": "1001",
            },
        )

    assert resp.status_code == 503
    assert resp.json()["code"] == CatalogUnavailableError.code
    assert called is False


@pytest.mark.anyio
async def test_chat_completions_failed_upstream_does_not_persist_turns(tmp_path: Path) -> None:
    attempt = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempt
        attempt += 1
        if attempt == 1:
            raise httpx.ReadTimeout("timeout", request=request)
        if attempt == 2:
            raise httpx.ConnectError("refused", request=request)
        return httpx.Response(
            200,
            json={
                "id": "ok",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "Siap!"}}],
            },
        )

    db_path = tmp_path / "state.db"
    test_app = create_app(db_path=db_path, http_transport=httpx.MockTransport(handler))

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        r1 = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Saya mau V60"}],
                "stream": False,
                "user": "1001",
            },
        )
        r2 = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Saya mau V60"}],
                "stream": False,
                "user": "1001",
            },
        )
        assert r1.status_code == 504
        assert r2.status_code == 502

        ro_mid = SessionDB(db_path, read_only=True)
        try:
            assert ro_mid.search("1001", "V60") == []
        finally:
            ro_mid.close()

        r3 = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Saya mau V60"}],
                "stream": False,
                "user": "1001",
            },
        )
        assert r3.status_code == 200

    ro_after = SessionDB(db_path, read_only=True)
    try:
        rows = ro_after.conn.execute(
            "SELECT role, content FROM session_turns WHERE chat_id = ? ORDER BY id",
            ("1001",),
        ).fetchall()
    finally:
        ro_after.close()
    assert rows == [("user", "Saya mau V60"), ("assistant", "Siap!")]


class _FailingMidStream(httpx.AsyncByteStream):
    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b'data: {"choices":[{"delta":{"content":"Halo"}}]}\n'
        raise httpx.ReadError("mid-stream connection reset")


@pytest.mark.anyio
async def test_chat_completions_sse_missing_done_and_midstream_error_framing(
    tmp_path: Path,
) -> None:
    def missing_done_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            content=b'data: {"choices":[{"delta":{"content":"Halo"}}]}\n',
        )

    app_missing_done = create_app(
        db_path=tmp_path / "missing_done.db",
        http_transport=httpx.MockTransport(missing_done_handler),
    )

    async with (
        app_missing_done.router.lifespan_context(app_missing_done),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_missing_done),
            base_url="http://testserver",
        ) as client,
    ):
        resp_done = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    assert resp_done.status_code == 200
    assert '\n\ndata: [DONE]\n\n' in resp_done.text

    def midstream_err_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            stream=_FailingMidStream(),
        )

    app_mid_err = create_app(
        db_path=tmp_path / "mid_err.db",
        http_transport=httpx.MockTransport(midstream_err_handler),
    )

    async with (
        app_mid_err.router.lifespan_context(app_mid_err),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_mid_err),
            base_url="http://testserver",
        ) as client,
    ):
        resp_err = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    assert resp_err.status_code == 200
    assert '\n\ndata: {"error": "upstream_error", "code": "RKB_UPSTREAM_ERROR"}\n\ndata: [DONE]\n\n' in resp_err.text


class _ExplodingErrorBodyStream(httpx.AsyncByteStream):
    async def __aiter__(self) -> AsyncIterator[bytes]:
        raise AssertionError("aread() must not consume upstream error body on stream=True")
        yield b""


@pytest.mark.anyio
async def test_chat_completions_sse_error_skips_aread_and_always_closes_client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, stream=_ExplodingErrorBodyStream())

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )
    assert resp.status_code == 503
    assert resp.json()["code"] == "RKB_UPSTREAM_ERROR"

    close_calls = 0
    orig_aclose = httpx.AsyncClient.aclose
    orig_stream = httpx.AsyncClient.stream

    async def _counting_aclose(self: httpx.AsyncClient) -> None:
        nonlocal close_calls
        close_calls += 1
        await orig_aclose(self)

    class _FailingExitCM:
        def __init__(self, inner: Any) -> None:
            self._inner = inner

        async def __aenter__(self) -> Any:
            return await self._inner.__aenter__()

        async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> Any:
            await self._inner.__aexit__(exc_type, exc, tb)
            raise RuntimeError("simulated __aexit__ failure")

    def _wrapped_stream(self: httpx.AsyncClient, *args: Any, **kwargs: Any) -> Any:
        return _FailingExitCM(orig_stream(self, *args, **kwargs))

    monkeypatch.setattr(httpx.AsyncClient, "aclose", _counting_aclose)
    monkeypatch.setattr(httpx.AsyncClient, "stream", _wrapped_stream)

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        with pytest.raises(RuntimeError, match="simulated __aexit__ failure"):
            await client.post(
                "/v1/chat/completions",
                json={
                    "model": "gemini hydrogen low",
                    "messages": [{"role": "user", "content": "Halo"}],
                    "stream": True,
                },
            )

    # httpx.AsyncClient.__aexit__ closes _transport directly, so aclose() == 1 proves app cleanup ran.
    assert close_calls == 1


@pytest.mark.anyio
async def test_chat_completions_single_deadline_across_redis_and_stream(tmp_path: Path) -> None:
    import time

    class _SlowRedis(_StubRedis):
        def get(self, key: str) -> str | bytes | None:
            time.sleep(0.06)
            return super().get(key)

    warm_base = _warm_catalog_redis()
    slow_redis = _SlowRedis(warm_base._store)

    async def slow_upstream(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.05)
        return httpx.Response(200, content=b"data: [DONE]\n\n")

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(slow_upstream),
        request_timeout_seconds=0.08,
        redis_client=slow_redis,
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Halo"}],
                "stream": True,
            },
        )

    assert resp.status_code == 504
    assert resp.json()["code"] == "RKB_UPSTREAM_TIMEOUT"


@pytest.mark.anyio
async def test_chat_completions_enforces_terroir_gate_and_draft_validator_422(
    tmp_path: Path,
) -> None:
    from api.app import TELEGRAM_HTML_FORMAT_DIRECTIVE

    upstream_calls = 0
    captured_payloads: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal upstream_calls
        upstream_calls += 1
        body = json.loads(request.content.decode("utf-8"))
        captured_payloads.append(body)
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-safe",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": "<b>Argopuro Cikasur</b> siap diseduh.",
                        },
                        "finish_reason": "stop",
                    }
                ],
            },
        )

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        # 1a. Request with sku="EXT-GAYO-100" -> 422 RKB_ORIGIN_REJECTED without calling LLM
        resp_sku = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Cek stok"}],
                "sku": "EXT-GAYO-100",
            },
        )
        assert resp_sku.status_code == 422
        assert resp_sku.json()["code"] == "RKB_ORIGIN_REJECTED"
        assert upstream_calls == 0

        # 1b. Request with tool message containing {"sku": "EXT-GAYO-100"} -> 422 RKB_ORIGIN_REJECTED
        resp_tool_sku = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [
                    {"role": "user", "content": "Cek stok"},
                    {"role": "tool", "content": json.dumps({"sku": "EXT-GAYO-100"})},
                ],
            },
        )
        assert resp_tool_sku.status_code == 422
        assert resp_tool_sku.json()["code"] == "RKB_ORIGIN_REJECTED"
        assert upstream_calls == 0

        # 2. Request with order_draft having Giling Halus + brewing_method_confirmed=False
        #    -> 422 RKB_VALIDATION_FAILED + EMIT_INLINE_KEYBOARD without calling LLM
        resp_draft = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Pesan Cikasur giling halus"}],
                "order_draft": {
                    "chat_id": 1001,
                    "items": [
                        {
                            "sku": "RKB-ARG-CIKAS",
                            "packaging_grams": "100g",
                            "quantity": 1,
                            "grind_size": "Giling Halus",
                            "brewing_method_confirmed": False,
                        }
                    ],
                },
            },
        )
        assert resp_draft.status_code == 422
        draft_body = resp_draft.json()
        assert draft_body["code"] == "RKB_VALIDATION_FAILED"
        assert draft_body["action_required"] == "EMIT_INLINE_KEYBOARD"
        assert upstream_calls == 0

        # 3. Normal request (with valid sku/order_draft) -> upstream outbound_messages contains
        #    TELEGRAM_HTML_FORMAT_DIRECTIVE and does NOT leak sku/order_draft to upstream LLM
        resp_ok = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Rekomendasi V60"}],
                "sku": "RKB-ARG-CIKAS",
            },
        )
        assert resp_ok.status_code == 200
        assert upstream_calls == 1
        sent = captured_payloads[0]
        assert "sku" not in sent
        assert "order_draft" not in sent
        system_msgs = [m["content"] for m in sent["messages"] if m["role"] == "system"]
        assert TELEGRAM_HTML_FORMAT_DIRECTIVE in system_msgs
        assert any(
            "<b>" in msg and "<i>" in msg and "<code>" in msg and "**" in msg and "`" in msg
            for msg in system_msgs
        )


@pytest.mark.anyio
async def test_chat_completions_validates_upstream_tool_calls(tmp_path: Path) -> None:
    def bad_sku_tool_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-tool-bad",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "call_1",
                                    "type": "function",
                                    "function": {
                                        "name": "check_stock",
                                        "arguments": json.dumps({"sku": "EXT-GAYO-100"}),
                                    },
                                }
                            ],
                        },
                        "finish_reason": "tool_calls",
                    }
                ],
            },
        )

    test_app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(bad_sku_tool_handler),
    )

    async with (
        test_app.router.lifespan_context(test_app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=test_app),
            base_url="http://testserver",
        ) as client,
    ):
        resp = await client.post(
            "/v1/chat/completions",
            json={
                "model": "gemini hydrogen low",
                "messages": [{"role": "user", "content": "Cek stok"}],
            },
        )

    assert resp.status_code == 422
    assert resp.json()["code"] == "RKB_ORIGIN_REJECTED"
