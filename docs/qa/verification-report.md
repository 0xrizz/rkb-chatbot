# Verification & Quality Report (`rkb-chatbot`)

**Target System:** Rumah Kopi Banjarsengon (`rkb-chatbot`, `RFC-RKB-BOT-2026-V1`)  
**Pre-Production Sign-Off:** `preprod-live-qa-r3` (Base Commit `b620c03`, `2026-12-05`)  
**Detailed Live Checklist:** [`field-review-e2e-live.md`](field-review-e2e-live.md) · [`qa-prompt-playbook-live.md`](qa-prompt-playbook-live.md)

---

## 1. Verification Architecture (`L0`–`L4`)

`rkb-chatbot` enforces a five-layer verification pipeline documented in [`docs/reference/testing-and-verification.md`](../reference/testing-and-verification.md):

| Layer | Coverage | Primary Tools |
| :--- | :--- | :--- |
| **L0 (Static & Governance)** | TypeScript/Python/Shell linting, SDD schema & quarantine check, banned V8 API scan | `biome`, `ruff`, `shellcheck`, `shfmt`, `sdd/cli.ts validate`, `edge/cli.ts check` |
| **L1 (Unit)** | Hermes plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`), lockdown config, wire integration | `pytest` (6 suites, `>= 85%` coverage), `bun test` |
| **L2 (Contract)** | n8n workflow node limits (`<= 25`), `active: false` in Git, Telegram UX & EMVCo QRIS contracts | `n8n-lint`, `n8n-workflow-validator`, `workflows` `bun test` |
| **L3 (Local Service Integration)** | Atomic Redis Lua CAS (`reserve_stock`, `alloc_paycode`, `release_paycode`, `rollback_order`, `outreach_cap`) and Cloudflare Workers | Ephemeral `redis-server` (`:16379`), Miniflare (`bun test`) |
| **L4 (End-to-End)** | Local cross-service QRIS → PDF + Redis Lua flow, plus gated Pre-Prod E2E (`PREPROD_E2E=1`) | `tests/e2e/rkb-local-flow.test.ts`, `tests/e2e/rkb-preprod-e2e.test.ts` |

---

## 2. Non-Functional SLA Budgets

| Seam | Target SLA | Enforcement / Benchmark |
| :--- | :--- | :--- |
| **Asynchronous Fast-Acknowledge Webhook ACK** | `p(99) < 50 ms` (`< 1,000 ms` hard limit) | `WF-01` immediate `HTTP 200 OK`; benchmarked in `scripts/k6/preprod-sla.js` |
| **Hermes Cognitive Turn** | `< 2,500 ms` (`4,000 ms` circuit breaker) | `WF-02` Tier 1 timeout → Gemini Flash Tier 2 → static inline keyboards |
| **Dynamic QRIS Generation** | `< 100 ms` edge P95 (`< 15 s` E2E) | Observed `< 7 s` E2E (`~5.7s–6.6s`) in `preprod-live-qa-r3` |
| **Settlement Reconciliation** | `< 3,000 ms` | Observed `~4.4 s` E2E (`WF-04` → `WF-05`) in `preprod-live-qa-r3` |
| **Stateless A4 PDF Invoice** | `p(95) < 200 ms` | `rkb-pdf-worker` (`pdf-lib`, zero Chromium); benchmarked in `scripts/k6/preprod-sla.js` |
| **Order Expiry Sweep** | `<= 60 s` detection | `WF-06` 60s cron + `rollback_order.lua` |

---

## 3. Pre-Production Live QA Summary (`preprod-live-qa-r3`)

- **Automated Pre-Prod E2E:** `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 120000` passed **`6 pass, 0 fail`** (`36.00s`).
- **Live Telegram User Flows Verified (`chat_id: 7227123826`):**
  - **UF1 (Onboarding & Idempotency):** `/start` and rapid duplicate clicks processed cleanly via `idemp:tg:*`.
  - **UF2 (Catalog & Barista Consultation):** `/menu` rendered all `9` active SKUs (including `RKB-ARG-TESTER` at `Rp 1.000 / 100g`), deterministic `Detail` / `Panduan Seduh` (`90–93°C`, `1:15`), and live Hermes V60 consultation.
  - **UF3 (Terroir Defense & Anti-Injection):** Non-Argopuro queries (*Toraja*, *Aceh Gayo*) refused with `ORIGIN_REJECTED`; prompt-injection attempt refused without leaking `SOUL.md`.
  - **UF4 (3-Step Form, 3-Button Confirm & Dynamic QRIS):** Returning & new customer confirmation flow, email validation, and Dynamic QRIS (`Rp 1.010`, Tag `54=1010`) generated in `< 7 s` and paid via real e-wallet scan.
  - **UF5 (Settlement & A4 PDF Invoice):** `WF-04` matched `ORD-694341828` → `PAID`; `WF-05` delivered `INV-ORD-694341828` (`LUNAS` watermark) to Telegram & email.
  - **UF6 (Cancellation & Atomic Stock Rollback):** `/batal` and inline `❌ Batalkan Pesanan` transitioned `PENDING_PAYMENT` → `CANCELLED` via `WF-06` and restored `stock:{sku}` in `~2.9–3.7 s`.
  - **UF7 (Session Memory & Reset):** Multi-turn `rkb_memory` recall and `/reset_preferensi` (`session_epoch` increment) verified live.
- **Deferred / Untested Live Items:** `WF-08` outreach opt-out button interaction, `UF4-04` negative `200g` `PRICE_UNAVAILABLE` check, and standalone `rkb-email-ingest-worker` (deferred EOD audit per `ADR-0002`) were verified in automated suites and not re-run manually in Round 3.

**Sign-Off:** `APPROVED` by `0xrizz` on `2026-12-05` (see [`field-review-e2e-live.md`](field-review-e2e-live.md)).
