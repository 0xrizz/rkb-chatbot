# Pre-Production E2E Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore 100% end-to-end pre-production readiness across `WF-01`..`WF-08`, `rkb-n8n-preprod` SQLite/Redis state, and the 6-group `PREPROD_E2E=1` suite with a completed *Field Review E2E Live* QA report.

**Architecture:** Execute three sequential, scope-disjoint waves (`TKT-001` -> `TKT-002` -> `TKT-003`) governed by `TECH-001`. Wave 1 (`TKT-001`) adds declarative credential bindings (`rkb-refresh-auth`, `rkb-redis-preprod`) and `executionTimeout` to `WF-03` with `bun test` unit/contract coverage; Wave 2 (`TKT-002`) bounds `executionTimeout` across the remaining canonical workflows (`WF-01`, `WF-02`, `WF-04`..`WF-08`), caps `Append Pesanan_B2B` timeout/retries, and surfaces `failing_node` attribution on `WF-07` `422` rollbacks; Wave 3 (`TKT-003`) backs up and cleans pre-production n8n SQLite and Redis keyspace, syncs `WF-01`..`WF-08`, passes all 6 E2E groups (`PREPROD_E2E=1`), and writes `docs/qa/field-review-e2e-live.md`.

**Tech Stack:** n8n workflow JSON (`workflows/wf01-*.json`..`wf08-*.json`), Bun (`bun test`), TypeScript, Redis 7.2 (`rkb-redis-preprod`), SQLite (`/home/node/.n8n/database.sqlite`), `n8n-lint`, `n8n-workflow-validator`.

**Spec:** [.scratch/preprod-e2e-readiness/spec.draft.md](file:///home/rizz/dev/rkb-chatbot/.scratch/preprod-e2e-readiness/spec.draft.md) | **Dossier:** [.scratch/preprod-e2e-readiness/dossiers/TECH-001-preprod-e2e-readiness.md](file:///home/rizz/dev/rkb-chatbot/.scratch/preprod-e2e-readiness/dossiers/TECH-001-preprod-e2e-readiness.md)

## Global Constraints

- **[One-Way Door] Approval Notice:** Edits to `workflows/**` are a One-Way Door boundary in `rkb-chatbot`; explicit human approval was granted during `/grilling` Round 1 (`Q1`–`Q4`, `2026-12-04`) in `TECH-001`.
- Every workflow JSON in `workflows/` MUST keep `active: false` in git and `<= 25` nodes.
- Network isolation MUST remain on `rkb_internal` (`172.28.10.0/24`); Google Sheets `Katalog_Kopi` remains strictly read-only.
- Do NOT permanently enable `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all` in `docker-compose.preprod.yml`.
- Do NOT modify `hermes/**`, `workers/**`, or `scripts/lua/**` unless a new Group 4–6 failure surfaces.
- `tests/e2e/**` is protected by `evaluateTestsE2eLock`: `implementer` and `patch-subagent` MUST NOT modify `tests/e2e/rkb-preprod-e2e.test.ts` (escalate to `architect`/`planner` if E2E test edits are ever required).
- Never print raw secrets (`SETTLEMENT_SECRET`, `TELEGRAM_BOT_TOKEN`, Google SA JSON) into logs or `docs/qa/field-review-e2e-live.md`; compare SHA-256 prefixes only.
- Use granular verification commands (`bun test ...`, `mise run validate:workflows:deep`, `mise run lint:workflows`); aggregate `mise run lint` and `mise run test` are prohibited.

## Review Focus

- **WF-03 re-import drops auth or Redis credentials:** `wf03-webhook` (`httpHeaderAuth: rkb-refresh-auth`) and `wf03-set-cache` (`redis: rkb-redis-preprod`) MUST be asserted explicitly in `workflows/tests/catalog.test.ts` so exports never strip them.
- **WF-03 `executionTimeout` coverage without Wave collision:** `TKT-001` owns `workflows/wf03-refresh-catalog.json` while `TKT-002` owns the other 7 workflows; `TKT-001` sets `settings.executionTimeout` on `WF-03` (`30`) so `WF-01`..`WF-08` all satisfy `REQ-002` with zero `scope_paths` overlap.
- **WF-07 `422` response omits `status: "ERROR"` or `failing_node`:** `wf07-prepare-webhook-ack` (`workflows/wf07-checkout.json:470`) currently returns `{ ok: false, code, ... }` without `status: "ERROR"` or `failing_node`; `TKT-002` must extract `failing_node` in `wf07-compensate-rollback` and surface both fields in `wf07-prepare-webhook-ack`.
- **SQLite cleanup leaves orphaned `workflow_history` or `webhook_entity` bindings:** `TKT-003` must back up `/home/node/.n8n/database.sqlite` first, purge corrupted `9I1eKvZvnkEBfYna` (including `workflow_history` / `workflow_published_version` / `workflow_publication_outbox`) and all 7 duplicate `active=0` rows, and verify `JSON.parse(nodes)` + 1-to-1 `webhook_entity` mapping before E2E.
- **Unbounded Google Sheets hang on IPv6-unreachable container:** `wf07-append-sheets` (`Append Pesanan_B2B`) currently has `retryOnFail: true`, `maxTries: 2`, and no `options.timeout`; `TKT-002` must set `options.timeout: 10000`.

---

## Wave Execution Sequence

1. **Wave 1 (`TKT-001`, `L1`):** `workflows/wf03-refresh-catalog.json`, `workflows/tests/catalog.test.ts`
2. **Wave 2 (`TKT-002`, `L0`, `blocked_by: [TKT-001]`):** `workflows/wf01-ingress.json`, `workflows/wf02-intake.json`, `workflows/wf04-settlement.json`, `workflows/wf05-delivery.json`, `workflows/wf06-expiry-rollback.json`, `workflows/wf07-checkout.json`, `workflows/wf08-proactive-outreach.json`
3. **Wave 3 (`TKT-003`, `L4`, `blocked_by: [TKT-001, TKT-002]`):** Live `rkb-n8n-preprod` SQLite + `rkb-redis-preprod` recovery, `PREPROD_E2E=1` verification (`tests/e2e/rkb-preprod-e2e.test.ts` read/run only), and `docs/qa/field-review-e2e-live.md`

---

### Task 1 (`TKT-001`): WF-03 Declarative Credential Bindings, Timeout & Catalog Unit Tests

**Files:**
- Modify: `workflows/tests/catalog.test.ts:580-605`
- Modify: `workflows/wf03-refresh-catalog.json:4-6,26-40,233-250`
- Test: `workflows/tests/catalog.test.ts`

**Interfaces:**
- Consumes: `TECH-001` §3.1 (`rkb-refresh-auth`, `rkb-redis-preprod`, `executionTimeout: 30`), `workflows/wf03-refresh-catalog.json` (`wf03-webhook`, `wf03-set-cache`, `wf03-validate-rows`).
- Produces: Declarative `WF-03` workflow JSON (`active: false`, `23` nodes, `settings.executionTimeout: 30`, `credentials` on `wf03-webhook` and `wf03-set-cache`), verified by `bun test workflows/tests/catalog.test.ts`.

- [ ] **Step 1 (`RED`): Transition lease to `RED` and add failing assertions in `workflows/tests/catalog.test.ts`**

Run lease transition:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase RED --json
```

Add tests at the bottom of `workflows/tests/catalog.test.ts` asserting `WF-03` declarative credential bindings, `settings.executionTimeout`, and unknown SKU rejection:

```ts
  test("declares rkb-refresh-auth, rkb-redis-preprod credentials and executionTimeout (TKT-001)", () => {
    const wf = loadWf03() as N8nWorkflow & { settings?: { executionTimeout?: number } };
    expect(wf.settings?.executionTimeout).toBe(30);

    const webhookNode = getNodeById(wf, "wf03-webhook");
    expect(webhookNode.credentials?.httpHeaderAuth).toEqual({
      id: "rkb-refresh-auth",
      name: "RKB Refresh Header Auth",
    });

    const redisNode = getNodeById(wf, "wf03-set-cache");
    expect(redisNode.credentials?.redis).toEqual({
      id: "rkb-redis-preprod",
      name: "RKB Redis Preprod",
    });
  });
```

- [ ] **Step 2 (`RED`): Run `catalog.test.ts` to verify failure**

Run: `bun test workflows/tests/catalog.test.ts`
Expected: FAIL (`expected undefined to equal { id: "rkb-refresh-auth", name: "RKB Refresh Header Auth" }`).

- [ ] **Step 3 (`GREEN`): Transition lease to `GREEN` and update `workflows/wf03-refresh-catalog.json`**

Run lease transition:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase GREEN --json
```

In `workflows/wf03-refresh-catalog.json`:
1. Set `settings.executionTimeout: 30` (preserving `executionOrder: "v1"`).
2. Add `"credentials": { "httpHeaderAuth": { "id": "rkb-refresh-auth", "name": "RKB Refresh Header Auth" } }` to `wf03-webhook`.
3. Add `"credentials": { "redis": { "id": "rkb-redis-preprod", "name": "RKB Redis Preprod" } }` to `wf03-set-cache`.
4. Confirm `wf03-validate-rows` preserves `STAGING_TESTER_SKUS = new Set(['RKB-ARG-TESTER'])` and comma-decimal `parseDecimal` normalization, and confirm `active: false` and `23` nodes.

- [ ] **Step 4 (`GREEN` / `REFACTOR`): Transition lease to `REFACTOR` and run verification suite**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase REFACTOR --json
bun test workflows/tests/catalog.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-e2e-readiness --json
```
Expected: `catalog.test.ts` passes (`0` failures), `tdd/cli.ts audit` passes, `sdd/cli.ts validate` exits `0`.

- [ ] **Step 5: Commit Wave 1**

```bash
git add workflows/wf03-refresh-catalog.json workflows/tests/catalog.test.ts
git commit -m "fix(workflows): bind WF-03 credentials and executionTimeout (TKT-001)"
```

---

### Task 2 (`TKT-002`): Bounded `executionTimeout` (`WF-01`..`WF-08`), `Append Pesanan_B2B` Timeout & `WF-07` `422` Attribution

**Files:**
- Modify: `workflows/wf01-ingress.json:4-6`
- Modify: `workflows/wf02-intake.json:4-6`
- Modify: `workflows/wf04-settlement.json:4-6`
- Modify: `workflows/wf05-delivery.json:4-6`
- Modify: `workflows/wf06-expiry-rollback.json:4-6`
- Modify: `workflows/wf07-checkout.json:4-6,155-185,200-211,461-472`
- Modify: `workflows/wf08-proactive-outreach.json:4-6`
- Test: `mise run validate:workflows:deep` and `mise run lint:workflows`

**Interfaces:**
- Consumes: `TECH-001` §3.1 (`executionTimeout`, `Append Pesanan_B2B` timeout `<= 10000 ms`, `maxTries: 2`) and §3.4 (`Wf07CheckoutErrorResponse`).
- Produces: Bounded `settings.executionTimeout` (`30`–`60` s) across `WF-01`, `WF-02`, `WF-04`..`WF-08`, `Append Pesanan_B2B` `parameters.options.timeout = 10000`, and `Wf07CheckoutErrorResponse` (`ok: false`, `status: "ERROR"`, `order_id`, `failing_node`, `error`) in `WF-07`.

- [ ] **Step 1 (`RED`): Transition lease to `RED` and record baseline gaps**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase RED --json
rg -n '"executionTimeout"' workflows/wf*.json || true
```
Expected: `executionTimeout` absent on `wf01`, `wf02`, `wf04`..`wf08`; `wf07-append-sheets` lacks `options.timeout`; `wf07-prepare-webhook-ack` lacks `status: "ERROR"` and `failing_node`.

- [ ] **Step 2 (`GREEN`): Transition lease to `GREEN` and apply bounded timeouts + `WF-07` `422` attribution**

Run lease transition:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase GREEN --json
```

Apply minimal edits:
1. Add `"executionTimeout"` to `settings` (preserving `"executionOrder": "v1"` and `active: false`):
   - `workflows/wf01-ingress.json`: `30`
   - `workflows/wf02-intake.json`: `60`
   - `workflows/wf04-settlement.json`: `45`
   - `workflows/wf05-delivery.json`: `45`
   - `workflows/wf06-expiry-rollback.json`: `60`
   - `workflows/wf07-checkout.json`: `45`
   - `workflows/wf08-proactive-outreach.json`: `60`
2. In `workflows/wf07-checkout.json` node `wf07-append-sheets` (`Append Pesanan_B2B`):
   - Keep `retryOnFail: true`, `maxTries: 2`, `waitBetweenTries: 5000`.
   - Set `"options": { "timeout": 10000 }` inside `parameters`.
3. In `workflows/wf07-checkout.json` node `wf07-compensate-rollback` (`Compensate Rollback Order`):
   - Extract `failingNode = (raw.error && raw.error.node && raw.error.node.name) || raw.failing_node || (raw.error && raw.error.context && raw.error.context.nodeName) || 'unknown'` and include `failing_node: failingNode` in its output JSON when `sanitizedError` is present (or on error input).
4. In `workflows/wf07-checkout.json` node `wf07-prepare-webhook-ack` (`Prepare Webhook Ack`):
   - Update the `hasRollback` branch body to match `Wf07CheckoutErrorResponse`:
     - `ok: false`
     - `status: 'ERROR'`
     - `code: rbCtx.abortedAlreadyPaid ? 'ABORTED_ALREADY_PAID' : 'CHECKOUT_ROLLBACK'`
     - `order_id: rbCtx.order_id || resCtx.order_id || ''`
     - `chat_id: resCtx.chat_id ?? 0`
     - `rolled_back: rbCtx.rolledBack === true`
     - `failing_node: rbCtx.failing_node || 'unknown'`
     - `error: `[${rbCtx.failing_node || 'unknown'}] ${rbCtx.error_summary || (raw.error && raw.error.message) || 'Checkout failed'}``

- [ ] **Step 3 (`REFACTOR`): Transition lease to `REFACTOR` and run workflow validation**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase REFACTOR --json
mise run validate:workflows:deep
mise run lint:workflows
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-e2e-readiness --json
```
Expected: All 8 `workflows/wf*.json` pass `validate:workflows:deep` and `lint:workflows`; `tdd/cli.ts audit` and `sdd/cli.ts validate` exit `0`.

- [ ] **Step 4: Commit Wave 2**

```bash
git add workflows/wf01-ingress.json workflows/wf02-intake.json workflows/wf04-settlement.json workflows/wf05-delivery.json workflows/wf06-expiry-rollback.json workflows/wf07-checkout.json workflows/wf08-proactive-outreach.json
git commit -m "fix(workflows): bound executionTimeout and WF-07 422 attribution (TKT-002)"
```

---

### Task 3 (`TKT-003`): Pre-Prod SQLite/Redis Recovery, `WF-01`..`WF-08` Sync, Full 6-Group E2E & Field Review Report

**Files:**
- Read/Run Only: `tests/e2e/rkb-preprod-e2e.test.ts` (protected by `evaluateTestsE2eLock` — do NOT modify)
- Create: `docs/qa/field-review-e2e-live.md`

**Interfaces:**
- Consumes: Clean `workflows/wf01-*.json`..`wf08-*.json` from `TKT-001` and `TKT-002`, live `rkb-n8n-preprod`, `rkb-redis-preprod`, `rkb-hermes-preprod`.
- Produces: Backed-up and reconciled `rkb-n8n-preprod` SQLite (8 active canonical workflows, 0 duplicates, 0 corrupted rows), clean `rkb-redis-preprod` (`EXISTS stock:RKB-ARG-TESTER == 0`, `cache:katalog_kopi` populated with 8 SKUs), 100% passing `PREPROD_E2E=1` run, and `docs/qa/field-review-e2e-live.md`.

- [ ] **Step 1 (`RED`): Transition lease to `RED` and record pre-recovery SQLite/Redis baseline**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase RED --json
docker exec rkb-redis-preprod redis-cli EXISTS cache:katalog_kopi
docker exec rkb-redis-preprod redis-cli EXISTS stock:RKB-ARG-TESTER
```
Expected: Baseline records corrupted `9I1eKvZvnkEBfYna`, duplicate `active=0` rows, `cache:katalog_kopi` missing (`0`), or `stock:RKB-ARG-TESTER` present (`1`).

- [ ] **Step 2 (`GREEN`): Transition lease to `GREEN`, back up & clean SQLite/Redis, sync `WF-01`..`WF-08`**

Run lease transition:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase GREEN --json
```

Execute recovery sequence on live pre-prod runtime:
1. Back up `/home/node/.n8n/database.sqlite` inside `rkb-n8n-preprod` (e.g., `/home/node/.n8n/database.sqlite.bak-20261204`) before any SQLite mutation.
2. Delete corrupted `9I1eKvZvnkEBfYna` (from `workflow_publication_outbox`, `workflow_published_version`, `workflow_history`, `webhook_entity`, `workflow_entity`) and the 7 duplicate `active=0` rows (`xOMOFm2WhOnjBG3J`, `WpZxOP7apgio0vwY`, `detgzC2MVom4rGg4`, `wH59Kc7Icm2AghmZ`, `o8MggOGKrQlqlxJT`, `qBRDfM0dwLZGx8QN`, `iEcgwXOSO0JQpi2X`, `rkbPreprodWf07Ch`).
3. Re-import/upsert `WF-01`..`WF-08` from `workflows/wf*.json` into `rkb-n8n-preprod` and activate all 8 canonical workflows; verify `JSON.parse(nodes)` succeeds for all 8 rows and `webhook_entity` maps 1-to-1 to the 8 `active=1` IDs.
4. Run `docker exec rkb-redis-preprod redis-cli DEL stock:RKB-ARG-TESTER` (and clean stale `errctx:exec:*` keys if present).
5. Trigger/verify `POST /webhook/refresh_catalog` with `X-Settlement-Secret` and confirm HTTP `200`, `EXISTS cache:katalog_kopi === "1"`, `TTL > 0`, 8 canonical SKUs.

- [ ] **Step 3 (`GREEN`): Execute full 6-group E2E suite and author `docs/qa/field-review-e2e-live.md`**

Run:
```bash
PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 60000
```
Expected: All 6 E2E groups pass (`100%` pass, `WF-07` `< 15 s`, `Group 4` `WF-04 -> WF-05 -> pdf-staging` passes). If any Group 4–6 failure requires editing `tests/e2e/rkb-preprod-e2e.test.ts`, STOP and escalate to `architect`/`planner` (do not bypass `evaluateTestsE2eLock`).

Author `docs/qa/field-review-e2e-live.md` with:
- Execution metadata (date, commit SHA, container/worker targets, zero raw secrets).
- Per-flow verification table covering `WF-01`..`WF-08`, `Hermes`, `Redis`, `qris-staging`, `pdf-staging`, `email-ingest`, and Groups 1–6 pass/latency results.
- Fillable live operator review columns (`Status`, `Operator Notes`, `Sign-Off`).

- [ ] **Step 4 (`REFACTOR`): Transition lease to `REFACTOR`, clean test artifacts, and validate**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase REFACTOR --json
docker exec rkb-redis-preprod redis-cli KEYS "stock:*"
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-e2e-readiness --json
```
Expected: Only the 8 canonical `stock:*` keys exist, `cache:katalog_kopi` has 8 SKUs (`TTL > 0`), and `sdd/cli.ts validate` exits `0`.

- [ ] **Step 5: Commit Wave 3**

```bash
git add docs/qa/field-review-e2e-live.md
git commit -m "docs(qa): record Field Review E2E Live report for preprod-e2e-readiness (TKT-003)"
```
