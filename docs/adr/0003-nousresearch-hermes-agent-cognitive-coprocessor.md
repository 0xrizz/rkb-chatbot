---
id: ADR-0003
title: Cleanroom Migration to NousResearch Hermes Agent as Locked-Down Internal Cognitive Co-Processor
date: "2026-12-03"
status: accepted
supersedes:
  - ADR-0001#runtime-and-non-agentic-execution
superseded_by: []
prd_ref: RFC-RKB-BOT-2026-V1
bounded_contexts:
  - TerroirAdvisoryCatalog
  - OrderLifecycle
---

# 3. Cleanroom Migration to NousResearch Hermes Agent as Locked-Down Internal Cognitive Co-Processor

Date: 2026-12-03

## Status

Accepted

## Context

Under [ADR-0001](file:///home/rizz/dev/rkb-chatbot/docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) and `RFC-RKB-BOT-2026-V1` (`v1.1.0`), `hermes/` was implemented as a custom FastAPI + Pydantic v2 cognitive co-processor (`http://hermes:8642` on `rkb_internal`), and `docs/PRD.md` (`Section 5.1`, `5.5`) prohibited importing agent packages into `hermes/`.

The engineering owner now requires migrating `hermes/` from the custom FastAPI implementation to the official **`NousResearch/hermes-agent`** runtime using **cleanroom engineering**, while preserving:
- **Pola A** (`n8n` as the sole public Telegram/MacroDroid/cron ingress gateway and transactional supervisor),
- Real-time MacroDroid settlement ([ADR-0002](file:///home/rizz/dev/rkb-chatbot/docs/adr/0002-macrodroid-realtime-settlement.md)),
- Deterministic Redis 7.2 Lua CAS stock and unique payment code allocation, and
- Existing `WF-02` Telegram UX, `WF-08` proactive outreach scheduling, and `scripts/redis/outreach_cap.lua`.

## Decision

1. **Pola A Retained (Internal Co-Processor Only)**:
   `NousResearch/hermes-agent` runs strictly as an internal microservice at `http://hermes:8642` inside the isolated Docker bridge network (`rkb_internal`). Pattern B (exposing `hermes-agent` directly to Telegram webhooks) remains rejected under [ADR-0001](file:///home/rizz/dev/rkb-chatbot/docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md).
2. **Official Docker Packaging (`nousresearch/hermes-agent`)**:
   `hermes/Dockerfile` adopts the official `nousresearch/hermes-agent` base image (pinned by immutable version tag/digest), starting the gateway/API server (`API_SERVER_ENABLED=true`, `API_SERVER_KEY`) with persistent `/opt/data` configuration, `hermes/knowledge/`, and isolated RKB plugins (`hermes/plugins/rkb_*`).
3. **Strict Toolset Lockdown (Cognitive-Only Authority)**:
   All host-mutating and autonomous external toolsets (`terminal`, `file`, `web`, `browser`, `computer_use`, `cron`, `delegation`) MUST be disabled globally via `config.yaml` (`agent.disabled_toolsets`). Only isolated RKB plugins (Terroir Defense, read-only Catalog Allowlist, FTS5 Roastery Wiki, Tiered Session Memory, and Outreach Copy) may be enabled. `hermes-agent` retains **zero** Tier 2 settlement authority (`PAID`, `CANCELLED`, Google Sheets writes, or Redis stock/paycode mutations).
4. **Strict OpenAI Wire Contract (`POST /v1/chat/completions` Only)**:
   The `n8n` <-> `hermes-agent` seam uses standard OpenAI Chat Completions (`POST /v1/chat/completions` with `Authorization: Bearer $API_SERVER_KEY`) without a secondary FastAPI proxy/sidecar in `hermes/`. `WF-02` and `WF-08` adapt to consume standard `choices[0].message.content` (with structured JSON fields such as `reply`, `rkb_ux`, `domain_status` and deterministic plain-text/HTML fallbacks), replacing custom endpoints such as `/v1/outreach/copy` and custom HTTP `422 RKB_*` assumptions.
5. **Hermes-Only Cleanroom Engineering**:
   Only `hermes/` and `docs/specs/hermes-sales-telegram-ux/` are cleanroom-reset during the implementation phase (after SDD Phase 1 approval), while `WF-02` UX, `WF-08` outreach, and `scripts/redis/outreach_cap.lua` are retained and adapted at the OpenAI wire seam.
6. **Governance & Partial Supersede**:
   - Marks `ADR-0001` as `partially_superseded` for the custom FastAPI-only runtime assumption and non-agentic execution assumption while keeping all Pola A, Two-Tier State, Zero-Write Ephemeral Buffering, Zero Settlement Authority, and Redis 7.2 invariants active.
   - Updates [docs/PRD.md](file:///home/rizz/dev/rkb-chatbot/docs/PRD.md) to `v1.2.0`, narrowing `Dependency Isolation` to forbid **coding-agent harness tooling** in `hermes/` and `workers/` while explicitly permitting the `NousResearch/hermes-agent` runtime inside `hermes/`.

## Consequences

- **Positive**: Aligns `hermes/` with the official `NousResearch/hermes-agent` plugin and lifecycle hook architecture (`plugin.yaml`, `register(ctx)`, `ctx.register_hook`), eliminates dual HTTP servers in the `hermes` container, and preserves all Pola A, MacroDroid settlement, and Redis Lua CAS safety guarantees.
- **Negative / Operational**: Requires adapting `WF-02` and `WF-08` to standard OpenAI `/v1/chat/completions` payloads, benchmarking `nousresearch/hermes-agent` memory footprint against the `1024M` VPS container budget (`4 GB` total RAM), and bounding plugin/tool iterations to stay within the `4,000 ms` Tier 1 deadline.
- **Governance**: Updates [docs/PRD.md](file:///home/rizz/dev/rkb-chatbot/docs/PRD.md) to `v1.2.0`, updates [AGENTS.md](file:///home/rizz/dev/rkb-chatbot/AGENTS.md) and `.agents/rules/rkb-hermes.md`, and governs SDD Phase 1 migration design under `.scratch/hermes-nousresearch-migration/`.
