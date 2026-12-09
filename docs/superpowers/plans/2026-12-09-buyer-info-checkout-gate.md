# Buyer-Info Checkout Gate & WF-07 Fail-Closed Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce mandatory buyer metadata collection (`customer_name`, `customer_email`, `shipping_address`) in `bot/` before `checkout:confirm` and fail-closed validation in `WF-07` (`workflows/wf07-checkout.json`) before stock reservation or `Pesanan_B2B` writes, then sync and smoke-test on production EC2 and graduate both specs.

**Architecture:** `bot/` adds a deterministic `checkout_step` FSM (`awaiting_grind -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm`) on `OrderDraft` (`draft:{chatId}`), intercepting active buyer-info text turns before Hermes `:8642`, gating `isCheckoutAllowed(draft)` and `renderOrderSummary(draft)`, and forwarding all three fields in `Wf07CheckoutPayload`. Independently, `WF-07` (`wf07-validate-reserve`) validates `customer_name`, `customer_email`, and `shipping_address` before `cache:katalog_kopi` or `reserve_stock.lua`, returning `INVALID_INPUT` (`422`) instead of `'Pelanggan RKB'` / `''` fallbacks.

**Tech Stack:** Bun + TypeScript + grammY (`bot/`), Redis 7.2 (`draft:{chatId}`), n8n `Code` node JS (`workflows/wf07-checkout.json`), AWS EC2 (`15.134.61.50`), Cloudflare Tunnel.

**Spec:**
- `.scratch/bot-telegram/spec.draft.md` & `.scratch/bot-telegram/dossiers/TECH-057-buyer-info-checkout-gate.md` & `.scratch/bot-telegram/tickets/TKT-001.md`
- `.scratch/inventory-reservation/spec.draft.md` & `.scratch/inventory-reservation/dossiers/TECH-058-wf07-buyer-info-fail-closed.md` & `.scratch/inventory-reservation/tickets/TKT-001.md`

**L4 Evaluator Note:** `tests/e2e/rkb-preprod-e2e.test.ts` (Group 3 & Group 5 `/webhook/checkout` payloads) has already been updated by `planner` to include `shipping_address` so L4 preprod E2E remains compliant with `TECH-058`. Implementers MUST NOT edit `tests/e2e/**`.

## Global Constraints

- Pola A Fast-ACK `< 50 ms` p99 at `POST /webhook/tg`; zero new runtime dependencies; `callback_data <= 64` UTF-8 bytes; HTML escaped via `escapeTelegramHtml()`.
- `customer_name`: `trimmed.length >= 2 && trimmed.length <= 100`.
- `customer_email`: `trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)`.
- `shipping_address`: `trimmed.length >= 5 && trimmed.length <= 500`.
- `workflows/wf07-checkout.json` MUST remain `<= 25` nodes and `active: false` in git; `workflows/**` edits require `approved_one_way_doors: ["workflows/**"]` on the active `ExecutionLease`.
- Never log raw `customer_email`, `shipping_address`, or `BOT_TOKEN`.

## Review Focus

1. **Free-text when no draft exists in Redis:** `loadOrderDraft(redis, chatId)` returns a synthetic default draft when `draft:{chatId}` is absent; `bot.on("message:text")` MUST check raw `redis.get(\`draft:${chatId}\`)` (or `loadStoredOrderDraft`) so normal chat still reaches Hermes `:8642`.
2. **Pre-filled Hermes `order_draft`:** When Hermes extracts valid `customer_name` (and/or `customer_email`/`shipping_address`), `nextMissingStep(draft)` MUST skip already-valid fields and prompt for the first missing one without losing `grind_size` reset rules (`[REQ-005]`).
3. **`/order ... whole` & `reorder:` bypasses:** Neither `/order <SKU> <qty> whole` nor `reorder:<orderId>` may call `submitCheckout` directly when `isCheckoutAllowed(draft)` is `false`.
4. **HTML injection & oversized inputs:** `renderOrderSummary` must escape `customer_name`, `customer_email`, and `shipping_address` with `escapeTelegramHtml()`, and `bot.on("message:text")` must reject `> 100` / `> 254` / `> 500` char inputs without mutating `draft:{chatId}`.
5. **WF-07 fail-closed before Redis/Sheets:** Missing or invalid `customer_name`, `customer_email`, or `shipping_address` in `wf07-validate-reserve` must return `INVALID_INPUT` (`stockReserved: false`, HTTP `422` on webhook) with `0` `reserve_stock.lua` calls and `0` `Pesanan_B2B` writes.

---

## Phase A: Repo TDD (via `lead-orchestrator`)

### Task 1: Mandatory Buyer-Info FSM & Checkout Gate in `bot/` (`bot-telegram/TKT-001`)

**Files:**
- Modify: `bot/src/clients.ts:18-28,238-266`
- Modify: `bot/src/templates.ts:161-208`
- Modify: `bot/src/bot.ts:189-212,288-464,570-666` (plus `/cancel`, `checkout:cancel`, `checkout:edit`)
- Test: `bot/tests/bot.test.ts`
- Test: `bot/tests/routing.test.ts`

**Interfaces:**
- Produces in `bot/src/clients.ts`:
  - `export type CheckoutStep = "awaiting_grind" | "awaiting_name" | "awaiting_email" | "awaiting_address" | "awaiting_confirm";`
  - `OrderDraft.checkout_step?: CheckoutStep;`
  - `Wf07CheckoutPayload` with required `customer_name: string`, `customer_email: string`, `shipping_address: string`
- Produces in `bot/src/templates.ts`:
  - `isValidCustomerName(val?: string | null): boolean`
  - `isValidCustomerEmail(val?: string | null): boolean`
  - `isValidShippingAddress(val?: string | null): boolean`
  - `nextMissingStep(draft: OrderDraft | null): CheckoutStep`
  - `isCheckoutAllowed(draft: OrderDraft | null): boolean`
  - `renderOrderSummary(draft: OrderDraft): RenderedCard`

- [ ] **Step 1: Write failing tests in `bot/tests/bot.test.ts` and `bot/tests/routing.test.ts` (`RED`)**

Add unit/FSM tests covering:
1. `isCheckoutAllowed` returns `false` when `customer_name`, `customer_email` (invalid or missing), or `shipping_address` is missing even if `grind_size: "Whole Bean"` or `brewing_method_confirmed: true`.
2. `renderOrderSummary` displays `Nama`, `Email`, `Alamat` (HTML-escaped) when present and omits `checkout:confirm` until `isCheckoutAllowed(draft)` is `true`.
3. Sequential `/order RKB-ARG-CIKAS 0.5 whole` does NOT call `submitCheckout` immediately; sets `checkout_step: "awaiting_name"`, then `bot.on("message:text")` collects name -> email (rejecting `"not-an-email"` without calling Hermes `:8642`) -> address -> `renderOrderSummary` with `checkout:confirm`, and `checkout:confirm` sends `customer_name`, `customer_email`, `shipping_address` in `Wf07CheckoutPayload`.
4. Pre-filled Hermes `order_draft` with `grind_size: "Whole Bean"` and `customer_name: "Budi"` advances `nextMissingStep` directly to `"awaiting_email"`.
5. Update existing `bot/tests/bot.test.ts:352-408` and `bot/tests/routing.test.ts:416-455` fixtures to include valid `customer_name`, `customer_email`, and `shipping_address` on happy-path `checkout:confirm` tests (and assert all three are forwarded to `WF-07`).

- [ ] **Step 2: Run tests to verify failure (`RED`)**

Run: `(cd bot && bun test tests/bot.test.ts tests/routing.test.ts)`
Expected: FAIL on missing buyer-info gate / `Wf07CheckoutPayload` assertions.

- [ ] **Step 3: Implement `CheckoutStep`, `OrderDraft`, and `Wf07CheckoutPayload` in `bot/src/clients.ts`**

Update `bot/src/clients.ts:18-28` to export `CheckoutStep` and add `readonly checkout_step?: CheckoutStep;` to `OrderDraft`. Update `Wf07CheckoutPayload` (`bot/src/clients.ts:238-243`) to require `customer_name: string`, `customer_email: string`, and `shipping_address: string`.

- [ ] **Step 4: Implement validators, `nextMissingStep`, `isCheckoutAllowed`, and `renderOrderSummary` in `bot/src/templates.ts`**

In `bot/src/templates.ts:161-208`:
- Export `isValidCustomerName`, `isValidCustomerEmail`, `isValidShippingAddress`, and `nextMissingStep(draft)` using exact length/regex bounds from Global Constraints.
- Update `isCheckoutAllowed(draft)` to return `false` unless `grind_size` is set, `brewing_method_confirmed === true` (when `grind_size !== "Whole Bean"`), `isValidCustomerName(draft.customer_name)`, `isValidCustomerEmail(draft.customer_email)`, and `isValidShippingAddress(draft.shipping_address)`.
- Update `renderOrderSummary(draft)` to render `• Nama: <b>...</b>`, `• Email: <code>...</code>`, and `• Alamat: ...` (escaped with `escapeTelegramHtml`) when present, and only push `checkout:confirm` when `isCheckoutAllowed(draft)` is `true`.

- [ ] **Step 5: Implement sequential buyer-info FSM & gate in `bot/src/bot.ts`**

In `bot/src/bot.ts`:
- Add `loadStoredOrderDraft(redis, chatId): Promise<OrderDraft | null>` and `clearOrderDraft(redis, chatId): Promise<void>` (`redis.del(\`draft:${chatId}\`)`).
- Update `submitCheckout(ctx, items, buyer: { customer_name: string; customer_email: string; shipping_address: string }, callbackQueryId?)` to pass `customer_name`, `customer_email`, and `shipping_address` to `invokeWf07Checkout`.
- Helper `promptForCheckoutStep(ctx, draft, editInPlace)` that prompts for `awaiting_name`, `awaiting_email`, `awaiting_address`, or renders `renderOrderSummary(draft)` for `awaiting_confirm` / `awaiting_grind`.
- Update `grind:` and `brew_confirm:true` handlers: compute `checkout_step: nextMissingStep(updated)`, save `draft:{chatId}`, and if `checkout_step` is `"awaiting_name" | "awaiting_email" | "awaiting_address"`, prompt for the missing buyer field; otherwise render `renderOrderSummary`.
- Update `/order` (`whole` branch) and `reorder:` (`every Whole Bean` branch): build `OrderDraft` (preserving any existing buyer info if present, or empty), compute `nextMissingStep(draft)`, and ONLY call `submitCheckout` if `isCheckoutAllowed(draft)` is `true`; otherwise save `draft:{chatId}` and prompt for the missing step.
- Update `checkout:confirm`: verify `isCheckoutAllowed(draft)` is `true`; if `false`, update `checkout_step: nextMissingStep(draft)` and re-prompt/render; if `true`, call `submitCheckout` with `draft.customer_name!`, `draft.customer_email!`, `draft.shipping_address!` and clear draft or mark `confirmed: true`.
- Add `/cancel` command and `checkout:cancel` callback to `clearOrderDraft(redis, chatId)` and confirm cancellation; add `checkout:edit` callback preserving `grind_size` and resetting `checkout_step` to re-prompt/show summary.
- In `bot.on("message:text")` (before `checkHermesBreaker`): call `loadStoredOrderDraft(redis, chatId)`. If `draft?.checkout_step` is `"awaiting_name"`, `"awaiting_email"`, or `"awaiting_address"`, validate `ctx.message.text.trim()` against the corresponding validator. On invalid input, reply with a clear validation error and re-prompt without mutating `draft:{chatId}` or calling Hermes. On valid input, save updated field + `checkout_step: nextMissingStep(updated)` and call `promptForCheckoutStep`.
- In `bot.on("message:text")` when `envelope.order_draft` is returned by Hermes: set `checkout_step: nextMissingStep(envelope.order_draft)` before `saveOrderDraft` and prompt if buyer info is still missing.

- [ ] **Step 6: Verify Task 1 tests and typecheck (`GREEN` & `REFACTOR`)**

Run: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: `0` TypeScript errors, `100%` tests passing.

- [ ] **Step 7: Commit Task 1**

```bash
git add bot/src/clients.ts bot/src/templates.ts bot/src/bot.ts bot/tests/bot.test.ts bot/tests/routing.test.ts
git commit -m "feat(bot): enforce mandatory buyer-info FSM and checkout gate"
```

---

### Task 2: Fail-Closed Buyer Metadata Validation in `WF-07` (`inventory-reservation/TKT-001`)

> **[One-Way Door: `workflows/**`]** Requires `approved_one_way_doors: ["workflows/**"]` on the active `ExecutionLease`.

**Files:**
- Modify: `workflows/wf07-checkout.json:40` (`wf07-validate-reserve` `jsCode`)
- Test: `workflows/tests/checkout.test.ts`

**Interfaces:**
- Consumes: `Wf07CheckoutPayload` (`customer_name`, `customer_email`, `shipping_address`) from `bot/`
- Produces: `{ stockReserved: false, errorCode: "INVALID_INPUT", userMessage }` (HTTP `422` on webhook) before any Redis or `Pesanan_B2B` write when buyer fields are missing/invalid.

- [ ] **Step 1: Write/update failing tests in `workflows/tests/checkout.test.ts` (`RED`)**

In `workflows/tests/checkout.test.ts`:
1. Update `RKB-LIVE-103 direct webhook omitting email and address uses safe fallback defaults` (`workflows/tests/checkout.test.ts:2722-2781`) to assert fail-closed behavior: webhook returns `422` with `errorCode: "INVALID_INPUT"`, `stock:RKB-ARG-CIKAS` remains `"10.00"`, and `order:ORD-LIVE-103-WH-DEFAULT:meta` is `null`.
2. Add tests verifying `wf07-validate-reserve` rejects missing/blank `customer_name` (`< 2` or `> 100` chars), invalid/missing `customer_email`, and missing/blank `shipping_address` (`< 5` or `> 500` chars) with `INVALID_INPUT` and zero Redis/Sheets mutations, while valid payloads reserve stock and persist all three fields to `order:${orderId}:meta`.
3. Ensure any existing happy-path `runWf07` fixtures in `workflows/tests/checkout.test.ts` include valid `customer_name`, `customer_email`, and `shipping_address`.

- [ ] **Step 2: Run `checkout.test.ts` to verify failure (`RED`)**

Run: `bun test workflows/tests/checkout.test.ts`
Expected: FAIL because `wf07-validate-reserve` currently defaults `customerName` to `'Pelanggan RKB'` and `customerEmail`/`shippingAddress` to `''`.

- [ ] **Step 3: Update `wf07-validate-reserve` `jsCode` in `workflows/wf07-checkout.json:40`**

Replace the fallback defaults:
```js
const customerName = typeof raw.customer_name === 'string' ? raw.customer_name.trim() : '';
const customerEmail = typeof raw.customer_email === 'string' ? raw.customer_email.trim() : '';
const shippingAddress = typeof raw.shipping_address === 'string' ? raw.shipping_address.trim() : '';
const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const invalidBuyerInfo =
  customerName.length < 2 || customerName.length > 100 ||
  !emailRe.test(customerEmail) || customerEmail.length > 254 ||
  shippingAddress.length < 5 || shippingAddress.length > 500;
```
Include `invalidBuyerInfo` in the initial `INVALID_INPUT` guard (before `skuRe` / `cache:katalog_kopi` / `evalReserveLua`). Keep `active: false` and node count `<= 25`.

- [ ] **Step 4: Run Phase A verification gates (`GREEN`)**

Run:
- `bun test workflows/tests/checkout.test.ts`
- `mise run lint:workflows`
- `mise run validate:workflows:deep`
- `mise run lint:code`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2`

Expected: All tests and gates PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "feat(workflows): fail closed on missing buyer metadata in WF-07"
```

---

## Phase B: Live AWS EC2 & Cloudflare Sync/Smoke + SDD Graduation

### Task 3: Deploy to Production EC2 (`15.134.61.50`) & Smoke-Test Cloudflare/n8n/Bot

**Files:**
- Remote: `/opt/rkb/app/` on `15.134.61.50` (`rkb-n8n-prod`, `rkb-bot-prod`)

- [ ] **Step 1: Verify SSH reachability to `15.134.61.50` (and authorize SG if needed)**

Attempt SSH to `15.134.61.50`. If connection from current IP (`182.8.98.81/32`) times out, inspect/authorize port `22` on the EC2 instance's AWS Security Group via `aws_aws-api`.

- [ ] **Step 2: Sync repository to `/opt/rkb/app/` on `15.134.61.50`**

Push/sync committed Phase A changes to `/opt/rkb/app/` on EC2 (`git pull` or `rsync` matching repo clean state).

- [ ] **Step 3: Re-import & activate `workflows/wf07-checkout.json` in `rkb-n8n-prod` and rebuild/restart `rkb-bot-prod`**

- Re-import `workflows/wf07-checkout.json` into `rkb-n8n-prod` (`n8n import:workflow`) and ensure `WF-07` is active.
- Rebuild and restart `rkb-bot-prod` via Docker Compose so updated `bot/` is live.

- [ ] **Step 4: Smoke-test Cloudflare tunnel/webhook, `bot` health, and `WF-07` fail-closed**

- Verify `rkb-bot-prod` `/health` returns `{ ok: true, service: "rkb-bot", mode: "webhook" }` and Cloudflare tunnel routes `POST /webhook/tg` (`401` on bad secret).
- Verify `WF-07` `/webhook/checkout` with valid `X-Internal-Secret` and missing `customer_email`/`shipping_address` returns `422` `INVALID_INPUT` without reserving stock.

---

### Task 4: Resolve Tickets, Graduate Specs & Validate SDD State

**Files:**
- Modify: `.scratch/bot-telegram/tickets/TKT-001.md` (`status: resolved`)
- Modify: `.scratch/inventory-reservation/tickets/TKT-001.md` (`status: resolved`)
- Graduate to: `docs/specs/bot-telegram/spec.md`, `docs/specs/inventory-reservation/spec.md`

- [ ] **Step 1: Mark `TKT-001.md` as `status: resolved` in both `.scratch/bot-telegram/tickets/TKT-001.md` and `.scratch/inventory-reservation/tickets/TKT-001.md`**

- [ ] **Step 2: Graduate both features and validate SDD**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature bot-telegram --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature inventory-reservation --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json
```
Expected: Both graduations succeed and `sdd validate --json` returns `ok: true`.

- [ ] **Step 3: Commit graduated specs**

```bash
git add docs/specs/bot-telegram/ docs/specs/inventory-reservation/ .scratch/
git commit -m "docs(sdd): graduate bot-telegram and inventory-reservation specs"
```
