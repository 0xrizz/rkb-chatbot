# Workflows Pre-Production Parameterization & Admin Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Parameterize all six n8n workflows (`WF-01`..`WF-06`) via `$env.*` expressions, bind Google Sheets Service Account credentials (`rkb-google-sheets-sa`), wire `WF-04` -> `WF-05` invoice delivery, and add the `ADMIN_CHAT_ID` `/settle <order_id>` fallback branch in `WF-02` for pre-production deployment.

**Architecture:** Each workflow (`workflows/wf01-ingress.json` through `workflows/wf06-expiry-rollback.json`) is updated in isolation with `$env.*` expressions and local development fallbacks (`rkb-redis`, `6379`, `http://tg-mock:8081`, `http://hermes:8642`, `http://rkb-pdf-worker:8787/invoice/generate`) so a single workflow JSON runs identically in `docker-compose.dev.yml` and `docker-compose.preprod.yml`. Real-time settlement (`ADR-0002`) routes Shopee Partner MacroDroid pushes (`sp-{trx_id}`) and `WF-02` `ADMIN_CHAT_ID` `/settle` commands (`admin-{order_id}`) into `WF-04`, which triggers `WF-05` on `PAID` outcomes. All six tasks have disjoint `scope_paths` (`workflows/wf0X-*.json` + `workflows/tests/*.test.ts`) and can execute in parallel.

**Tech Stack:** n8n, `n8n-lint` (`mise run lint:workflows`), `n8n-workflow-validator` (`mise run validate:workflows:deep`), Bun (`mise run test:contracts`)

**Spec:**
- `.scratch/settlement-matching/dossiers/TECH-016-settlement-preprod-and-macrodroid.md` (`RKB-19`)
- `.scratch/conversational-intake/dossiers/TECH-017-intake-preprod-wiring.md` (`RKB-21`, `RKB-22`)
- `.scratch/catalog-discovery/dossiers/TECH-018-catalog-preprod-wiring.md` (`RKB-23`)
- `.scratch/multi-channel-delivery/dossiers/TECH-019-delivery-preprod-wiring.md` (`RKB-24`)
- `.scratch/expiry-rollback/dossiers/TECH-020-expiry-preprod-wiring.md` (`RKB-25`)

## Global Constraints

- **`[One-Way Door]` Approved Scope:** Editing `workflows/**` is a One-Way Door approved by the user (`approved_one_way_doors: ["workflows/**"]`). Every `ExecutionLease` MUST carry `workflows/**` approval before Stage 4 edits.
- **Node Budget & Git State:** Every workflow MUST keep `<= 25` nodes and `"active": false` in git.
- **Env Access & Redaction:** All `$env.*` expressions assume `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in n8n and `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` in pre-prod; never log `RKB_SETTLEMENT_SECRET`, `RKB_TELEGRAM_WEBHOOK_SECRET`, `RKB_TELEGRAM_BOT_TOKEN`, `INVOICE_API_SECRET`, or `SMTP_API_KEY`.
- **ADR-0002 Settlement & Fallback:** `WF-04` supports MacroDroid (`sp-{trx_id}`, `macrodroid.shopeepartner`) and `ADMIN_CHAT_ID` manual `/settle <order_id>` (`admin-{order_id}`, `admin.manual`) from `WF-02`, with `WF-05` triggered only on `outcome === "paid"`.
- **Error Output Wiring:** Preserve `onError: "continueErrorOutput"` routed to `main[1]` on all HTTP, Sheets, Redis, and Execute Workflow nodes.
- **Google Sheets SA Binding:** `WF-03` (`wf03-read-sheets`), `WF-04` (`wf04-update-sheets`), and `WF-06` (`wf06-update-sheets`) bind `credentials.googleApi = { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }`.
- **Evaluator & Scope Lock:** Never edit `tests/e2e/**`, `scripts/lua/**`, `hermes/**`, `workers/**`, or `.env.preprod.example` inside these tasks.

## Review Focus

- **`N8N_BLOCK_ENV_ACCESS_IN_NODE=true` / Unset Secret Fail-Closed:** If `$env.RKB_SETTLEMENT_SECRET` (`WF-04`), `$env.RKB_TELEGRAM_WEBHOOK_SECRET` (`WF-01`), or `$env.RKB_ADMIN_CHAT_ID` (`WF-02`, `WF-03`) evaluates `undefined`, auth checks MUST fail closed (`401`/`403`/deny) rather than comparing `undefined === undefined` or matching empty strings. Pinned in Task 1 (`RKB-19`), Task 2 (`RKB-21`), Task 3 (`RKB-22`), and Task 4 (`RKB-23`).
- **Google Sheets Failure After Settlement / Rollback Must Not Break Delivery or Re-Run CAS:** If `wf04-update-sheets` errors (`429`/`5xx`), `WF-04` MUST still trigger `WF-05` (`Execute WF-05 Delivery`); if `wf06-update-sheets` errors, `WF-06` MUST NOT re-run `wf06-atomic-rollback` and MUST still send the Telegram notice. Pinned in Task 1 (`RKB-19`) and Task 6 (`RKB-25`).
- **`bot<TOKEN>` URL Redaction in `WF-02` Error Logs:** When `wf02-send-tg` or `wf02-ack-callback` fails with an Axios/HTTP error containing `https://api.telegram.org/bot123456:SECRET_TOKEN/sendMessage`, `wf02-log-err` MUST strip `bot<TOKEN>` before logging. Pinned in Task 3 (`RKB-22`).
- **Non-Integer Indonesian Currency Payload in `WF-04`:** If MacroDroid or a caller sends a decimal or string `amount_paid` (e.g. `15.25` or `"15.250"`), `wf04-verify-input` MUST reject with `400` (`RKB_SETTLEMENT_INVALID_BODY`) rather than truncating or passing a float to Lua CAS. Pinned in Task 1 (`RKB-19`).
- **SMTP Claim Lock Isolation on `WF-05` 401/503:** If `wf05-fetch-pdf` returns `401` (`INVOICE_API_SECRET` mismatch), `wf05-release-tg-err` MUST release the TG claim lock without touching `PAID` status; if `wf05-send-resend` fails (`503`), `wf05-handle-smtp-err` MUST preserve TG delivery finality. Pinned in Task 5 (`RKB-24`).

---

### Task 1 (`RKB-19`): WF-04 MacroDroid Real-Time Settlement & Pre-Prod Parameterization

**Files:**
- Modify: `workflows/wf04-settlement.json`
- Create: `workflows/tests/settlement.test.ts`

**Interfaces:**
- Consumes: `POST /webhook/settlement-matching` payload (`settlement_ref_id`, `amount_paid`, `sender_domain`, `received_at_epoch`) + `x-settlement-secret` header; `$env.RKB_SETTLEMENT_SECRET`, `$env.REDIS_HOST`, `$env.REDIS_PORT`, `$env.PESANAN_B2B_DOC_ID`, `$env.WF05_DELIVERY_WORKFLOW_ID`.
- Produces: `14`-node `workflows/wf04-settlement.json` (`active: false`) invoking `WF-05` (`executeWorkflow`) on `outcome === "paid"`.

- [ ] **Step 1: Enter RED phase and write failing contract tests in `workflows/tests/settlement.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-19 --phase RED --json
```

Create `workflows/tests/settlement.test.ts` asserting:
1. `wf04-settlement.json` has `active === false` and `nodes.length <= 25` (exact `14` nodes).
2. `wf04-verify-input` reads `$env.RKB_SETTLEMENT_SECRET` (no literal `'RKB_SETTLEMENT_SECRET'`), fails closed (`401` `RKB_SETTLEMENT_UNAUTHORIZED`) when `$env.RKB_SETTLEMENT_SECRET` is unset or mismatched via `crypto.timingSafeEqual`, never logs `x-settlement-secret`, and rejects non-integer `amount_paid` (`15.25` / `"15.250"`) with `400` (`RKB_SETTLEMENT_INVALID_BODY`).
3. `wf04-redis-cas` connects to `$env.REDIS_HOST || 'rkb-redis'` and `Number($env.REDIS_PORT || 6379)` (no bare `'rkb-redis'` without `$env.REDIS_HOST`).
4. `wf04-update-sheets` uses `documentId: "={{ $env.PESANAN_B2B_DOC_ID }}"` and `credentials.googleApi = { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }`.
5. `wf04-dispatch-wf05` (`n8n-nodes-base.executeWorkflow`) uses `workflowId: "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}"` and is reachable from both `Update Pesanan_B2B PAID` (`main[0]`) and `Record Sheets Sync Error` (`main[0]`) before `Respond 200 Settlement` (so Sheets `5xx` does not block `WF-05` invoice delivery).

- [ ] **Step 2: Run contract test to verify RED**

Run: `(cd workflows && bun test tests/settlement.test.ts)`
Expected: FAIL because `wf04-settlement.json` still contains literal `'RKB_SETTLEMENT_SECRET'`, `'rkb-redis'`, `"PESANAN_B2B_DOC_ID"`, missing `googleApi` credentials, and only 13 nodes without `wf04-dispatch-wf05`.

- [ ] **Step 3: Transition to GREEN and parameterize `workflows/wf04-settlement.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-19 --phase GREEN --json
```

Update `workflows/wf04-settlement.json`:
1. In `wf04-verify-input`, replace `'RKB_SETTLEMENT_SECRET'` with `const expectedSecret = $env.RKB_SETTLEMENT_SECRET || '';` and fail closed (`secretValid = false`) whenever `expectedSecret.length === 0`. Ensure `amount_paid` is checked with `Number.isSafeInteger(amountPaid) && amountPaid > 0`. Never include `x-settlement-secret` or `expectedSecret` in returned error/audit objects.
2. In `wf04-redis-cas`, replace `host: 'rkb-redis'` and `port: 6379` with `host: $env.REDIS_HOST || 'rkb-redis'` and `port: Number($env.REDIS_PORT || 6379)`.
3. In `wf04-update-sheets`, set `parameters.documentId` to `"={{ $env.PESANAN_B2B_DOC_ID }}"` and add `"credentials": { "googleApi": { "id": "rkb-google-sheets-sa", "name": "RKB Google Sheets SA" } }`.
4. Add node `wf04-dispatch-wf05` (`"name": "Execute WF-05 Delivery"`, `"type": "n8n-nodes-base.executeWorkflow"`, `"typeVersion": 1.1`, `"onError": "continueErrorOutput"`, `"parameters": { "workflowId": "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}", "options": { "waitForSubWorkflow": false } }`). Wire `Update Pesanan_B2B PAID` `main[0]` and `Record Sheets Sync Error` `main[0]` -> `Execute WF-05 Delivery` -> both `main[0]` and `main[1]` -> `Respond 200 Settlement`.
5. Keep `"active": false` and total node count `14` (`<= 25`).

- [ ] **Step 4: Transition to REFACTOR and run full verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-19 --phase REFACTOR --json
mise run test:contracts
mise run lint:workflows
mise run validate:workflows:deep
```
Expected: All `settlement.test.ts` and existing contract tests PASS; `n8n-lint` and `n8n-workflow-validator` report 0 errors.

- [ ] **Step 5: Commit Task 1**

```bash
git add workflows/wf04-settlement.json workflows/tests/settlement.test.ts
git commit -m "feat(workflows): parameterize wf04 settlement and wire wf05 handoff (RKB-19)"
```

---

### Task 2 (`RKB-21`): WF-01 Ingress Pre-Prod `$env.*` Parameterization

**Files:**
- Modify: `workflows/wf01-ingress.json`
- Create: `workflows/tests/intake-ingress.test.ts`

**Interfaces:**
- Consumes: `POST /webhook/tg` + `X-Telegram-Bot-Api-Secret-Token`; `$env.RKB_TELEGRAM_WEBHOOK_SECRET`, `$env.REDIS_HOST`, `$env.REDIS_PORT`, `$env.WF02_INTAKE_WORKFLOW_ID`.
- Produces: `15`-node `workflows/wf01-ingress.json` (`active: false`) preserving Pola A `< 50 ms` Fast-ACK.

- [ ] **Step 1: Enter RED phase and write failing contract tests in `workflows/tests/intake-ingress.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-21 --phase RED --json
```

Create `workflows/tests/intake-ingress.test.ts` asserting:
1. `wf01-ingress.json` has `active === false` and `nodes.length === 15` (`<= 25`).
2. `wf01-verify-input` reads `$env.RKB_TELEGRAM_WEBHOOK_SECRET` (zero literal `'RKB_TELEGRAM_WEBHOOK_SECRET'`), fails closed (`401` `RKB_TG_UNAUTHORIZED`) when `$env.RKB_TELEGRAM_WEBHOOK_SECRET` is unset/empty, and rejects missing `update_id` with `400`.
3. `wf01-redis-idemp` connects to `$env.REDIS_HOST || 'rkb-redis'` and `Number($env.REDIS_PORT || 6379)`.
4. `wf01-dispatch-wf02` (`n8n-nodes-base.executeWorkflow`) uses `workflowId: "={{ $env.WF02_INTAKE_WORKFLOW_ID }}"` (no literal `'WF02_INTAKE_WORKFLOW_ID'`) and `waitForSubWorkflow: false` so `Respond 200 Fast ACK` precedes async `WF-02` dispatch.

- [ ] **Step 2: Run contract test to verify RED**

Run: `(cd workflows && bun test tests/intake-ingress.test.ts)`
Expected: FAIL because `wf01-ingress.json` still hardcodes `'RKB_TELEGRAM_WEBHOOK_SECRET'`, `'rkb-redis'`, and `'WF02_INTAKE_WORKFLOW_ID'`.

- [ ] **Step 3: Transition to GREEN and parameterize `workflows/wf01-ingress.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-21 --phase GREEN --json
```

Update `workflows/wf01-ingress.json`:
1. In `wf01-verify-input`, replace `'RKB_TELEGRAM_WEBHOOK_SECRET'` with `const expectedSecret = $env.RKB_TELEGRAM_WEBHOOK_SECRET || '';` and fail closed (`secretValid = false`) if `expectedSecret.length === 0`.
2. In `wf01-redis-idemp`, replace `host: 'rkb-redis'` and `port: 6379` with `host: $env.REDIS_HOST || 'rkb-redis'` and `port: Number($env.REDIS_PORT || 6379)`.
3. In `wf01-dispatch-wf02`, replace `parameters.workflowId` `'WF02_INTAKE_WORKFLOW_ID'` with `"={{ $env.WF02_INTAKE_WORKFLOW_ID }}"`.
4. Preserve `"active": false` and `15` nodes.

- [ ] **Step 4: Transition to REFACTOR and run full verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-21 --phase REFACTOR --json
mise run test:contracts
mise run lint:workflows
mise run validate:workflows:deep
```
Expected: All `intake-ingress.test.ts` and existing contract tests PASS; `n8n-lint` and `n8n-workflow-validator` report 0 errors.

- [ ] **Step 5: Commit Task 2**

```bash
git add workflows/wf01-ingress.json workflows/tests/intake-ingress.test.ts
git commit -m "feat(workflows): parameterize wf01 ingress via env expressions (RKB-21)"
```

---

### Task 3 (`RKB-22`): WF-02 Intake Pre-Prod Parameterization, Token Redaction & `ADMIN_CHAT_ID` `/settle`

**Files:**
- Modify: `workflows/wf02-intake.json`
- Modify: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `WF-01` handoff (`update_id`, `chat_id`, `has_valid_chat_id`, `text`, `callback_query_id`, `callback_data`, `trace_id`); `$env.TELEGRAM_API_BASE`, `$env.RKB_TELEGRAM_BOT_TOKEN`, `$env.HERMES_BASE_URL`, `$env.REDIS_HOST`, `$env.REDIS_PORT`, `$env.RKB_ADMIN_CHAT_ID`, `$env.RKB_SETTLEMENT_SECRET`, `$env.WF04_SETTLEMENT_WORKFLOW_ID`.
- Produces: `<= 25`-node `workflows/wf02-intake.json` (`active: false`, 21 nodes) with `ADMIN_CHAT_ID` `/settle <order_id>` fallback branch and `bot<TOKEN>` log redaction.

- [ ] **Step 1: Enter RED phase and add failing pre-prod & admin-settle tests in `workflows/tests/intake.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-22 --phase RED --json
```

Append a `describe("WF-02 pre-prod parameterization, token redaction & ADMIN_CHAT_ID /settle", ...)` block to `workflows/tests/intake.test.ts` asserting:
1. `wf02-intake.json` has `active === false` and `nodes.length <= 25` (`21` nodes).
2. `wf02-ack-callback` and `wf02-send-tg` URLs use `={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.RKB_TELEGRAM_BOT_TOKEN + '/...' }}` (zero literal `tg-mock:8081` without fallback or `botRKB_TELEGRAM_BOT_TOKEN`).
3. `wf02-call-hermes` URL uses `={{ ($env.HERMES_BASE_URL || 'http://hermes:8642') + '/v1/chat/completions' }}`.
4. `wf02-cb-check` and `wf02-apply-cb` use `$env.REDIS_HOST || 'rkb-redis'` and `Number($env.REDIS_PORT || 6379)`.
5. `wf02-log-err` redacts `bot<TOKEN>` segments (e.g. `https://api.telegram.org/bot123456:ABC_XYZ/sendMessage` -> `https://api.telegram.org/bot[REDACTED]/sendMessage`).
6. Admin `/settle <order_id>` branch (`wf02-is-admin-settle`, `wf02-resolve-order-nominal`, `wf02-if-order-found`, `wf02-invoke-wf04-settle`, `wf02-format-admin-reply`) restricts `/settle` strictly to `$env.RKB_ADMIN_CHAT_ID` (failing closed when unset or non-admin `999888777`), resolves `order:{order_id}` nominal from Redis, and invokes `WF-04` with `settlement_ref_id: "admin-{order_id}"`, `sender_domain: "admin.manual"`, and `x-settlement-secret: $env.RKB_SETTLEMENT_SECRET`.

- [ ] **Step 2: Run contract test to verify RED**

Run: `(cd workflows && bun test tests/intake.test.ts)`
Expected: FAIL on the newly added pre-prod parameterization, redaction, and `/settle` assertions while existing tests continue to pass.

- [ ] **Step 3: Transition to GREEN and update `workflows/wf02-intake.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-22 --phase GREEN --json
```

Update `workflows/wf02-intake.json`:
1. Parameterize `wf02-ack-callback`, `wf02-send-tg`, `wf02-call-hermes`, `wf02-cb-check`, and `wf02-apply-cb` using `$env.TELEGRAM_API_BASE || 'http://tg-mock:8081'`, `$env.RKB_TELEGRAM_BOT_TOKEN`, `$env.HERMES_BASE_URL || 'http://hermes:8642'`, `$env.REDIS_HOST || 'rkb-redis'`, and `Number($env.REDIS_PORT || 6379)`.
2. In `wf02-log-err`, sanitize error strings with `.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]')` before emitting logs.
3. Add the 5-node `/settle <order_id>` branch (`wf02-is-admin-settle`, `wf02-resolve-order-nominal`, `wf02-if-order-found`, `wf02-invoke-wf04-settle`, `wf02-format-admin-reply`) after callback acknowledgement:
   - Non-admin or non-`/settle` messages route to `wf02-cb-check` (or deny `/settle` without touching `WF-04`).
   - Authorized `$env.RKB_ADMIN_CHAT_ID` `/settle <order_id>` looks up `order:{order_id}:nominal` / `order:{order_id}:total_tagihan_idr` in Redis, calls `WF-04` (`POST` or `executeWorkflow` with `settlement_ref_id: "admin-" + orderId`, `amount_paid`, `sender_domain: "admin.manual"`, `x-settlement-secret: $env.RKB_SETTLEMENT_SECRET`), and routes to `wf02-if-valid-chat` -> `wf02-send-tg`.
4. Keep `"active": false` and total node count `21` (`<= 25`).

- [ ] **Step 4: Transition to REFACTOR and run full verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-22 --phase REFACTOR --json
mise run test:contracts
mise run lint:workflows
mise run validate:workflows:deep
```
Expected: All `intake.test.ts` and existing contract tests PASS; `n8n-lint` and `n8n-workflow-validator` report 0 errors.

- [ ] **Step 5: Commit Task 3**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "feat(workflows): parameterize wf02 intake, redact bot token, and add admin /settle (RKB-22)"
```

---

### Task 4 (`RKB-23`): WF-03 Catalog Refresh Pre-Production Parameterization and Sheets Wiring

**Files:**
- Modify: `workflows/wf03-refresh-catalog.json`
- Create: `workflows/tests/catalog.test.ts`

**Interfaces:**
- Consumes: `POST /webhook/refresh-catalog` (`admin_chat_id`); `$env.RKB_ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, `$env.REDIS_HOST`, `$env.REDIS_PORT`.
- Produces: `17`-node `workflows/wf03-refresh-catalog.json` (`active: false`) bound to `credentials.googleApi` (`id: "rkb-google-sheets-sa"`, `name: "RKB Google Sheets SA"`).

- [ ] **Step 1: Enter RED phase and write failing contract tests in `workflows/tests/catalog.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-23 --phase RED --json
```

Create `workflows/tests/catalog.test.ts` asserting:
1. `wf03-refresh-catalog.json` has `active === false` and `nodes.length === 17` (`<= 25`).
2. `wf03-verify-admin` checks `$env.RKB_ADMIN_CHAT_ID` (comma-separated trimmed allowlist, no literal `'RKB_ADMIN_CHAT_ID'`) and fails closed (`403`) when `$env.RKB_ADMIN_CHAT_ID` is unset or empty.
3. `wf03-read-sheets` (`n8n-nodes-base.googleSheets`) uses `documentId: "={{ $env.KATALOG_KOPI_DOC_ID }}"` and `credentials.googleApi = { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }`.
4. `wf03-acquire-lock`, `wf03-release-lock-ok`, `wf03-release-lock-schema-err`, and `wf03-release-lock-transport-err` all use `$env.REDIS_HOST || 'rkb-redis'` and `Number($env.REDIS_PORT || 6379)` (no bare `'rkb-redis'` without `$env.REDIS_HOST`).

- [ ] **Step 2: Run contract test to verify RED**

Run: `(cd workflows && bun test tests/catalog.test.ts)`
Expected: FAIL because `wf03-refresh-catalog.json` still hardcodes `'RKB_ADMIN_CHAT_ID'`, `"KATALOG_KOPI_DOC_ID"`, `'rkb-redis'`, and lacks `credentials.googleApi`.

- [ ] **Step 3: Transition to GREEN and parameterize `workflows/wf03-refresh-catalog.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-23 --phase GREEN --json
```

Update `workflows/wf03-refresh-catalog.json`:
1. In `wf03-verify-admin`, evaluate allowlist against `($env.RKB_ADMIN_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean)` so unset env fails closed (`false` -> `403`).
2. In `wf03-acquire-lock`, `wf03-release-lock-ok`, `wf03-release-lock-schema-err`, and `wf03-release-lock-transport-err`, replace `host: 'rkb-redis'` and `port: 6379` with `host: $env.REDIS_HOST || 'rkb-redis'` and `port: Number($env.REDIS_PORT || 6379)`.
3. In `wf03-read-sheets`, set `parameters.documentId` to `"={{ $env.KATALOG_KOPI_DOC_ID }}"` and add `"credentials": { "googleApi": { "id": "rkb-google-sheets-sa", "name": "RKB Google Sheets SA" } }`.
4. Preserve `"active": false` and `17` nodes.

- [ ] **Step 4: Transition to REFACTOR and run full verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-23 --phase REFACTOR --json
mise run test:contracts
mise run lint:workflows
mise run validate:workflows:deep
```
Expected: All `catalog.test.ts` and existing contract tests PASS; `n8n-lint` and `n8n-workflow-validator` report 0 errors.

- [ ] **Step 5: Commit Task 4**

```bash
git add workflows/wf03-refresh-catalog.json workflows/tests/catalog.test.ts
git commit -m "feat(workflows): parameterize wf03 catalog refresh and bind googleApi SA (RKB-23)"
```

---

### Task 5 (`RKB-24`): WF-05 Multi-Channel Delivery Pre-Production Parameterization

**Files:**
- Modify: `workflows/wf05-delivery.json`
- Modify: `workflows/tests/delivery.test.ts`

**Interfaces:**
- Consumes: `executeWorkflow` trigger (`PAID` order context); `$env.PDF_WORKER_URL`, `$env.INVOICE_API_SECRET`, `$env.TELEGRAM_API_BASE`, `$env.TELEGRAM_BOT_TOKEN`, `$env.SMTP_API_KEY`, `$env.SMTP_API_URL`, `$env.REDIS_HOST`, `$env.REDIS_PORT`.
- Produces: `20`-node `workflows/wf05-delivery.json` (`active: false`) with zero literal secrets or hardcoded hosts.

- [ ] **Step 1: Enter RED phase and add failing pre-prod parameterization tests in `workflows/tests/delivery.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-24 --phase RED --json
```

Append a `describe("WF-05 pre-prod parameterization", ...)` block to `workflows/tests/delivery.test.ts` asserting:
1. `wf05-delivery.json` has `active === false` and `nodes.length === 20` (`<= 25`).
2. `wf05-fetch-pdf` uses `url: "={{ $env.PDF_WORKER_URL || 'http://rkb-pdf-worker:8787/invoice/generate' }}"` and `Authorization` header `"={{ 'Bearer ' + $env.INVOICE_API_SECRET }}"` (no literal `'RKB_INVOICE_API_SECRET'`).
3. `wf05-send-tg` uses `url: "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/sendDocument' }}"` (no literal `botRKB_TELEGRAM_BOT_TOKEN`).
4. `wf05-send-resend` uses `url: "={{ $env.SMTP_API_URL || 'https://api.resend.com/emails' }}"` and `Authorization` header `"={{ 'Bearer ' + $env.SMTP_API_KEY }}"` (no literal `'RKB_SMTP_API_KEY'`).
5. `wf05-init-claim-tg`, `wf05-redis-init-err`, `wf05-release-tg-err`, `wf05-record-tg-claim-smtp`, and `wf05-handle-smtp-err` all use `$env.REDIS_HOST || 'rkb-redis'` and `Number($env.REDIS_PORT || 6379)`.
6. Existing `401` (`wf05-fetch-pdf` -> `wf05-release-tg-err`) and `503` (`wf05-send-resend` -> `wf05-handle-smtp-err`) isolation assertions remain intact.

- [ ] **Step 2: Run contract test to verify RED**

Run: `(cd workflows && bun test tests/delivery.test.ts)`
Expected: FAIL on the new `$env.*` parameterization assertions while existing delivery tests pass.

- [ ] **Step 3: Transition to GREEN and parameterize `workflows/wf05-delivery.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-24 --phase GREEN --json
```

Update `workflows/wf05-delivery.json`:
1. In `wf05-fetch-pdf`, parameterize `url` with `$env.PDF_WORKER_URL || 'http://rkb-pdf-worker:8787/invoice/generate'` and `Authorization` header with `"={{ 'Bearer ' + $env.INVOICE_API_SECRET }}"`.
2. In `wf05-send-tg`, parameterize `url` with `"={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/sendDocument' }}"`.
3. In `wf05-send-resend`, parameterize `url` with `"={{ $env.SMTP_API_URL || 'https://api.resend.com/emails' }}"` and `Authorization` header with `"={{ 'Bearer ' + $env.SMTP_API_KEY }}"`.
4. In all Redis Code nodes (`wf05-init-claim-tg`, `wf05-redis-init-err`, `wf05-release-tg-err`, `wf05-record-tg-claim-smtp`, `wf05-handle-smtp-err`), replace `host: 'rkb-redis'` and `port: 6379` with `host: $env.REDIS_HOST || 'rkb-redis'` and `port: Number($env.REDIS_PORT || 6379)`.
5. Preserve `"active": false` and `20` nodes.

- [ ] **Step 4: Transition to REFACTOR and run full verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-24 --phase REFACTOR --json
mise run test:contracts
mise run lint:workflows
mise run validate:workflows:deep
```
Expected: All `delivery.test.ts` and existing contract tests PASS; `n8n-lint` and `n8n-workflow-validator` report 0 errors.

- [ ] **Step 5: Commit Task 5**

```bash
git add workflows/wf05-delivery.json workflows/tests/delivery.test.ts
git commit -m "feat(workflows): parameterize wf05 multi-channel delivery via env expressions (RKB-24)"
```

---

### Task 6 (`RKB-25`): WF-06 Expiry Rollback Pre-Production Parameterization and Sheets Wiring

**Files:**
- Modify: `workflows/wf06-expiry-rollback.json`
- Modify: `workflows/tests/expiry.test.ts`

**Interfaces:**
- Consumes: `wf06-schedule-trigger` (`<= 60 s`) / `wf06-exec-trigger`; `$env.PESANAN_B2B_DOC_ID`, `$env.TELEGRAM_API_BASE`, `$env.TELEGRAM_BOT_TOKEN`, `$env.REDIS_HOST`, `$env.REDIS_PORT`.
- Produces: `20`-node `workflows/wf06-expiry-rollback.json` (`active: false`) bound to `credentials.googleApi` (`id: "rkb-google-sheets-sa"`, `name: "RKB Google Sheets SA"`).

- [ ] **Step 1: Enter RED phase and add failing pre-prod parameterization tests in `workflows/tests/expiry.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-25 --phase RED --json
```

Append a `describe("WF-06 pre-prod parameterization & Sheets wiring", ...)` block to `workflows/tests/expiry.test.ts` asserting:
1. `wf06-expiry-rollback.json` has `active === false` and `nodes.length === 20` (`<= 25`).
2. `wf06-scan-zset` and `wf06-atomic-rollback` use `$env.REDIS_HOST || 'rkb-redis'` and `Number($env.REDIS_PORT || 6379)` (no bare `'rkb-redis'` without `$env.REDIS_HOST`).
3. `wf06-update-sheets` uses `documentId: "={{ $env.PESANAN_B2B_DOC_ID }}"` and `credentials.googleApi = { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }`.
4. `wf06-answer-cb` and `wf06-send-tg` URLs use `={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/...' }}` (no literal `botRKB_TELEGRAM_BOT_TOKEN`).
5. On `wf06-update-sheets` `main[1]` (`503` error), execution routes to `wf06-sheets-error` -> `wf06-valid-chat-id` without re-entering `wf06-atomic-rollback`.

- [ ] **Step 2: Run contract test to verify RED**

Run: `(cd workflows && bun test tests/expiry.test.ts)`
Expected: FAIL on the new `$env.*` and `credentials.googleApi` assertions while existing expiry tests pass.

- [ ] **Step 3: Transition to GREEN and parameterize `workflows/wf06-expiry-rollback.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-25 --phase GREEN --json
```

Update `workflows/wf06-expiry-rollback.json`:
1. In `wf06-scan-zset` and `wf06-atomic-rollback`, replace `host: 'rkb-redis'` and `port: 6379` with `host: $env.REDIS_HOST || 'rkb-redis'` and `port: Number($env.REDIS_PORT || 6379)`.
2. In `wf06-update-sheets`, set `parameters.documentId` to `"={{ $env.PESANAN_B2B_DOC_ID }}"` and add `"credentials": { "googleApi": { "id": "rkb-google-sheets-sa", "name": "RKB Google Sheets SA" } }`.
3. In `wf06-answer-cb` and `wf06-send-tg`, parameterize `url` with `"={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/answerCallbackQuery' }}"` and `'/sendMessage'`.
4. Preserve `"active": false`, `20` nodes, `1800 s` TTL Lua CAS, and `wf06-sheets-error` -> `wf06-valid-chat-id` error path.

- [ ] **Step 4: Transition to REFACTOR and run full verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-25 --phase REFACTOR --json
mise run test:contracts
mise run lint:workflows
mise run validate:workflows:deep
```
Expected: All `expiry.test.ts` and existing contract tests PASS; `n8n-lint` and `n8n-workflow-validator` report 0 errors.

- [ ] **Step 5: Commit Task 6**

```bash
git add workflows/wf06-expiry-rollback.json workflows/tests/expiry.test.ts
git commit -m "feat(workflows): parameterize wf06 expiry rollback and bind googleApi SA (RKB-25)"
```
