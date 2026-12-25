# Executive Summary: `rkb-chatbot`

**Project:** Rumah Kopi Banjarsengon (*RKB Roastery*) Conversational Commerce & Settlement Platform  
**Governing Spec:** `RFC-RKB-BOT-2026-V1` ([`docs/PRD.md`](PRD.md))  
**Status:** Milestone 1 Complete · Milestone 2 Pre-Production Live QA Signed Off (`preprod-live-qa-r4` `13/13 PASS` · `eval-hermes v1.2.0`)

---

## 1. Problem Statement & Business Context

**Rumah Kopi Banjarsengon (RKB Roastery)** processes specialty single-origin coffee exclusively from the southern slopes of Mount Argopuro (*Java Rengganis*), Jember Regency, scaling toward `150–200 kg` weekly output. Prior to `rkb-chatbot`, operations faced four bottlenecks:

1. **Manual Intake Overhead:** Confirming varietal, packaging tier (`100g`, `200g`, `1kg`, `25kg`), and grind size over chat consumed `> 15 minutes` per order.
2. **Settlement Friction:** As an unincorporated UMKM without enterprise Open Banking APIs, static QRIS and bank transfers required manual mobile-banking verification.
3. **Micro-Lot Concurrency Races:** Seasonal `50–100 kg` micro-lots risked overselling under simultaneous customer checkouts.
4. **Constrained Infrastructure Budget:** Running on a `2 vCPU / 4 GB RAM` VPS prohibits local 8B LLM inference (`~8.9 GB` RAM) and headless Chromium PDF rendering.

For full commercial and terroir rules, see [`docs/business-context/rkb-roastery.md`](business-context/rkb-roastery.md).

---

## 2. Solution Architecture & Bounded Contexts

`rkb-chatbot` implements **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State** (`ADR-0001`): the `bot/` grammY + Bun gateway (`:3000`) terminates Telegram webhooks (`POST /webhook/tg`, `BOT_MODE=polling|webhook`) and bridges checkout and cancel requests to `n8n 3.6.8` (`WF-01`..`WF-08` with external `n8n-runners`), which owns Tier 2 deterministic and financial state, while `hermes-agent` (`hermes-nousresearch v1.3.0`) runs strictly as an internal cognitive co-processor. Domain logic is organised across four DDD Bounded Contexts:

| Bounded Context | Responsibility | Primary Components |
| :--- | :--- | :--- |
| **`TerroirAdvisoryCatalog`** | Mount Argopuro catalogue discovery (9 SKUs incl. `RKB-ARG-TESTER`), SCA-aligned brew consultation, and fail-closed Terroir Defence (refusing non-Argopuro origins like Gayo/Toraja/Kintamani). | `hermes/` (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`), `WF-03` |
| **`OrderLifecycle`** | `< 50 ms` Telegram Fast-Acknowledge intake, 3-step customer form, 3-button confirmation gate, atomic integer-gram stock reservation, and 30-minute expiry rollback. | `WF-01`, `WF-02`, `WF-06`, `WF-07`, `scripts/lua/reserve_stock.lua`, `rollback_order.lua` |
| **`SettlementReconciliation`** | Collision-free unique payment code allocation (`k` in `10..999`), EMVCo Dynamic QRIS generation, real-time MacroDroid POS webhook matching (`ADR-0002`), and `ADMIN_CHAT_ID` manual fallback. | `workers/src/qris`, `WF-04`, `scripts/lua/alloc_paycode.lua`, `release_paycode.lua` |
| **`DocumentFulfillment`** | Stateless A4 `LUNAS` PDF invoice compilation (`pdf-lib`, zero Chromium) and multi-channel delivery (Telegram `sendDocument` + DKIM/SPF SMTP). | `workers/src/pdf`, `WF-05` |

---

## 3. Non-Functional SLAs & Resource Budgets

| Metric | Target | Verified / Enforced Mechanism |
| :--- | :--- | :--- |
| **Telegram Webhook ACK** | `< 50 ms` (`< 1,000 ms` hard limit) | Asynchronous Fast-Acknowledge `HTTP 200 OK` in `WF-01` before async `WF-02` dispatch |
| **Cognitive Barista Turn** | `run_budget_seconds: 28` (`max_turns: 5`, `HERMES_TIMEOUT_MS=90000`) | `hermes-agent` -> `cb:state:hermes` Redis circuit breaker -> `/menu` fallback |
| **Dynamic QRIS Generation** | `< 100 ms` edge P95 (`< 15 s` E2E) | `rkb-qris-worker` V8 isolate (`128 MB`), EMVCo Tag `010212`, `54`, `63` (CRC-16) |
| **Settlement Reconciliation** | `< 2,000 ms` Fast-ACK (`< 3,000 ms` E2E) | MacroDroid POS `POST /webhook/settlement-matching` -> `WF-04` -> `PAID` |
| **PDF Invoice Compilation** | `< 200 ms` P99 | `rkb-pdf-worker` (`pdf-lib`, Standard 14 fonts, WinAnsi sanitisation) |
| **TTL Expiry Sweep** | `<= 60 s` | `WF-06` 60 s cron + atomic `rollback_order.lua` after `1800 s` QRIS TTL |
| **VPS Service Topology** | `6` isolated containers (`< 50%` of `4 GB` RAM target) | `redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, and `cloudflared` on `rkb_internal` |

---

## 4. Security & Governance Posture

- **Zero Inbound Ports:** `ufw` drops inbound `80`, `443`, `5678`, `6379`, `8642`; public webhooks enter exclusively via outbound `cloudflared` QUIC (`UDP/7844`).
- **Network Isolation:** `hermes` (`:8642`) and `redis` (`:6379`) run inside the internal Docker bridge `rkb_internal` (`172.28.10.0/24`).
- **Cognitive Lockdown (`ADR-0003`):** `NousResearch/hermes-agent:v0.23.6` disables 11 host/external toolsets (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`) and holds zero Tier 2 financial authority.
- **Header & Timing-Safe Auth:** `X-Telegram-Bot-Api-Secret-Token` on `WF-01`; `X-Settlement-Secret` (`crypto.subtle.timingSafeEqual`) on `WF-04`, `qris`, and `email-ingest`; `Authorization: Bearer` on `pdf`.

---

## 5. Verified Component Inventory

- **1 Telegram Gateway (`bot/`):** grammY + Bun service on `:3000` owning `idemp:tg:{update_id}`, HTML templates, and `cb:state:hermes`.
- **8 n8n Workflows (`workflows/`):** `WF-01`..`WF-08` on `n8nio/n8n:3.6.8` with external `n8n-runners` (`:5680`, `active: false` in Git, `<= 25` nodes each).
- **1 Cognitive Container (`hermes/`):** `nousresearch/hermes-agent:v0.23.6` (`hermes-nousresearch v1.3.0`) with 4 plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`), `wiki.db` FTS5, `12` `test_*.py` suites, and `4` `evals/` suites.
- **3 Cloudflare Workers (`workers/`):** `rkb-qris-worker`, `rkb-pdf-worker`, and `rkb-email-ingest-worker` (audit-only EOD reconciliation).
- **5 Atomic Redis Lua Scripts (`scripts/lua/`):** `reserve_stock.lua`, `alloc_paycode.lua`, `release_paycode.lua`, `rollback_order.lua`, `outreach_cap.lua`.
- **Verification Evidence:** Full `L0`–`L4` automated suites, live Pre-Prod QA (`preprod-live-qa-r4`, `13/13 PASS`), and the `eval-hermes v1.2.0` live matrix (`2026-12-25`, commit `103ebe6`) recorded in [`docs/specs/eval-hermes/spec.md`](specs/eval-hermes/spec.md), [`docs/qa/verification-report.md`](qa/verification-report.md), and [`docs/qa/field-review-e2e-live.md`](qa/field-review-e2e-live.md).
