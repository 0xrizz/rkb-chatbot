"""Tests for /v1/chat/completions, SessionDB WAL FTS5, and OrderSlotPayload grinding gate."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from api import app as default_app
from api import create_app
from api.models import ChatCompletionRequest, ChatMessage, OrderSlotPayload
from session_db import SessionDB, sanitize_fts5_query
from terroir import GUARDRAIL_DIRECTIVE, OriginRejectedException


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


def test_chat_completions_json_injects_terroir_and_fts5_recall(tmp_path: Path) -> None:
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

    with TestClient(test_app) as client:
        resp = client.post(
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


def test_chat_completions_sse_stream_returns_done(tmp_path: Path) -> None:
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

    with TestClient(test_app) as client:
        resp = client.post(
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


def test_chat_completions_upstream_timeout_returns_504(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"

    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("9router upstream timed out after 4000ms", request=request)

    test_app = create_app(
        db_path=db_path,
        http_transport=httpx.MockTransport(timeout_handler),
        request_timeout_seconds=4.0,
    )

    with TestClient(test_app) as client:
        resp = client.post(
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


def test_origin_rejected_exception_handler_returns_422(tmp_path: Path) -> None:
    test_app = create_app(db_path=tmp_path / "state.db")

    @test_app.get("/_test/reject-origin")
    async def _reject() -> None:
        raise OriginRejectedException(requested="EXT-GAYO-100", trace_id="trace-422")

    with TestClient(test_app) as client:
        resp = client.get("/_test/reject-origin")

    assert resp.status_code == 422
    assert resp.json() == {
        "error": "origin_rejected",
        "code": "RKB_ORIGIN_REJECTED",
        "status": 422,
        "requested": "EXT-GAYO-100",
        "detail": "Origin or SKU 'EXT-GAYO-100' is not in the canonical Argopuro catalog.",
        "traceId": "trace-422",
    }
