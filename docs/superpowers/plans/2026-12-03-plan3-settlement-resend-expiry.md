# Plan 3: Settlement Matching, Mandatory Resend Delivery, and Expiry Rollback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align `Pesanan_B2B` dual status columns (`status` and `status_pesanan`) across `WF-04` and `WF-06`, and enforce mandatory Resend email delivery (`SMTP_FROM` + `PREPROD_FALLBACK_EMAIL`) alongside Telegram `sendDocument` PDF A4 in `WF-05`.

**Architecture:** `WF-04` (`wf04-settlement.json`) writes `"PAID"` to both `status` and `status_pesanan` in `Update Pesanan_B2B PAID` before invoking `WF-05` via `$env.WF05_DELIVERY_WORKFLOW_ID`. `WF-05` (`wf05-delivery.json`) resolves `validEmail` from `customer_email` or `$env.PREPROD_FALLBACK_EMAIL` (when `customer_email` is absent) and sends the A4 PDF via both Telegram `sendDocument` and Resend using `$env.SMTP_FROM || 'onboarding@resend.dev'`. `WF-06` (`wf06-expiry-rollback.json`) writes `={{ $json.target_status }}` (`EXPIRED` | `CANCELLED`) to both `status` and `status_pesanan` in `Update Pesanan_B2B` after `rollback_order.lua` commits.

**Tech Stack:** n8n workflow JSON (`workflows/wf04-settlement.json`, `workflows/wf05-delivery.json`, `workflows/wf06-expiry-rollback.json`), Bun test (`workflows/tests/`), Redis 7.2 Lua CAS, Google Sheets API v4, Telegram Bot API (`sendDocument`), Resend HTTP API (`/emails`).

**Spec:**
- `.scratch/settlement-matching/dossiers/TECH-017-pesanan-b2b-schema-settlement-handoff.md` (`RKB-207`)
- `.scratch/multi-channel-delivery/dossiers/TECH-018-wf05-mandatory-resend-delivery.md` (`RKB-208`)
- `.scratch/expiry-rollback/dossiers/TECH-019-wf06-expiry-column-alignment.md` (`RKB-209`)

## Global Constraints

- Every workflow JSON in `workflows/` MUST remain `active: false` in git and `<= 25` nodes (`WF-04`: 14, `WF-05`: 20, `WF-06`: 20).
- Do NOT drop `status` or `status_pesanan` from `Pesanan_B2B`; write both columns consistently.
- Do NOT modify `WF-04` Settlement Lua CAS or `WF-06` `rollback_order.lua` / 60s cron cadence.
- Never hardcode secrets (`SETTLEMENT_SECRET`, `SMTP_API_KEY`, `INVOICE_API_SECRET`) or log them in audit records.
- Preserve non-blocking `onError: continueErrorOutput` on `Update Pesanan_B2B PAID` (`WF-04`), `Send Email via Resend` (`WF-05`), and `Update Pesanan_B2B` (`WF-06`).
- Respect ticket `scope_paths`: `RKB-207` (`workflows/wf04-settlement.json`), `RKB-208` (`workflows/wf05-delivery.json`, `.env.preprod.example`), `RKB-209` (`workflows/wf06-expiry-rollback.json`), plus corresponding `workflows/tests/*.test.ts`.

## Review Focus

1. **Malformed non-empty `customer_email` when `PREPROD_FALLBACK_EMAIL` is set:** `WF-05` must NOT fall back to `PREPROD_FALLBACK_EMAIL` when `customer_email` is non-empty and malformed (e.g. `"not-an-email"`); it must reject the malformed address and emit `emailStatus: "skipped_no_email"` (Task 2).
2. **Empty or malformed `PREPROD_FALLBACK_EMAIL`:** When both `customer_email` and `PREPROD_FALLBACK_EMAIL` are empty or invalid, `WF-05` must set `validEmail = null` and emit `emailStatus: "skipped_no_email"` without calling Resend or throwing (Task 2).
3. **`WF-04` Sheets API transient error:** When `Update Pesanan_B2B PAID` fails, `onError: continueErrorOutput` must route through `Record Sheets Sync Error` to `Execute WF-05 Delivery` so `PAID` invoice delivery still executes (Task 1).
4. **`WF-06` `CANCELLED` vs `EXPIRED` target status:** `Update Pesanan_B2B` must map `={{ $json.target_status }}` to both `status` and `status_pesanan` for both `EXPIRED` cron reaping and `CANCELLED` manual cancellation (Task 3).
5. **`WF-05` Resend `4xx`/`5xx` failure:** `Handle SMTP Failure & Audit` must release `idemp:fulfill:smtp:{orderId}` and emit `emailStatus: "failed"` while preserving Telegram `sendDocument` delivery (Task 2).

---

### Task 1 (`RKB-207`): Align `WF-04` `Pesanan_B2B` Dual Status Columns (`status` and `status_pesanan`)

**Files:**
- Modify: `workflows/wf04-settlement.json` (`Update Pesanan_B2B PAID`, id `wf04-update-sheets`)
- Test: `workflows/tests/settlement.test.ts`

**Interfaces:**
- Consumes: `Execute Settlement Lua CAS` output (`order_id`, `settlement_ref_id`, `amount_paid`)
- Produces: `PesananB2BPaidUpdate` (`{ order_id, status: "PAID", status_pesanan: "PAID", settlement_ref_id, amount_paid }`) and `Execute WF-05 Delivery` trigger

- [ ] **Step 1: Write the failing test (`RED`)**

Add a test in `workflows/tests/settlement.test.ts` verifying `Update Pesanan_B2B PAID` (`wf04-update-sheets`) maps both `status` and `status_pesanan` to `"PAID"` and preserves `Record Sheets Sync Error` -> `wf04-dispatch-wf05` fallback wiring:

```ts
  test("Update Pesanan_B2B PAID writes both status and status_pesanan as PAID and preserves Sheets-error -> WF-05 wiring", () => {
    const wf = loadWf04();
    const sheetsNode = wf.nodes.find((n) => n.id === "wf04-update-sheets");
    expect(sheetsNode).toBeDefined();

    const columns = sheetsNode!.parameters.columns as {
      mappingMode?: string;
      matchingColumns?: string[];
      value?: Record<string, unknown>;
    };
    expect(columns.mappingMode).toBe("defineBelow");
    expect(columns.matchingColumns).toEqual(["order_id"]);
    expect(columns.value).toEqual({
      order_id: "={{ $json.order_id }}",
      status: "PAID",
      status_pesanan: "PAID",
      settlement_ref_id: "={{ $json.settlement_ref_id }}",
      amount_paid: "={{ $json.amount_paid }}",
    });

    const sheetsErrTargets = wf.connections["Update Pesanan_B2B PAID"]?.main?.[1] ?? [];
    expect(sheetsErrTargets.some((t) => t.node === "Record Sheets Sync Error")).toBe(true);
    const errToWf05 = wf.connections["Record Sheets Sync Error"]?.main?.[0] ?? [];
    expect(errToWf05.some((t) => t.node === "Execute WF-05 Delivery")).toBe(true);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/settlement.test.ts)`
Expected: FAIL — `columns.value` is missing `status_pesanan: "PAID"`.

- [ ] **Step 3: Update `Update Pesanan_B2B PAID` in `workflows/wf04-settlement.json` (`GREEN`)**

In `workflows/wf04-settlement.json` (`id: "wf04-update-sheets"`), add `"status_pesanan": "PAID"` to `parameters.columns.value`:

```json
          "value": {
            "order_id": "={{ $json.order_id }}",
            "status": "PAID",
            "status_pesanan": "PAID",
            "settlement_ref_id": "={{ $json.settlement_ref_id }}",
            "amount_paid": "={{ $json.amount_paid }}"
          },
```

- [ ] **Step 4: Run tests and workflow validators to verify pass**

Run: `(cd workflows && bun test tests/settlement.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS (all tests in `settlement.test.ts` pass; `WF-04` node count `14 <= 25`, `active: false`).

- [ ] **Step 5: Commit**

```bash
git add workflows/wf04-settlement.json workflows/tests/settlement.test.ts
git commit -m "fix(wf04): align Pesanan_B2B dual status and status_pesanan columns (RKB-207)"
```

---

### Task 2 (`RKB-208`): Enforce Mandatory Resend Email (`SMTP_FROM` + `PREPROD_FALLBACK_EMAIL`) and PDF `sendDocument` in `WF-05`

**Files:**
- Modify: `workflows/wf05-delivery.json` (`Init Context & Claim TG Lock`, `Emit Redis Init Audit Error`, `Record TG & Claim SMTP`)
- Modify: `.env.preprod.example`
- Test: `workflows/tests/delivery.test.ts`

**Interfaces:**
- Consumes: `WF-04` handoff payload (`order_id`, `invoice_number`, `chat_id`, `customer_name`, `customer_email`, `items`, `subtotal_idr`, `unique_code`, `grand_total_idr`, `trace_id`, `order_status`) and env vars (`SMTP_FROM`, `PREPROD_FALLBACK_EMAIL`, `SMTP_API_KEY`, `SMTP_API_URL`)
- Produces: Telegram `sendDocument` PDF A4 + `ResendEmailPayload` (`{ from, to: [validEmail], subject, html, attachments: [{ filename, content }] }`) + `INVOICE_DELIVERED` event

- [ ] **Step 1: Write the failing tests (`RED`)**

Add tests in `workflows/tests/delivery.test.ts` asserting:
1. `workflows/wf05-delivery.json` does not hardcode `'invoice@rkb.local'` and references `$env.SMTP_FROM` and `$env.PREPROD_FALLBACK_EMAIL`.
2. `.env.preprod.example` defines `SMTP_FROM=` and `PREPROD_FALLBACK_EMAIL=`.
3. When `customer_email` is empty (`""` or `null`) and `$env.PREPROD_FALLBACK_EMAIL` is `"preprod@example.com"` and `$env.SMTP_FROM` is `"noreply@example.com"`, `WF-05` sends both Telegram `sendDocument` (PDF A4) and Resend `POST /emails` with `from: "noreply@example.com"` and `to: ["preprod@example.com"]`, emitting `emailStatus: "sent"`.
4. When `customer_email` is empty and `$env.SMTP_FROM` is unset, `emailPayload.from` defaults to `"onboarding@resend.dev"`.
5. When `customer_email` is malformed (`"not-an-email"`) even with `$env.PREPROD_FALLBACK_EMAIL` set, `WF-05` does NOT fall back and emits `emailStatus: "skipped_no_email"`.
6. When both `customer_email` and `$env.PREPROD_FALLBACK_EMAIL` are empty/malformed, `WF-05` emits `emailStatus: "skipped_no_email"` without calling Resend.
7. When Resend returns `422`/`500`, `Handle SMTP Failure & Audit` releases `idemp:fulfill:smtp:{orderId}` and emits `emailStatus: "failed"` while Telegram `sendDocument` remains delivered.

- [ ] **Step 2: Run tests to verify they fail**

Run: `(cd workflows && bun test tests/delivery.test.ts)`
Expected: FAIL — `invoice@rkb.local` is hardcoded and `PREPROD_FALLBACK_EMAIL` is not resolved.

- [ ] **Step 3: Update `workflows/wf05-delivery.json` and `.env.preprod.example` (`GREEN`)**

1. In `workflows/wf05-delivery.json` node `wf05-init-claim-tg` (`Init Context & Claim TG Lock`), replace the `validEmail` resolution with:
   ```js
   const rawCustomerEmail = typeof input.customer_email === 'string' ? input.customer_email.trim() : '';
   const rawFallbackEmail = typeof $env.PREPROD_FALLBACK_EMAIL === 'string' ? $env.PREPROD_FALLBACK_EMAIL.trim() : '';
   const validEmail = isValidEmail(rawCustomerEmail)
     ? rawCustomerEmail
     : (rawCustomerEmail === '' && isValidEmail(rawFallbackEmail) ? rawFallbackEmail : null);
   ```
2. In `workflows/wf05-delivery.json` node `wf05-redis-init-err` (`Emit Redis Init Audit Error`), apply the same fallback check for `hasEmail`:
   ```js
   const rawTriggerEmail = typeof trigger.customer_email === 'string' ? trigger.customer_email.trim() : '';
   const rawFallbackEmail = typeof $env.PREPROD_FALLBACK_EMAIL === 'string' ? $env.PREPROD_FALLBACK_EMAIL.trim() : '';
   const hasEmail = isValidEmail(rawTriggerEmail) || (rawTriggerEmail === '' && isValidEmail(rawFallbackEmail));
   ```
3. In `workflows/wf05-delivery.json` node `wf05-record-tg-claim-smtp` (`Record TG & Claim SMTP`), replace `from: 'invoice@rkb.local'` with:
   ```js
   const smtpFrom = (typeof $env.SMTP_FROM === 'string' && $env.SMTP_FROM.trim())
     ? $env.SMTP_FROM.trim()
     : 'onboarding@resend.dev';
   ```
   and set `from: smtpFrom` in `emailPayload`.
4. In `.env.preprod.example` under `# Transactional SMTP (Staging / Sandbox)`, add:
   ```dotenv
   SMTP_FROM=onboarding@resend.dev
   PREPROD_FALLBACK_EMAIL=
   ```

- [ ] **Step 4: Run tests and workflow validators to verify pass**

Run: `(cd workflows && bun test tests/delivery.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS (all existing and new `delivery.test.ts` cases pass; `WF-05` node count `20 <= 25`, `active: false`).

- [ ] **Step 5: Commit**

```bash
git add workflows/wf05-delivery.json .env.preprod.example workflows/tests/delivery.test.ts
git commit -m "fix(wf05): enforce mandatory Resend SMTP_FROM and PREPROD_FALLBACK_EMAIL delivery (RKB-208)"
```

---

### Task 3 (`RKB-209`): Align `WF-06` `Pesanan_B2B` Dual Status Columns and Verify Expiry Rollback

**Files:**
- Modify: `workflows/wf06-expiry-rollback.json` (`Update Pesanan_B2B`, id `wf06-update-sheets`)
- Test: `workflows/tests/expiry.test.ts`

**Interfaces:**
- Consumes: `Execute Atomic Rollback` output (`order_id`, `target_status`: `"EXPIRED"` | `"CANCELLED"`, `committed: true`)
- Produces: `PesananB2BExpiryUpdate` (`{ order_id, status: target_status, status_pesanan: target_status }`)

- [ ] **Step 1: Write the failing test (`RED`)**

In `workflows/tests/expiry.test.ts`:
1. In the `6. Real WF-06 60s cron happy path` `onSheetsUpdate` callback, record `status: cols.status` alongside `status_pesanan: cols.status_pesanan` and assert `sheetUpdates` equals:
   ```ts
   expect(sheetUpdates).toEqual([
     {
       documentId: "={{ $env.PESANAN_B2B_DOC_ID }}",
       sheetName: "Pesanan_B2B",
       order_id: "ORD-CRON-1",
       status: "EXPIRED",
       status_pesanan: "EXPIRED",
     },
   ]);
   ```
2. In the structural test (or a dedicated test for `Update Pesanan_B2B`), assert `sheetsNode!.parameters.columns` maps both `status` and `status_pesanan` to `"={{ $json.target_status }}"` so both `EXPIRED` and `CANCELLED` transitions stay aligned.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/expiry.test.ts)`
Expected: FAIL — `status` in `sheetUpdates[0]` is `undefined` instead of `"EXPIRED"`.

- [ ] **Step 3: Update `Update Pesanan_B2B` in `workflows/wf06-expiry-rollback.json` (`GREEN`)**

In `workflows/wf06-expiry-rollback.json` (`id: "wf06-update-sheets"`), add `"status": "={{ $json.target_status }}"` to `parameters.columns.value`:

```json
          "value": {
            "order_id": "={{ $json.order_id }}",
            "status": "={{ $json.target_status }}",
            "status_pesanan": "={{ $json.target_status }}"
          },
```

- [ ] **Step 4: Run tests, Redis Lua L3 suite, and workflow validators to verify pass**

Run: `(cd workflows && bun test tests/expiry.test.ts) && mise run test:redis:lua && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS (all `expiry.test.ts` tests pass, Redis Lua L3 tests pass, `WF-06` node count `20 <= 25`, `active: false`).

- [ ] **Step 5: Commit**

```bash
git add workflows/wf06-expiry-rollback.json workflows/tests/expiry.test.ts
git commit -m "fix(wf06): align Pesanan_B2B dual status and status_pesanan on expiry rollback (RKB-209)"
```

---

## Final Plan Verification Gate

After all three tasks are implemented and committed, run the full workflow L0/L1/L3 verification suite:

```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0
(cd workflows && bun test tests/settlement.test.ts tests/delivery.test.ts tests/expiry.test.ts)
mise run test:redis:lua
```
