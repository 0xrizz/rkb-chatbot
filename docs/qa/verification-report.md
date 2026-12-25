# Verification & Quality Report (`rkb-chatbot`)

**Target System:** Rumah Kopi Banjarsengon (`rkb-chatbot`, `RFC-RKB-BOT-2026-V1`)  
**Pre-Production Sign-Off:** `preprod-live-qa-r4` (Base Commit `7c90390`, `2026-12-07`, `13/13 PASS`)  
**Detailed Live Checklist:** [`field-review-e2e-live.md`](field-review-e2e-live.md) · [`qa-prompt-playbook-live.md`](qa-prompt-playbook-live.md)

---

## 1. Verification Architecture (`L0`–`L4`)

`rkb-chatbot` enforces a five-layer verification pipeline documented in [`docs/reference/testing-and-verification.md`](../reference/testing-and-verification.md):

| Layer | Coverage | Primary Tools |
| :--- | :--- | :--- |
| **L0 (Static & Governance)** | TypeScript/Python/Shell linting, SDD schema & quarantine check, banned V8 API scan | `biome`, `ruff`, `shellcheck`, `shfmt`, `sdd/cli.ts validate`, `edge/cli.ts check` |
| **L1 (Unit)** | Hermes plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`), lockdown config, wire integration | `pytest` (`12` `test_*.py` + `4` `evals/test_*.py` suites, `>= 85%` coverage), `bun test` |
| **L2 (Contract)** | n8n workflow node limits (`<= 25`), `active: false` in Git, Telegram UX & EMVCo QRIS contracts | `n8n-lint`, `n8n-workflow-validator`, `workflows` `bun test` |
| **L3 (Local Service Integration)** | Atomic Redis Lua CAS (`reserve_stock`, `alloc_paycode`, `release_paycode`, `rollback_order`, `outreach_cap`) and Cloudflare Workers | Ephemeral `redis-server` (`:16379`), Miniflare (`bun test`) |
| **L4 (End-to-End)** | Local cross-service QRIS → PDF + Redis Lua flow, plus gated Pre-Prod E2E (`PREPROD_E2E=1`) | `tests/e2e/rkb-local-flow.test.ts`, `tests/e2e/rkb-preprod-e2e.test.ts` |

---

## 2. Non-Functional SLA Budgets

| Seam | Target SLA | Enforcement / Benchmark |
| :--- | :--- | :--- |
| **Asynchronous Fast-Acknowledge Webhook ACK** | `p(99) < 50 ms` (`< 1,000 ms` hard limit) | `WF-01` immediate `HTTP 200 OK`; benchmarked in `scripts/k6/preprod-sla.js` |
| **Hermes Cognitive Turn** | `run_budget_seconds: 28` (`max_turns: 5`, `HERMES_TIMEOUT_MS=90000`) | `cb:state:hermes` → deterministic `/menu` inline-keyboard fallback |
| **Dynamic QRIS Generation** | `< 100 ms` edge P95 (`< 15 s` E2E) | Observed `6,220 ms` E2E (`UF3-01` / `UF4-01`) in `preprod-live-qa-r4` |
| **Settlement Reconciliation** | `< 3,000 ms` | Observed `4,105 ms` E2E (`WF-04` → `WF-05` TG PDF) in `preprod-live-qa-r4` |
| **Stateless A4 PDF Invoice** | `p(95) < 200 ms` | `rkb-pdf-worker` (`pdf-lib`, zero Chromium); benchmarked in `scripts/k6/preprod-sla.js` |
| **Order Expiry Sweep** | `<= 60 s` detection | `WF-06` 60s cron + `rollback_order.lua` |

---

## 3. Pre-Production Live QA Summary (`preprod-live-qa-r4`)

- **Automated Pre-Prod E2E:** `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` passed **`6 pass, 0 fail`**.
- **Automated Live QA Runner:** `QA_LIVE_RUN=1 bun --env-file=.env.qa.local run scripts/qa-live/run-qa.ts` passed **`13/13 PASS`** (Run ID `qa-1796597322639`).
- **Live Hermes Docker Smoke:** `HERMES_LIVE_DOCKER=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py` passed **`14 passed`** (`19.34s`).
- **Pre-Prod Topology:** All **6** Compose services healthy (`rkb-redis-preprod`, `rkb-hermes-preprod`, `rkb-n8n-preprod`, `rkb-n8n-runners-preprod`, `rkb-bot-preprod`, `rkb-cloudflared-preprod`); `hermes/config.yaml` configured with `max_turns: 5` and `run_budget_seconds: 28`.
- **Live Telegram User Flows Verified (`chat_id: 6108970482`):**
  - **UF1 (Onboarding & Idempotency):** `/start` (`1,150 ms`) and rapid duplicate `/status` taps (`1,282 ms`) processed cleanly via `idemp:tg:*`.
  - **UF2 (Catalogue, FTS5++ Wiki & Hermes Consultation):** `/menu` rendered all `9` active SKUs (including `RKB-ARG-TESTER` at `Rp 1.000 / 100g`), live catalogue/pricing checks (`max_turns: 5`), Indonesian slang brew advice, `ORIGIN_REJECTED` terroir defence, and `/reset_preferensi` memory reset.
  - **UF3 (Conversational Intake & 3-Step Form):** Captured Name, Email, Shipping Address, and `grind_size` summary across both initial entry and `Ubah Data` edits.
  - **UF4 (Checkout & Dynamic QRIS):** `WF-07` reserved stock and delivered Dynamic QRIS (`Rp 1.010`) in `6,220 ms`.
  - **UF5 (Settlement & A4 PDF Invoice):** `WF-04` returned `HTTP 200` (`4,105 ms`); `WF-05` delivered `3,681`-byte `LUNAS` A4 PDF (including `shipping_address` and `grind_size`) via `pdf-staging` (`c7b22507-7018-4795-b2ac-3bb85d0bd531`) to both Telegram and Gmail (`5,627 ms`).
  - **UF6 (Cancellation & Atomic Stock Rollback):** `/batal` transitioned `PENDING_PAYMENT` → `CANCELLED` via `WF-06`, restoring `stock:RKB-ARG-TESTER` and releasing paycode (`12,413 ms`).
  - **UF7 (Observability & Container Health):** `rkb-hermes-preprod` emitted redacted OTel GenAI JSON logs with zero raw PII; `rkb-bot-preprod` healthy on `:3000` (`48 pass`, `0 tsc` errors).
- **Previous Round:** Round 3 (`preprod-live-qa-r3`, `b620c03`, `2026-12-05`) is archived at [`docs/qa/archive/field-review-e2e-live-r3.md`](./archive/field-review-e2e-live-r3.md).

**Sign-Off:** `PASS — Ready for sdd graduate` by `@0xrizz` on `2026-12-07T05:51+07:00` (see [`field-review-e2e-live.md`](field-review-e2e-live.md)).
