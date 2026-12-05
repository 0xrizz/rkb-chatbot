# Pre-Prod Live QA Round 3 Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate pre-prod live QA Round 2 findings across `WF-02` Task-Runner-safe HTTP transport (`RKB-LIVE-111`), mandatory pre-checkout 3-button confirmation screen for both new and returning users (`RKB-LIVE-112`), and Round 3 QA documentation rotation (`RKB-LIVE-113`).

**Architecture:** Replace all `fetch(...)` and `AbortSignal.timeout(...)` calls in `workflows/wf02-intake.json` (`wf02-route-deterministic` and `wf02-log-err`) with n8n's native `this.helpers.httpRequest(...)`, and harden `workflows/tests/intake.test.ts` by binding `this.helpers.httpRequest` and shadowing `fetch = undefined` and `AbortSignal = undefined` inside Code node execution. Next, enforce `checkout_step: 'awaiting_confirm'` across all checkout entry points (`order:<SKU>:<tier>`, `/order <SKU> <tier>`, and Hermes `order_draft` `confirmed: true`) for both new and returning users with a `cache:katalog_kopi` product/price summary and 3 inline buttons (`Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, `Batal`), while rotating Round 2 QA field review docs for Round 3.

**Tech Stack:** n8n workflow JSON (`workflows/wf02-intake.json`, `@n8n/task-runner` `node:vm`), Bun (`bun test`), Redis 7.2, Markdown QA playbooks/checklists.

**Spec:** [.scratch/preprod-live-qa-fixes/dossiers/TECH-029-live-qa-r3-checkout-cancel.md](file:///home/rizz/dev/rkb-chatbot/.scratch/preprod-live-qa-fixes/dossiers/TECH-029-live-qa-r3-checkout-cancel.md)

## Global Constraints

- `WF-02` (`workflows/wf02-intake.json`) MUST remain `active: false` in git and MUST NOT exceed `25` nodes (`25/25` current cap — zero new nodes may be added).
- Zero `fetch(` or `AbortSignal` references may remain in `WF-02` Code nodes (`wf02-route-deterministic`, `wf02-log-err`).
- All Telegram `inline_keyboard` `callback_data` values MUST stay `<= 64` bytes (`checkout:confirm` 16B, `checkout:edit` 13B, `checkout:cancel` 15B).
- `checkout:cancel` MUST preserve `customer_name`, `customer_email`, and `shipping_address` in `session:${chatId}` while clearing `pending_checkout_sku`, `pending_checkout_tier`, and `checkout_step`.
- Zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages may enter `rkb-chatbot`.
- `One-Way Door` glob `workflows/**` requires explicit `--one-way-door "workflows/**"` on Stage 4 `ExecutionLease` grants for `RKB-LIVE-111` and `RKB-LIVE-112`.
- Evaluator-only lock: `implementer` and `patch-subagent` MUST NOT modify `tests/e2e/**`.

## Review Focus

- **`checkout:confirm` recursion trap (`RKB-LIVE-112`):** Currently `wf02-route-deterministic` `checkout:confirm` and `awaiting_confirm` affirmative text (`ya|ok|oke|lanjut|konfirmasi|setuju`) call `evaluateCustomerGate(...)`. Once `evaluateCustomerGate` pauses returning users at `awaiting_confirm`, calling `evaluateCustomerGate` from `checkout:confirm` would loop back to `awaiting_confirm` forever; extract a shared `delegateCheckout(sku, tierInfo, orderSpec, cName, cEmail, cAddr)` helper and call it directly on `checkout:confirm` and affirmative text — pinned by Task 3 `checkout:confirm` and affirmative-text tests.
- **`this.helpers.httpRequest` response shape (`RKB-LIVE-111`):** With `returnFullResponse: true` and `ignoreHttpStatusErrors: true`, n8n returns `{ statusCode, headers, body }` (not `res.status` / `res.ok` / `res.json()`), and may return `status` in some mock contexts; read `Number(res?.statusCode ?? res?.status ?? 0)` and parse `res?.body ?? res?.data` defensively — pinned by Task 1 `cancel:` HTTP 200, HTTP 500, and `Log Delivery Error` `send_fallback` tests.
- **`AsyncFunction` shadowing of `fetch` / `AbortSignal` (`RKB-LIVE-111`):** In `workflows/tests/intake.test.ts`, `executeWorkflowGraph` and `runRouteDeterministicNode` execute Code nodes via `new AsyncFunction(...)`; shadowing `fetch` and `AbortSignal` as explicit `undefined` parameters ensures any accidental `fetch(...)` or `AbortSignal.timeout(...)` throws `TypeError`/`ReferenceError` locally just like `@n8n/task-runner` `node:vm` — pinned by Task 1.
- **`cache:katalog_kopi` missing or `harga_<tier>_idr === null` (`RKB-LIVE-112`):** If `cache:katalog_kopi` is absent in Redis or the selected tier price is `null`, `stepPrompt('awaiting_confirm', ...)` MUST NOT crash or display `Rp NaN` / `Rp undefined`; fall back to `sku` for product name and `-` (or omit price line) when price is null — pinned by Task 3.
- **Hermes `order_draft` `confirmed: true` bypass (`RKB-LIVE-112`):** `wf02-eval-hermes` (`Evaluate Hermes Response`, lines `174-198`) currently emits `deterministic_route: 'checkout_delegate'` directly when `nameOk && emailOk && addrOk`; it MUST instead persist `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step: 'awaiting_confirm'` and return `deterministic_route: 'customer_form'`, `checkout_step: 'awaiting_confirm'` with the 3-button summary — pinned by Task 3.

## Wave Schedule

- **Wave 1 (Parallel):**
  - **Task 1 (`RKB-LIVE-111`, L2):** `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts` (`one_way_doors: ["workflows/**"]`)
  - **Task 2 (`RKB-LIVE-113`, L0):** `docs/qa/field-review-e2e-live.md`, `docs/qa/archive/field-review-e2e-live-r2.md`, `docs/qa/qa-prompt-playbook-live.md` (`one_way_doors: []`)
- **Wave 2 (Sequential after `RKB-LIVE-111`):**
  - **Task 3 (`RKB-LIVE-112`, L2):** `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts` (`blocked_by: ["RKB-LIVE-111"]`, `one_way_doors: ["workflows/**"]`)

---

### Task 1 (Wave 1): RKB-LIVE-111 — `WF-02` Replace `fetch()` with `this.helpers.httpRequest` for `WF-06` Cancel & TG Delivery Fallback

**Files:**
- Modify: `workflows/wf02-intake.json` (`wf02-route-deterministic` `isCancelCb` L509-525; `wf02-log-err` `postTg` L23-32)
- Test: `workflows/tests/intake.test.ts` (`executeWorkflowGraph` L499-511, `runRouteDeterministicNode` if separate, plus `RKB-LIVE-111` test suite)

**Interfaces:**
- Consumes: `workflows/tests/intake.test.ts` `executeWorkflowGraph`, `wf06Mock` / `tg-mock` HTTP endpoints.
- Produces: `this.helpers.httpRequest({ method, url, headers, body, json: true, timeout: 5000, returnFullResponse: true, ignoreHttpStatusErrors: true })` in `wf02-route-deterministic` and `wf02-log-err`, plus `fetch = undefined` / `AbortSignal = undefined` VM parity guard in `workflows/tests/intake.test.ts`.

- [ ] **Step 1: Grant lease and write failing tests in `workflows/tests/intake.test.ts` (RED)**

Grant Stage 4 lease (from `lead-orchestrator`) and enter `RED` phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-LIVE-111 --scope "workflows/wf02-intake.json,workflows/tests/intake.test.ts" --one-way-door "workflows/**" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-111 --phase RED --skip-red-check --json
```

In `workflows/tests/intake.test.ts`:
1. Update `executeWorkflowGraph` (`workflows/tests/intake.test.ts:499-511`) and any direct Code node runner (`runRouteDeterministicNode`) to:
   - Construct `helpers: { httpRequest: async (opts) => ... }` backed by Bun's host `fetch` (supporting `method`, `url`, `headers`, `body`, `json`, `timeout`, `returnFullResponse: true`, `ignoreHttpStatusErrors: true`, returning `{ statusCode, headers, body }`).
   - Pass `"fetch"` and `"AbortSignal"` as explicit parameters to `new AsyncFunction(...)` bound to `undefined` so Code nodes execute under `@n8n/task-runner` `node:vm` constraints.
   - Invoke `runner.call({ helpers }, $input, $, $execution, $env, nodeSandboxRequire, undefined, undefined)`.
2. Add `test("RKB-LIVE-111: cancel:<order_id> dispatches to WF-06 and Log Delivery Error falls back via this.helpers.httpRequest without global fetch or AbortSignal", async () => { ... })`:
   - Assert `wf02.nodes.length === 25` and zero `fetch(` / `AbortSignal` strings in `wf02-route-deterministic` and `wf02-log-err`.
   - Seed `session:1001` and `order:meta:ORD-694341793`, invoke `cancel:ORD-694341793` against a mock `WF-06 /webhook/cancel-order` returning HTTP `200`, assert `deterministic_route === "cancel_dispatched"` and `x-internal-secret` header was sent.
   - Invoke `cancel:ORD-694341793` against mock `WF-06` returning HTTP `500`, assert `deterministic_route === "cancel_failed"`.
   - Execute `wf02-log-err` with `statusCode: 400`, `body: { description: "Bad Request: message to edit not found" }` and `tg_method: "editMessageText"`, assert `postTg` uses `this.helpers.httpRequest` to call `sendMessage` and returns `{ delivered: true, deliveryMode: "send_fallback" }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/intake.test.ts)`
Expected: FAIL (`ReferenceError` / `TypeError` because `wf02-route-deterministic` and `wf02-log-err` still call `fetch` / `AbortSignal`, which are now `undefined`).

- [ ] **Step 3: Update `wf02-route-deterministic` and `wf02-log-err` in `workflows/wf02-intake.json` (GREEN)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-111 --phase GREEN --json
```

In `workflows/wf02-intake.json`:
1. In `wf02-route-deterministic` (`isCancelCb` around L509-525):
   - Replace `await fetch(..., { ..., signal: AbortSignal.timeout(5000) })` with:
     ```js
     const res = await this.helpers.httpRequest({
       method: 'POST',
       url: `${baseUrl}/webhook/cancel-order`,
       headers: { 'Content-Type': 'application/json', 'x-internal-secret': internalSecret },
       body: { order_id: orderId, chat_id: chatId, reason: 'user_cancelled', customer_name: cName, callback_query_id: callbackQueryId },
       json: true,
       timeout: 5000,
       returnFullResponse: true,
       ignoreHttpStatusErrors: true,
     });
     const resStatus = Number(res?.statusCode ?? res?.status ?? 0);
     cancelOk = resStatus >= 200 && resStatus < 300;
     ```
2. In `wf02-log-err` (`postTg` around L23-32):
   - Replace `fetch(...)` with `this.helpers.httpRequest({ method: 'POST', url: `${base}/bot${token}/${method}`, headers: { 'Content-Type': 'application/json' }, body: bodyObj, json: true, timeout: 5000, returnFullResponse: true, ignoreHttpStatusErrors: true })` and normalize `{ status: resStatus, ok: resStatus >= 200 && resStatus < 300, body: resBody }`.
3. Keep `WF-02` at exactly `25` nodes and `active: false`.

- [ ] **Step 4: Run verification suite and transition to REFACTOR -> revoke lease**

Run:
```bash
(cd workflows && bun test tests/intake.test.ts)
mise run lint:workflows
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
```
Expected: All PASS, `WF-02` `25` nodes, zero `fetch` / `AbortSignal` in Code nodes.

Set `REFACTOR`, verify, commit, and revoke lease before Wave 2 starts:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-111 --phase REFACTOR --json
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "fix(wf02): replace fetch with this.helpers.httpRequest for task-runner VM parity"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-LIVE-111 --json
```

---

### Task 2 (Wave 1, Parallel with Task 1): RKB-LIVE-113 — QA Doc Rotation (`Archive Round 2 Field Review & Update Playbook for UF4-02`)

**Files:**
- Create: `docs/qa/archive/field-review-e2e-live-r2.md`
- Modify: `docs/qa/field-review-e2e-live.md`
- Modify: `docs/qa/qa-prompt-playbook-live.md`

**Interfaces:**
- Consumes: Signed Round 2 `docs/qa/field-review-e2e-live.md` (`[x] HOLD`).
- Produces: Verbatim archive `docs/qa/archive/field-review-e2e-live-r2.md`, clean unsigned Round 3 `docs/qa/field-review-e2e-live.md`, and updated `docs/qa/qa-prompt-playbook-live.md` (`UF4-01`/`UF4-02` referencing `Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, `Batal`).

- [ ] **Step 1: Grant lease and run RED check**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-LIVE-113 --scope "docs/qa/field-review-e2e-live.md,docs/qa/archive/field-review-e2e-live-r2.md,docs/qa/qa-prompt-playbook-live.md" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-113 --phase RED --skip-red-check --json
test -f docs/qa/archive/field-review-e2e-live-r2.md && test -f docs/qa/field-review-e2e-live.md && grep -q 'Konfirmasi & Bayar QRIS' docs/qa/qa-prompt-playbook-live.md
```
Expected: FAIL (`exit 1` because `docs/qa/archive/field-review-e2e-live-r2.md` does not exist yet).

- [ ] **Step 2: Archive Round 2 report, reset Round 3 checklist, and update QA playbook (GREEN)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-113 --phase GREEN --json
```

1. Copy `docs/qa/field-review-e2e-live.md` verbatim to `docs/qa/archive/field-review-e2e-live-r2.md`.
2. Reset `docs/qa/field-review-e2e-live.md` to a clean, unsigned Round 3 template (`preprod-live-qa-r3`), linking [`docs/qa/archive/field-review-e2e-live-r2.md`](./archive/field-review-e2e-live-r2.md), resetting all `[ ] PASS / [ ] FAIL` checkboxes and `Sign-Off` cells, updating `UF4-01` / `UF4-02` expected results to require the 3-button confirmation summary (`Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, `Batal`) for both new and returning users, and marking `UF6-01` ready for re-test.
3. Update `docs/qa/qa-prompt-playbook-live.md` (`UF4-01`, `UF4-02`, `UF4-04`, `UF6-01` steps around L114-166) to replace `Konfirmasi Pesanan` / `Ubah Data` with `Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, and `Batal` (including returning-user confirmation expectations).
4. Do NOT touch `docs/qa/archive/field-review-e2e-live-tkt003.md`.

- [ ] **Step 3: Verify, set REFACTOR, commit, and revoke lease**

```bash
test -f docs/qa/archive/field-review-e2e-live-r2.md && test -f docs/qa/field-review-e2e-live.md && grep -q 'Konfirmasi & Bayar QRIS' docs/qa/qa-prompt-playbook-live.md
mise run lint:code
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-113 --phase REFACTOR --json
git add docs/qa/archive/field-review-e2e-live-r2.md docs/qa/field-review-e2e-live.md docs/qa/qa-prompt-playbook-live.md
git commit -m "docs(qa): archive round 2 field review and update playbook for UF4-02 confirmation"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-LIVE-113 --json
```

---

### Task 3 (Wave 2, Sequential after `RKB-LIVE-111`): RKB-LIVE-112 — `WF-02` Mandatory Pre-Checkout Confirmation Screen (New & Returning Users + `checkout:cancel`)

*(Blocked by Task 1 `RKB-LIVE-111` due to shared `workflows/wf02-intake.json` and `workflows/tests/intake.test.ts` scope.)*

**Files:**
- Modify: `workflows/wf02-intake.json` (`wf02-route-deterministic` `stepPrompt`, `evaluateCustomerGate`, `checkout:confirm`, `checkout:cancel`, `awaiting_confirm` text handler; `wf02-eval-hermes` `order_draft` `confirmed: true`)
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `cache:katalog_kopi` Redis JSON array (`sku`, `nama_produk`, `harga_100g_idr`, `harga_200g_idr`, `harga_1kg_idr`), `formatIdr`, `stepPrompt`, `delegateCheckout`.
- Produces: Mandatory `awaiting_confirm` 3-button summary (`Konfirmasi & Bayar QRIS` -> `checkout:confirm`, `Ubah Data Pengiriman` -> `checkout:edit`, `Batal` -> `checkout:cancel`) for all checkout triggers; `checkout:cancel` preserving `customer_name`, `customer_email`, `shipping_address`.

- [ ] **Step 1: Grant lease and write/update failing tests in `workflows/tests/intake.test.ts` (RED)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-LIVE-112 --scope "workflows/wf02-intake.json,workflows/tests/intake.test.ts" --one-way-door "workflows/**" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-112 --phase RED --skip-red-check --json
```

In `workflows/tests/intake.test.ts`:
1. Update any existing returning-user checkout tests that previously expected `order:<SKU>:<tier>` or `/order <SKU> <tier>` or `order_draft` (`confirmed: true`) to immediately emit `deterministic_route: "checkout_delegate"` so they instead expect `deterministic_route: "customer_form"`, `checkout_step: "awaiting_confirm"`, and then follow with `checkout:confirm` to verify `checkout_delegate`.
2. Add `test("RKB-LIVE-112: mandatory awaiting_confirm summary with katalog lookup, 3 buttons, checkout:confirm, and checkout:cancel", async () => { ... })`:
   - Seed `cache:katalog_kopi` with `RKB-ARG-CIKAS` (`nama_produk: "Argopuro Cikasur"`, `harga_100g_idr: 45000`, `harga_200g_idr: 85000`) and `RKB-ARG-TESTER` (`nama_produk: "Arabika Argopuro Tester"`, `harga_200g_idr: null`).
   - Returning user (`customer_name`, `customer_email`, `shipping_address` set) clicks `order:RKB-ARG-CIKAS:100g` -> assert `checkout_step === "awaiting_confirm"`, `pending_checkout_sku === "RKB-ARG-CIKAS"`, `pending_checkout_tier === "100g"`, `text` contains `"Argopuro Cikasur"`, `"Rp 45.000"`, `"Budi"`, `"budi@example.com"`, `"Jl. Argopuro 12, Jember"`, and `reply_markup.inline_keyboard` has `checkout:confirm` (`"Konfirmasi & Bayar QRIS"`), `checkout:edit` (`"Ubah Data Pengiriman"`), `checkout:cancel` (`"Batal"`), each `Buffer.byteLength(cb, "utf8") <= 64`.
   - Null price fallback (`order:RKB-ARG-TESTER:200g`) -> assert summary renders without `NaN` or `undefined`.
   - Hermes `order_draft` `{ confirmed: true, sku: "RKB-ARG-CIKAS", tier: "200g" }` for returning user via `wf02-eval-hermes` -> assert `deterministic_route === "customer_form"`, `checkout_step === "awaiting_confirm"`, `rkb_ux.microCta` contains the 3 buttons, and `WF-07` is not invoked.
   - `checkout:confirm` -> assert `checkout_step === ""`, `pending_checkout_sku === "RKB-ARG-CIKAS"` (or cleared per contract: `checkout_step`, `pending_checkout_sku`, `pending_checkout_tier` cleared or `checkout_delegate` emitted — verify `TECH-029` §3.1: `HSET pending_checkout_sku '', pending_checkout_tier '', checkout_step ''` and `deterministic_route === "checkout_delegate"`).
   - Affirmative text `"ya"` while `checkout_step === "awaiting_confirm"` -> assert `deterministic_route === "checkout_delegate"`.
   - `checkout:cancel` -> assert `pending_checkout_sku === ""`, `pending_checkout_tier === ""`, `checkout_step === ""`, `customer_name` / `customer_email` / `shipping_address` are preserved in Redis, and `reply_markup` includes `"Lihat Menu Kopi"` (`callback_data: "menu"`).

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/intake.test.ts)`
Expected: FAIL (`returning user` currently emits `checkout_delegate` instead of `awaiting_confirm`, and `checkout:cancel` is unhandled).

- [ ] **Step 3: Update `wf02-route-deterministic` and `wf02-eval-hermes` in `workflows/wf02-intake.json` (GREEN)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-112 --phase GREEN --json
```

1. In `wf02-route-deterministic`:
   - Add helper `lookupCatalogProduct(sku, tier)` reading `cache:katalog_kopi` from Redis and returning `{ productName: item?.nama_produk || sku, priceIdr: item?.[tierKey] ?? null }`.
   - Add helper `delegateCheckout(sku, tierInfo, orderSpec, cName, cEmail, cAddr)` that clears `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step` (or per `TECH-029` §3.1) and returns `{ deterministic_route: 'checkout_delegate', ... }`.
   - Update `stepPrompt(step, sku, tier, name, email, addr, catalogMeta)` so `awaiting_confirm` displays `productName`, `sku`, `tier`, formatted `priceIdr` (omitted/`-` if null), `name`, `email`, `addr`, and the 3-button `inline_keyboard`:
     - `Konfirmasi & Bayar QRIS` (`checkout:confirm`, 16B)
     - `Ubah Data Pengiriman` (`checkout:edit`, 13B)
     - `Batal` (`checkout:cancel`, 15B)
   - Update `evaluateCustomerGate(candidateSku, tierInfo, orderSpec)` so when `nameOk && emailOk && addrOk`, it sets `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step = 'awaiting_confirm'` in Redis and returns `customer_form` + `stepPrompt('awaiting_confirm', ...)` instead of `checkout_delegate`.
   - Update `checkout:confirm` handler and `step === 'awaiting_confirm'` affirmative-text handler to call `delegateCheckout(...)` directly (never `evaluateCustomerGate`).
   - Add `callbackData === 'checkout:cancel'` handler clearing `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step` while preserving `customer_name`, `customer_email`, `shipping_address`, and returning cancellation notice + `[{ text: 'Lihat Menu Kopi', callback_data: 'menu' }]`.
2. In `wf02-eval-hermes` (`order_draft` `confirmed === true`, around L174-198):
   - When `nameOk && emailOk && addrOk`, set `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step = 'awaiting_confirm'` in Redis, look up `cache:katalog_kopi` for `nama_produk` and tier price, format the confirmation summary in `rawReply`, set `rkbUx.microCta` to the 3 buttons (`checkout:confirm`, `checkout:edit`, `checkout:cancel`), and return `deterministic_route: 'customer_form'`, `checkout_step: 'awaiting_confirm'`.

- [ ] **Step 4: Run verification suite, REFACTOR, commit, and revoke lease**

Run:
```bash
(cd workflows && bun test tests/intake.test.ts)
mise run lint:workflows
mise run validate:workflows:deep
mise run lint:code
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --json
```
Expected: All PASS, `WF-02` `25` nodes, `active: false`.

Set `REFACTOR`, commit, and revoke lease:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-112 --phase REFACTOR --json
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "feat(wf02): enforce mandatory 3-button pre-checkout confirmation and checkout:cancel"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-LIVE-112 --json
```

---

## Pre-Prod `rkb-n8n-preprod` SQLite Sync & Live L4 Verification (Post-Wave 2)

1. Sync updated `workflows/wf02-intake.json` into `rkb-n8n-preprod` SQLite (`n8n import:workflow` or n8n REST API) and ensure `WF-02` (`dNWljVFUdEI4BpwE`) remains active (`active=1` in pre-prod runtime).
2. Run L4 E2E verification (`planner` / `architect` territory only):
   ```bash
   PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 120000
   ```
3. Execute Round 3 live Telegram QA using the updated [`docs/qa/qa-prompt-playbook-live.md`](file:///home/rizz/dev/rkb-chatbot/docs/qa/qa-prompt-playbook-live.md) and record sign-off in [`docs/qa/field-review-e2e-live.md`](file:///home/rizz/dev/rkb-chatbot/docs/qa/field-review-e2e-live.md) (verifying `UF4-02` 3-button confirmation + `checkout:cancel`, and `UF6-01` `cancel:<order_id>` -> `WF-06` `CANCELLED`).
