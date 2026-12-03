---
title: NousResearch Hermes Agent Cleanroom Migration Draft Specification
feature_slug: hermes-nousresearch-migration
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch-migration"
approved_dossiers:
  - TECH-001
  - TECH-002
  - TECH-003
  - TECH-004
status: living
author: Architect
created_date: 2026-12-03
updated_date: 2026-12-03
version: 1.0.0
verified_commit: 9c707389e7f6b77b731945e53473230b99611a33
last_updated: 2026-12-03
---
# Living Spec: NousResearch Hermes Agent Cleanroom Migration

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/hermes-nousresearch-migration/spec.draft.md`.
> Graduates to `docs/specs/hermes-nousresearch-migration/spec.md` (`status: living`) after Phase 2 completion.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Replace the custom FastAPI cognitive co-processor inside `hermes/` with a locked-down `NousResearch/hermes-agent` (`v0.23.6`) runtime on `rkb_internal:8642` using cleanroom engineering, while preserving Pola A (`n8n` gateway master), `WF-02` Telegram UX, `WF-08` proactive outreach, and `outreach_cap.lua`.

### Problem Statement
- **Trigger**: Architectural decision (`ADR-0003`) to adopt `NousResearch/hermes-agent` as the standard cognitive co-processor runtime instead of maintaining a custom FastAPI agent loop.
- **Current Behavior**: `hermes/` runs custom FastAPI endpoints (`/v1/chat/completions`, `/v1/outreach/copy`, custom HTTP `422 RKB_*`), while `WF-02` and `WF-08` depend on those custom FastAPI response shapes.
- **Impact**: Without a locked-down Docker configuration, Exa MCP filtering, isolated RKB plugins (closing `pre_llm_call` fail-open and built-in global `memory` cross-session leakage), and OpenAI-wire adaptation in `WF-02`/`WF-08`, `hermes-agent` would either expose unsafe host tools, leak customer sessions, or break existing n8n integrations.

### Proposed Solution
Package `nousresearch/hermes-agent:v0.23.6` in `hermes/Dockerfile` with `API_SERVER_ENABLED=true`, pre-baked `redis==8.2.0` in `/opt/hermes/.venv`, UID `10000:10000` `/opt/data/memory` directory, and RKB's Bahasa Indonesia Argopuro barista `SOUL.md` at `/opt/data/SOUL.md`. Disable all host-mutating and cross-session global memory toolsets (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`), configure `model.default: ${ROUTER_MODEL}`, `model.api_key: ${ROUTER_API_KEY}`, `gateway.platforms.api_server.direct_model_requests: true`, `agent.max_turns: 2`, and fail-closed `mcp_servers.exa.enabled: false` (reenabled only when `EXA_API_KEY` is provisioned). Implement Terroir Defense, Catalog Allowlist, FTS5 Roastery Wiki (`?mode=ro`), and automatic `(chat_id, epoch)`-scoped `pre_llm_call`/`post_llm_call` Session Memory (`rkb:tg:<chat_id>:v<epoch>`) as isolated RKB plugins (`hermes/plugins/rkb_*`), retire legacy `services.bot` in `docker-compose.preprod.yml`, unify `ag/gemini-4-hydrogen-low` across Compose/`.env*`/`WF-02`/`WF-08`, and gate pre-production readiness with a live built-container smoke suite (`HERMES_LIVE_DOCKER=1`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Locked-Down Cognitive Turn via OpenAI Wire
- **Actor**: `n8n WF-02` / `NousResearch Hermes Agent`
- **Why this priority**: Core chat consultation and Terroir Defense MUST work over standard `/v1/chat/completions` without exposing host tools or leaking customer transcripts.
- **Independent Test**: Send `POST /v1/chat/completions` with Bearer `API_SERVER_KEY` (`>= 16` chars) and `X-Hermes-Session-Id`/`X-Hermes-Session-Key` headers; verify structured JSON (`reply`, `rkb_ux`, `domain_status`) with plain-text fallback and disabled toolsets.
- **Acceptance Scenarios**:
  1. **Given** `hermes-agent` is running with `agent.disabled_toolsets`, `max_turns: 2`, `model.default: ${ROUTER_MODEL}`, `model.api_key: ${ROUTER_API_KEY}`, `direct_model_requests: true`, and `/opt/data/SOUL.md`, **When** `WF-02` sends a Mount Argopuro consultation turn (`model: ag/gemini-4-hydrogen-low`), **Then** it authenticates to `9router` and returns HTTP `200` with `choices[0].message.content` containing valid `reply` and `rkb_ux` CTA buttons from `ALLOWED_SKUS` (or safe plain-text fallback) within `4,000 ms`.
  2. **Given** a customer asks for `"Aceh Gayo"`, **When** `rkb_terroir` `pre_llm_call` hook runs (wrapped in fail-closed `try/except`), **Then** it blocks before calling the LLM and returns `domain_status: "ORIGIN_REJECTED"` with Argopuro redirection.
  3. **Given** an unauthenticated request without `API_SERVER_KEY`, **When** it hits `:8642`, **Then** the server rejects it fail-closed (`401`/`403`).

### Story 2 (P1): Cleanroom RKB Plugins, Exa Fail-Closed Policy & Epoch Hook Memory
- **Actor**: `RKB Plugins` (`rkb_wiki`, `rkb_memory`, `rkb_catalog`, `rkb_terroir`)
- **Why this priority**: Prevents cross-customer memory leakage, enforces `pre_tool_call` guard on `web_search_exa` / catalog / wiki, automates epoch-scoped recall/persistence without consuming LLM tool turns, and supports `/reset_preferensi`.
- **Independent Test**: Unit-test each plugin with mocked `ctx` and ephemeral SQLite/Redis.
- **Acceptance Scenarios**:
  1. **Given** Customer A and Customer B send concurrent turns with distinct `X-Hermes-Session-Id` headers (`rkb:tg:<chat_id>:v<epoch>`), **When** `rkb_memory` `pre_llm_call` recalls turns (`recent_N = 8`, 90d TTL) and `post_llm_call` persists turns to `/opt/data/memory/rkb_memory.db` (owned UID `10000`), **Then** zero turns or preferences leak across customers or `rkb:outreach:*` sessions.
  2. **Given** a `/reset_preferensi` command, **When** `WF-02` increments Redis `session_epoch:${chat_id}`, **Then** the next turn uses `rkb:tg:${chat_id}:v<epoch+1>` with clean history.
  3. **Given** `EXA_API_KEY` is unset in pre-prod, **When** `hermes` boots, **Then** `mcp_servers.exa.enabled: false` prevents `missing_credentials` failures and knowledge queries use read-only `rkb_search_wiki` (`?mode=ro`); when `EXA_API_KEY` is configured and enabled, `pre_tool_call` still blocks forbidden origins fail-closed.

### Story 3 (P2): Proactive Outreach via OpenAI Wire (`WF-08`)
- **Actor**: `n8n WF-08` / `NousResearch Hermes Agent`
- **Why this priority**: Keeps `WF-08` proactive outreach functional within its `3,000 ms` deadline after retiring `/v1/outreach/copy`.
- **Independent Test**: Trigger `WF-08` HTTP node against mocked `/v1/chat/completions` with `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}`, model `ag/gemini-4-hydrogen-low`, single-turn zero-tool prompt, and static HTML timeout fallback.
- **Acceptance Scenarios**:
  1. **Given** an outreach candidate, **When** `WF-08` calls `POST /v1/chat/completions` (`timeout: 3000`, `model: $env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low'`), **Then** it formats personalized Telegram HTML from `choices[0].message.content` in 1 LLM turn without polluting `rkb:tg:*` session memory, or falls back to static HTML on timeout.

### Story 4 (P1): Pre-Production Container Parity, Pola A Consolidation & Live Smoke Gate
- **Actor**: `Pre-Prod Stack` (`docker-compose.preprod.yml` + `rkb-hermes-preprod`)
- **Why this priority**: Mocked tests missed live `v0.23.6` runtime failures (`9router` auth stripping, empty model, missing `redis` package in `.venv`, `/opt/data/memory` root ownership, generic `SOUL.md`, `services.bot` 256M/422 drift, and `CL-0020`).
- **Independent Test**: Run `mise run lint:containers` and execute `HERMES_LIVE_DOCKER=1` smoke verification against `docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build`.
- **Acceptance Scenarios**:
  1. **Given** `docker-compose.preprod.yml` and `.env.preprod.example`, **When** built and booted, **Then** `services.bot` is absent, `HERMES_API_SERVER_KEY` templates require `>= 16` chars, `rkb-hermes-preprod` imports `redis==8.2.0`, writes to `/opt/data/memory/rkb_memory.db` as UID `10000`, loads RKB `SOUL.md`, passes `9router` auth with `ag/gemini-4-hydrogen-low`, enforces `rkb_terroir` & `rkb_lookup_catalog`, and stays `<= 1024M` RSS.

---

## 3. Requirements & Constraints

- **R-01**: `hermes/Dockerfile` MUST pin `nousresearch/hermes-agent:v0.23.6` by immutable tag/digest, install pinned `redis==8.2.0` into `/opt/hermes/.venv`, pre-create `/opt/data/memory` owned `10000:10000`, bake RKB `hermes/SOUL.md` to `/opt/data/SOUL.md` (`10000:10000`), and stay within `1024m` RAM. `hermes/pyproject.toml` and `hermes/uv.lock` MUST drop legacy `fastapi`/`uvicorn`/`httpx`/`src` references.
- **R-02**: `hermes/config.yaml` MUST disable `terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, and `session_search` via `agent.disabled_toolsets`, set `model.default: ${ROUTER_MODEL}`, `model.api_key: ${ROUTER_API_KEY}`, `gateway.platforms.api_server.direct_model_requests: true`, cap `agent.max_turns: 2`, `HERMES_API_TIMEOUT=3`, `plugins.hook_callback_timeout: 1`, and `mcp_servers.exa.enabled: false` (retaining `timeout: 2`, `connect_timeout: 5`, `tools.include: ["web_search_exa"]` for explicit opt-in).
- **R-03**: `hermes-agent` holds zero Tier 2 settlement authority (`PAID`, `CANCELLED`, Google Sheets, Redis stock/paycode).
- **R-04**: `WF-02` and `WF-08` MUST communicate exclusively via `POST /v1/chat/completions` with `X-Hermes-Session-Id` / `X-Hermes-Session-Key` isolation, unified `model: ($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')`, `<= 25` nodes, and `active: false` in Git.
- **R-05**: `docker-compose.preprod.yml` MUST retire `services.bot` (superseding `TECH-021`), export `ROUTER_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `ROUTER_MODEL=ag/gemini-4-hydrogen-low` (`hermes` & `n8n`), keep `redis` strictly on `rkb_internal`, and scope `hermes` `rkb_preprod_egress` solely to upstream LLM routing with zero published `ports:` (`TECH-004` amendment). `docker-compose.dev.yml` MUST pass `compose-lint --fail-on high` (`0` `CL-0020` findings), and `.env*.example` MUST provide `>= 16`-char key placeholders.

---

## 4. Public Test Seams & Verification

- **OpenAI Wire & Live Container Seam (`POST http://hermes:8642/v1/chat/completions`)**: Validates Bearer `API_SERVER_KEY` (`>= 16` chars) fail-closed rejection (`401`/`403`), `X-Hermes-Session-Id` / `X-Hermes-Session-Key` per-customer epoch isolation, structured JSON vs plain-text fallback in `choices[0].message.content`, live `9router` `ag/gemini-4-hydrogen-low` inference, `rkb_lookup_catalog` (`redis==8.2.0`), UID `10000` `/opt/data/memory/rkb_memory.db` persistence, `SOUL.md` presence, zero `rkb-bot-preprod`, and `<= 1024m` container RSS (`HERMES_LIVE_DOCKER=1`).
- **Plugin SDK Seam (`register(ctx)`)**: Each isolated RKB plugin (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`) is unit-tested through its public `register(ctx)` entrypoint and registered hook/tool contracts (`pre_llm_call` fail-closed Terroir + `\Arkb:tg:([0-9]+):v([0-9]+)\Z` memory recall injection, `post_llm_call` turn persistence ignoring `rkb:outreach:*`, `pre_tool_call` scoped to catalog/wiki/Exa, read-only `?mode=ro` FTS5 wiki search, and Redis catalog allowlist + `rkb_ux` bounds).
- **n8n Workflow Contract Seam (`WF-02` & `WF-08`)**: Contract tests validate Redis `session_epoch` increment on `/reset_preferensi`, OpenAI wire request headers, `($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')`, `WF-08` single-turn direct outreach prompt within `3,000 ms`, `ORIGIN_REJECTED`/`VALIDATION_FAILED` routing, plain-text fallback, `<= 25` nodes, and `active: false` in Git.

---

## 5. Further Notes & Reference Provenance

Cleanroom architectural patterns in `TECH-001`..`TECH-004` were synthesized from the following reference sources (without importing external packages or copying code):
- `NousResearch/hermes-example-plugins`: Plugin manifest/SDK boilerplate (`register(ctx)`, `tool_result`/`tool_error`, `additionalProperties: False`, keyword-only hook kwargs, `transform_llm_output`).
- `tenuo-ai/hermes-guests`: Static host-escape deny-list, fail-closed `pre_llm_call` exception handling, and stable Telegram `chat_id` + epoch session binding.
- `apoapostolov/hermes-agent-awesome-plugins`: Turn/step/timeout ceilings (`max_turns: 2` under `TECH-004`, `HERMES_API_TIMEOUT=3`, `exa.timeout: 2` with `enabled: false` fail-closed default), explicit `pre_tool_call` tool-name scoping, and stalled-tool local fallback.
- `tjboudreaux/hermes-wiki`: Offline admin-curated Markdown knowledge vault (`index.md`, `SCHEMA.md`, `entities/`, `concepts/`, `comparisons/`) projected read-only (`?mode=ro`) into SQLite FTS5.
- `42-evey/hermes-plugins`: Structured Telegram HTML card rendering with deterministic plain-text fallback and Redis-backed proactive outreach cooldown/cap.
- `0xNyk/awesome-hermes-agent`: Ecosystem plugin index used during Phase 1 discovery.
