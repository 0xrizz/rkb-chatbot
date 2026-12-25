# Changelog

All notable changes to `rkb-chatbot` are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- **Hermes EDD & Red-Team Live Matrix (`eval-hermes` `v1.2.0`, `2026-12-25`, commit `103ebe6`, `TECH-015`–`TECH-016`):** Reclassified `stage1-v3`, hardened strict trajectory assertions, added red-team error isolation (`RedTeamOverviewSummary`), enabled opt-in `Crescendo` multi-turn evals (`EVAL_MULTITURN=1`), and added HTTP `429` retry resilience. Verified live results (`deepseek-v4.1-flash-1017` simulator, `claude-sonnet-5` judge): `stage1-v3` `51/56`, `rag-safe` `14/15`, DeepEval single-turn `38/38`, DeepEval multi-turn `36/38`, Promptfoo HTTP `3/3`, Promptfoo red-team `174/180`, Promptfoo multi-turn `14/16`.
- **Hermes Unknown SKU & Session Hygiene (`hermes-nousresearch` `v1.3.0`, `2026-12-25`, `TECH-002`):** Added four-layer unknown SKU `VALIDATION_FAILED` handling with echo-safe passthrough, unconditional `on_session_end` `ContextVar` cleanup in `rkb_memory`, placeholder discipline and escalation phrasing rules in `SOUL.md` / `SKILL.md`, and structural invariant tests.
- Standardised repository documentation following **Diátaxis** and **arc42 / C4 Model** in British English (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/README.md`, `docs/executive-summary.md`, `docs/architecture/`, `docs/guide/`, `docs/reference/`, `docs/qa/verification-report.md`, and service-level `README.md` files).
- Operational runbooks for incident recovery and end-of-day (EOD) settlement reconciliation under `docs/guide/runbooks/`.
- **External `n8n-runners` Sidecar (`TECH-017`–`TECH-018`, `prod-runtime` v1.0.3):** Added `n8n-runners` (`n8nio/runners:3.6.8`, `0.50 CPU / 512M`, `:5680/healthz`), `n8n/n8n-task-runners.json` (JS + Python), `N8N_RUNNERS_AUTH_TOKEN` preflight checks across `scripts/{preprod,prod}.sh`, and [`docs/runbooks/n8n-upgrade-v3.md`](docs/runbooks/n8n-upgrade-v3.md).
- **Hermes EDD & Red-Team Gate (`eval-hermes` `TECH-015`–`TECH-016`):** Pinned `deepeval>=2.0.0` in `hermes/pyproject.toml` `[dependency-groups].eval`, added `hermes/tests/evals/` (`RkbJudgeLLM`, 12-case `calibration_boundary.jsonl` gate), added `tests/evals/promptfoo/` HTTP + redteam suite, and added [`docs/runbooks/hermes-edd-eval-gate.md`](docs/runbooks/hermes-edd-eval-gate.md). Split into standalone spec [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).

### Changed
- Translated `docs/guide/macrodroid-settlement.md`, `docs/qa/field-review-e2e-live.md`, and `docs/qa/qa-prompt-playbook-live.md` to English while preserving Indonesian UI/notification string literals verbatim.
- Remediated verified code-to-docs drift across `docs/PRD.md`, `docs/adr/0003-nousresearch-hermes-agent-cognitive-coprocessor.md`, `docs/guide/environment-and-deployment-setup.md`, `docs/guide/macrodroid-settlement.md`, and `docs/agents/{domain,issue-tracker,spec-driven-development}.md`.
- Pinned `n8nio/n8n:3.6.8` with `N8N_RUNNERS_MODE=external`, raised Node heap (`--max-old-space-size=1024`), and enabled `EXECUTIONS_DATA_SAVE_ON_ERROR=all` in production (`844ec3a`, `TECH-017`).
- Aligned Hermes sales prompt and DeepEval v2 (`TECH-002`, `hermes-nousresearch` v1.1.10): direct price/stock lead-fact rule in `hermes/.hermes/SOUL.md` & `rkb-consultative-sales/SKILL.md`, eval-only `tools_called` in `rkb_terroir` (`rkb:tg:eval-*`), and `GEval` / `ConversationalGEval` / `ToolCorrectnessMetric`.
- Hardened prompt extraction and red-teaming (`TECH-002`, `hermes-nousresearch` v1.1.11): confidentiality top rule in `hermes/.hermes/SOUL.md`, fail-closed plain-text & `_INTERNAL_LEAK_RE` leak guard in `rkb_terroir`, broadened `hermes_wire_fallback` warning in `bot/src/bot.ts`, and local-only Promptfoo grader & redteam generator.

### Fixed
- Resolved `total_tagihan_idr` before `nominal_unik` in `/settle` (`bot/src/redis.ts`) and added redacted failure logs (`checkout_failed`, `cancel_failed`, `settle_attempted`, `settle_failed`) in `bot/src/bot.ts` (`36dc9e5`).

---

## [1.2.0] - 2026-12-05

### Added
- **Pre-Production Live QA Sign-Off (`preprod-live-qa-r3`)**: Verified end-to-end Telegram UX, 9-SKU catalogue (`RKB-ARG-TESTER` included), 3-step customer form & 3-button confirmation gate, Dynamic QRIS generation (`< 7s`), MacroDroid/settlement matching -> `PAID`, A4 `LUNAS` PDF invoice delivery, `/batal` atomic stock rollback, and multi-turn `rkb_memory` / `/reset_preferensi`.
- **n8n Workflows (`WF-07` & `WF-08`)**: Added `wf07-checkout.json` (Checkout & QRIS Payment Orchestration) and `wf08-proactive-outreach.json` (Proactive Outreach Scheduler with `outreach_cap.lua`).
- **Pre-Production Container Stack**: Added `docker-compose.preprod.yml` (`redis`, `hermes`, `n8n`, `cloudflared` on `rkb_internal` `172.28.10.0/24`) and `scripts/k6/preprod-sla.js`.

### Changed
- **Cognitive Co-Processor (`ADR-0003`)**: Migrated `hermes/` from custom FastAPI to locked-down `NousResearch/hermes-agent:v0.23.6` (`gateway run` on `:8642`) with 4 isolated plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`) and 11 disabled toolsets.
- **Redis Lua Precision**: Updated `reserve_stock.lua` and `rollback_order.lua` to integer-gram `SET` arithmetic (`string.format("%.2f", ...)`), eliminating `INCRBYFLOAT` drift, and implemented `active_codes:{subtotal_idr}` as a Redis 7.2 `ZSET` in `alloc_paycode.lua` / `release_paycode.lua`.

---

## [1.1.0] - 2026-12-02

### Changed
- **Real-Time Settlement (`ADR-0002`)**: Adopted MacroDroid Android POS webhook (`POST /webhook/settlement-matching` with `X-Settlement-Secret`) and `ADMIN_CHAT_ID` manual fallback; deferred `rkb-email-ingest-worker` to EOD audit.

---

## [1.0.0] - 2026-12-02

### Added
- **Milestone 1 Baseline (`ADR-0001`, `RFC-RKB-BOT-2026-V1`)**: Graduated `docs/PRD.md`, Asynchronous Fast-Acknowledge n8n ingress (`WF-01`..`WF-06`), Cloudflare Workers (`qris`, `pdf`, `email-ingest`), Redis Lua CAS scripts, and L0–L4 TDD verification harness.
