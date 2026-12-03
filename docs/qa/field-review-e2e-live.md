# Field Review E2E Live Report — `preprod-e2e-readiness` (TKT-003)

## 1. Execution Metadata

| Field | Value |
| :--- | :--- |
| **Date / Timestamp** | `2026-12-04T01:05+07:00` (`2026-12-03T18:05Z`, post-`FIX-WAVE-1` re-sync) |
| **Git Commit SHA** | `745e06d` (+ `FIX-WAVE-1` workflow & test fixes) |
| **E2E Command** | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 60000` |
| **E2E Result** | **6 pass, 0 fail** (`40.62s` total) |
| **Pre-Prod Containers** | `rkb-n8n-preprod` (SQLite), `rkb-hermes-preprod`, `rkb-redis-preprod` (Redis 7.2), `rkb-cloudflared-preprod` |
| **Edge Worker Targets** | `qris-staging`, `pdf-staging`, `email-ingest` |
| **Secrets Hygiene** | Zero raw secrets (`SETTLEMENT_SECRET`, `TELEGRAM_BOT_TOKEN`, Google SA JSON) recorded in this report |

---

## 2. Pre-Recovery Baseline vs. Post-Recovery State

| Check Target | Pre-Recovery Baseline | Post-Recovery Verified State |
| :--- | :--- | :--- |
| `rkb-n8n-preprod` SQLite Backup | Not backed up | Backed up to `/home/node/.n8n/database.sqlite.bak-20261204` (`13.4M`) |
| `workflow_entity` | `16` rows: `1` corrupted (`9I1eKvZvnkEBfYna` WF-03) + `8` duplicate `active=0` rows | **`8` rows**, all `active=1` (`WF-01`..`WF-08`), `JSON.parse(nodes)` valid for all 8 |
| `webhook_entity` | `6` rows (`9I1eKvZvnkEBfYna` mapped to `refresh_catalog`) | **`6` rows** mapped 1-to-1 to canonical `active=1` IDs with deterministic `webhookId`s (`rkb-wf01-tg`, `rkb-wf03-refresh-catalog`, `rkb-wf04-settlement`, `rkb-wf05-delivery`, `rkb-wf06-cancel`, `rkb-wf07-checkout`) |
| `stock:RKB-ARG-TESTER` | `EXISTS == 1` (stale test SKU) | **`EXISTS == 0`** (deleted; only 8 canonical `stock:*` keys remain) |
| `cache:katalog_kopi` | `EXISTS == 0` (missing) | **`EXISTS == 1`**, `TTL > 0` (`252s` post-E2E), `8` canonical SKUs (`RKB-ARG-TAPAI` `cupping_score: 85.5`) |

---

## 3. Per-Flow & Component Verification Table

| Component / Flow | Canonical ID / Target | E2E Group | Observed Result | Status | Operator Notes | Sign-Off |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **WF-01** Telegram Pola A Ingress | `cYzSVYKFm00YIiNb` (`POST /webhook/tg`) | Group 1 | Auth rejection (`401`/`403`) + valid `/start` `200 ok:true` | `[ ] PASS / [ ] FAIL` | | |
| **WF-02** Conversational Intake & 3-Tier CB | `dNWljVFUdEI4BpwE` (`Execute Workflow`) | Group 1 | Active & linked via `WF02_INTAKE_WORKFLOW_ID` | `[ ] PASS / [ ] FAIL` | | |
| **WF-03** Refresh Catalog | `rkbPreprodWf03Rc` (`POST /webhook/refresh_catalog`) | Group 2 | `cache:katalog_kopi` populated (`8` SKUs, `TTL > 0`, `~272–302ms`) | `[ ] PASS / [ ] FAIL` | | |
| **WF-04** QRIS Settlement Matching | `ImcLPIZjKYheQye6` (`POST /webhook/settlement-matching`) | Group 4 | Auth guard + settlement match -> triggers WF-05 (`~3.47–3.75s` e2e) | `[ ] PASS / [ ] FAIL` | | |
| **WF-05** Multi-Channel Invoice Delivery | `LSoZl5LVgQOPsaPs` (`POST /webhook/delivery`) | Group 4 | Dispatches A4 LUNAS invoice via `pdf-staging` | `[ ] PASS / [ ] FAIL` | | |
| **WF-06** Expiry & Cancellation Rollback | `PnhTOMIES7r6WBxt` (`POST /webhook/cancel-order`) | Group 5 | Atomic stock rollback + `CANCELLED` status (`~5.38–6.43s`) | `[ ] PASS / [ ] FAIL` | | |
| **WF-07** Checkout & QRIS Orchestration | `tZKJ9RzBuNeckWQ9` (`POST /webhook/checkout`) | Group 3 | Reserves stock, allocates paycode, calls `qris-staging` (`~5.30–5.49s < 15s`) | `[ ] PASS / [ ] FAIL` | | |
| **WF-08** Proactive Outreach Scheduler | `3tvqrV1SZWcXAQ6C` (`Schedule Trigger`) | Group 6 | Active (`active=1`) in `workflow_entity` (`~184–207ms` check) | `[ ] PASS / [ ] FAIL` | | |
| **Hermes** Cognitive Co-Processor | `rkb-hermes-preprod:8642` (`gemini-combo`) | Group 1, 6 | Catalog chat + `ORIGIN_REJECTED` guardrail + `rkb_memory.db` `session_turns` persisted | `[ ] PASS / [ ] FAIL` | | |
| **Redis** Pre-Prod State & Lua | `rkb-redis-preprod:6379` | Group 2–5 | `8` canonical `stock:*` keys, `0` test keys, `cache:katalog_kopi` `TTL > 0` | `[ ] PASS / [ ] FAIL` | | |
| **`qris-staging`** Worker | Cloudflare Workers (`staging`) | Group 3 | Dynamic EMVCo QRIS payload + CRC-16/CCITT-FALSE generated | `[ ] PASS / [ ] FAIL` | | |
| **`pdf-staging`** Worker | Cloudflare Workers (`staging`) | Group 4 | Stateless A4 LUNAS PDF invoice generated | `[ ] PASS / [ ] FAIL` | | |
| **`email-ingest`** Worker | Cloudflare Workers (`staging`) | — | Deployed & bound to settlement ingress (out-of-band Cloudflare Email Routing Worker; not exercised by this L4 E2E suite) | `[ ] PASS / [ ] FAIL` | | |

---

## 4. E2E Group Summary (6 Groups)

| E2E Group | Scope | Result (`--timeout 60000`) | Observed Notes |
| :--- | :--- | :--- | :--- |
| **Group 1** | `WF-01` ingress auth, `/start`, Hermes catalog chat & Terroir Guardrail | **PASS** | Completed within `60s` per-test timeout (depends on upstream `gemini-combo` proxy latency) |
| **Group 2** | `WF-03` populates Redis `cache:katalog_kopi` with 8 canonical SKUs | **PASS** | `8` SKUs, `RKB-ARG-TESTER` absent, `RKB-ARG-TAPAI` `cupping_score == 85.5` |
| **Group 3** | `WF-07` checkout reserves stock, allocates paycode, calls `qris-staging` | **PASS** | `< 15s` SLA met (`~5.3–5.5s`) |
| **Group 4** | `WF-04` settlement -> `WF-05` delivery -> `pdf-staging` A4 LUNAS invoice | **PASS** | Full settlement & PDF delivery verified (`~3.5–3.8s`) |
| **Group 5** | `WF-06` `cancel-order` atomically rolls back stock and sets `CANCELLED` | **PASS** | Atomic Lua rollback verified (`~5.4–6.4s`) |
| **Group 6** | Hermes `rkb_memory.db` persists `session_turns` & `WF-08` is active | **PASS** | `session_turns` & `WF-08` `active=1` verified |

---

## 5. Live Operator Sign-Off

| Role | Name | Decision | Date | Signature / Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Field Reviewer / Operator** | | `[ ] APPROVED / [ ] HOLD` | | |
| **Release Owner** | | `[ ] APPROVED / [ ] HOLD` | | |
