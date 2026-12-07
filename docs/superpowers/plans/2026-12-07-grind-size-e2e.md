# End-to-End `grind_size` Gate, Checkout Persistence & PDF Sub-Line Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce `grind_size` (and `brewing_method_confirmed` for ground coffee) across every `bot/` order/reorder entrypoint and propagate optional `grind_size` end-to-end through `WF-02` -> `WF-07` -> `order:{orderId}:meta` -> `Pesanan_B2B` -> `WF-05` -> `workers/src/pdf` A4 invoices without breaking legacy orders or exceeding the 64-byte Telegram `callback_data` budget.

**Architecture:** Wave 1 runs three disjoint implementation slices in parallel (`TKT-023` on `bot/**`, `TKT-024` on `WF-02`/`WF-07`, and `TKT-025` on `workers/src/pdf/**`). A mandatory Cloudflare Worker deploy gate (`rkb-pdf-worker-preprod` / `env.preprod`) follows `TKT-025` before Wave 2 (`TKT-026` on `WF-05`) is dispatched or activated, because `workers/src/pdf/sanitize.ts` rejects unknown item keys with `400 RKB_INVALID_PAYLOAD` and `WF-05` fails fast in 1 attempt.

**Tech Stack:** Bun + TypeScript (`grammy`, `miniflare`), n8n JSON workflows (`workflows/`), Cloudflare Workers (`pdf-lib`, `wrangler`), Redis 7.2.

**Spec:**
- `.scratch/bot-telegram/dossiers/TECH-046-grind-size-checkout-e2e-enforcement.md`
- `.scratch/pdf-compilation/dossiers/TECH-047-grind-size-pdf-invoice-and-wf05-propagation.md`
- Tickets: `TKT-023`, `TKT-024` (`.scratch/bot-telegram/tickets/`), `TKT-025`, `TKT-026` (`.scratch/pdf-compilation/tickets/`)

## Global Constraints

- Canonical `GrindSize` enum: `"Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus"`.
- `"Whole Bean"` requires no `brewing_method_confirmed`; all ground options require `brewing_method_confirmed === true`, and changing `grind_size` resets `brewing_method_confirmed` to `false`.
- Telegram `callback_data` MUST stay `<= 64` UTF-8 bytes; never pack `grind_size` into `order:<SKU>:<qty>` buttons.
- Backward compatibility: `WF-07`, `WF-05`, and `workers/src/pdf/` MUST treat `grind_size` as optional/nullable (`undefined | null | GrindSize`) so legacy `order:{orderId}:meta` records remain `200 OK`.
- `workflows/*.json` MUST remain `<= 25` nodes and `active: false` in git; `workflows/**` and `workers/**` require `one_way_doors` approval on `ExecutionLease`.
- Deploy-order invariant: `TKT-025` MUST be deployed to `rkb-pdf-worker-preprod` (`env.preprod`) and verified **before** `TKT-026` (`WF-05`) is activated.
- Excluded stack tools: zero `happy-dom`, `vitest`, `drizzle`, or `d1`.

## Review Focus

- `/order <SKU> <qty_kg>` with non-canonical weight (e.g. `0.5`): `OrderDraft.qty_kg` must preserve `0.5` instead of snapping to `tierToQtyKg("100g")` (`0.1`). Pinned in Task 1 (`TKT-023`).
- `reorder:<orderId>` on legacy `order:{orderId}:meta` lacking `grind_size`: must seed `draft:{chatId}` with `grind_size: null` and render `renderOrderSummary` instead of bypassing `grind_size`. Pinned in Task 1 (`TKT-023`).
- `WF-07` receiving invalid non-empty `items[0].grind_size` (e.g. `"Invalid Grind"`): must fail with HTTP `422` (`INVALID_GRIND_SIZE`) without persisting `order:{orderId}:meta`, while omitted/`null` `grind_size` succeeds `200 OK`. Pinned in Task 2 (`TKT-024`).
- `workers/src/pdf` receiving empty string `grind_size: ""` or `> 32` chars: must reject with HTTP `400 RKB_INVALID_PAYLOAD`, while `null`/`undefined` returns `200 OK` and valid `grind_size` renders `Giling: <grind_size>` without truncating `DESC_MAX_WIDTH_PT = 248`. Pinned in Task 3 (`TKT-025`).
- `WF-05` receiving legacy item with `grind_size: ""` or omitted `grind_size`: must omit the `grind_size` key from `pdfPayload.items[i]` so `workers/src/pdf` never sees `""`. Pinned in Task 4 (`TKT-026`).

---

## Wave & Collision Analysis

`roadmap/cli.ts waves` currently indexes graduated Phase 2 specs under `docs/specs/*/tickets/`; `TKT-023..026` are Phase 1 tickets under `.scratch/{bot-telegram,pdf-compilation}/tickets/` (`sdd validate` passes for both features). Manual `scope_paths` collision matrix:

| Wave | Ticket | Feature | `blocked_by` | `one_way_doors` | `scope_paths` (Disjoint) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `TKT-023` | `bot-telegram` | `[]` | `[]` | `bot/src/clients.ts`, `bot/src/redis.ts`, `bot/src/templates.ts`, `bot/src/bot.ts`, `bot/tests/routing.test.ts` |
| **Wave 1** | `TKT-024` | `bot-telegram` | `[]` | `["workflows/**"]` | `workflows/wf02-intake.json`, `workflows/wf07-checkout.json`, `workflows/tests/intake.test.ts`, `workflows/tests/checkout.test.ts` |
| **Wave 1** | `TKT-025` | `pdf-compilation` | `[]` | `["workers/**"]` | `workers/src/pdf/types.ts`, `workers/src/pdf/sanitize.ts`, `workers/src/pdf/compile.ts`, `workers/tests/pdf.test.ts` |
| **Gate** | *Deploy* | `pdf-compilation` | `TKT-025` | — | Deploy `rkb-pdf-worker-preprod` (`env.preprod`) and probe `/invoice/generate` with `grind_size` |
| **Wave 2** | `TKT-026` | `pdf-compilation` | `["TKT-025"]` | `["workflows/**"]` | `workflows/wf05-delivery.json`, `workflows/tests/delivery.test.ts` |
| **L4 Gate** | *Evaluator* | Cross-feature | `TKT-025` | `planner`/`architect` only | `tests/e2e/rkb-local-flow.test.ts` (optional `planner` update post-Wave-1) + preprod E2E |

Zero `scope_paths` overlap exists in Wave 1 (`max-concurrency: 3 <= 4`) or Wave 2.

---

### Task 1 (Wave 1 — `TKT-023`): Enforce `grind_size` Gate on `order`/`reorder` and Forward `grind_size` in `bot/`

**Files:**
- Modify: `bot/src/redis.ts:123-140` (`CheckoutItem`, `resolveReorderItems`)
- Modify: `bot/src/clients.ts:18-27,244-261` (`OrderDraft`, `invokeWf07Checkout`)
- Modify: `bot/src/templates.ts:167-177` (`renderOrderSummary`)
- Modify: `bot/src/bot.ts:339-391` (`/order`, `order:`, `checkout:confirm`, `reorder:`)
- Test: `bot/tests/routing.test.ts:195-225` (note: `bot/tests/bot.test.ts` already tests `grind_size` + `brew_confirm:true` + `checkout:confirm` and does not require changes)

**Interfaces:**
- Produces: `CheckoutItem.grind_size?: GrindSize | null`, `OrderDraft.qty_kg?: number | null`, `qtyKgToTier(qtyKg: number): CanonicalTier`, `parseGrindSizeArg(raw?: string): GrindSize | null`

- [ ] **Step 1: Grant `TKT-023` lease (`RED`) and write failing tests in `bot/tests/routing.test.ts`**

Update `bot/tests/routing.test.ts:195-225` (replacing the legacy direct-bypass assertions) and add assertions covering:
1. `order:RKB-ARG-CIKAS:0.2` saves `draft:{chatId}` (`sku: "RKB-ARG-CIKAS"`, `qty_kg: 0.2`, `grind_size: null`, `brewing_method_confirmed: false`), does **not** call `WF-07 /webhook/checkout`, and renders `grind:` buttons.
2. `/order RKB-ARG-CIKAS 0.5` (omitting `grind_size`) saves `draft:{chatId}` with `qty_kg: 0.5`, `grind_size: null`, does **not** call `WF-07`, and renders `"0.5 kg"` with `grind:` buttons; `/order RKB-ARG-CIKAS 0.2 whole` proceeds directly to `WF-07` with `items[0].grind_size === "Whole Bean"`.
3. `reorder:ORD-1` on legacy `order:ORD-1:meta` (`items: [{ sku: "RKB-ARG-CIKAS", qty_kg: 0.2 }]` without `grind_size`) seeds `draft:{chatId}` with `grind_size: null` and renders `renderOrderSummary` instead of calling `WF-07`.
4. `checkout:confirm` with `draft:{chatId}` (`sku: "RKB-ARG-CIKAS"`, `tier: "200g"`, `qty_kg: 0.5`, `grind_size: "Giling Sedang"`, `brewing_method_confirmed: true`) posts `items[0]` as `{"sku": "RKB-ARG-CIKAS", "qty_kg": "0.5", "grind_size": "Giling Sedang"}` to `WF-07 /webhook/checkout`.

- [ ] **Step 2: Run tests to verify `RED` failure**

Run: `bun test bot/tests/routing.test.ts`
Expected: FAIL (direct bypass calls `WF-07` instead of seeding `draft:{chatId}`, and `invokeWf07Checkout` strips `grind_size`).

- [ ] **Step 3: Transition lease to `GREEN` and implement `TKT-023` across `bot/src/`**

1. `bot/src/redis.ts`:
   - Add `grind_size?: GrindSize | null` to `CheckoutItem` (import `type { GrindSize } from "./clients"`).
   - In `resolveReorderItems`, preserve `grind_size` on each item when it is one of `["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"]`, otherwise omit/`undefined`.
2. `bot/src/clients.ts`:
   - Add `readonly qty_kg?: number | null;` to `OrderDraft`.
   - In `invokeWf07Checkout`, map `items` as `{ sku: it.sku, qty_kg: String(it.qty_kg), ...(it.grind_size ? { grind_size: it.grind_size } : {}) }`.
3. `bot/src/templates.ts`:
   - In `renderOrderSummary(draft)`, display `draft.qty_kg ? \`${draft.qty_kg} kg\` : draft.tier` on the product line.
4. `bot/src/bot.ts`:
   - Add `qtyKgToTier(qtyKg: number): CanonicalTier` (`0.1 -> "100g"`, `0.2 -> "200g"`, `1 -> "1kg"`, fallback `"100g"`) and `parseGrindSizeArg(raw?: string): GrindSize | null` (exact case-insensitive match or alias `whole | kasar | sedang | halus`).
   - `/order <SKU> <qty_kg> [grind_size]`: if `parsedGrind === "Whole Bean"`, call `submitCheckout(ctx, [{ sku: sku.toUpperCase(), qty_kg: qtyKg, grind_size: "Whole Bean" }])`; otherwise save `draft:{chatId}` with `{ sku: sku.toUpperCase(), tier: qtyKgToTier(qtyKg), qty_kg: qtyKg, grind_size: parsedGrind ?? null, brewing_method_confirmed: false, confirmed: false }` and call `replyHtml(ctx, html, keyboard)` from `renderOrderSummary(draft)`.
   - `order:<SKU>:<qty>`: save `draft:{chatId}` with `{ sku, tier: qtyKgToTier(qtyKg), qty_kg: qtyKg, grind_size: null, brewing_method_confirmed: false, confirmed: false }` and call `safeEditOrReply(ctx, html, keyboard)` from `renderOrderSummary(draft)`.
   - `checkout:confirm`: pass `[{ sku: draft.sku, qty_kg: draft.qty_kg ?? tierToQtyKg(draft.tier), grind_size: draft.grind_size ?? null }]` to `submitCheckout`.
   - `reorder:<orderId>`: if all items have `it.grind_size === "Whole Bean"`, call `submitCheckout(ctx, items, ctx.callbackQuery.id)`; otherwise seed `draft:{chatId}` from `items[0]` (`grind_size: items[0].grind_size ?? null`, `brewing_method_confirmed: false`, `qty_kg: items[0].qty_kg`) and render `renderOrderSummary(draft)`.

- [ ] **Step 4: Transition to `REFACTOR` and run `TKT-023` verification suite**

Run:
```bash
bun test bot/tests/
tsc --noEmit -p bot/tsconfig.json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
```
Expected: All `bot/tests/` pass (including `bot/tests/bot.test.ts`), `tsc` exits 0, `L1` and `sdd validate` pass.

- [ ] **Step 5: Commit `TKT-023` and revoke lease**

```bash
git add bot/src/clients.ts bot/src/redis.ts bot/src/templates.ts bot/src/bot.ts bot/tests/routing.test.ts
git commit -m "feat(bot): enforce grind_size gate on order/reorder and forward grind_size"
```

---

### Task 2 (Wave 1 — `TKT-024`): Forward `grind_size` in `WF-02` Intake and Persist `grind_size` in `WF-07` Checkout

**Files:**
- Modify: `workflows/wf02-intake.json` (`Route Deterministic Command` `delegateCheckout`)
- Modify: `workflows/wf07-checkout.json` (`Validate & Reserve Stock`, `Alloc Paycode & Init Order`, `Append Pesanan_B2B`)
- Test: `workflows/tests/intake.test.ts`
- Test: `workflows/tests/checkout.test.ts`

**One-Way Door:** `approved_one_way_doors: ["workflows/**"]` required on `TKT-024` lease.

**Interfaces:**
- Consumes: `items[i].grind_size?: GrindSize | null` from `bot/` (`TKT-023`) and `session:{chat_id}.grind_size` in `WF-02`
- Produces: `order:{orderId}:meta` `items[*].grind_size` (optional) and `Pesanan_B2B.items_summary` formatted with optional `, <grind_size>`

- [ ] **Step 1: Grant `TKT-024` lease (`RED`, `--one-way-door "workflows/**"`) and write failing tests**

1. In `workflows/tests/intake.test.ts`: assert that when `session:12345` has `grind_size: "Giling Sedang"` and `brewing_method_confirmed: "true"`, `WF-02` `Route Deterministic Command` (`delegateCheckout`) produces `items[0].grind_size === "Giling Sedang"`.
2. In `workflows/tests/checkout.test.ts`:
   - Assert `WF-07` checkout with `items[0] = { sku: "RKB-ARG-CIKAS", qty_kg: "0.2", grind_size: "Giling Sedang" }` persists `grind_size: "Giling Sedang"` in `order:{orderId}:meta` `items[0]` and formats `Pesanan_B2B` `items_summary` containing `"RKB-ARG-CIKAS (0.2 kg, Giling Sedang)"`.
   - Assert legacy `WF-07` checkout omitting `grind_size` (or `grind_size: null`) succeeds `200 OK` and formats `"RKB-ARG-CIKAS (0.2 kg)"`.
   - Assert `WF-07` rejects `items[0].grind_size = "Invalid Grind"` with HTTP `422` (`INVALID_GRIND_SIZE`) and does not persist `order:{orderId}:meta`.

- [ ] **Step 2: Run tests to verify `RED` failure**

Run: `bun test workflows/tests/intake.test.ts workflows/tests/checkout.test.ts`
Expected: FAIL (`WF-02` omits `grind_size`; `WF-07` drops `grind_size` and accepts `"Invalid Grind"`).

- [ ] **Step 3: Transition lease to `GREEN` and update `wf02-intake.json` & `wf07-checkout.json`**

1. `workflows/wf02-intake.json` (`Route Deterministic Command` -> `delegateCheckout`):
   - Include `...(sessionGrindSize ? { grind_size: sessionGrindSize } : {})` on `items[0]`.
2. `workflows/wf07-checkout.json`:
   - `Validate & Reserve Stock`: validate optional `it.grind_size` against `["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"]` when non-empty/non-null; on invalid value set `validationFailed = true`, `errorCode = "INVALID_GRIND_SIZE"` (HTTP `422`). Include `...(grindSize ? { grind_size: grindSize } : {})` on `resolvedItems[i]`.
   - `Alloc Paycode & Init Order`: include `...(it.grind_size ? { grind_size: it.grind_size } : {})` in `metaItems` written to `order:{orderId}:meta`.
   - `Append Pesanan_B2B`: format each item as `it.grind_size ? \`${it.sku} (${it.qty_kg} kg, ${it.grind_size})\` : \`${it.sku} (${it.qty_kg} kg)\``.
   - Verify both workflows remain `<= 25` nodes and `active: false`.

- [ ] **Step 4: Transition to `REFACTOR` and run `TKT-024` verification suite**

Run:
```bash
bun test workflows/tests/intake.test.ts workflows/tests/checkout.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
```
Expected: All assertions pass, `validate:workflows:deep` exits 0, `sdd validate` passes.

- [ ] **Step 5: Commit `TKT-024` and revoke lease**

```bash
git add workflows/wf02-intake.json workflows/wf07-checkout.json workflows/tests/intake.test.ts workflows/tests/checkout.test.ts
git commit -m "feat(workflows): forward grind_size in WF-02 and persist in WF-07"
```

---

### Task 3 (Wave 1 — `TKT-025`): Accept Optional `grind_size` and Render Muted Sub-Line in PDF Worker

**Files:**
- Modify: `workers/src/pdf/types.ts:1-7` (`InvoiceLineItem`)
- Modify: `workers/src/pdf/sanitize.ts:51-57,180-211` (`ALLOWED_ITEM_KEYS`, `validateLineItem`)
- Modify: `workers/src/pdf/compile.ts:254-289` (`ROW_HEIGHT_WITH_GRIND_PT = 30`, `Giling: <grind_size>` `8 pt` `INK_MUTED` sub-line)
- Test: `workers/tests/pdf.test.ts`

**One-Way Door:** `approved_one_way_doors: ["workers/**"]` required on `TKT-025` lease.

**Interfaces:**
- Produces: `InvoiceLineItem.grind_size?: string | null` accepted by `POST /invoice/generate`

- [ ] **Step 1: Grant `TKT-025` lease (`RED`, `--one-way-door "workers/**"`) and write failing tests in `workers/tests/pdf.test.ts`**

Add tests in `workers/tests/pdf.test.ts` covering:
1. Valid `InvoiceGenerateRequest` with `items[0].grind_size = "Giling Sedang"` returns `200`, `Content-Type: application/pdf`, `%PDF-`, and compiled PDF contains `"Giling: Giling Sedang"` without truncating the primary item line (`DESC_MAX_WIDTH_PT = 248`).
2. Legacy payload omitting `grind_size` or passing `grind_size: null` returns `200 OK`.
3. Invalid `grind_size: ""` (empty string) or `grind_size` > 32 chars returns `400` with `RKB_INVALID_PAYLOAD`.
4. Multi-item pagination with `grind_size` advances `y` by `30 pt` per grind row and triggers continuation pages before `MIN_ITEM_Y = 220`.

- [ ] **Step 2: Run tests to verify `RED` failure**

Run: `bun test workers/tests/pdf.test.ts`
Expected: FAIL (`400 RKB_INVALID_PAYLOAD` because `"grind_size"` is not in `ALLOWED_ITEM_KEYS`).

- [ ] **Step 3: Transition lease to `GREEN` and update `workers/src/pdf/`**

1. `workers/src/pdf/types.ts`: add `readonly grind_size?: string | null;` to `InvoiceLineItem`.
2. `workers/src/pdf/sanitize.ts`:
   - Add `"grind_size"` to `ALLOWED_ITEM_KEYS`.
   - In `validateLineItem`: if `rawItem.grind_size !== undefined && rawItem.grind_size !== null`, require `isBoundedString(rawItem.grind_size, 1, 32)`, else return ``items[${index}].grind_size must be a string of length 1..32 or null``. Include `...(rawItem.grind_size ? { grind_size: rawItem.grind_size } : {})` (or `null` if `null`) on returned `InvoiceLineItem`.
3. `workers/src/pdf/compile.ts`:
   - Keep `fitTextToWidth("${sku} - ${description}", fontRegular, 9.5, DESC_MAX_WIDTH_PT)` untouched.
   - When `item.grind_size` is non-empty after `sanitizeWinAnsi(item.grind_size)`: draw `fitTextToWidth(\`Giling: ${grindText}\`, fontRegular, 8, DESC_MAX_WIDTH_PT)` at `x: MARGIN_LEFT, y: y - 11, size: 8, font: fontRegular, color: INK_MUTED`, and decrement `y` by `ROW_HEIGHT_WITH_GRIND_PT = 30` (instead of `ROW_HEIGHT_PT = 22`).

- [ ] **Step 4: Transition to `REFACTOR` and run `TKT-025` verification suite**

Run:
```bash
bun test workers/tests/pdf.test.ts
mise x bun -- bun .agents/scripts/edge/cli.ts check
(cd workers/src/pdf && npx wrangler deploy --dry-run --env preprod)
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
```
Expected: All PDF tests pass, `edge check` passes, `wrangler deploy --dry-run` succeeds, `L2` and `sdd validate` pass.

- [ ] **Step 5: Commit `TKT-025` and revoke lease**

```bash
git add workers/src/pdf/types.ts workers/src/pdf/sanitize.ts workers/src/pdf/compile.ts workers/tests/pdf.test.ts
git commit -m "feat(pdf): accept optional grind_size and render muted sub-line"
```

---

### Deploy Gate (Between Wave 1 and Wave 2): Deploy `rkb-pdf-worker-preprod` (`pdf-staging`)

> **CRITICAL:** Do NOT dispatch `TKT-026` (or activate `WF-05` in preprod) until `TKT-025` is deployed to `rkb-pdf-worker-preprod` (`env.preprod`).

- [ ] **Step 1: Deploy PDF Worker to preprod**

Run from `workers/src/pdf/`:
```bash
npx wrangler deploy --env preprod
```
- [ ] **Step 2: Probe live `pdf-staging` endpoint with `grind_size`**

Verify `POST https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate` with `items[0].grind_size = "Giling Sedang"` returns `200` (`application/pdf`, `%PDF-`).

---

### Task 4 (Wave 2 — `TKT-026`, `blocked_by: ["TKT-025"]`): Propagate Optional `grind_size` in `WF-05` Delivery

**Files:**
- Modify: `workflows/wf05-delivery.json` (`Init Context & Claim TG Lock`)
- Test: `workflows/tests/delivery.test.ts`

**One-Way Door:** `approved_one_way_doors: ["workflows/**"]` required on `TKT-026` lease.

**Interfaces:**
- Consumes: `order:{order_id}:meta` `items[*].grind_size` (from `WF-04` / `WF-07`) and `TKT-025` `InvoiceLineItem.grind_size`

- [ ] **Step 1: Grant `TKT-026` lease (`RED`, `--one-way-door "workflows/**"`) and write failing tests in `workflows/tests/delivery.test.ts`**

Add tests in `workflows/tests/delivery.test.ts` covering:
1. PAID order in `WF-05` with `items[0].grind_size = "Giling Sedang"` sets `pdfPayload.items[0].grind_size === "Giling Sedang"` and includes the item/grind summary in `tgCaption` (HTML-escaped) and `emailHtml` (HTML-escaped).
2. Legacy PAID order where `items[0]` omits `grind_size` or has `grind_size: ""` / `null` omits the `grind_size` key from `pdfPayload.items[0]` completely.

- [ ] **Step 2: Run tests to verify `RED` failure**

Run: `bun test workflows/tests/delivery.test.ts`
Expected: FAIL (`pdfPayload.items[0]` drops `grind_size` and captions lack item/grind summary).

- [ ] **Step 3: Transition lease to `GREEN` and update `workflows/wf05-delivery.json`**

In `Init Context & Claim TG Lock`:
- Map `input.items` preserving `...(rawGrind ? { grind_size: rawGrind.slice(0, 32) } : {})` where `rawGrind = typeof it?.grind_size === 'string' ? it.grind_size.trim() : ''`.
- Build `itemSummary` from `items` (`it.grind_size ? \`${it.description} [${it.grind_size}]\` : it.description`) and render it (escaped) in `tgCaption` and `emailHtml` when non-empty.
- Verify `workflows/wf05-delivery.json` remains `<= 25` nodes and `active: false`.

- [ ] **Step 4: Transition to `REFACTOR` and run `TKT-026` verification suite**

Run:
```bash
bun test workflows/tests/delivery.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
```
Expected: All delivery tests pass, `validate:workflows:deep` exits 0, `L2` and `sdd validate` pass.

- [ ] **Step 5: Commit `TKT-026` and revoke lease**

```bash
git add workflows/wf05-delivery.json workflows/tests/delivery.test.ts
git commit -m "feat(workflows): propagate optional grind_size in WF-05 delivery"
```

---

### Task 5 (L4 Evaluator Gate — `planner` / `architect` Only): Local Miniflare & Preprod E2E Verification

**Note on `bot/tests/bot.test.ts` and `tests/e2e/**`:**
- `bot/tests/bot.test.ts:192-214,352-405` already exercises `renderOrderSummary`, `grind:Giling Sedang`, `brew_confirm:true`, and `checkout:confirm`. No changes to `bot/tests/bot.test.ts` are needed.
- `tests/e2e/rkb-local-flow.test.ts:111-119` (Miniflare PDF test) and `tests/e2e/rkb-preprod-e2e.test.ts:249-257` (Group 4 `pdf-staging` test) currently send `items[0]` without `grind_size`. Because `tests/e2e/**` is locked to `planner`/`architect` (`evaluateTestsE2eLock`), keep `tests/e2e/**` untouched during Wave 1/Wave 2 `implementer` leases, then in `planner` mode after `TKT-025` & `TKT-026` land:
  1. Optionally add `grind_size: "Giling Sedang"` to `tests/e2e/rkb-local-flow.test.ts:111-119` (or a dedicated second item) and run `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L4`.
  2. Run `tests/e2e/rkb-preprod-e2e.test.ts` against `pdf-staging` and `scripts/qa-live` against preprod n8n + Telegram to verify full E2E `grind_size` persistence (`Pesanan_B2B` + PDF `Giling: <grind_size>`).
