# Plan 2: WF-07 Checkout, Paycode Allocation & Dynamic QRIS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `workflows/wf07-checkout.json` (`WF-07`) to execute atomic Redis Lua stock reservation (`reserve_stock.lua`), allocate a unique 3-digit payment code (`alloc_paycode.lua`), append `Pesanan_B2B` as `PENDING_PAYMENT`, generate a dynamic EMVCo QRIS PNG via `QRIS_WORKER_URL`, deliver it via Telegram `sendPhoto`, and automatically compensate with `rollback_order.lua` on any downstream failure.

**Architecture:** `WF-07` is an n8n `Execute Workflow` sub-workflow (`<= 25` nodes, `active: false`) serialized across `RKB-204 -> RKB-205 -> RKB-206`. Redis mutations use raw RESP2 TCP over `node:net` with `EVALSHA` + `NOSCRIPT` `SCRIPT LOAD` recovery matching `workflows/wf04-settlement.json` and `workflows/wf06-expiry-rollback.json`, storing `order:{id}:status` and JSON `order:{id}:meta` (`EX 1800`). Any failure after stock reservation routes to a shared `Compensate Rollback Order` node executing `rollback_order.lua` (`CANCELLED`) before notifying the customer.

**Tech Stack:** n8n workflow JSON (`n8n-nodes-base.*`), Redis 7.2 Lua (`reserve_stock.lua`, `alloc_paycode.lua`, `rollback_order.lua`), Google Sheets (`n8n-nodes-base.googleSheets` v4), Cloudflare Worker (`POST /qris/generate`), Node built-in `node:net`, `node:crypto`, `node:zlib`, Bun test runner (`bun test`), `n8n-lint`, `n8n-workflow-validator`.

**Spec:**
- `.scratch/inventory-reservation/dossiers/TECH-014-wf07-checkout-lua-reservation.md` (`RKB-204`)
- `.scratch/unique-code-allocation/dossiers/TECH-015-wf07-paycode-pesanan-b2b.md` (`RKB-205`)
- `.scratch/dynamic-qris/dossiers/TECH-016-wf07-qris-sendphoto.md` (`RKB-206`)

## Global Constraints

- `workflows/wf07-checkout.json` MUST remain `<= 25` nodes, have `"active": false`, and contain no `instanceId` field (`lint:workflows` / `validate:workflows:deep`).
- Do NOT modify `scripts/lua/reserve_stock.lua`, `scripts/lua/alloc_paycode.lua`, `scripts/lua/rollback_order.lua`, or `workers/src/qris/handler.ts`.
- `WF-07` MUST NEVER write `order:{id}:status = PAID`; it only initializes `PENDING_PAYMENT` or compensates to `CANCELLED`.
- `order:{id}:meta` MUST be stored as a JSON string (`SET order:{id}:meta <json> EX 1800`) containing `chat_id`, `customer_name`, `items` (`[{ sku, qty_kg }]`), `subtotal_idr`, `unique_code`, `total_tagihan_idr`, `expires_at`, `trace_id`, and `created_at` so `WF-04` and `WF-06` parse it identically.
- `POST $env.QRIS_WORKER_URL/qris/generate` MUST send header `X-Settlement-Secret: $env.SETTLEMENT_SECRET` and strictly `{ staticQris, totalTagihanIdr, orderId }` (`ALLOWED_REQUEST_KEYS`), and MUST NOT log secrets or `TELEGRAM_BOT_TOKEN`.
- QR PNG generation inside `WF-07` MUST be self-contained (zero external QR image APIs, zero new npm dependencies in `workflows/package.json`).
- Tasks `RKB-204`, `RKB-205`, and `RKB-206` share `scope_paths: ["workflows/wf07-checkout.json"]` and MUST run sequentially (`RKB-204 -> RKB-205 -> RKB-206`).

## Review Focus

- **Pre-paycode vs post-paycode rollback:** If `alloc_paycode.lua` fails with `PAYMENT_CODE_EXHAUSTED` before `order:{id}:status` and `unique_code` exist, `rollback_order.lua` would return `ABORTED_ALREADY_TERMINAL`; the compensating node MUST restore `stock:{sku}` directly if `paycodeAllocated !== true` and invoke `rollback_order.lua` when `paycodeAllocated === true`.
- **Multi-item `reserve_stock.lua` / `rollback_order.lua` ordering:** `KEYS` (`stock:{sku_1}..N`) and `ARGV` (`qty_kg_1..N`) must stay positionally paired, and `rollback_order.lua` expects `KEYS[6..N]` and `ARGV[6..N]` only when `items.length >= 2`.
- **`order:{id}:meta` vs `WF-04` / `WF-06` parity:** `WF-06` rejects orders if `meta.items` is empty, `meta.subtotal_idr < 1000`, `meta.unique_code` is empty, or `meta.expires_at` is non-integer; all four must be persisted before `Pesanan_B2B` or `QRIS_WORKER_URL` runs.
- **Telegram `sendPhoto` caption & binary field:** `caption` MUST stay `<= 1024` UTF-16 characters with HTML-escaped `order_id`, formatted `Rp` nominal, and `Asia/Jakarta` WIB deadline, and `formBinaryData` MUST use `inputDataFieldName: "photo"`.
- **Secret & token redaction in error logs:** Any `httpRequest` error on `QRIS_WORKER_URL` or Telegram `sendPhoto` MUST strip `X-Settlement-Secret` and `bot<token>` before `console.warn` / `console.error`.

---

## File Structure

- Create: `workflows/wf07-checkout.json` — `WF-07` n8n checkout sub-workflow (`<= 25` nodes, `active: false`).
- Create: `workflows/tests/checkout.test.ts` — L1/L3 Bun harness testing `WF-07` node execution, Redis Lua scripts against ephemeral `redis-server`, mock `Pesanan_B2B` Sheets handler, mock `QRIS_WORKER_URL`, and `tg-mock` `sendPhoto` parity.

---

### Task 1: `RKB-204` — `WF-07` Trigger, Input Validation, `reserve_stock.lua`, and Initial Order State

**Files:**
- Create: `workflows/wf07-checkout.json`
- Test: `workflows/tests/checkout.test.ts`

**Interfaces:**
- Consumes: `Wf07CheckoutInput` (`{ chat_id: number, order_id: string, customer_name?: string, trace_id?: string, items: Array<{ sku: string, qty_kg: string, price_per_kg_idr?: number }> }`) from `Execute Workflow Trigger`, plus Redis `stock:{sku}` and `cache:katalog_kopi` (optional price lookup fallback).
- Produces: `workflows/wf07-checkout.json` nodes `When Called by WF-02`, `Validate & Reserve Stock`, `Stock Reserved?`, `Send Stock Error`, and `Reserve` output `{ chat_id, customer_name, order_id, trace_id, items, subtotal_idr, stockReserved: true, newBalances }`.

- [ ] **Step 1: Write the failing test for `RKB-204` in `workflows/tests/checkout.test.ts`**

Create `workflows/tests/checkout.test.ts` with an ephemeral Redis 7.2 TCP RESP2 test harness (matching `workflows/tests/expiry.test.ts`) and tests for:
1. Valid single-SKU (`RKB-ARG-CIKAS`, `0.5` kg) and multi-SKU checkout decrements `stock:{sku}` atomically via `scripts/lua/reserve_stock.lua` and computes integer `subtotal_idr`.
2. `INSUFFICIENT_STOCK`, `SKU_NOT_FOUND`, and `MIN_ORDER_0_1_KG` (`"0.05"`) leave `stock:{sku}` unchanged and route to `Send Stock Error` with a user-safe Indonesian message (never leaking raw Redis keys or Lua stack traces).
3. `workflows/wf07-checkout.json` has `active === false`, no `instanceId`, and `nodes.length <= 25`.

```ts
import { expect, test } from "bun:test";

test("RKB-204: valid checkout reserves stock atomically and computes subtotal_idr", async () => {
  // Seed stock:RKB-ARG-CIKAS = "5.00"
  // Execute WF-07 from trigger through Validate & Reserve Stock
  // Expect stock:RKB-ARG-CIKAS === "4.50" and output.stockReserved === true
});

test("RKB-204: INSUFFICIENT_STOCK, SKU_NOT_FOUND, and MIN_ORDER_0_1_KG return safe Indonesian error", async () => {
  // Execute WF-07 with qty_kg "0.05", unknown SKU, and qty_kg > stock
  // Expect stock unchanged and Telegram error text without Redis key names
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/checkout.test.ts)`
Expected: FAIL because `workflows/wf07-checkout.json` does not exist yet.

- [ ] **Step 3: Create `workflows/wf07-checkout.json` (`RKB-204` foundation)**

Author `workflows/wf07-checkout.json` with `"active": false`, `"settings": { "executionOrder": "v1" }`, and 4 initial nodes:
1. `When Called by WF-02` (`n8n-nodes-base.executeWorkflowTrigger`, `typeVersion: 1.1`) declaring inputs `chat_id`, `order_id`, `customer_name`, `trace_id`, `items`.
2. `Validate & Reserve Stock` (`n8n-nodes-base.code`, `typeVersion: 2`) that:
   - Validates `chat_id` (positive safe integer), `order_id` (non-empty string), and `items` (non-empty array of `{ sku: /^RKB-[A-Z0-9-]+$/, qty_kg: /^\d+(?:\.\d{1,2})?$/ }`).
   - Resolves `price_per_kg_idr` from `item.price_per_kg_idr` or `GET cache:katalog_kopi` JSON, and computes integer `subtotal_idr = Math.round(sum(qty_kg * price_per_kg_idr))` (must be `>= 1000`).
   - Executes `scripts/lua/reserve_stock.lua` via `EVALSHA` (with `NOSCRIPT` `SCRIPT LOAD` fallback) using `KEYS[1..N] = stock:{sku}` and `ARGV[1..N] = qty_kg`.
   - Maps Lua errors (`INSUFFICIENT_STOCK`, `SKU_NOT_FOUND`, `MIN_ORDER_0_1_KG`, `INVALID_NUMBER`) to `{ stockReserved: false, errorCode, userMessage }`.
3. `Stock Reserved?` (`n8n-nodes-base.if`, `typeVersion: 2`) branching on `$json.stockReserved === true`.
4. `Send Stock Error` (`n8n-nodes-base.httpRequest`, `typeVersion: 4.2`) posting `userMessage` to `($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/sendMessage'`.

- [ ] **Step 4: Run test and workflow linters to verify they pass**

Run: `(cd workflows && bun test tests/checkout.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS on all `RKB-204` tests, `n8n-lint`, and `n8n-workflow-validator`.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "feat(workflows): add WF-07 checkout foundation with reserve_stock.lua (RKB-204)"
```

---

### Task 2: `RKB-205` — Payment Code Allocation, `Pesanan_B2B` Append & Compensating `rollback_order.lua`

**Files:**
- Modify: `workflows/wf07-checkout.json`
- Test: `workflows/tests/checkout.test.ts`

**Interfaces:**
- Consumes: `Validate & Reserve Stock` output (`{ chat_id, customer_name, order_id, trace_id, items, subtotal_idr, stockReserved: true }`).
- Produces:
  - `Alloc Paycode & Init Order` output `{ order_id, chat_id, customer_name, trace_id, items, subtotal_idr, unique_code, total_tagihan_idr, expires_at, created_at, items_summary, paycodeAllocated: true }`.
  - Redis keys: `order:{order_id}:status = "PENDING_PAYMENT"` (`EX 1800`), `order:{order_id}:meta` JSON (`EX 1800`), `pending_nominal:{total_tagihan_idr}` (`EX 1800`), `active_codes:{subtotal_idr}`, and `orders:pending_expiry` ZSET score `expires_at`.
  - Google Sheets row appended to `Pesanan_B2B` with `order_id`, `status: "PENDING_PAYMENT"`, `status_pesanan: "PENDING_PAYMENT"`, `settlement_ref_id: ""`, `amount_paid: total_tagihan_idr`, `chat_id`, `items_summary`, `created_at`.
  - Shared `Compensate Rollback Order` node + `Send Rollback Notice` node wired to error outputs.

- [ ] **Step 1: Add failing tests for `RKB-205` in `workflows/tests/checkout.test.ts`**

Add tests covering:
1. Happy path: `alloc_paycode.lua` allocates `unique_code` (`10..999`), sets `order:{id}:status = "PENDING_PAYMENT"`, sets `order:{id}:meta` JSON matching `WF-04`/`WF-06` schema, adds `order_id` to `orders:pending_expiry`, and appends `Pesanan_B2B` with both `status: "PENDING_PAYMENT"` and `status_pesanan: "PENDING_PAYMENT"`.
2. `PAYMENT_CODE_EXHAUSTED` (all 990 slots occupied in `active_codes:{subtotal_idr}`): `WF-07` restores `stock:{sku}` back to initial balance and sends a safe Indonesian retry message without calling `Pesanan_B2B`.
3. `Pesanan_B2B` append failure (`429`/`500`): `WF-07` executes `scripts/lua/rollback_order.lua` (`target_status = "CANCELLED"`), restores `stock:{sku}`, sets `order:{id}:status = "CANCELLED"`, removes `pending_nominal:{total}` and `orders:pending_expiry`, and sends a safe Indonesian retry notice.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/checkout.test.ts)`
Expected: FAIL because `Alloc Paycode & Init Order`, `Append Pesanan_B2B`, and `Compensate Rollback Order` nodes do not exist yet.

- [ ] **Step 3: Extend `workflows/wf07-checkout.json` with `alloc_paycode.lua`, `Pesanan_B2B` append, and `rollback_order.lua`**

Add nodes to `workflows/wf07-checkout.json`:
1. `Alloc Paycode & Init Order` (`n8n-nodes-base.code`, `typeVersion: 2`, `onError: "continueErrorOutput"`):
   - Runs `scripts/lua/alloc_paycode.lua` (`KEYS = ["active_codes:" + subtotal_idr, "pending_nominal:"]`, `ARGV = [order_id, String(subtotal_idr), String(nowEpoch), "1800"]`).
   - Sets `order:{order_id}:status` to `"PENDING_PAYMENT"` (`EX 1800`), `order:{order_id}:meta` to JSON string (`{ chat_id, customer_name, items, subtotal_idr, unique_code, total_tagihan_idr, expires_at, trace_id, created_at }`, `EX 1800`), and `ZADD orders:pending_expiry <expires_at> <order_id>`.
   - On `PAYMENT_CODE_EXHAUSTED` or Redis error, throws so `onError: "continueErrorOutput"` routes to `Compensate Rollback Order` with `paycodeAllocated: false` context from `Validate & Reserve Stock`.
2. `Append Pesanan_B2B` (`n8n-nodes-base.googleSheets`, `typeVersion: 4`, `operation: "append"`, `onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 2`):
   - `documentId: "={{ $env.PESANAN_B2B_DOC_ID }}"`, `sheetName: "Pesanan_B2B"`, mapping `order_id`, `status: "PENDING_PAYMENT"`, `status_pesanan: "PENDING_PAYMENT"`, `settlement_ref_id: ""`, `amount_paid: "={{ $json.total_tagihan_idr }}"`, `chat_id: "={{ $json.chat_id }}"`, `items_summary: "={{ $json.items_summary }}"`, `created_at: "={{ $json.created_at }}"`.
3. `Compensate Rollback Order` (`n8n-nodes-base.code`, `typeVersion: 2`):
   - Reads context from `Alloc Paycode & Init Order` (if executed and `paycodeAllocated === true`) or `Validate & Reserve Stock`.
   - If `paycodeAllocated === true`, executes `scripts/lua/rollback_order.lua` with `KEYS = [order:{id}:status, stock:{sku_1}, active_codes:{subtotal_idr}, orders:pending_expiry, pending_nominal:{total}, ...stock:{sku_2..k}]` and `ARGV = ["CANCELLED", qty_kg_1, String(unique_code), order_id, String(expires_at), ...qty_kg_2..k]`; ignores `ABORTED_ALREADY_PAID` safely without failing.
   - If `paycodeAllocated !== true`, restores `stock:{sku}` via `SET` using integer-gram addition (under `lock:inventory:{sku}`).
   - Emits `{ chat_id, order_id, rolledBack: true, tg_text }` with secrets redacted.
4. `Send Rollback Notice` (`n8n-nodes-base.httpRequest`, `typeVersion: 4.2`) posting `tg_text` to Telegram `sendMessage`.

- [ ] **Step 4: Run tests and workflow linters to verify they pass**

Run: `(cd workflows && bun test tests/checkout.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS on all `RKB-204` and `RKB-205` tests, `n8n-lint`, and `n8n-workflow-validator`.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "feat(workflows): add alloc_paycode, Pesanan_B2B append, and rollback_order compensation to WF-07 (RKB-205)"
```

---

### Task 3: `RKB-206` — `QRIS_WORKER_URL` Integration, Self-Contained QR PNG & Telegram `sendPhoto`

**Files:**
- Modify: `workflows/wf07-checkout.json`
- Test: `workflows/tests/checkout.test.ts`

**Interfaces:**
- Consumes: `Append Pesanan_B2B` success output + `Alloc Paycode & Init Order` fields (`order_id`, `chat_id`, `total_tagihan_idr`, `expires_at`, `trace_id`).
- Produces:
  - `POST $env.QRIS_WORKER_URL/qris/generate` with header `X-Settlement-Secret: $env.SETTLEMENT_SECRET` and body `{ staticQris: $env.STATIC_QRIS_PAYLOAD, totalTagihanIdr, orderId }`.
  - `Render QR PNG & Caption` binary `photo` (`image/png`, `qris-{order_id}.png`) and HTML `caption` (`<= 1024` chars) with `order_id`, `Rp` formatted `total_tagihan_idr`, and `Asia/Jakarta` WIB 30-minute deadline.
  - `Send QRIS Photo` (`n8n-nodes-base.httpRequest`, `multipart-form-data`, `formBinaryData` `photo`) to Telegram `sendPhoto`.

- [ ] **Step 1: Add failing tests for `RKB-206` in `workflows/tests/checkout.test.ts`**

Add tests covering:
1. Happy path: `WF-07` calls `POST /qris/generate` with `X-Settlement-Secret` and `{ staticQris, totalTagihanIdr, orderId }`, encodes returned EMVCo `payload` into a valid PNG (`\x89PNG\r\n\x1a\n` header + `IHDR` + `IDAT` + `IEND`), and sends `multipart/form-data` to `tg-mock` `/sendPhoto` with `chat_id`, `parse_mode=HTML`, `caption` containing `order_id`, formatted `Rp` nominal, and `WIB` deadline (`<= 1024` chars), and binary `photo`.
2. `QRIS_WORKER_URL` `401`/`500`/timeout: `WF-07` triggers `Compensate Rollback Order`, sets `order:{id}:status = "CANCELLED"`, restores `stock:{sku}`, releases `pending_nominal:{total}`, and never leaks `SETTLEMENT_SECRET` in logs or Telegram text.
3. Telegram `sendPhoto` `500`/timeout: `WF-07` triggers `Compensate Rollback Order` cleanly and never leaks `TELEGRAM_BOT_TOKEN`.
4. Node budget assertion: `workflows/wf07-checkout.json` has `nodes.length <= 25`, `active === false`, and passes `lint:workflows` + `validate:workflows:deep`.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/checkout.test.ts)`
Expected: FAIL because `Generate Dynamic QRIS`, `Render QR PNG & Caption`, and `Send QRIS Photo` nodes do not exist yet.

- [ ] **Step 3: Extend `workflows/wf07-checkout.json` with QRIS Worker call, QR PNG encoder, and `sendPhoto`**

Wire `Append Pesanan_B2B` main output to 3 new nodes (keeping total nodes `<= 12 <= 25`):
1. `Generate Dynamic QRIS` (`n8n-nodes-base.httpRequest`, `typeVersion: 4.2`, `onError: "continueErrorOutput"`):
   - `method: "POST"`, `url: "={{ ($env.QRIS_WORKER_URL || 'http://rkb-qris:8787') + '/qris/generate' }}"`, `timeout: 3000`.
   - Header `X-Settlement-Secret: "={{ $env.SETTLEMENT_SECRET }}"`, `Content-Type: "application/json"`.
   - Body `JSON.stringify({ staticQris: $env.STATIC_QRIS_PAYLOAD, totalTagihanIdr: $('Alloc Paycode & Init Order').item.json.total_tagihan_idr, orderId: $('Alloc Paycode & Init Order').item.json.order_id })`.
   - Error output connects to `Compensate Rollback Order`.
2. `Render QR PNG & Caption` (`n8n-nodes-base.code`, `typeVersion: 2`, `onError: "continueErrorOutput"`):
   - Validates `payload` (`typeof === "string" && payload.length >= 20`) and `ttlSeconds === 1800`.
   - Generates a scannable QR Code matrix (Byte mode, ECC level M/L, Reed-Solomon + mask selection) and encodes an 8-bit grayscale/RGB PNG using `node:zlib.deflateSync` + CRC32, returning `binary: { photo: { data: pngBuf.toString('base64'), mimeType: 'image/png', fileName: 'qris-' + orderId + '.png' } }`.
   - Formats `caption` (`<= 1024` chars) in HTML with `order_id`, `Rp` formatted `total_tagihan_idr`, and `expires_at` in `Asia/Jakarta` (`HH:mm WIB`).
3. `Send QRIS Photo` (`n8n-nodes-base.httpRequest`, `typeVersion: 4.2`, `onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 2`, `waitBetweenTries: 1000`):
   - `method: "POST"`, `url: "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/sendPhoto' }}"`, `contentType: "multipart-form-data"`, `timeout: 10000`.
   - `bodyParameters.parameters`: `formData` (`chat_id`, `parse_mode: "HTML"`, `caption`) and `formBinaryData` (`name: "photo"`, `inputDataFieldName: "photo"`).
   - Error output connects to `Compensate Rollback Order`.

- [ ] **Step 4: Run full L0 and L1 workflow verification**

Run:
```bash
(cd workflows && bun test tests/checkout.test.ts)
mise run lint:workflows
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0
```
Expected: All `checkout.test.ts` cases PASS, `lint:workflows` PASS, `validate:workflows:deep` PASS, `L0` PASS.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "feat(workflows): add dynamic QRIS worker call and Telegram sendPhoto to WF-07 (RKB-206)"
```
