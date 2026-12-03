"""Contract and unit tests for RKB-UX-106: read-only Hermes outreach copy & WF-08 structure."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from pydantic import ValidationError

from api.outreach import OutreachCopyRequest, create_outreach_router
from session_db import SessionDB


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _make_readonly_app(db_path: Path) -> FastAPI:
    app = FastAPI()
    ro_db = SessionDB(db_path, read_only=True)
    app.include_router(create_outreach_router(session_db=ro_db))
    return app


def test_outreach_copy_request_schema_validation() -> None:
    """OutreachCopyRequest enforces literal triggers, bounds, and extra='forbid'."""
    valid = OutreachCopyRequest(
        chatId="1001",
        trigger="qris",
        orderId="RKB-20261203-001",
        minutesRemaining=12,
    )
    assert valid.chatId == "1001"
    assert valid.trigger == "qris"
    assert valid.orderId == "RKB-20261203-001"
    assert valid.minutesRemaining == 12

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="consult", unexpected="nope")  # type: ignore[call-arg]

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="promo")  # type: ignore[arg-type]

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="", trigger="consult")

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="qris", minutesRemaining=0)

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="qris", minutesRemaining=31)


@pytest.mark.anyio
async def test_outreach_copy_personalizes_from_profile_without_mutations(tmp_path: Path) -> None:
    """POST /v1/outreach/copy reads SessionDB profile read-only and returns HTML copy."""
    db_path = tmp_path / "sessions.db"
    rw_db = SessionDB(db_path)
    rw_db.upsert_profile(
        "1001",
        customer_name="Budi <Admin>",
        brew_method="V60",
        flavor_profile="fruity & floral",
    )
    rw_db.close()

    app = _make_readonly_app(db_path)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for trigger, extra in [
            ("consult", {}),
            ("qris", {"orderId": "RKB-001", "minutesRemaining": 12}),
            ("dormant", {}),
        ]:
            resp = await client.post(
                "/v1/outreach/copy",
                json={"chatId": "1001", "trigger": trigger, **extra},
            )
            assert resp.status_code == 200
            body = resp.json()
            assert body["personalized"] is True
            text = body["text"]
            assert "V60" in text or "fruity" in text or "Budi" in text
            # Telegram HTML escaping and no raw Markdown
            assert "<script>" not in text
            assert "&lt;Admin&gt;" in text
            assert "**" not in text
            assert "`" not in text
            assert "<b>" in text or "<i>" in text


@pytest.mark.anyio
async def test_outreach_copy_returns_non_personalized_fallback_when_profile_missing(
    tmp_path: Path,
) -> None:
    """Missing profile yields personalized=False with clean Telegram HTML copy."""
    db_path = tmp_path / "empty.db"
    rw_db = SessionDB(db_path)
    rw_db.close()

    app = _make_readonly_app(db_path)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post(
            "/v1/outreach/copy",
            json={
                "chatId": "9999",
                "trigger": "qris",
                "orderId": "RKB-999",
                "minutesRemaining": 10,
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["personalized"] is False
        assert "RKB-999" in body["text"]
        assert "10" in body["text"]
        assert "**" not in body["text"]


@pytest.mark.anyio
async def test_outreach_copy_never_mutates_session_db(tmp_path: Path) -> None:
    """Calling /v1/outreach/copy on a read-only SessionDB performs zero write queries."""
    db_path = tmp_path / "readonly.db"
    rw_db = SessionDB(db_path)
    rw_db.upsert_profile("1001", brew_method="Aeropress")
    rw_db.close()

    ro_db = SessionDB(db_path, read_only=True)
    called_methods: list[str] = []
    orig_get_profile = ro_db.get_profile

    def spy_get_profile(chat_id: str) -> dict[str, Any] | None:
        called_methods.append("get_profile")
        return orig_get_profile(chat_id)

    ro_db.get_profile = spy_get_profile  # type: ignore[method-assign]
    app = FastAPI()
    app.include_router(create_outreach_router(session_db=ro_db))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post(
            "/v1/outreach/copy",
            json={"chatId": "1001", "trigger": "consult"},
        )
        assert resp.status_code == 200
        assert called_methods == ["get_profile"]


def test_wf08_proactive_outreach_workflow_contract() -> None:
    """WF-08 workflow enforces active=false, <=25 nodes, WIB gate, Lua cap, fallback, and 403 optout."""
    wf_path = _repo_root() / "workflows" / "wf08-proactive-outreach.json"
    assert wf_path.exists(), "workflows/wf08-proactive-outreach.json must exist"
    wf = json.loads(wf_path.read_text(encoding="utf-8"))

    assert wf.get("active") is False
    nodes = wf.get("nodes", [])
    assert 5 <= len(nodes) <= 25

    serialized = json.dumps(wf)
    assert "n8n-nodes-base.scheduleTrigger" in serialized
    assert "*/5 * * * *" in serialized
    assert "Asia/Jakarta" in serialized
    assert "/v1/outreach/copy" in serialized
    assert "3000" in serialized
    assert "outreach:optout:" in serialized
    assert "outreach:daily:" in serialized
    assert "outreach:cooldown:" in serialized
    assert "ERR_OPTED_OUT" in serialized
    assert "ERR_DAILY_CAP" in serialized
    assert "ERR_COOLDOWN" in serialized
    assert "Jangan ingatkan lagi" in serialized
    assert "optout:1" in serialized
    assert "403" in serialized
    assert "continueErrorOutput" in serialized
