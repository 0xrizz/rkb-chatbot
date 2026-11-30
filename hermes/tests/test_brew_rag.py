"""Tests for /v1/chat/completions, SessionDB WAL FTS5, and OrderSlotPayload grinding gate."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import ValidationError

from api import app as default_app
from api import create_app
from api.models import ChatCompletionRequest, ChatMessage, OrderSlotPayload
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
