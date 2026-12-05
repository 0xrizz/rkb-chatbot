# Changelog

All notable changes to `rkb-chatbot` are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- Standardized repository documentation following **Diátaxis** and **arc42 / C4 Model** in Full English (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/README.md`, `docs/executive-summary.md`, `docs/architecture/`, `docs/guide/`, `docs/reference/`, `docs/qa/verification-report.md`, and service-level `README.md` files).
- Operational runbooks for incident recovery and end-of-day (EOD) settlement reconciliation under `docs/guide/runbooks/`.

### Changed
- Translated `docs/guide/macrodroid-settlement.md`, `docs/qa/field-review-e2e-live.md`, and `docs/qa/qa-prompt-playbook-live.md` to English while preserving Indonesian UI/notification string literals verbatim.
- Remediated verified code-to-docs drift across `docs/PRD.md`, `docs/adr/0003-nousresearch-hermes-agent-cognitive-coprocessor.md`, `docs/guide/environment-and-deployment-setup.md`, `docs/guide/macrodroid-settlement.md`, and `docs/agents/{domain,issue-tracker,spec-driven-development}.md`.

---

## [1.2.0] - 2026-12-05

### Added
- **Pre-Production Live QA Sign-Off (`preprod-live-qa-r3`)**: Verified end-to-end Telegram UX, 9-SKU catalog (`RKB-ARG-TESTER` included), 3-step customer form & 3-button confirmation gate, Dynamic QRIS generation (`< 7s`), MacroDroid/settlement matching -> `PAID`, A4 `LUNAS` PDF invoice delivery, `/batal` atomic stock rollback, and multi-turn `rkb_memory` / `/reset_preferensi`.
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
