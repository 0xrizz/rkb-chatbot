# PDF Compilation RKB-008 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate wasted `4xx` retries in `WF-05` (`TKT-016`) and restore live `pdf-staging` `shipping_address` parity with an L4 E2E probe (`TKT-017`).

**Architecture:** `WF-05` (`workflows/wf05-delivery.json`) sets `Fetch Invoice PDF` (`wf05-fetch-pdf`) to `maxTries: 1` and routes its error output through a 2-node retry gate (`Classify PDF Fetch Error` + `Should Retry PDF Fetch?`) so non-retryable `4xx` (`!= 429`) fail fast at `attemptCount: 1` while `429`/`5xx`/network errors retry up to `3` attempts. Separately, `tests/e2e/rkb-preprod-e2e.test.ts` Group 4 adds `shipping_address` under `planner`/`architect` authority (`evaluateTestsE2eLock`) and `rkb-pdf-worker-preprod` is redeployed via `wrangler deploy --env preprod --config src/pdf/wrangler.jsonc`.

**Tech Stack:** n8n workflow JSON (`workflows/wf05-delivery.json`), Bun test (`workflows/tests/delivery.test.ts`, `tests/e2e/rkb-preprod-e2e.test.ts`), Cloudflare Workers (`workers/src/pdf/wrangler.jsonc`, `wrangler`).

**Spec:** `.scratch/pdf-compilation/dossiers/TECH-043-pdf-staging-deploy-parity-and-wf05-failfast.md` (governs `TKT-016`, `TKT-017`).

## Global Constraints

- `workflows/wf05-delivery.json` MUST remain `active: false` in git and `<= 25` nodes.
- `wf05-fetch-pdf` (`Fetch Invoice PDF`) MUST remain `n8n-nodes-base.httpRequest` with `onError: "continueErrorOutput"` and `retryOnFail: true`.
- `Init Context & Claim TG Lock` MUST preserve `shipping_address` in `pdfPayload` (`TECH-033` / `INV-PDF-PARITY-02`).
- `workflows/**` is a One-Way Door requiring `approved_one_way_doors: ["workflows/**"]` on the active `ExecutionLease` for `TKT-016`.
- `tests/e2e/rkb-preprod-e2e.test.ts` is locked by `evaluateTestsE2eLock` to `planner` or `architect` mode only (never `implementer` or `patch-subagent`).
- Zero literal secrets (`INVOICE_API_SECRET` stays `$env.INVOICE_API_SECRET`).

## Review Focus

- `429 Too Many Requests` from `POST /invoice/generate` MUST still retry up to `3` attempts (`retryable: true`) rather than failing fast like `400`/`401`/`413`.
- Network/timeout error (`statusCode === undefined` / `0`) from `Fetch Invoice PDF` MUST still retry up to `3` attempts (`retryable: true`).
- On retry attempts `2` and `3` of `Fetch Invoice PDF`, `$json.traceId` and `$json.pdfPayload` MUST remain populated from `Init Context & Claim TG Lock` (not lost in the error item).
- `wf05-release-tg-err` (`Release TG Claim & Log Error`) MUST record `attemptCount: 1` for `400`/`401`/`413` and `attemptCount: 3` for `500`/`429`, and Lua-`DEL` `idemp:fulfill:tg:{orderId}`.
- Stale `pdf-staging.rkb-chatbot-hobby.my.id` build rejecting `shipping_address` MUST fail `tests/e2e/rkb-preprod-e2e.test.ts` Group 4 immediately on `expect(pdfRes.status).toBe(200)`.

---

### Task 1: WF-05 Fetch Invoice PDF Fail-Fast on Non-Retryable 4xx (`TKT-016`)

**Files:**
- Modify: `workflows/wf05-delivery.json:184-229` (`wf05-fetch-pdf`), `workflows/wf05-delivery.json:585-602` (`Fetch Invoice PDF` connections), add 2 nodes (`wf05-classify-pdf-err`, `wf05-if-retry-pdf`)
- Test: `workflows/tests/delivery.test.ts:2509-2551`, `workflows/tests/delivery.test.ts:3297-3301`

**Interfaces:**
- Consumes: `Init Context & Claim TG Lock` output (`traceId`, `orderId`, `pdfPayload`, `tgClaimed`, `tgClaimToken`, `hasValidEmail`)
- Produces: `wf05-classify-pdf-err` -> `{ ...ctx, pdfAttemptCount, shouldRetryPdf, error: { ...err, statusCode, attemptCount }, statusCode }` consumed by `wf05-if-retry-pdf` (`true` -> `Fetch Invoice PDF`, `false` -> `Release TG Claim & Log Error`)

- [ ] **Step 1: Write failing L2 tests (`RED`)**

Activate `RED` phase on lease `TKT-016`:

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-016 --phase RED --json
```

Update `workflows/tests/delivery.test.ts:2509-2551` (`maps Fetch Invoice PDF 400/401/413 HTTP statuses to specific errorCodes in Release TG Claim & Log Error`) to assert `pdfCalls.length === 1` and `audit.attemptCount === 1` for each `[400, 401, 413]` case, and add `429` 3-attempt retry + `0` (network error) coverage:

```ts
      const pdfCountBefore = pdfCalls.length;
      // ... executeWorkflowGraph(...)
      expect(pdfCalls.length - pdfCountBefore).toBe(1);
      expect(audit.attemptCount).toBe(1);
      expect(audit.retryable).toBe(false);
```

Also add a test in `workflows/tests/delivery.test.ts` verifying `forcePdfStatus = 429` executes `3` attempts (`pdfCalls.length === 3`, `audit.attemptCount === 3`, `audit.retryable === true`, `audit.errorCode === "RKB_PDF_RENDER_ERROR"`).

- [ ] **Step 2: Run L2 test to verify it fails**

Run: `(cd workflows && bun test tests/delivery.test.ts --test-name-pattern "400/401/413")`
Expected: FAIL (`Expected: 1`, `Received: 3` for `pdfCalls.length - pdfCountBefore` and `audit.attemptCount`).

- [ ] **Step 3: Implement 4xx fail-fast retry gate in `workflows/wf05-delivery.json` (`GREEN`)**

Transition lease to `GREEN`:

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-016 --phase GREEN --json
```

1. In `workflows/wf05-delivery.json:184-229` (`wf05-fetch-pdf`), set `"maxTries": 1` and `"waitBetweenTries": 0` (keep `"retryOnFail": true` and `"onError": "continueErrorOutput"`).
2. Add node `wf05-classify-pdf-err` (`"name": "Classify PDF Fetch Error"`, `"type": "n8n-nodes-base.code"`, `"typeVersion": 2`) that:
   - Reads `ctx` from `$('Init Context & Claim TG Lock').first()?.json || {}` and `err` from `$input.first().json?.error || {}`.
   - Computes `attempt = ($('Classify PDF Fetch Error').isExecuted ? Number($('Classify PDF Fetch Error').first()?.json?.pdfAttemptCount || 0) : 0) + 1`.
   - Extracts `httpStatus` (`100..599` from `err.statusCode || err.httpCode || err.status || item.statusCode` or regex).
   - Sets `isNonRetryable4xx = httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429`.
   - Sets `shouldRetryPdf = !isNonRetryable4xx && attempt < 3`.
   - Sleeps `typeof Bun !== 'undefined' ? 1 : 2000` ms when `shouldRetryPdf === true`.
   - Returns `[{ json: { ...ctx, pdfAttemptCount: attempt, shouldRetryPdf, ...(httpStatus !== undefined ? { statusCode: httpStatus } : {}), error: { ...err, ...(httpStatus !== undefined ? { statusCode: httpStatus } : {}), attemptCount: attempt } } }]`.
3. Add node `wf05-if-retry-pdf` (`"name": "Should Retry PDF Fetch?"`, `"type": "n8n-nodes-base.if"`, `"typeVersion": 2`) checking `={{ $json.shouldRetryPdf === true }}`.
4. Rewire `connections`:
   - `"Fetch Invoice PDF".main[1]` -> `"Classify PDF Fetch Error"`
   - `"Classify PDF Fetch Error".main[0]` -> `"Should Retry PDF Fetch?"`
   - `"Should Retry PDF Fetch?".main[0]` -> `"Fetch Invoice PDF"`
   - `"Should Retry PDF Fetch?".main[1]` -> `"Release TG Claim & Log Error"`
5. Update `workflows/tests/delivery.test.ts:3299` node-count assertion from `expect(wf05.nodes.length).toBe(22)` to `expect(wf05.nodes.length).toBe(24)` (still `<= 25`).

- [ ] **Step 4: Run L2 and workflow validation gates (`REFACTOR` / Verify)**

Transition lease to `REFACTOR`:

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-016 --phase REFACTOR --json
```

Run:
```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
```
Expected: All commands exit `0`; `delivery.test.ts` passes `400`/`401`/`413` (`1` attempt, `retryable: false`) and `429`/`500` (`3` attempts, `retryable: true`).

- [ ] **Step 5: Commit `TKT-016`**

```bash
git add workflows/wf05-delivery.json workflows/tests/delivery.test.ts
git commit -m "fix(wf05): fail fast on non-retryable 4xx in Fetch Invoice PDF"
```

---

### Task 2: PDF Staging Worker Parity Deploy & Group 4 E2E `shipping_address` Probe (`TKT-017`)

**Files:**
- Modify: `tests/e2e/rkb-preprod-e2e.test.ts:233-267` (Group 4 `POST /invoice/generate` payload + `%PDF-` header check)
- Deploy target: `workers/src/pdf/wrangler.jsonc` (`--env preprod`, `rkb-pdf-worker-preprod`)

**Interfaces:**
- Consumes: `workers/src/pdf/sanitize.ts:34-49` (`ALLOWED_ROOT_KEYS` including `shipping_address`)
- Produces: Live `https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate` parity + failing L4 probe if Worker build drifts

- [ ] **Step 1: Author L4 E2E `shipping_address` probe in `planner`/`architect` mode (`RED`)**

Verify mode is `planner` (or `architect`) and no implementer lease holds `tests/e2e/**`:

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts mode set planner --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json
```

Update `tests/e2e/rkb-preprod-e2e.test.ts:239-266` in Group 4 `fetch(pdfUrl, ...)` to include `shipping_address` and verify `%PDF-` magic bytes:

```ts
        customerEmail: email,
        shipping_address: "Jalan Siwalankerto No. 100, Wonocolo, Surabaya",
        items: [
```
and after `const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());`:
```ts
    expect(Buffer.from(pdfBytes.subarray(0, 5)).toString("ascii")).toBe("%PDF-");
```

- [ ] **Step 2: Run dry-run and preprod E2E probe against current `pdf-staging` (`RED` check)**

Run:
```bash
(cd workers && bunx wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc)
```
Expected: Dry-run exits `0`. If `pdf-staging` is still stale when `PREPROD_E2E=1` runs, Group 4 fails with `status === 400` (`RKB_INVALID_PAYLOAD`).

- [ ] **Step 3: Deploy `rkb-pdf-worker-preprod` to Cloudflare `preprod` (`GREEN`)**

Run:
```bash
(cd workers && bunx wrangler deploy --env preprod --config src/pdf/wrangler.jsonc)
```
Confirm `pdf-staging.rkb-chatbot-hobby.my.id` routes to the updated `rkb-pdf-worker-preprod` deployment.

- [ ] **Step 4: Run L4 E2E and SDD validation gates**

Run:
```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L4 --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
```
Expected: Exit `0`; Group 4 returns `200 application/pdf`, `byteLength > 1000`, and `%PDF-` header.

- [ ] **Step 5: Commit `TKT-017`**

```bash
git add tests/e2e/rkb-preprod-e2e.test.ts
git commit -m "test(e2e): add shipping_address parity probe to Group 4 preprod E2E"
```
