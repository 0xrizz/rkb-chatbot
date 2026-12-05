---
title: Hermes NousResearch Cognitive Co-Processor Specification
feature_slug: hermes-nousresearch
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch"
approved_dossiers:
  - TECH-001-hermes-agent-docker-and-lockdown.md
  - TECH-002-rkb-plugins-and-fts5-isolation.md
  - TECH-003-openai-wire-wf02-wf08-adaptation.md
  - TECH-004-preprod-runtime-parity-and-soul.md
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-05
version: 1.0.0
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: "2026-12-05"
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor

## 1. Purpose & Architecture Overview

`hermes/` packages a locked-down `NousResearch/hermes-agent` (`v0.23.6`) runtime on `rkb_internal:8642` as RKB Roastery's internal cognitive co-processor. It serves OpenAI-compatible `POST /v1/chat/completions` for `WF-02` (conversational intake) and `WF-08` (proactive outreach) while holding zero Tier 2 settlement authority (`PAID`, `CANCELLED`, Google Sheets, or Redis stock/paycode mutation).

### Runtime Packaging & Isolation
- **Container (`hermes/Dockerfile`)**: Pins `nousresearch/hermes-agent:v0.23.6`, sets `ENV HERMES_HOME=/opt/rkb-hermes`, bakes RKB's Bahasa Indonesia Argopuro barista `hermes/SOUL.md` to `/opt/rkb-hermes/SOUL.md`, installs `redis==8.2.0` into `/opt/hermes/.venv`, pre-builds `wiki.db`, and creates `/opt/data/memory` owned by UID/GID `10000:10000`.
- **Network & Resources (`docker-compose.preprod.yml` / `docker-compose.dev.yml`)**: Attaches `hermes` to `rkb_internal` (shared with `redis` and `n8n`) and `rkb_preprod_egress` (for upstream LLM routing via `9router` / `host.docker.internal`), with zero published host `ports:` and `1024m` memory limit (`services.bot` is retired, superseding `TECH-021`).
- **Configuration Lockdown (`hermes/config.yaml`)**:
  - `agent.disabled_toolsets`: disables `terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, and `session_search`.
  - `agent.max_turns: 2`, `plugins.hook_callback_timeout: 1`, `plugins.enabled: [rkb_terroir, rkb_wiki, rkb_catalog, rkb_memory]`, `mcp_servers.exa.enabled: true` (active with `EXA_API_KEY` provisioned).
  - `gateway.api_server.direct_model_requests: true`, `model.default: ${ROUTER_MODEL}` (defaults to `gemini-combo`), `model.api_key: ${ROUTER_API_KEY}`.
  - `HERMES_API_TIMEOUT=15` in Compose (`WF-02` HTTP timeout `45000 ms`, `WF-08` HTTP timeout `20000 ms`).

---

## 2. User Scenarios & Core Behavior

### Story 1 (P1): Locked-Down Cognitive Turn via OpenAI Wire (`WF-02`)
- **Actor**: `n8n WF-02` / `NousResearch Hermes Agent`
- **Acceptance Scenarios**:
  1. **Given** `hermes-agent` is running with `agent.disabled_toolsets`, `max_turns: 2`, `gateway.api_server.direct_model_requests: true`, and `/opt/rkb-hermes/SOUL.md`, **When** `WF-02` posts a Mount Argopuro turn to `POST /v1/chat/completions` (`model: $env.ROUTER_MODEL || 'gemini-combo'`) with Bearer `API_SERVER_KEY` (`>= 16` chars) and `X-Hermes-Session-Id`, **Then** it authenticates to `9router` and returns HTTP `200` with `choices[0].message.content` containing valid `reply` and `rkb_ux` CTA buttons (or safe plain-text fallback).
  2. **Given** a customer asks for `"Aceh Gayo"`, **When** `rkb_terroir` `pre_llm_call` hook runs (wrapped in fail-closed `try/except`), **Then** it blocks before calling the LLM and returns `domain_status: "ORIGIN_REJECTED"` with Argopuro redirection.
  3. **Given** an unauthenticated request without `API_SERVER_KEY`, **When** it hits `:8642`, **Then** the server rejects it fail-closed (`401`/`403`).

### Story 2 (P1): Isolated RKB Plugins & Epoch-Scoped Session Memory
- **Actor**: `RKB Plugins` (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`)
- **Acceptance Scenarios**:
  1. **Given** Customer A and Customer B send concurrent turns with distinct `X-Hermes-Session-Id` headers (`rkb:tg:<chat_id>:v<epoch>`), **When** `rkb_memory` `pre_llm_call` recalls turns (`recent_N = 8`, 90d TTL) and `post_llm_call` persists turns to `/opt/data/memory/rkb_memory.db` (UID `10000`), **Then** zero turns or preferences leak across customers or `rkb:outreach:*` sessions.
  2. **Given** a `/reset_preferensi` command, **When** `WF-02` increments Redis `session_epoch:${chat_id}`, **Then** the next turn uses `rkb:tg:${chat_id}:v<epoch+1>` with clean history.
  3. **Given** `rkb_wiki` queries `wiki.db`, **When** `rkb_search_wiki` executes, **Then** it opens SQLite strictly with `?mode=ro` and sanitizes FTS5 queries.

### Story 3 (P2): Proactive Outreach via OpenAI Wire (`WF-08`)
- **Actor**: `n8n WF-08` / `NousResearch Hermes Agent`
- **Acceptance Scenarios**:
  1. **Given** an outreach candidate, **When** `WF-08` calls `POST /v1/chat/completions` (`timeout: 20000`, `model: $env.ROUTER_MODEL || 'gemini-combo'`, `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}`), **Then** it formats personalized Telegram HTML from `choices[0].message.content` in 1 LLM turn without polluting `rkb:tg:*` session memory, or falls back to static HTML on timeout.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Container Lockdown & Runtime Packaging
`hermes/Dockerfile` and `hermes/config.yaml` SHALL pin `nousresearch/hermes-agent:v0.23.6`, set `HERMES_HOME=/opt/rkb-hermes` with `/opt/rkb-hermes/SOUL.md`, install `redis==8.2.0` in `/opt/hermes/.venv`, own `/opt/data/memory` by `10000:10000`, disable all 11 forbidden toolsets, cap `agent.max_turns: 2`, and set `gateway.api_server.direct_model_requests: true`.

```gherkin
Scenario: Locked-down Hermes container boots with RKB plugins and memory permissions
  Given hermes/Dockerfile builds nousresearch/hermes-agent:v0.23.6 with HERMES_HOME=/opt/rkb-hermes
  When the container runs with hermes/config.yaml
  Then all 11 host and global memory toolsets are disabled
  And rkb_memory writes to /opt/data/memory/rkb_memory.db as UID 10000
  And unauthenticated requests to port 8642 are rejected fail-closed
```

### Requirement: [REQ-002] Epoch-Scoped Memory & Read-Only Wiki/Catalog Plugins
`rkb_memory` SHALL scope sessions strictly to `\Arkb:tg:([0-9]+):v([0-9]+)\Z` (`recent_N = 8`), ignoring `rkb:outreach:*` sessions; `rkb_wiki` SHALL open `wiki.db` with `?mode=ro`; `rkb_catalog` SHALL read `cache:katalog_kopi` and `stock:{sku}` in read-only mode; and `rkb_terroir` SHALL enforce `pre_llm_call` and `pre_tool_call` fail-closed.

```gherkin
Scenario: Concurrent customers remain isolated by epoch-scoped session IDs
  Given Customer A uses X-Hermes-Session-Id "rkb:tg:1001:v1" and Customer B uses "rkb:tg:1002:v1"
  When rkb_memory recalls and persists turns for both sessions
  Then Customer B never receives turns from Customer A
  And outreach sessions prefixed "rkb:outreach:" are never persisted to rkb_memory.db
```

### Requirement: [REQ-003] OpenAI Wire Adaptation for `WF-02` & `WF-08`
`WF-02` and `WF-08` SHALL call `POST /v1/chat/completions` with `X-Hermes-Session-Id` / `X-Hermes-Session-Key` isolation, `model: ($env.ROUTER_MODEL || 'gemini-combo')`, `<= 25` nodes, and `active: false` in Git.

```gherkin
Scenario: WF-08 formats outreach via OpenAI wire without polluting customer memory
  Given an outreach candidate for chat_id 1001 and order_id ORD-55
  When WF-08 posts to /v1/chat/completions with X-Hermes-Session-Id "rkb:outreach:1001:ORD-55" and timeout 20000
  Then personalized Telegram HTML is extracted from choices[0].message.content
  And rkb:tg:1001:v1 session history remains unmodified
```

---

## 4. Key Entities, Seams & Cross-Spec References

- **Owned Dossiers**:
  - [TECH-001-hermes-agent-docker-and-lockdown.md](dossiers/TECH-001-hermes-agent-docker-and-lockdown.md)
  - [TECH-002-rkb-plugins-and-fts5-isolation.md](dossiers/TECH-002-rkb-plugins-and-fts5-isolation.md)
  - [TECH-003-openai-wire-wf02-wf08-adaptation.md](dossiers/TECH-003-openai-wire-wf02-wf08-adaptation.md)
  - [TECH-004-preprod-runtime-parity-and-soul.md](dossiers/TECH-004-preprod-runtime-parity-and-soul.md)
- **Public Test Seams**:
  - `hermes/tests/test_lockdown_config.py`, `test_rkb_terroir.py`, `test_rkb_wiki.py`, `test_rkb_catalog.py`, `test_rkb_memory.py`, `test_wire_integration.py` (`uv run --project hermes pytest`).
  - `workflows/tests/` (`bun test`) for `WF-02` and `WF-08` OpenAI wire contracts.
- **Consumed By**:
  - [conversational-intake](../conversational-intake/spec.md), [brewing-consultation](../brewing-consultation/spec.md), [terroir-defense](../terroir-defense/spec.md), [catalog-discovery](../catalog-discovery/spec.md), [preprod-runtime](../preprod-runtime/spec.md).
- **MCP & SKU Alignment**: `mcp_servers.exa.enabled: true` is intentionally active with `EXA_API_KEY` provisioned; `RKB-ARG-TESTER` is retained as the 9th preprod tester SKU (`8 canonical + 1 tester`) per [catalog-discovery](../catalog-discovery/spec.md).
