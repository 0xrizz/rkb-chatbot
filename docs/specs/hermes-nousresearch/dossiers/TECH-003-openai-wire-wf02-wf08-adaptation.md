---
id: TECH-003
title: "Strict OpenAI Wire Contract and WF-02/WF-08 Cleanroom Adaptation"
feature_slug: "hermes-nousresearch-migration"
issue_id: RKB-MIG-03
status: accepted
created_at: "2026-12-03"
---

# TECH-003: Strict OpenAI Wire Contract and WF-02/WF-08 Cleanroom Adaptation

> [!NOTE]
> **Amended by `TECH-004` (`RKB-MIG-04`):** Unifies `WF-02` and `WF-08` request `model` to `($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')` backed by `direct_model_requests: true`, pairs `WF-08` with a single-turn zero-tool prompt inside its `3,000 ms` deadline, retires `services.bot` from `docker-compose.preprod.yml` (superseding `TECH-021`), and gates cutover with a live built-image container smoke test (`HERMES_LIVE_DOCKER=1`).

## 1. OpenAI Wire Contract (`POST /v1/chat/completions`)

- **Endpoint**: `http://hermes:8642/v1/chat/completions` (`Authorization: Bearer ${HERMES_API_SERVER_KEY}`).
- **Session Isolation Headers**:
  - `WF-02` sends `X-Hermes-Session-Id: rkb:tg:${chat_id}:v${epoch}` (isolates `state.db` transcript per customer + reset epoch) and `X-Hermes-Session-Key: rkb:tg:${chat_id}:v${epoch}`.
  - `WF-08` sends `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}` (isolates outreach from consultation transcript).
  - `/reset_preferensi` increments Redis `session_epoch:${chat_id}` (`INCR`), instantly rotating the session ID (`v1 -> v2`) without touching `hermes-agent` internal storage.
- **No Custom HTTP Endpoints**: `/v1/outreach/copy` and custom HTTP `422 RKB_*` payloads are retired.
- **Structured JSON in `choices[0].message.content` (Workaround for Ignored `response_format`)**:
  - Verified in `v0.23.6` that `_handle_chat_completions` ignores `response_format` (`json_object`/`json_schema`).
  - Prompt/skill instructs JSON output:
    ```json
    {
      "reply": "<b>Rekomendasi Argopuro</b> ...",
      "domain_status": "OK | ORIGIN_REJECTED | VALIDATION_FAILED",
      "rkb_ux": {
        "editInPlace": false,
        "microCta": [
          { "label": "Pesan Cikasur 100g", "callback_data": "order:RKB-ARG-CIKAS:100g" }
        ]
      }
    }
    ```
  - `rkb_catalog` validates any `rkb_ux` SKUs/callbacks before inclusion.
- **Plain-Text Fallback**: If `choices[0].message.content` is plain text (non-JSON), `WF-02` treats the entire string as `reply` with `rkb_ux = null` and `domain_status = "OK"` (cleanroom HTML card + plain-text fallback pattern from `42-evey/hermes-plugins`).
- **Provenance Summary**:
  - `tenuo-ai/hermes-guests` (cleanroom): Stable Telegram `chat_id` + epoch session binding via `X-Hermes-Session-Id` / `X-Hermes-Session-Key` headers.
  - `42-evey/hermes-plugins` (cleanroom): Structured Telegram HTML card rendering with deterministic plain-text fallback in `WF-02`, and Redis-backed proactive outreach cooldown/cap (`scripts/redis/outreach_cap.lua`) in `WF-08`.
  - `NousResearch/hermes-example-plugins` (cleanroom): `transform_llm_output` hook contract (`None` pass-through vs replacement) for optional output sanitization without breaking the OpenAI wire envelope.

## 2. `WF-02` & `WF-08` Adaptation Scope

- **`WF-02` (`workflows/wf02-intake.json`)**:
  - Read/increment `session_epoch:${chat_id}` in Redis (on `/reset_preferensi`) and attach `Authorization`, `X-Hermes-Session-Id`, `X-Hermes-Session-Key` headers to the Hermes HTTP Request node.
  - Update `Parse Hermes Response` to extract `choices[0].message.content`, parse optional JSON (`reply`, `rkb_ux`, `domain_status`), map `ORIGIN_REJECTED`/`VALIDATION_FAILED` to the domain-rejection branch, and fall back safely to plain text.
  - Keep `<= 25` nodes and `active: false` in Git.
- **`WF-08` (`workflows/wf08-proactive-outreach.json`)**:
  - Replace `/v1/outreach/copy` URL with `/v1/chat/completions` (`Authorization`, `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}`).
  - Parse `choices[0].message.content` with existing deterministic static Telegram HTML fallback on timeout/error.

## 3. Cleanroom Reset Boundary (Phase 2)

- During Phase 2 execution (after Phase 1 approval), cleanroom-reset `hermes/` and `docs/specs/hermes-sales-telegram-ux/`, replacing `hermes/` with the `nousresearch/hermes-agent:v0.23.6` Dockerfile, `config.yaml`, `knowledge/`, `plugins/rkb_*`, and unit/contract tests.
- Retain `WF-02` UX nodes, `WF-08` outreach workflow, and `scripts/redis/outreach_cap.lua`.
