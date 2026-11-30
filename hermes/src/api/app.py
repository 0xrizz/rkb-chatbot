"""FastAPI application factory for Hermes /v1/chat/completions cognitive coprocessor."""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse

from api.models import ChatCompletionRequest
from session_db import SessionDB
from terroir import OriginRejectedException, scan_terroir_inbound

DEFAULT_ROUTER_BASE_URL = "http://host.docker.internal:20128/v1"
DEFAULT_ROUTER_MODEL = "gemini hydrogen low"


def create_app(
    db_path: Path | None = None,
    router_base_url: str | None = None,
    http_transport: httpx.AsyncBaseTransport | None = None,
    request_timeout_seconds: float = 4.0,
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

    @asynccontextmanager
    async def lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
        session_db = SessionDB(resolved_db_path, read_only=False)
        app_instance.state.session_db = session_db
        app_instance.state.db_path = resolved_db_path
        try:
            yield
        finally:
            session_db.close()

    app_instance = FastAPI(
        title="RKB Hermes Cognitive Coprocessor",
        lifespan=lifespan,
    )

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

    @app_instance.post("/v1/chat/completions", response_model=None)
    async def chat_completions(
        payload: ChatCompletionRequest,
        request: Request,
    ) -> JSONResponse | StreamingResponse:
        user_messages = [msg.content for msg in payload.messages if msg.role == "user"]
        latest_user_text = user_messages[-1] if user_messages else ""

        outbound_messages: list[dict[str, str]] = []

        if user_messages:
            scan_res = scan_terroir_inbound("\n".join(user_messages))
            if scan_res.triggered and scan_res.directive:
                outbound_messages.append({"role": "system", "content": scan_res.directive})

        session_db: SessionDB | None = getattr(app_instance.state, "session_db", None)
        if session_db is None:
            session_db = SessionDB(resolved_db_path, read_only=False)
            app_instance.state.session_db = session_db

        if payload.user and latest_user_text:
            ro_db = SessionDB(resolved_db_path, read_only=True)
            try:
                recalled_turns = ro_db.search(payload.user, latest_user_text, limit=5)
            finally:
                ro_db.close()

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

            session_db.append_turn(payload.user, "user", latest_user_text)

        outbound_messages.extend(
            {"role": msg.role, "content": msg.content} for msg in payload.messages
        )

        upstream_payload: dict[str, Any] = {
            "model": payload.model or DEFAULT_ROUTER_MODEL,
            "messages": outbound_messages,
            "stream": payload.stream,
        }
        if payload.temperature is not None:
            upstream_payload["temperature"] = payload.temperature
        if payload.user is not None:
            upstream_payload["user"] = payload.user

        outbound_headers: dict[str, str] = {"Content-Type": "application/json"}
        trace_id = request.headers.get("X-Trace-Id")
        if trace_id:
            outbound_headers["X-Trace-Id"] = trace_id

        upstream_url = f"{resolved_base_url}/chat/completions"

        if not payload.stream:
            try:
                async with asyncio.timeout(request_timeout_seconds):
                    async with httpx.AsyncClient(
                        timeout=request_timeout_seconds,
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

            return JSONResponse(
                status_code=upstream_resp.status_code,
                content=body,
            )

        deadline = asyncio.get_running_loop().time() + request_timeout_seconds
        client = httpx.AsyncClient(
            timeout=request_timeout_seconds,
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
                    await upstream_resp.aread()
                    return _upstream_error_response(status_code=upstream_resp.status_code)
            keep_open = True
        except (httpx.TimeoutException, TimeoutError):
            return _timeout_response()
        except httpx.RequestError:
            return _upstream_error_response()
        finally:
            if not keep_open:
                if entered:
                    await stream_cm.__aexit__(None, None, None)
                await client.aclose()

        async def _sse_event_stream() -> AsyncIterator[bytes]:
            saw_done = False
            try:
                async with asyncio.timeout_at(deadline):
                    async for line in upstream_resp.aiter_lines():
                        if line.strip() == "data: [DONE]":
                            saw_done = True
                        yield f"{line}\n".encode()
                    if not saw_done:
                        yield b"data: [DONE]\n\n"
            except (httpx.TimeoutException, TimeoutError):
                err_chunk = json.dumps(
                    {"error": "upstream_timeout", "code": "RKB_UPSTREAM_TIMEOUT"}
                )
                yield f"data: {err_chunk}\n\ndata: [DONE]\n\n".encode()
            except httpx.RequestError:
                err_chunk = json.dumps(
                    {"error": "upstream_error", "code": "RKB_UPSTREAM_ERROR"}
                )
                yield f"data: {err_chunk}\n\ndata: [DONE]\n\n".encode()
            finally:
                await stream_cm.__aexit__(None, None, None)
                await client.aclose()

        return StreamingResponse(_sse_event_stream(), media_type="text/event-stream")

    return app_instance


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
