# TECH-022: Hermes Safety Gates, Lifespan Probe, and Preprod Tunnel/Timezone Hardening

- **Issue:** `RKB-110`
- **Feature:** `conversational-intake` (`.scratch/conversational-intake/spec.draft.md`)
- **Status:** Accepted (Staging)

## 1. Decision

Harden `hermes/` runtime startup/safety gates and lock down `rkb-cloudflared-preprod` + `rkb-n8n-preprod` environment configuration before `k6` benchmarking.

## 2. Architecture & Contracts

- **Hermes (`hermes/src/api/app.py`):**
  - Move `redis.ping()` out of module-import `create_app()` into FastAPI `lifespan` (non-fatal startup if Redis is momentarily cold; `/ready` still reports live `redis` boolean).
  - Wire `TerroirGate` (`hermes/src/terroir/gate.py`) and `validate_order_draft()` (`hermes/src/slots/validator.py`) into `POST /v1/chat/completions`, emitting structured `422` (`RKB_ORIGIN_REJECTED` / `RKB_VALIDATION_FAILED`) when triggered.
  - Add a system prompt directive instructing the LLM to emit plain text or Telegram-supported HTML (`<b>`, `<i>`, `<code>`) without raw Markdown (`**`, `` ` ``).
- **Preprod Infra (`docker-compose.preprod.yml` & `cloudflared`):**
  - Add `GENERIC_TIMEZONE: Asia/Jakarta` to `services.n8n.environment`.
  - Add `bot` service (`rkb_internal` + `rkb_preprod_egress`, healthcheck `/health`, zero host `ports:`) and pass `N8N_INTERNAL_SECRET` / `SETTLEMENT_SECRET` as needed.
  - Restrict `cloudflared` public ingress strictly to `/webhook/tg` (`-> http://bot:3000`), `/webhook/settlement-matching` (`-> http://n8n:5678`), and `/webhook/refresh_catalog` (`-> http://n8n:5678`), returning `404` for all other paths (closing public access to `n8n` Editor UI).
  - Stop stale `rkb-tg-mock-dev` container when preprod is active.
