"""FastAPI application factory for Hermes /v1/chat/completions cognitive coprocessor."""

from __future__ import annotations

import asyncio
import json
import os
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import redis
from fastapi import BackgroundTasks, FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import ValidationError

from api import outreach
from api.models import ChatCompletionRequest, MicroCtaButton, RkbUxEnvelope
from catalog import (
    ALLOWED_SKUS,
    CatalogUnavailableError,
    TerroirProductVO,
    load_active_catalog,
)
from session_db import SessionDB
from slots import SlotValidationResult, validate_order_draft
from terroir import OriginRejectedException, TerroirGate, scan_terroir_inbound
from wiki_db import WikiDB

DEFAULT_ROUTER_BASE_URL = "http://host.docker.internal:20128/v1"
DEFAULT_ROUTER_MODEL = "gemini 4 hydrogen low"
TELEGRAM_HTML_FORMAT_DIRECTIVE = (
    "Format replies for Telegram HTML parse_mode: use plain text or only "
    "Telegram-supported HTML tags (<b>, <i>, <code>). Never emit raw Markdown "
    "(no **, __, #, or ` backticks)."
)
CONSULTATIVE_SOMMELIER_PROMPT = (
    "Role: Consultative Sommelier for Rumah Kopi Banjarsengon (Argopuro). "
    "Ask 0-2 adaptive discovery questions (brew method, flavor preference, grind/pack) "
    "when unclear, then recommend 1-2 curated active SKUs from the catalog with a concise micro-CTA. "
    "Optional rkb_ux envelope may include up to 4 microCta buttons with verbs "
    "(menu, detail, order, brew, reset, optout) and callbackData <= 64 bytes."
)
_DEFAULT_FALLBACK_CTAS: tuple[MicroCtaButton, ...] = (
    MicroCtaButton(label="📋 Lihat Menu", verb="menu", callbackData="menu:all"),
    MicroCtaButton(label="☕ Tanya Seduh", verb="brew", callbackData="brew:ask"),
)
_BREW_METHODS: tuple[str, ...] = (
    "V60",
    "Aeropress",
    "Tubruk",
    "Espresso",
    "Cold Brew",
    "French Press",
    "Moka Pot",
)
_GRIND_SIZES: tuple[str, ...] = (
    "Biji Utuh",
    "Giling Kasar",
    "Giling Sedang",
    "Giling Halus",
)
_FLAVOR_KEYWORDS: tuple[str, ...] = (
    "fruity",
    "floral",
    "nutty",
    "chocolate",
    "caramel",
    "winey",
    "sweet",
    "asam",
    "manis",
    "bold",
    "clean",
    "bright",
)
_PACK_TIERS: tuple[str, ...] = ("100g", "200g", "1kg")
_SKU_PATTERN = re.compile(r"\b(?:RKB|AGP)-[A-Z0-9-]+\b")


def _recall_turns(
    db_path: Path,
    chat_id: str,
    query: str,
    limit: int = 5,
) -> list[dict[str, Any]]:
    """Query FTS5 prior turns using an ephemeral read-only SessionDB connection."""
    ro_db = SessionDB(db_path, read_only=True)
    try:
        return ro_db.search(chat_id, query, limit=limit)
    finally:
        ro_db.close()


def _format_catalog_context(products: list[TerroirProductVO]) -> str:
    """Format active canonical Argopuro SKUs, prices, and live stock for LLM grounding."""
    if not products:
        return "Active canonical Argopuro catalog: No active SKUs currently available."

    lines: list[str] = ["Active canonical Argopuro catalog:"]
    for prod in products:
        price_parts = [f"100g=Rp{prod.harga_100g_idr}"]
        if prod.harga_200g_idr is not None:
            price_parts.append(f"200g=Rp{prod.harga_200g_idr}")
        if prod.harga_1kg_idr is not None:
            price_parts.append(f"1kg=Rp{prod.harga_1kg_idr}")
        notes = ", ".join(prod.tasting_notes) if prod.tasting_notes else "-"
        brew = ", ".join(prod.rekomendasi_seduh) if prod.rekomendasi_seduh else "-"
        lines.append(
            f"- {prod.sku} | {prod.nama_produk} ({prod.kategori}, {prod.proses_pasca_panen}) | "
            f"Harga: {', '.join(price_parts)} | Stok: {prod.stok_tersedia_kg} kg | "
            f"Notes: {notes} | Seduh: {brew}"
        )
    return "\n".join(lines)


def _extract_assistant_content(body: Any) -> str | None:
    """Extract non-empty assistant reply text from an OpenAI chat completion payload."""
    if not isinstance(body, dict):
        return None
    choices = body.get("choices")
    if not isinstance(choices, list) or not choices:
        return None
    first = choices[0]
    if not isinstance(first, dict):
        return None
    message = first.get("message")
    if not isinstance(message, dict):
        return None
    content = message.get("content")
    if isinstance(content, str) and content.strip():
        return content
    return None


def _is_reset_command(text: str) -> bool:
    normalized = text.strip().lower()
    return normalized in {"/reset_preferensi", "reset:profile"} or normalized.startswith(
        "/reset_preferensi "
    )


def _format_profile_context(profile: dict[str, Any]) -> str:
    fields: list[str] = []
    for key in (
        "customer_name",
        "brew_method",
        "flavor_profile",
        "grind_size",
        "pack_tier",
        "last_sku_interest",
    ):
        val = profile.get(key)
        if val:
            fields.append(f"{key}={val}")
    if profile.get("opt_out_proactive"):
        fields.append("opt_out_proactive=True")
    if not fields:
        return ""
    return "Customer profile preferences: " + ", ".join(fields)


def _format_recent_turns_context(turns: list[dict[str, Any]]) -> str:
    lines = [f"- [{turn['role']}] {turn['content']}" for turn in turns]
    return "Recent conversation context:\n" + "\n".join(lines)


def _is_sku_available(
    sku: str,
    active_skus: set[str],
    stock_by_sku: dict[str, float] | None,
) -> bool:
    if sku not in active_skus:
        return False
    if stock_by_sku is not None and stock_by_sku.get(sku, 0.0) <= 0:
        return False
    return True


def _validate_rkb_ux(
    raw_ux: Any,
    active_skus: set[str],
    stock_by_sku: dict[str, float] | None,
) -> RkbUxEnvelope:
    if not isinstance(raw_ux, dict):
        return RkbUxEnvelope(
            microCta=list(_DEFAULT_FALLBACK_CTAS),
            mediaSku=None,
            editInPlace=False,
            fallbackUsed=True,
        )

    raw_media = raw_ux.get("mediaSku")
    media_sku = (
        raw_media
        if isinstance(raw_media, str)
        and _is_sku_available(raw_media, active_skus, stock_by_sku)
        else None
    )
    edit_in_place = bool(raw_ux.get("editInPlace", False))

    raw_buttons = raw_ux.get("microCta")
    valid_buttons: list[MicroCtaButton] = []
    if isinstance(raw_buttons, list):
        for item in raw_buttons:
            if not isinstance(item, dict):
                continue
            try:
                btn = MicroCtaButton.model_validate(item)
            except ValidationError:
                continue
            if btn.verb in ("detail", "order") and (
                not btn.target
                or not _is_sku_available(btn.target, active_skus, stock_by_sku)
            ):
                continue
            valid_buttons.append(btn)
            if len(valid_buttons) >= 4:
                break

    if not valid_buttons:
        return RkbUxEnvelope(
            microCta=list(_DEFAULT_FALLBACK_CTAS),
            mediaSku=media_sku,
            editInPlace=edit_in_place,
            fallbackUsed=True,
        )

    return RkbUxEnvelope(
        microCta=valid_buttons,
        mediaSku=media_sku,
        editInPlace=edit_in_place,
        fallbackUsed=bool(raw_ux.get("fallbackUsed", False)),
    )


def _extract_profile_updates(
    user_text: str,
    assistant_text: str | None,
    active_skus: set[str],
) -> dict[str, Any]:
    updates: dict[str, Any] = {}
    lowered = user_text.lower()
    for method in _BREW_METHODS:
        if method.lower() in lowered:
            updates["brew_method"] = method
            break
    for grind in _GRIND_SIZES:
        if grind.lower() in lowered:
            updates["grind_size"] = grind
            break
    flavors = [kw for kw in _FLAVOR_KEYWORDS if kw in lowered]
    if flavors:
        updates["flavor_profile"] = ", ".join(flavors)
    for tier in _PACK_TIERS:
        if tier in lowered:
            updates["pack_tier"] = tier
            break

    combined = f"{user_text}\n{assistant_text or ''}"
    for match in _SKU_PATTERN.findall(combined.upper()):
        if match in active_skus:
            updates["last_sku_interest"] = match
            break
    return updates


def _persist_post_turn_profile(
    session_db: SessionDB,
    chat_id: str,
    user_text: str,
    assistant_text: str | None,
    active_skus: set[str],
) -> None:
    updates = _extract_profile_updates(user_text, assistant_text, active_skus)
    session_db.upsert_profile(chat_id, **updates)


def _extract_sse_delta_content(line: str) -> str | None:
    stripped = line.strip()
    if not stripped.startswith("data:"):
        return None
    payload_str = stripped[5:].strip()
    if not payload_str or payload_str == "[DONE]":
        return None
    try:
        parsed = json.loads(payload_str)
    except ValueError:
        return None
    if not isinstance(parsed, dict):
        return None
    choices = parsed.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return None
    delta = choices[0].get("delta")
    if not isinstance(delta, dict):
        return None
    content = delta.get("content")
    return content if isinstance(content, str) and content else None


async def _close_stream_resources(
    stream_cm: Any,
    client: httpx.AsyncClient,
    *,
    entered: bool,
) -> None:
    """Close upstream stream context manager and HTTP client unconditionally."""
    try:
        if entered:
            await stream_cm.__aexit__(None, None, None)
    finally:
        await client.aclose()


def create_app(
    db_path: Path | None = None,
    router_base_url: str | None = None,
    http_transport: httpx.AsyncBaseTransport | None = None,
    request_timeout_seconds: float = 8.0,
    redis_client: Any | None = None,
    router_api_key: str | None = None,
    router_model: str | None = None,
    wiki_db: WikiDB | None = None,
) -> FastAPI:
    """Create the Hermes FastAPI application with WAL SessionDB lifespan and 4s upstream budget."""
    resolved_db_path = (
        Path(db_path)
        if db_path is not None
        else Path(os.environ.get("HERMES_DB_PATH", "state.db"))
    )
    resolved_base_url = (
        router_base_url
        or os.environ.get("ROUTER_BASE_URL")
        or DEFAULT_ROUTER_BASE_URL
    ).rstrip("/")
    configured_router_model = (
        router_model
        if router_model is not None
        else os.environ.get("ROUTER_MODEL", "")
    ).strip()
    resolved_router_model = configured_router_model or DEFAULT_ROUTER_MODEL
    raw_api_key = (
        router_api_key
        if router_api_key is not None
        else os.environ.get("ROUTER_API_KEY", "")
    )
    resolved_api_key = raw_api_key.strip() or None

    resolved_redis_client = redis_client
    if resolved_redis_client is None:
        redis_url = os.environ.get("REDIS_URL", "").strip()
        if redis_url:
            resolved_redis_client = redis.Redis.from_url(
                redis_url,
                decode_responses=True,
                socket_connect_timeout=0.5,
                socket_timeout=1.0,
            )

    @asynccontextmanager
    async def lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
        session_db = SessionDB(resolved_db_path, read_only=False)
        await asyncio.to_thread(session_db.prune_expired_turns, ttl_days=90)
        active_wiki_db = wiki_db if wiki_db is not None else WikiDB()
        owns_wiki_db = wiki_db is None
        redis_reachable = False
        if resolved_redis_client is not None:
            try:
                redis_reachable = bool(await asyncio.to_thread(resolved_redis_client.ping))
            except Exception:
                redis_reachable = False
        app_instance.state.session_db = session_db
        app_instance.state.wiki_db = active_wiki_db
        app_instance.state.db_path = resolved_db_path
        app_instance.state.redis_client = resolved_redis_client
        app_instance.state.redis_reachable = redis_reachable
        app_instance.state.router_model = resolved_router_model
        try:
            yield
        finally:
            session_db.close()
            if owns_wiki_db:
                active_wiki_db.close()

    app_instance = FastAPI(
        title="RKB Hermes Cognitive Coprocessor",
        lifespan=lifespan,
    )
    app_instance.include_router(outreach.router)

    @app_instance.exception_handler(OriginRejectedException)
    async def _handle_origin_rejected(
        _request: Request,
        exc: OriginRejectedException,
    ) -> JSONResponse:
        return JSONResponse(
            status_code=422,
            content={
                "error": "origin_rejected",
                "code": exc.code,
                "status": 422,
                "requested": exc.requested,
                "detail": exc.detail,
                "traceId": exc.trace_id,
            },
        )

    @app_instance.get("/health", response_model=None)
    async def health() -> JSONResponse:
        return JSONResponse(status_code=200, content={"status": "ok"})

    @app_instance.get("/ready", response_model=None)
    async def ready() -> JSONResponse:
        active_redis = getattr(app_instance.state, "redis_client", resolved_redis_client)
        redis_ok = False
        if active_redis is not None:
            try:
                redis_ok = bool(await asyncio.to_thread(active_redis.ping))
            except Exception:
                redis_ok = False

        session_db: SessionDB | None = getattr(app_instance.state, "session_db", None)
        session_db_ok = False
        if session_db is not None:
            try:
                await asyncio.to_thread(session_db.search, "__health__", "ping", limit=1)
                session_db_ok = True
            except Exception:
                session_db_ok = False

        catalog_ok = False
        if redis_ok and active_redis is not None:
            try:
                raw_catalog = await asyncio.to_thread(active_redis.get, "cache:katalog_kopi")
                catalog_ok = bool(raw_catalog)
            except Exception:
                catalog_ok = False

        checks = {
            "redis": redis_ok,
            "session_db": session_db_ok,
            "catalog_cache": catalog_ok,
        }
        all_ok = all(checks.values())
        return JSONResponse(
            status_code=200 if all_ok else 503,
            content={"status": "ok" if all_ok else "degraded", "checks": checks},
        )

    @app_instance.post("/v1/chat/completions", response_model=None)
    async def chat_completions(
        payload: ChatCompletionRequest,
        request: Request,
        background_tasks: BackgroundTasks,
    ) -> JSONResponse | StreamingResponse:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + request_timeout_seconds

        trace_id = request.headers.get("X-Trace-Id")
        effective_trace_id = trace_id or "local"

        user_messages = [msg.content for msg in payload.messages if msg.role == "user"]
        latest_user_text = user_messages[-1] if user_messages else ""

        session_db: SessionDB | None = getattr(app_instance.state, "session_db", None)
        if session_db is None:
            session_db = await asyncio.to_thread(SessionDB, resolved_db_path, False)
            app_instance.state.session_db = session_db

        if payload.user and _is_reset_command(latest_user_text):
            await asyncio.to_thread(session_db.reset_profile, payload.user)
            reset_ux = RkbUxEnvelope(
                microCta=list(_DEFAULT_FALLBACK_CTAS),
                mediaSku=None,
                editInPlace=False,
                fallbackUsed=True,
            )
            return JSONResponse(
                status_code=200,
                content={
                    "id": f"chatcmpl-reset-{effective_trace_id}",
                    "object": "chat.completion",
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": "Preferensi kopi Anda telah direset. Silakan beri tahu metode seduh atau karakter rasa yang Anda suka.",
                            },
                            "finish_reason": "stop",
                        }
                    ],
                    "rkb_ux": reset_ux.model_dump(),
                },
            )

        outbound_messages: list[dict[str, str]] = [
            {"role": "system", "content": TELEGRAM_HTML_FORMAT_DIRECTIVE},
            {"role": "system", "content": CONSULTATIVE_SOMMELIER_PROMPT},
        ]

        active_skus: set[str] = set(ALLOWED_SKUS)
        stock_by_sku: dict[str, float] | None = None

        if resolved_redis_client is not None:
            try:
                async with asyncio.timeout_at(deadline):
                    active_products = await asyncio.to_thread(
                        load_active_catalog, resolved_redis_client
                    )
            except TimeoutError:
                return _timeout_response()
            except (CatalogUnavailableError, ValidationError):
                return _catalog_unavailable_response()

            active_skus = {prod.sku for prod in active_products}
            stock_by_sku = {prod.sku: prod.stok_tersedia_kg for prod in active_products}
            outbound_messages.append(
                {"role": "system", "content": _format_catalog_context(active_products)}
            )

        sold_out_redirects: list[str] = []
        if payload.sku is not None:
            sku_res = TerroirGate.validate_sku(
                {"sku": payload.sku},
                active_skus=active_skus,
                stock_by_sku=stock_by_sku,
                trace_id=effective_trace_id,
            )
            if sku_res.outcome == "sold_out" and sku_res.redirect_skus:
                sold_out_redirects.extend(sku_res.redirect_skus)

        for msg in payload.messages:
            if msg.role != "tool":
                continue
            try:
                parsed_tool = json.loads(msg.content)
            except ValueError:
                continue
            if isinstance(parsed_tool, dict):
                err_resp, redirects = _validate_gate_and_draft(
                    parsed_tool, active_skus, stock_by_sku, effective_trace_id
                )
                if err_resp is not None:
                    return err_resp
                sold_out_redirects.extend(redirects)

        if payload.order_draft is not None:
            slot_res = validate_order_draft(payload.order_draft)
            if slot_res.status == "VALIDATION_FAILED":
                return _validation_failed_response(slot_res, effective_trace_id)
            if slot_res.draft is not None:
                for item in slot_res.draft.items:
                    item_res = TerroirGate.validate_sku(
                        {"sku": item.sku},
                        active_skus=active_skus,
                        stock_by_sku=stock_by_sku,
                        trace_id=effective_trace_id,
                    )
                    if item_res.outcome == "sold_out" and item_res.redirect_skus:
                        sold_out_redirects.extend(item_res.redirect_skus)

        if sold_out_redirects:
            unique_redirects = sorted(set(sold_out_redirects))
            outbound_messages.append(
                {
                    "role": "system",
                    "content": f"Suggested Argopuro equivalents: {', '.join(unique_redirects)}",
                }
            )

        if user_messages:
            scan_res = scan_terroir_inbound("\n".join(user_messages))
            if scan_res.triggered and scan_res.directive:
                terroir_content = scan_res.directive
                if scan_res.redirect_skus:
                    terroir_content = (
                        f"{terroir_content}\n"
                        f"Suggested Argopuro equivalents: {', '.join(scan_res.redirect_skus)}"
                    )
                outbound_messages.append({"role": "system", "content": terroir_content})

        active_wiki_db: WikiDB | None = getattr(app_instance.state, "wiki_db", None)
        if active_wiki_db is not None and latest_user_text:
            wiki_chunks = await asyncio.to_thread(active_wiki_db.search, latest_user_text, 3)
            if wiki_chunks:
                wiki_lines = "\n".join(
                    f"- [{chunk.heading}] {chunk.content}" for chunk in wiki_chunks
                )
                outbound_messages.append(
                    {
                        "role": "system",
                        "content": f"Roastery knowledge context:\n{wiki_lines}",
                    }
                )

        if payload.user:
            profile = await asyncio.to_thread(session_db.get_profile, payload.user)
            if profile:
                profile_ctx = _format_profile_context(profile)
                if profile_ctx:
                    outbound_messages.append({"role": "system", "content": profile_ctx})

            recent_turns = await asyncio.to_thread(
                session_db.get_recent_turns, payload.user, 8
            )
            if recent_turns:
                outbound_messages.append(
                    {
                        "role": "system",
                        "content": _format_recent_turns_context(recent_turns),
                    }
                )

        if payload.user and latest_user_text:
            try:
                async with asyncio.timeout_at(deadline):
                    recalled_turns = await asyncio.to_thread(
                        _recall_turns,
                        resolved_db_path,
                        payload.user,
                        latest_user_text,
                        5,
                    )
            except TimeoutError:
                return _timeout_response()

            if recalled_turns:
                recall_lines = "\n".join(
                    f"- [{turn['role']}] {turn['content']}" for turn in recalled_turns
                )
                outbound_messages.append(
                    {
                        "role": "system",
                        "content": f"Prior session context:\n{recall_lines}",
                    }
                )

        outbound_messages.extend(
            {"role": msg.role, "content": msg.content} for msg in payload.messages
        )

        outbound_model = (
            resolved_router_model
            if configured_router_model
            else (payload.model or resolved_router_model)
        )
        upstream_payload: dict[str, Any] = {
            "model": outbound_model,
            "messages": outbound_messages,
            "stream": payload.stream,
        }
        if payload.temperature is not None:
            upstream_payload["temperature"] = payload.temperature
        if payload.user is not None:
            upstream_payload["user"] = payload.user

        outbound_headers: dict[str, str] = {"Content-Type": "application/json"}
        if resolved_api_key:
            outbound_headers["Authorization"] = f"Bearer {resolved_api_key}"
        if trace_id:
            outbound_headers["X-Trace-Id"] = trace_id

        upstream_url = f"{resolved_base_url}/chat/completions"
        remaining_timeout = max(0.001, deadline - loop.time())

        if not payload.stream:
            try:
                async with asyncio.timeout_at(deadline):
                    async with httpx.AsyncClient(
                        timeout=remaining_timeout,
                        transport=http_transport,
                    ) as client:
                        upstream_resp = await client.post(
                            upstream_url,
                            json=upstream_payload,
                            headers=outbound_headers,
                        )
            except (httpx.TimeoutException, TimeoutError):
                return _timeout_response()
            except httpx.RequestError:
                return _upstream_error_response()

            try:
                body = upstream_resp.json()
            except ValueError:
                return _invalid_upstream_response()

            if isinstance(body, dict):
                choices = body.get("choices")
                if isinstance(choices, list) and choices and isinstance(choices[0], dict):
                    msg_obj = choices[0].get("message")
                    if isinstance(msg_obj, dict):
                        tool_calls = msg_obj.get("tool_calls")
                        if isinstance(tool_calls, list):
                            for tc in tool_calls:
                                if not isinstance(tc, dict):
                                    continue
                                fn = tc.get("function")
                                if not isinstance(fn, dict):
                                    continue
                                raw_args = fn.get("arguments")
                                if not isinstance(raw_args, str):
                                    continue
                                try:
                                    parsed_args = json.loads(raw_args)
                                except ValueError:
                                    continue
                                if isinstance(parsed_args, dict):
                                    err_resp, _ = _validate_gate_and_draft(
                                        parsed_args,
                                        active_skus,
                                        stock_by_sku,
                                        effective_trace_id,
                                    )
                                    if err_resp is not None:
                                        return err_resp

            if isinstance(body, dict) and upstream_resp.status_code < 400:
                raw_ux = body.get("rkb_ux")
                if raw_ux is None:
                    choices = body.get("choices")
                    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
                        msg_obj = choices[0].get("message")
                        if isinstance(msg_obj, dict):
                            raw_ux = msg_obj.get("rkb_ux")
                validated_ux = _validate_rkb_ux(raw_ux, active_skus, stock_by_sku)
                body["rkb_ux"] = validated_ux.model_dump()

            if upstream_resp.status_code < 400 and payload.user and latest_user_text:
                await asyncio.to_thread(
                    session_db.append_turn, payload.user, "user", latest_user_text
                )
                assistant_text = _extract_assistant_content(body)
                if assistant_text is not None:
                    await asyncio.to_thread(
                        session_db.append_turn, payload.user, "assistant", assistant_text
                    )
                background_tasks.add_task(
                    _persist_post_turn_profile,
                    session_db,
                    payload.user,
                    latest_user_text,
                    assistant_text,
                    active_skus,
                )

            return JSONResponse(
                status_code=upstream_resp.status_code,
                content=body,
                background=background_tasks,
            )

        client = httpx.AsyncClient(
            timeout=remaining_timeout,
            transport=http_transport,
        )
        stream_cm = client.stream(
            "POST",
            upstream_url,
            json=upstream_payload,
            headers=outbound_headers,
        )
        entered = False
        keep_open = False
        try:
            async with asyncio.timeout_at(deadline):
                upstream_resp = await stream_cm.__aenter__()
                entered = True
                if upstream_resp.status_code >= 400:
                    return _upstream_error_response(status_code=upstream_resp.status_code)
            keep_open = True
        except (httpx.TimeoutException, TimeoutError):
            return _timeout_response()
        except httpx.RequestError:
            return _upstream_error_response()
        finally:
            if not keep_open:
                await _close_stream_resources(stream_cm, client, entered=entered)

        if payload.user and latest_user_text:
            try:
                await asyncio.to_thread(
                    session_db.append_turn, payload.user, "user", latest_user_text
                )
            except Exception:
                await _close_stream_resources(stream_cm, client, entered=True)
                raise

        async def _sse_event_stream() -> AsyncIterator[bytes]:
            saw_done = False
            last_line_empty = True
            delta_chunks: list[str] = []
            try:
                async with asyncio.timeout_at(deadline):
                    async for line in upstream_resp.aiter_lines():
                        if line.strip() == "data: [DONE]":
                            saw_done = True
                        delta_piece = _extract_sse_delta_content(line)
                        if delta_piece is not None:
                            delta_chunks.append(delta_piece)
                        last_line_empty = line == ""
                        yield f"{line}\n".encode()
                    if not saw_done:
                        prefix = b"" if last_line_empty else b"\n"
                        yield prefix + b"data: [DONE]\n\n"
            except (httpx.TimeoutException, TimeoutError):
                prefix = b"" if last_line_empty else b"\n"
                err_chunk = json.dumps(
                    {"error": "upstream_timeout", "code": "RKB_UPSTREAM_TIMEOUT"}
                )
                yield prefix + f"data: {err_chunk}\n\ndata: [DONE]\n\n".encode()
            except httpx.RequestError:
                prefix = b"" if last_line_empty else b"\n"
                err_chunk = json.dumps(
                    {"error": "upstream_error", "code": "RKB_UPSTREAM_ERROR"}
                )
                yield prefix + f"data: {err_chunk}\n\ndata: [DONE]\n\n".encode()
            finally:
                await _close_stream_resources(stream_cm, client, entered=True)
                if payload.user and delta_chunks:
                    full_assistant_text = "".join(delta_chunks)
                    if full_assistant_text.strip():
                        await asyncio.to_thread(
                            session_db.append_turn,
                            payload.user,
                            "assistant",
                            full_assistant_text,
                        )
                        background_tasks.add_task(
                            _persist_post_turn_profile,
                            session_db,
                            payload.user,
                            latest_user_text,
                            full_assistant_text,
                            active_skus,
                        )

        return StreamingResponse(
            _sse_event_stream(),
            media_type="text/event-stream",
            background=background_tasks,
        )

    return app_instance


def _validate_gate_and_draft(
    data: dict[str, Any],
    active_skus: set[str],
    stock_by_sku: dict[str, float] | None,
    trace_id: str,
) -> tuple[JSONResponse | None, list[str]]:
    """Validate optional sku and items fields via TerroirGate and validate_order_draft."""
    redirects: list[str] = []
    if "sku" in data and isinstance(data["sku"], str):
        sku_res = TerroirGate.validate_sku(
            {"sku": data["sku"]},
            active_skus=active_skus,
            stock_by_sku=stock_by_sku,
            trace_id=trace_id,
        )
        if sku_res.outcome == "sold_out" and sku_res.redirect_skus:
            redirects.extend(sku_res.redirect_skus)

    if "items" in data:
        slot_res = validate_order_draft(data)
        if slot_res.status == "VALIDATION_FAILED":
            return _validation_failed_response(slot_res, trace_id), []
        if slot_res.draft is not None:
            for item in slot_res.draft.items:
                item_res = TerroirGate.validate_sku(
                    {"sku": item.sku},
                    active_skus=active_skus,
                    stock_by_sku=stock_by_sku,
                    trace_id=trace_id,
                )
                if item_res.outcome == "sold_out" and item_res.redirect_skus:
                    redirects.extend(item_res.redirect_skus)

    return None, redirects


def _validation_failed_response(slot_res: SlotValidationResult, trace_id: str) -> JSONResponse:
    return JSONResponse(
        status_code=422,
        content={
            "error": "validation_failed",
            "code": "RKB_VALIDATION_FAILED",
            "status": 422,
            "action_required": slot_res.action_required,
            "errors": slot_res.errors,
            "detail": "; ".join(slot_res.errors),
            "traceId": trace_id,
        },
    )


def _catalog_unavailable_response() -> JSONResponse:
    return JSONResponse(
        status_code=503,
        content={
            "error": "catalog_unavailable",
            "code": CatalogUnavailableError.code,
            "status": 503,
        },
    )


def _timeout_response() -> JSONResponse:
    return JSONResponse(
        status_code=504,
        content={
            "error": "upstream_timeout",
            "code": "RKB_UPSTREAM_TIMEOUT",
            "status": 504,
        },
    )


def _upstream_error_response(status_code: int = 502) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "error": "upstream_error",
            "code": "RKB_UPSTREAM_ERROR",
            "status": status_code,
        },
    )


def _invalid_upstream_response() -> JSONResponse:
    return JSONResponse(
        status_code=502,
        content={
            "error": "upstream_invalid_response",
            "code": "RKB_UPSTREAM_INVALID_RESPONSE",
            "status": 502,
        },
    )


app = create_app()
