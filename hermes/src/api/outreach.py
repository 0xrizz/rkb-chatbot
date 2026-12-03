"""Read-only Hermes proactive outreach copy router (/v1/outreach/copy)."""

from __future__ import annotations

import asyncio
import html
import os
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from session_db import SessionDB

OutreachTrigger = Literal["consult", "qris", "dormant"]


class OutreachCopyRequest(BaseModel):
    """Request contract for read-only proactive outreach copy generation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    chatId: Annotated[str, Field(min_length=1, max_length=64)]
    trigger: Annotated[OutreachTrigger, Field()]
    orderId: Annotated[str | None, Field(min_length=1, max_length=64)] = None
    minutesRemaining: Annotated[int | None, Field(ge=1, le=30)] = None


class OutreachCopyResponse(BaseModel):
    """Telegram HTML copy response with personalization indicator."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    text: Annotated[str, Field(min_length=1)]
    personalized: Annotated[bool, Field()]


def _clean_text(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped:
        return None
    return html.escape(stripped, quote=False)


def build_outreach_copy(
    payload: OutreachCopyRequest,
    profile: dict[str, Any] | None,
) -> OutreachCopyResponse:
    """Build Telegram HTML copy from read-only customer profile data."""
    name = _clean_text(profile.get("customer_name")) if profile else None
    brew = _clean_text(profile.get("brew_method")) if profile else None
    flavor = _clean_text(profile.get("flavor_profile")) if profile else None
    personalized = any(item is not None for item in (name, brew, flavor))

    greeting = f"Halo <b>{name}</b>" if name else "Halo Kak"
    order_ref = _clean_text(payload.orderId)

    if payload.trigger == "qris":
        order_label = f" untuk pesanan <code>{order_ref}</code>" if order_ref else ""
        mins_label = (
            f" dalam <b>{payload.minutesRemaining} menit</b>"
            if payload.minutesRemaining is not None
            else " sebelum kedaluwarsa"
        )
        pref_hint = f" (stok <i>{brew}</i> siap disiapkan)" if brew else ""
        text = (
            f"{greeting}, QRIS pembayaran{order_label} akan berakhir{mins_label}{pref_hint}.\n"
            "Jika masih ingin lanjut, silakan selesaikan pembayaran ya."
        )
        return OutreachCopyResponse(text=text, personalized=personalized)

    if payload.trigger == "dormant":
        pref_parts: list[str] = []
        if brew:
            pref_parts.append(f"seduh <b>{brew}</b>")
        if flavor:
            pref_parts.append(f"karakter rasa <i>{flavor}</i>")
        pref_clause = (
            f" untuk {' dengan '.join(pref_parts)} favoritmu" if pref_parts else ""
        )
        text = (
            f"{greeting}, sudah lama tidak ngopi Argopuro bareng kami.\n"
            f"Ada roast terbaru dari Lereng Argopuro{pref_clause}. Mau cek menu hari ini?"
        )
        return OutreachCopyResponse(text=text, personalized=personalized)

    # trigger == "consult"
    consult_parts: list[str] = []
    if brew:
        consult_parts.append(f"metode <b>{brew}</b>")
    if flavor:
        consult_parts.append(f"profil rasa <i>{flavor}</i>")
    detail = f" untuk {' dan '.join(consult_parts)}" if consult_parts else ""
    text = (
        f"{greeting}, masih penasaran dengan pilihan kopi Argopuro{detail}?\n"
        "Balas kapan saja jika ingin lanjut konsultasi atau langsung pilih ukuran kemasan."
    )
    return OutreachCopyResponse(text=text, personalized=personalized)


async def _load_profile_readonly(
    chat_id: str,
    session_db: SessionDB | None,
    db_path: Path | None,
) -> dict[str, Any] | None:
    if session_db is not None:
        return await asyncio.to_thread(session_db.get_profile, chat_id)

    if db_path is None or not db_path.exists():
        return None

    def _read() -> dict[str, Any] | None:
        ro_db = SessionDB(db_path, read_only=True)
        try:
            return ro_db.get_profile(chat_id)
        finally:
            ro_db.close()

    return await asyncio.to_thread(_read)


def create_outreach_router(
    session_db: SessionDB | None = None,
    db_path: Path | None = None,
) -> APIRouter:
    """Create read-only APIRouter exposing POST /v1/outreach/copy."""
    api_router = APIRouter()

    @api_router.post("/v1/outreach/copy", response_model=OutreachCopyResponse)
    async def generate_outreach_copy(
        payload: OutreachCopyRequest,
        request: Request,
    ) -> OutreachCopyResponse:
        active_db = session_db or getattr(request.app.state, "session_db", None)
        resolved_path = db_path
        if resolved_path is None:
            env_path = os.environ.get("HERMES_SESSION_DB_PATH")
            if env_path:
                resolved_path = Path(env_path)

        profile = await _load_profile_readonly(
            payload.chatId,
            active_db,
            resolved_path,
        )
        return build_outreach_copy(payload, profile)

    return api_router


router = create_outreach_router()
