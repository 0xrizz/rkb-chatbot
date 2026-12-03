# Plan 5: Staging Remediation Wave 2 (`RKB-213`, `RKB-216`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Wave 2 staging remediation (`RKB-213` and `RKB-216`): equip `WF-07` with an internal `/webhook/checkout` endpoint, `100g`/`200g`/`1kg` tier pricing, negative group `chat_id` support, `cancel:{order_id}` inline button, and `serviceAccount` auth, and wire the `grammY` `bot` service, `GENERIC_TIMEZONE=Asia/Jakarta`, `INTERNAL_WEBHOOK_SECRET`, restricted `cloudflared` ingress, and live cutover verification in `docker-compose.preprod.yml` and `.env.preprod.example`.

**Architecture:** `RKB-213` (`workflows/wf07-checkout.json`, `workflows/tests/checkout.test.ts`, blocked by Wave 1 `RKB-212`) and `RKB-216` (`docker-compose.preprod.yml`, `.env.preprod.example`, blocked by Wave 1 `RKB-210`) modify disjoint `scope_paths` and can be implemented concurrently in Wave 2 before running the live pre-production deploy and cutover gate. Inside `WF-07`, `POST /webhook/checkout` shares the atomic `reserve_stock.lua` -> `alloc_paycode.lua` -> `Pesanan_B2B` -> QRIS -> `sendPhoto` pipeline with `When Called by WF-02` while gating `Respond to Webhook` nodes strictly on `_trigger_source === "webhook"`. On the container boundary, `bot` attaches `rkb_internal` + `rkb_preprod_egress` with zero host `ports:` after `n8n` in `docker-compose.preprod.yml`, while Cloudflare Zero Trust tunnel ingress exposes only `/webhook/tg` (`bot:3000`), `/webhook/settlement-matching`, and `/webhook/refresh_catalog` (`n8n:5678`) with `http_status:404` catch-all.

**Tech Stack:** n8n workflow JSON (`n8n-nodes-base.webhook`, `respondToWebhook`, `code`, `if`, `googleSheets` v4, `httpRequest` v4.2), Node built-ins (`node:crypto`, `node:net`, `node:zlib`), Redis 7.2 Lua, Bun (`bun test`), `n8n-lint`, `n8n-workflow-validator`, Docker Compose, `compose-lint`, `checkov`, `trivy`, Cloudflare Tunnel (`cloudflared:2026.11.0`).

**Spec:**
- `.scratch/dynamic-qris/dossiers/TECH-024-wf07-webhook-tier-pricing.md` & `.scratch/dynamic-qris/tickets/RKB-213.md` (`RKB-213`)
- `.scratch/conversational-intake/dossiers/TECH-022-hermes-tunnel-hardening.md` & `.scratch/conversational-intake/tickets/RKB-216.md` (`RKB-216`)
- `.scratch/conversational-intake/dossiers/TECH-021-grammy-bot-gateway.md` (`RKB-210` `bot/` contract consumed by `RKB-216`)

## Global Constraints

- `[One-Way Door]` & `ExecutionLease` Gate: `workflows/**` (`RKB-213`) and `docker-compose.preprod.yml` / `.env.preprod.example` (`RKB-216`) are guarded by `.agents/scripts/sdd/cli.ts guard pre-tool`; Stage 4 `lead-orchestrator` MUST grant separate leases matching each ticket's `scope_paths` and transition `tdd_phase` (`RED -> GREEN -> REFACTOR`) via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase`.
- `workflows/wf07-checkout.json` MUST remain `<= 25` nodes (`22` nodes), keep `"active": false`, omit `instanceId`, never write `order:{id}:status = PAID`, and never `require('node:fs')` / `require('node:path')` (`lint:workflows`, `validate:workflows:deep`).
- `POST /webhook/checkout` in `WF-07` MUST remain internal to `rkb_internal` (blocked by `cloudflared` catch-all `404`), verify `X-Internal-Secret` / `X-Settlement-Secret` via SHA-256 `crypto.timingSafeEqual` against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`, and never leak secrets or `TELEGRAM_BOT_TOKEN` in logs or responses.
- `docker-compose.preprod.yml` MUST NOT publish any host `ports:` on `bot`, `hermes`, `redis`, or `n8n`, MUST place `services.bot` after `services.n8n` (preserving `hermes/tests/test_api_health.py:189`), and MUST preserve `NODE_FUNCTION_ALLOW_BUILTIN`, `STATIC_QRIS_PAYLOAD`, and `SMTP_*` entries on `services.n8n`.
- Never commit real secrets to `.env.preprod.example` or print `.env.preprod` / `/run/secrets/google-sa.json` values to stdout.
- Zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages or configurations may enter `rkb-chatbot`, and aggregate `mise run lint` / `mise run test` are prohibited.

## Review Focus

1. **Tier pricing with `harga_1kg_idr: null` vs `"0.1"` / `"0.10"` / `"0.5"` kg (`RKB-213`, Task 1):** `RKB-DRP-ASSORT` (`harga_100g_idr: 45000` or `55000`, `harga_200g_idr: null`, `harga_1kg_idr: null`) MUST price `"0.1"` / `"0.10"` kg (`qtyGrams === 100`) from `harga_100g_idr` and `"0.2"` / `"0.20"` kg (`qtyGrams === 200`) from `harga_200g_idr` while still failing closed with `PRICE_UNAVAILABLE` at `"0.5"` kg and passing `validateInvoiceRequest` on `order:{id}:meta.items` — pinned by tier-pricing tests in `workflows/tests/checkout.test.ts`.
2. **Negative group `chat_id` vs `chat_id === 0` across all 5 `WF-07` guards (`RKB-213`, Task 1):** `Validate & Reserve Stock`, `Can Notify Stock Error?`, `Compensate Rollback Order`, `Can Notify Rollback?`, AND `Render QR PNG & Caption` previously rejected `chatId <= 0`; all five MUST allow `Number.isSafeInteger(chatId) && chatId !== 0` (such as `-1001234567890`) while rejecting/suppressing `0`, booleans, and non-integers (replacing the stale `chat_id <= 0` test at `checkout.test.ts:2274-2296`) — pinned by negative group `chat_id` happy/error/rollback tests in `workflows/tests/checkout.test.ts`.
3. **Oversized `order_id` breaking Telegram 64-byte `callback_data` on `Send QRIS Photo` (`RKB-213`, Task 1):** Existing test `checkout.test.ts:1834` sends a 1100+ char `noisyOrderId`; `Render QR PNG & Caption` MUST emit `JSON.stringify({ inline_keyboard: [[{ text: "❌ Batalkan Pesanan", callback_data: "cancel:" + orderId }]] })` when `Buffer.byteLength("cancel:" + orderId, "utf8") <= 64`, and fall back to `JSON.stringify({ inline_keyboard: [] })` (never `""` or >64-byte `callback_data`) for oversized synthetic order IDs — pinned by `Send QRIS Photo` `reply_markup` + `noisyOrderId` assertions in `workflows/tests/checkout.test.ts`.
4. **`Execute Workflow Trigger` vs `Internal Checkout Webhook` response isolation (`RKB-213`, Task 1):** Calls entering via `When Called by WF-02` MUST skip `Respond 200 Checkout` / `Respond 422 Checkout Error` via `Is Webhook Request?` (`_trigger_source === "webhook"`), while `POST /webhook/checkout` MUST return `401` on invalid secret, `200` JSON ack on QRIS delivery, and `422` JSON ack on stock errors or rollback (even when `chat_id === 0` suppresses Telegram notification) — pinned by dual-trigger tests in `workflows/tests/checkout.test.ts`.
5. **Compose service ordering, remote `cloudflared` tunnel ingress, and `n8n` timezone (`RKB-216`, Tasks 2 & 3):** Inserting `bot:` between `hermes:` and `n8n:` breaks `hermes/tests/test_api_health.py:189`; also `cloudflared` runs with `--token ${CLOUDFLARE_TUNNEL_TOKEN}` (remotely managed), so local ingress YAML has zero effect unless Cloudflare Zero Trust tunnel rules are updated with anchored path regexes (`^/webhook/tg$`, `^/webhook/settlement-matching$`, `^/webhook/refresh_catalog$`) and trailing `http_status:404` — pinned by compose/test regressions in Task 2 and live `curl` checks in Task 3.

---

## File Structure

- Modify: `workflows/wf07-checkout.json` (`RKB-213`) — Add `POST /webhook/checkout` (`X-Internal-Secret` / `X-Settlement-Secret` SHA-256 `timingSafeEqual` + `200`/`401`/`422` `respondToWebhook`), `harga_100g_idr`/`harga_200g_idr`/`harga_1kg_idr` tier lookup, non-zero negative group `chat_id` support, `cancel:{order_id}` inline button on `Send QRIS Photo`, and `authentication: "serviceAccount"` on `wf07-append-sheets` (`22` nodes total, `active: false`).
- Modify: `workflows/tests/checkout.test.ts` (`RKB-213`) — Extend `runWf07` harness for `webhook` + `respondToWebhook` + `reply_markup` capture, update node count (`22`) and `chat_id === 0` vs negative group `chat_id` assertions, and add TDD tests for `/webhook/checkout` auth/ack, tier pricing (`RKB-DRP-ASSORT` `0.1`, `RKB-ARG-CIKAS` `0.1`/`0.2`/`0.5`), group `chat_id`, `cancel:{order_id}` button, and `serviceAccount`.
- Modify: `docker-compose.preprod.yml` (`RKB-216`) — Add `services.bot` (`rkb-bot-preprod`, `./bot`, `rkb_internal` + `rkb_preprod_egress`, zero host `ports:`, `/health` healthcheck) after `services.n8n`, set `GENERIC_TIMEZONE=Asia/Jakarta` and `INTERNAL_WEBHOOK_SECRET=${INTERNAL_WEBHOOK_SECRET:-}` on `n8n`, and add `bot` to `cloudflared.depends_on`.
- Modify: `.env.preprod.example` (`RKB-216`) — Document `INTERNAL_WEBHOOK_SECRET=replace-with-internal-webhook-secret` and include `bot` in the stack header comment.

---

## Wave 2 Parallel Implementation (`RKB-213`, `RKB-216` Config)

> `RKB-213` and `RKB-216` have disjoint `scope_paths` (`workflows/wf07-checkout.json` + `workflows/tests/checkout.test.ts` vs `docker-compose.preprod.yml` + `.env.preprod.example`). Execute Task 1 (`RKB-213`, after Wave 1 `RKB-212`) and Task 2 (`RKB-216` config, after Wave 1 `RKB-210`) in parallel or sequentially, then run Task 3 (`RKB-216` live deploy/cutover) once all Wave 1 + Task 1 + Task 2 deliverables are complete.

### Task 1 (`RKB-213`): `WF-07` Internal Webhook, Tier Pricing, Negative Group `chat_id`, Cancel Button & `serviceAccount`

**Files:**
- Modify: `workflows/wf07-checkout.json` (nodes `wf07-validate-reserve`, `wf07-if-notify-stock-err`, `wf07-append-sheets`, `wf07-compensate-rollback`, `wf07-if-notify-rollback`, `wf07-render-qr-png`, `wf07-send-qris-photo`; add 9 internal webhook/response nodes; wire connections)
- Modify: `workflows/tests/checkout.test.ts` (`RunWf07Options`, `RecordedTgPhoto`, `runWf07`, `RKB-206` node count & `chat_id` tests, plus new `RKB-213` test cases)

**Interfaces:**
- Consumes:
  - `POST /webhook/checkout` JSON body `{ chat_id: number, order_id: string, customer_name?: string, trace_id?: string, items: Array<{ sku: string, qty_kg: string, price_per_kg_idr?: number, nama_produk?: string, description?: string }> }` with `X-Internal-Secret` (or `X-Settlement-Secret`) header matching `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`.
  - Existing `When Called by WF-02` `executeWorkflowTrigger` payload.
  - Redis `cache:katalog_kopi` items (`{ sku, nama_produk, harga_100g_idr, harga_200g_idr, harga_1kg_idr, status_aktif }`) seeded by `WF-03` (`RKB-212`).
- Produces:
  - `POST /webhook/checkout` JSON responses: `401` (`{ ok: false, code: "RKB_CHECKOUT_UNAUTHORIZED", status: 401 }`), `200` (`{ ok: true, status: "PENDING_PAYMENT", order_id, chat_id, subtotal_idr, unique_code, total_tagihan_idr, expires_at }`), `422` (`{ ok: false, code, ... }`).
  - Telegram `sendPhoto` multipart `reply_markup`: `{"inline_keyboard":[[{"text":"❌ Batalkan Pesanan","callback_data":"cancel:<order_id>"}]]}` (guarded `<= 64` UTF-8 bytes).
  - `wf07-append-sheets` with `parameters.authentication = "serviceAccount"`.

- [ ] **Step 1 (`RED`): Lock TDD phase on `RKB-213`, extend `checkout.test.ts` harness & write failing `RKB-213` tests**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-213 --phase RED --json
```

Update `workflows/tests/checkout.test.ts`:
1. Extend `RecordedTgPhoto` with `reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> }`, and parse `form.get("reply_markup")` in `tgServer`'s `/sendPhoto` handler.
2. Extend `RunWf07Options` with `triggerMode?: "executeWorkflow" | "webhook"`, `webhookHeaders?: Record<string, string>`, and `webhookRawBody?: unknown`, and update `runWf07` to:
   - Return `webhookResponses: Array<{ statusCode: number; body: unknown }>` alongside `executedNodes` and `nodeOutputs`.
   - Start at `n8n-nodes-base.webhook` when `triggerMode === "webhook"` (emitting `{ headers: options.webhookHeaders ?? {}, body: options.webhookRawBody ?? input }`).
   - Execute `n8n-nodes-base.respondToWebhook` nodes by evaluating `node.parameters.responseBody` and `node.parameters.options.responseCode`, pushing `{ statusCode, body }` to `webhookResponses`.
3. Update `checkout.test.ts:1677` (`RKB-206 node budget...`) to assert `expect(wf.nodes).toHaveLength(22)` (`<= 25`), and update `checkout.test.ts:2274-2296` so `chat_id === 0` suppresses notices while negative group `chat_id` (`-1001234567890`) delivers `Send Stock Error`.
4. Append `describe("WF-07 Remediation (RKB-213)", ...)` tests covering all Gherkin + Review Focus cases:

```ts
test("RKB-213 invariants: wf07-append-sheets uses serviceAccount and webhook node exposes POST /webhook/checkout", () => {
  const wf = loadWorkflow();
  const sheetsNode = wf.nodes.find((n) => n.id === "wf07-append-sheets");
  expect(sheetsNode?.parameters.authentication).toBe("serviceAccount");
  const webhookNode = wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook");
  expect(webhookNode?.parameters.path).toBe("checkout");
  expect(webhookNode?.parameters.httpMethod).toBe("POST");
  expect(webhookNode?.parameters.responseMode).toBe("responseNode");
});

test("RKB-213 webhook rejects missing/invalid X-Internal-Secret with 401 without mutating stock", async () => {
  await redis.send("SET", ["stock:RKB-ARG-CIKAS", "5.00"]);
  const wf = loadWorkflow();
  for (const badHeaders of [{}, { "X-Internal-Secret": "wrong" }, { "X-Internal-Secret": "short" }]) {
    const res = await runWf07(
      wf,
      { chat_id: -1001234567890, order_id: "ORD-213-UNAUTH", items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.1" }] },
      { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-213" },
      tgMockPort,
      { triggerMode: "webhook", webhookHeaders: badHeaders, qrisMockPort },
    );
    expect(res.webhookResponses).toEqual([
      { statusCode: 401, body: { ok: false, code: "RKB_CHECKOUT_UNAUTHORIZED", status: 401 } },
    ]);
    expect(res.executedNodes).not.toContain("Validate & Reserve Stock");
  }
  expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("5.00");
});

test("RKB-213 happy path: RKB-DRP-ASSORT 0.1kg (harga_1kg_idr: null), RKB-ARG-CIKAS 0.2kg, negative group chat_id, and cancel:{order_id} button", async () => {
  await redis.send("SET", ["stock:RKB-DRP-ASSORT", "20.00"]);
  await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
  await redis.send("SET", [
    "cache:katalog_kopi",
    JSON.stringify({
      version: "2026-12-03T00:00:00.000Z",
      ttl_seconds: 300,
      source: "Katalog_Kopi",
      items: [
        { sku: "RKB-DRP-ASSORT", nama_produk: "Drip Bag Assorted", harga_100g_idr: 45000, harga_200g_idr: null, harga_1kg_idr: null, status_aktif: true },
        { sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur Natural", harga_100g_idr: 45000, harga_200g_idr: 85000, harga_1kg_idr: 250000, status_aktif: true },
      ],
    }),
  ]);

  const wf = loadWorkflow();
  const res = await runWf07(
    wf,
    {
      chat_id: -1001234567890,
      order_id: "ORD-213-TIER-01",
      customer_name: "Kafe Group",
      trace_id: "trace-213-tier",
      items: [
        { sku: "RKB-DRP-ASSORT", qty_kg: "0.1" },
        { sku: "RKB-ARG-CIKAS", qty_kg: "0.20" },
      ],
    },
    { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-213" },
    tgMockPort,
    { triggerMode: "webhook", webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-213" }, qrisMockPort },
  );

  expect(res.webhookResponses).toHaveLength(1);
  expect(res.webhookResponses[0]?.statusCode).toBe(200);
  const ack = res.webhookResponses[0]?.body as Record<string, unknown>;
  expect(ack.ok).toBe(true);
  expect(ack.subtotal_idr).toBe(130000);
  expect(ack.chat_id).toBe(-1001234567890);

  const meta = JSON.parse(String(await redis.send("GET", ["order:ORD-213-TIER-01:meta"]))) as {
    items: Array<Record<string, unknown>>;
    subtotal_idr: number;
    unique_code: number;
    total_tagihan_idr: number;
  };
  expect(meta.subtotal_idr).toBe(130000);
  expect(meta.items[0]?.subtotalIdr).toBe(45000);
  expect(meta.items[1]?.subtotalIdr).toBe(85000);
  expect(
    validateInvoiceRequest({
      invoiceNumber: "INV-ORD-213-TIER-01",
      orderId: "ORD-213-TIER-01",
      paymentTimestamp: new Date().toISOString(),
      paymentMethod: "Dynamic QRIS",
      settlementRefId: "REF-213-1",
      customerName: "Kafe Group",
      telegramHandleOrId: "-1001234567890",
      customerEmail: null,
      items: meta.items.map((it) => ({
        sku: String(it.sku),
        description: String(it.description),
        qty: Number(it.qty),
        unitPriceIdr: Number(it.unitPriceIdr),
        subtotalIdr: Number(it.subtotalIdr),
      })),
      subtotalIdr: meta.subtotal_idr,
      uniqueCode: meta.unique_code,
      grandTotalIdr: meta.total_tagihan_idr,
      settled: true,
    }).ok,
  ).toBe(true);

  expect(tgPhotos).toHaveLength(1);
  expect(tgPhotos[0]?.chat_id).toBe("-1001234567890");
  const btn = tgPhotos[0]?.reply_markup?.inline_keyboard?.[0]?.[0];
  expect(btn).toEqual({ text: "❌ Batalkan Pesanan", callback_data: "cancel:ORD-213-TIER-01" });
  expect(Buffer.byteLength(btn?.callback_data ?? "", "utf8")).toBeLessThanOrEqual(64);
});

test("RKB-213 webhook error/rollback returns 422 JSON ack and delivers rollback notice to negative group chat_id", async () => {
  await redis.send("SET", ["stock:RKB-ARG-CIKAS", "5.00"]);
  qrisMode = "error_500";
  const wf = loadWorkflow();
  const res = await runWf07(
    wf,
    {
      chat_id: -1009876543210,
      order_id: "ORD-213-RB-GRP",
      items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
    },
    makeEnv(),
    tgMockPort,
    { triggerMode: "webhook", webhookHeaders: { "X-Settlement-Secret": TEST_SETTLEMENT_SECRET }, qrisMockPort },
  );
  expect(res.webhookResponses).toHaveLength(1);
  expect(res.webhookResponses[0]?.statusCode).toBe(422);
  expect((res.webhookResponses[0]?.body as Record<string, unknown>).ok).toBe(false);
  expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("5.00");
  expect(tgMessages).toHaveLength(1);
  expect(tgMessages[0]?.chat_id).toBe(-1009876543210);
});
```

Also assert in the oversized `noisyOrderId` test (`checkout.test.ts:1834`) that `tgPhotos[0]?.reply_markup?.inline_keyboard` equals `[]` (no >64-byte `callback_data` emitted).

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd workflows && bun test tests/checkout.test.ts)`
Expected: FAIL (`serviceAccount` undefined, missing `/webhook/checkout`, `PRICE_UNAVAILABLE` on `RKB-DRP-ASSORT` `0.1` kg, negative `chat_id` rejected, `reply_markup` missing on `sendPhoto`, node count `13 != 22`).

- [ ] **Step 3 (`GREEN`): Transition to `GREEN` and update `workflows/wf07-checkout.json`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-213 --phase GREEN --json
```

Apply the following exact changes to `workflows/wf07-checkout.json`:
1. **`wf07-validate-reserve` (`Validate & Reserve Stock`):**
   - Preserve `_trigger_source: raw._trigger_source === 'webhook' ? 'webhook' : 'executeWorkflow'` on both `failResult(...)` and success output JSON.
   - Change `chatId` parsing/validation to accept `(typeof raw.chat_id === 'number' || (typeof raw.chat_id === 'string' && raw.chat_id.trim() !== ''))`, `Number.isSafeInteger(chatId) && chatId !== 0` (rejecting `0`, booleans, non-integers; allowing negative group IDs).
   - Update `parseCatalogEntry(entry)` to return `{ price100g, price200g, price1kg, name }` (from `entry.harga_100g_idr`, `entry.harga_200g_idr`, and `entry.price_per_kg_idr ?? entry.harga_1kg_idr ?? entry.price_idr ?? entry.harga_per_kg`; bare numbers populate `price1kg`), returning `null` if `entry.status_aktif === false` or if all three prices are non-positive/NaN and `!name`.
   - In item pricing loop: if inline `it.price_per_kg_idr` is positive finite, keep `Math.round((qtyGrams * Math.round(Number(it.price_per_kg_idr))) / 1000)`; else resolve from `catalogEntry`:
     - `qtyGrams === 100`: `catalogEntry.price100g` if finite `> 0`, else `Math.round((100 * Math.round(catalogEntry.price1kg)) / 1000)` if `price1kg` finite `> 0`, else `priceError = true`.
     - `qtyGrams === 200`: `catalogEntry.price200g` if finite `> 0`, else `Math.round((200 * Math.round(catalogEntry.price1kg)) / 1000)` if `price1kg` finite `> 0`, else `priceError = true`.
     - Otherwise: `Math.round((qtyGrams * Math.round(catalogEntry.price1kg)) / 1000)` if `price1kg` finite `> 0`, else `priceError = true`.
   - Set `price_per_kg_idr: Math.round((lineSubtotalIdr * 1000) / qtyGrams)` alongside `unitPriceIdr: lineSubtotalIdr` and `subtotalIdr: lineSubtotalIdr`.
2. **`wf07-if-notify-stock-err`, `wf07-compensate-rollback`, `wf07-if-notify-rollback`, `wf07-render-qr-png`:**
   - Replace `chat_id > 0` / `chatId <= 0` with `chat_id !== 0` / `chatId === 0` in all four nodes (`Number.isSafeInteger(...) && ... !== 0`).
3. **`wf07-append-sheets` (`Append Pesanan_B2B`):**
   - Set `"authentication": "serviceAccount"` inside `parameters` (matching `n8n-nodes-base.googleSheets` v4 `googleApi` credential requirements).
4. **`wf07-render-qr-png` & `wf07-send-qris-photo`:**
   - In `wf07-render-qr-png`, build `cancelCallbackData = 'cancel:' + orderId` and emit `reply_markup: Buffer.byteLength(cancelCallbackData, 'utf8') <= 64 ? JSON.stringify({ inline_keyboard: [[{ text: '❌ Batalkan Pesanan', callback_data: cancelCallbackData }]] }) : JSON.stringify({ inline_keyboard: [] })` in output `json`.
   - In `wf07-send-qris-photo` `bodyParameters.parameters`, append `{ "parameterType": "formData", "name": "reply_markup", "value": "={{ $json.reply_markup }}" }`.
5. **Add 9 internal webhook & response nodes (`22` nodes total, `<= 25`):**
   - `wf07-webhook` (`Internal Checkout Webhook`, `n8n-nodes-base.webhook` v2, `httpMethod: "POST"`, `path: "checkout"`, `responseMode: "responseNode"`, `options: { rawBody: true }`) -> `Verify Checkout Webhook`.
   - `wf07-verify-webhook` (`Verify Checkout Webhook`, `n8n-nodes-base.code` v2): check `x-internal-secret` (against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`) or fallback `x-settlement-secret` (against `$env.SETTLEMENT_SECRET || $env.INTERNAL_WEBHOOK_SECRET`) via SHA-256 `crypto.timingSafeEqual`; on mismatch emit `{ authorized: false, status: 401, code: 'RKB_CHECKOUT_UNAUTHORIZED' }`; on match parse `body` and emit `{ authorized: true, _trigger_source: 'webhook', chat_id, order_id, customer_name, trace_id, items }`.
   - `wf07-if-webhook-secret` (`Webhook Secret Valid?`, `if` v2, `={{ $json.authorized === true }}`) -> `main[0]` `Validate & Reserve Stock`, `main[1]` `Respond 401 Unauthorized`.
   - `wf07-respond-401` (`Respond 401 Unauthorized`, `respondToWebhook` v1, `responseCode: 401`, `responseBody: "={{ { \"ok\": false, \"code\": \"RKB_CHECKOUT_UNAUTHORIZED\", \"status\": 401 } }}"`).
   - `wf07-prepare-webhook-ack` (`Prepare Webhook Ack`, `code` v2) connected from `Send QRIS Photo` `main[0]`, `Can Notify Stock Error?` `main[1]`, `Send Stock Error` `main[0]` & `main[1]`, `Can Notify Rollback?` `main[1]`, `Send Rollback Notice` `main[0]` & `main[1]`. Reads `$('Validate & Reserve Stock').itemMatching(idx)?.json` (`_trigger_source === 'webhook'`), `$('Compensate Rollback Order')`, and `$('Alloc Paycode & Init Order')` to emit `{ isWebhook, ok, body }` -> `wf07-if-is-webhook` (`Is Webhook Request?`, `if` v2: `={{ $json.isWebhook === true }}`) -> `wf07-if-webhook-ok` (`Checkout Webhook Succeeded?`, `if` v2: `={{ $json.ok === true }}`) -> `wf07-respond-200` (`Respond 200 Checkout`, `respondToWebhook` v1, `responseCode: 200`, `responseBody: "={{ $json.body }}"`) / `wf07-respond-422` (`Respond 422 Checkout Error`, `respondToWebhook` v1, `responseCode: 422`, `responseBody: "={{ $json.body }}"`).

- [ ] **Step 4 (`REFACTOR`): Run `checkout.test.ts`, workflow linters, and `L0` gate**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-213 --phase REFACTOR --json
(cd workflows && bun test tests/checkout.test.ts) && mise run lint:workflows && mise run validate:workflows:deep && mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
```
Expected: All `checkout.test.ts` cases PASS (`0 fail`), `lint:workflows` exits `0` (`<= 25` nodes, `active: false`, no `instanceId`), `validate:workflows:deep` prints `✅ VALID: workflows/wf07-checkout.json`, and `tdd verify --layer L0` exits `0`.

- [ ] **Step 5: Commit `RKB-213`**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "fix(wf07): add internal /webhook/checkout, tier pricing, group chat_id, cancel button, and serviceAccount (RKB-213)"
```

---

### Task 2 (`RKB-216` Part 1): Preprod Compose `bot` Service, `GENERIC_TIMEZONE=Asia/Jakarta`, and `INTERNAL_WEBHOOK_SECRET`

**Files:**
- Modify: `docker-compose.preprod.yml:72-140`
- Modify: `.env.preprod.example:1-60`

**Interfaces:**
- Consumes: `bot/Dockerfile` and `bot/` entrypoint (`PORT=3000`, `GET /health`, `POST /webhook/tg`, Redis `rkb-redis:6379`, Hermes `http://hermes:8642`, n8n `http://n8n:5678`) created by Wave 1 `RKB-210`; existing `docker-compose.preprod.yml` assertions in `hermes/tests/test_api_health.py:186-193`, `workflows/tests/checkout.test.ts:1251-1255`, and `workflows/tests/delivery.test.ts:2612-2635`.
- Produces:
  - `services.n8n` with `- GENERIC_TIMEZONE=Asia/Jakarta` and `- INTERNAL_WEBHOOK_SECRET=${INTERNAL_WEBHOOK_SECRET:-}`.
  - `services.bot` (`container_name: rkb-bot-preprod`, `build: { context: ./bot, dockerfile: Dockerfile }`, zero `ports:`, `networks: [rkb_internal, rkb_preprod_egress]`, `/health` check on `127.0.0.1:3000`) placed after `services.n8n`.
  - `services.cloudflared` with `depends_on: [n8n, bot]`.
  - `.env.preprod.example` declaring `INTERNAL_WEBHOOK_SECRET=replace-with-internal-webhook-secret`.

- [ ] **Step 1 (`RED`): Lock TDD phase on `RKB-216` and confirm baseline assertions fail**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-216 --phase RED --json
python3 -c '
from pathlib import Path
compose = Path("docker-compose.preprod.yml").read_text()
env_ex = Path(".env.preprod.example").read_text()
assert "GENERIC_TIMEZONE=Asia/Jakarta" in compose
assert "\n  bot:\n" in compose
assert "INTERNAL_WEBHOOK_SECRET=" in env_ex
'
```
Expected: FAIL (`AssertionError` because `GENERIC_TIMEZONE`, `services.bot`, and `INTERNAL_WEBHOOK_SECRET=` are missing).

- [ ] **Step 2 (`GREEN`): Update `docker-compose.preprod.yml` and `.env.preprod.example`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-216 --phase GREEN --json
```

First inspect `bot/Dockerfile` and `bot/src/config.ts` (delivered by `RKB-210`) to confirm exact env var names (`N8N_BASE_URL`, `TELEGRAM_WEBHOOK_URL`, `PORT`, `INTERNAL_WEBHOOK_SECRET`) and health route (`/health`), then apply:
1. Update `docker-compose.preprod.yml`:
   - Under `services.n8n.environment`, add `- GENERIC_TIMEZONE=Asia/Jakarta` below `- TZ=Asia/Jakarta` and `- INTERNAL_WEBHOOK_SECRET=${INTERNAL_WEBHOOK_SECRET:-}` below `- SETTLEMENT_SECRET=${SETTLEMENT_SECRET}` (preserving `NODE_FUNCTION_ALLOW_BUILTIN`, `STATIC_QRIS_PAYLOAD`, and `SMTP_*`).
   - Add `services.bot` **after `services.n8n`** and **before `services.cloudflared`** (never between `hermes:` and `n8n:`):
     ```yaml
       bot:
         build:
           context: ./bot
           dockerfile: Dockerfile
         container_name: rkb-bot-preprod
         restart: unless-stopped
         environment:
           - NODE_ENV=staging
           - TZ=Asia/Jakarta
           - PORT=3000
           - REDIS_URL=redis://rkb-redis:6379
           - HERMES_BASE_URL=http://hermes:8642
           - N8N_BASE_URL=http://n8n:5678
           - TELEGRAM_API_BASE=${TELEGRAM_API_BASE:-https://api.telegram.org}
           - TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN}
           - TELEGRAM_WEBHOOK_SECRET=${TELEGRAM_WEBHOOK_SECRET}
           - TELEGRAM_WEBHOOK_URL=${TELEGRAM_WEBHOOK_URL:-}
           - ADMIN_CHAT_ID=${ADMIN_CHAT_ID:-}
           - INTERNAL_WEBHOOK_SECRET=${INTERNAL_WEBHOOK_SECRET:-}
           - SETTLEMENT_SECRET=${SETTLEMENT_SECRET}
           - N8N_WEBHOOK_URL=${N8N_WEBHOOK_URL:-}
         deploy:
           resources:
             limits:
               cpus: "0.50"
               memory: 256M
         networks:
           - rkb_internal
           - rkb_preprod_egress
         healthcheck:
           test: ["CMD", "bun", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
           interval: 10s
           timeout: 3s
           retries: 5
           start_period: 5s
         depends_on:
           redis:
             condition: service_healthy
           hermes:
             condition: service_started
           n8n:
             condition: service_started
     ```
     (Verify zero `ports:` on `bot`, `hermes`, `redis`, and `n8n`.)
   - Under `services.cloudflared.depends_on`, include `- n8n` and `- bot`.
2. Update `.env.preprod.example`:
   - Update line 4 comment to `# Target stack: docker-compose.preprod.yml (n8n, bot, hermes, redis, cloudflared)`.
   - Add `TELEGRAM_WEBHOOK_URL=https://staging.rkb-chatbot-hobby.my.id/webhook/tg` (or empty placeholder) under the Telegram Staging Bot block if absent, and add under `# Workers & Settlement Auth` (or internal auth section):
     ```dotenv
     # Internal service-to-service webhook auth (bot -> n8n /webhook/checkout, /webhook/cancel-order)
     # Generate via: openssl rand -hex 24
     INTERNAL_WEBHOOK_SECRET=replace-with-internal-webhook-secret
     ```

- [ ] **Step 3 (`REFACTOR`): Verify Compose syntax, container/security linters, existing compose tests, and `L0` gate**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-216 --phase REFACTOR --json
docker compose --env-file .env.preprod.example -f docker-compose.preprod.yml config --quiet
mise run lint:containers
mise run test:python
(cd workflows && bun test tests/checkout.test.ts tests/delivery.test.ts)
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
```
Expected: `docker compose config` exits `0`, `lint:containers` passes (`0` high/critical findings), `hermes/tests/test_api_health.py` + `checkout.test.ts` + `delivery.test.ts` pass, and `tdd verify --layer L0` exits `0`.

- [ ] **Step 4: Commit `RKB-216` config**

```bash
git add docker-compose.preprod.yml .env.preprod.example
git commit -m "fix(infra): wire bot service, GENERIC_TIMEZONE, and INTERNAL_WEBHOOK_SECRET in preprod compose (RKB-216)"
```

---

## Wave 2 Sequential Cutover & Live Verification (`RKB-216` Part 2)

### Task 3 (`RKB-216` Part 2): Live Preprod Cutover, `cloudflared` Ingress Hardening, `WF-01`/`WF-02` Disable & `rkb-tg-mock-dev` Stop

**Files:**
- None in git (runtime verification against `.env.preprod`, `rkb-*-preprod` Docker stack, `rkb-n8n-preprod`, Cloudflare Zero Trust Tunnel remote config, and stale `rkb-tg-mock-dev`).

**Interfaces:**
- Consumes: Wave 1 (`RKB-210`..`RKB-215`) + Wave 2 Task 1 (`RKB-213`) + Wave 2 Task 2 (`RKB-216` compose/env), `.env.preprod` (never printed to stdout).
- Produces:
  - Live `rkb-bot-preprod` healthy (`GET /health`), `rkb-hermes-preprod` healthy (`GET /ready`), `rkb-n8n-preprod` running with `GENERIC_TIMEZONE=Asia/Jakarta`, `WF-01` & `WF-02` deactivated (`active: false`), `WF-03`..`WF-07` active.
  - Restricted `cloudflared` public ingress routing strictly `/webhook/tg` -> `http://bot:3000`, `/webhook/settlement-matching` -> `http://n8n:5678`, `/webhook/refresh_catalog` -> `http://n8n:5678`, and catch-all `http_status:404`.
  - `rkb-tg-mock-dev` stopped.

- [ ] **Step 1: Ensure `.env.preprod` defines `INTERNAL_WEBHOOK_SECRET` and `TELEGRAM_WEBHOOK_URL`, boot stack, and stop `rkb-tg-mock-dev`**

Verify `INTERNAL_WEBHOOK_SECRET` and `TELEGRAM_WEBHOOK_URL` exist in `.env.preprod` without printing secrets (append defaults if absent), rebuild/recreate the preprod stack, and stop stale `rkb-tg-mock-dev`:

```bash
grep -q '^INTERNAL_WEBHOOK_SECRET=.\+' .env.preprod || printf '\nINTERNAL_WEBHOOK_SECRET=%s\n' "$(openssl rand -hex 24)" >> .env.preprod
grep -q '^TELEGRAM_WEBHOOK_URL=.\+' .env.preprod || printf 'TELEGRAM_WEBHOOK_URL=https://staging.rkb-chatbot-hobby.my.id/webhook/tg\n' >> .env.preprod
docker stop rkb-tg-mock-dev 2>/dev/null || true
docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build --force-recreate
docker compose --env-file .env.preprod -f docker-compose.preprod.yml ps
```
Expected: `rkb-redis-preprod`, `rkb-hermes-preprod`, `rkb-n8n-preprod`, `rkb-bot-preprod`, and `rkb-cloudflared-preprod` are `Up` / `healthy`; `rkb-tg-mock-dev` is not running.

- [ ] **Step 2: Sync `WF-03`..`WF-07` in `rkb-n8n-preprod` and deactivate `WF-01` & `WF-02`**

Re-import repository workflows (`workflows/wf*.json`), deactivate `WF-01` and `WF-02` (`--active=false`), activate `WF-03`..`WF-07` (`--active=true`), and verify `GENERIC_TIMEZONE=Asia/Jakarta`:

```bash
docker cp workflows/. rkb-n8n-preprod:/tmp/rkb-workflows/
docker exec rkb-n8n-preprod sh -c 'rm -f /tmp/rkb-workflows/package.json && rm -rf /tmp/rkb-workflows/tests && n8n import:workflow --separate --input=/tmp/rkb-workflows/ && rm -rf /tmp/rkb-workflows'
docker exec rkb-n8n-preprod n8n list:workflow
```
Using the listed workflow IDs from `n8n list:workflow`, deactivate `WF-01` & `WF-02` (`n8n update:workflow --id=<WF01_ID> --active=false` and `n8n update:workflow --id=<WF02_ID> --active=false`), activate `WF-03`..`WF-07` (`n8n update:workflow --id=<ID> --active=true` or `publish:workflow`), restart `n8n` if needed so webhook triggers register cleanly, and verify timezone env:

```bash
docker exec rkb-n8n-preprod printenv GENERIC_TIMEZONE
```
Expected: `Asia/Jakarta`.

- [ ] **Step 3: Restrict `cloudflared` remote tunnel ingress via Cloudflare Zero Trust**

Because `rkb-cloudflared-preprod` runs with `--token ${CLOUDFLARE_TUNNEL_TOKEN}`, update the Cloudflare Zero Trust Tunnel configuration (`PUT /accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations` via Cloudflare Zero Trust Dashboard or API/MCP) for `staging.rkb-chatbot-hobby.my.id` to this exact ordered ingress list:

```json
{
  "config": {
    "ingress": [
      { "hostname": "staging.rkb-chatbot-hobby.my.id", "path": "^/webhook/tg$", "service": "http://bot:3000" },
      { "hostname": "staging.rkb-chatbot-hobby.my.id", "path": "^/webhook/settlement-matching$", "service": "http://n8n:5678" },
      { "hostname": "staging.rkb-chatbot-hobby.my.id", "path": "^/webhook/refresh_catalog$", "service": "http://n8n:5678" },
      { "service": "http_status:404" }
    ]
  }
}
```

- [ ] **Step 4: Verify live public & internal cutover endpoints and final `L0` gate**

Run live probes (without printing secrets) plus `tdd verify --layer L0`:

```bash
docker exec rkb-bot-preprod bun -e "fetch('http://127.0.0.1:3000/health').then(async r => { console.log(r.status, await r.text()); process.exit(r.ok ? 0 : 1); })"
docker exec rkb-hermes-preprod python -c "import urllib.request; r = urllib.request.urlopen('http://127.0.0.1:8642/ready', timeout=3); print(r.status, r.read().decode())"
curl -s -o /dev/null -w "editor:%{http_code}\n" https://staging.rkb-chatbot-hobby.my.id/
curl -s -o /dev/null -w "checkout_public:%{http_code}\n" -X POST https://staging.rkb-chatbot-hobby.my.id/webhook/checkout
curl -s -o /dev/null -w "cancel_public:%{http_code}\n" -X POST https://staging.rkb-chatbot-hobby.my.id/webhook/cancel-order
curl -s -o /dev/null -w "tg_unauth:%{http_code}\n" -X POST https://staging.rkb-chatbot-hobby.my.id/webhook/tg -H 'Content-Type: application/json' -d '{"update_id":1}'
curl -s -o /dev/null -w "settle_unauth:%{http_code}\n" -X POST https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching -H 'Content-Type: application/json' -d '{}'
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
```
Expected:
- `bot` `/health` -> `200`, `hermes` `/ready` -> `200`.
- `editor:404`, `checkout_public:404`, `cancel_public:404` (`cloudflared` catch-all blocks `n8n` Editor UI and internal webhooks).
- `tg_unauth:401` (`bot:3000` enforces `X-Telegram-Bot-Api-Secret-Token`).
- `settle_unauth:401` (`n8n:5678` `WF-04` enforces `X-Settlement-Secret`).
- `tdd verify --layer L0` exits `0`.
