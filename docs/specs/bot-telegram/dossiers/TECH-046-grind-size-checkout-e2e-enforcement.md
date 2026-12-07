---
id: TECH-046
title: "End-to-End grind_size Gate Enforcement and Checkout Persistence"
feature_slug: "bot-telegram"
status: accepted
author: "architect"
origin_issue: "RKB-011, RKB-013, RKB-014"
one_way_doors: ["workflows/**"]
related_dossiers: ["TECH-031", "TECH-039", "TECH-042", "TECH-045", "TECH-047"]
created_at: "2026-12-06"
---

# TECH-046: End-to-End `grind_size` Gate Enforcement and Checkout Persistence

> **One-Way Door Notice (`[One-Way Door]`):** Modifies `workflows/wf02-intake.json` and `workflows/wf07-checkout.json` (`workflows/**`). Requires explicit `approved_one_way_doors: ["workflows/**"]` on Stage 4 `ExecutionLease`s (`TKT-024`, `TKT-027`, `TKT-029`).

---

## 1. Architectural Decisions & Invariants

1. **Canonical `GrindSize` Enum**:
   `"Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus"`.
   - `"Whole Bean"` requires no `brewing_method_confirmed` (`isCheckoutAllowed` returns `true`).
   - Any ground option (`"Giling Kasar"`, `"Giling Sedang"`, `"Giling Halus"`) requires `brewing_method_confirmed === true` before checkout delegation.
   - Changing `grind_size` resets `brewing_method_confirmed` to `false`.
2. **Zero `grind_size` Bypass on Direct Entrypoints**:
   - `order:<SKU>:<qty>` callback, `/order <SKU> <qty_kg> [grind_size]`, and `reorder:<orderId>` MUST route through `draft:{chatId}` (`OrderDraft`) and `renderOrderSummary(draft)` whenever `grind_size` is missing or `!isCheckoutAllowed(draft)`.
   - `/order <SKU> <qty_kg> [grind_size]` MAY accept an optional trailing grind size token (case-insensitive match against the 4 canonical values or alias `whole` -> `"Whole Bean"`, `kasar` -> `"Giling Kasar"`, `sedang` -> `"Giling Sedang"`, `halus` -> `"Giling Halus"`). If omitted or ground without brew confirmation, it seeds `draft:{chatId}` and renders `renderOrderSummary(draft)` instead of calling `submitCheckout`.
3. **64-Byte `callback_data` Budget Preserved**:
   - Catalog buttons keep `order:<SKU>:<qty>` (`<= 64` UTF-8 bytes); `grind_size` selection stays on `grind:<GrindSize>` (`<= 19` bytes) and `brew_confirm:true` (`17` bytes) via `draft:{chatId}`.
4. **Per-Item `grind_size` Contract**:
   - `CheckoutItem` carries optional `grind_size?: GrindSize | null` per line item so both single-item `OrderDraft` and multi-item `WF-07` / `reorder:` flows remain consistent.
5. **Legacy `order:{orderId}:meta` Backward Compatibility**:
   - `WF-07` accepts `grind_size` as optional/nullable (`undefined | null | GrindSize`).
   - `reorder:<orderId>` reading legacy `meta.items` (where `grind_size` is `undefined` or `null`) seeds `draft:{chatId}` with `grind_size: null, brewing_method_confirmed: false` and renders `renderOrderSummary(draft)` rather than bypassing `grind_size`.

---

## 2. Exact Contracts by Surface

### 2.1 `bot/` Gateway (`bot/src/redis.ts`, `bot/src/clients.ts`, `bot/src/templates.ts`, `bot/src/bot.ts`)

1. **`CheckoutItem` (`bot/src/redis.ts`)**:
   ```ts
   export interface CheckoutItem {
     sku: string;
     qty_kg: number;
     grind_size?: GrindSize | null;
   }
   ```
   - `resolveReorderItems(redis, orderId)` preserves `grind_size` when present on `meta.items[i]` and valid (`VALID_GRIND_SIZES`), otherwise leaves it `undefined`.

2. **`OrderDraft` (`bot/src/clients.ts`)**:
   ```ts
   export interface OrderDraft {
     readonly sku: string;
     readonly tier: CanonicalTier;
     readonly qty_kg?: number | null;
     readonly grind_size?: GrindSize | null;
     readonly brewing_method_confirmed: boolean;
     readonly customer_name?: string | null;
     readonly customer_email?: string | null;
     readonly shipping_address?: string | null;
     readonly confirmed: boolean;
   }
   ```
   - Helper `qtyKgToTier(qtyKg: number): CanonicalTier` maps `0.1 -> "100g"`, `0.2 -> "200g"`, `1 -> "1kg"` (fallback `"100g"` for display when custom `qty_kg` is set).
   - `draft.qty_kg ?? tierToQtyKg(draft.tier)` is used when rendering weight and building `CheckoutItem.qty_kg` on `checkout:confirm` so non-canonical `/order` weights (e.g. `0.5`) are never silently rounded.

3. **`invokeWf07Checkout` (`bot/src/clients.ts:244-261`)**:
   ```ts
   body: JSON.stringify({
     ...payload,
     items: payload.items.map((it) => ({
       sku: it.sku,
       qty_kg: String(it.qty_kg),
       ...(it.grind_size ? { grind_size: it.grind_size } : {}),
     })),
   }),
   ```

4. **`renderOrderSummary(draft)` (`bot/src/templates.ts`)**:
   - Displays `draft.qty_kg ? `${draft.qty_kg} kg` : draft.tier` so non-canonical `/order` weights display accurately.
   - Continues gating `checkout:confirm` button via `isCheckoutAllowed(draft)`.

5. **Handler Flows (`bot/src/bot.ts`)**:
   - **`order:<SKU>:<qty>`**: Seeds `draft:{chatId}` with `{ sku, tier: qtyKgToTier(qtyKg), qty_kg: qtyKg, grind_size: null, brewing_method_confirmed: false, confirmed: false }`, saves `draft:{chatId}`, and calls `safeEditOrReply(ctx, html, keyboard)` with `renderOrderSummary(draft)`.
   - **`/order <SKU> <qty_kg> [grind_size]`**:
     - Parses optional `grind_size` token (`parseGrindSizeArg`).
     - If `grind_size === "Whole Bean"`, calls `submitCheckout(ctx, [{ sku: sku.toUpperCase(), qty_kg: qtyKg, grind_size: "Whole Bean" }])`.
     - Otherwise (no `grind_size`, or ground `grind_size` needing brew confirmation), seeds `draft:{chatId}` with `{ sku: sku.toUpperCase(), tier: qtyKgToTier(qtyKg), qty_kg: qtyKg, grind_size: parsedGrind ?? null, brewing_method_confirmed: false, confirmed: false }` and replies via `replyHtml(ctx, html, keyboard)` with `renderOrderSummary(draft)`.
   - **`checkout:confirm`**:
     - Loads `draft:{chatId}` and checks `isCheckoutAllowed(draft)`.
     - Calls `submitCheckout(ctx, [{ sku: draft.sku, qty_kg: draft.qty_kg ?? tierToQtyKg(draft.tier), grind_size: draft.grind_size ?? null }], ctx.callbackQuery.id)`.
   - **`reorder:<orderId>`**:
     - Calls `resolveReorderItems(redis, prevOrderId)`.
     - If all items have a valid `grind_size` AND (`grind_size === "Whole Bean"`), proceeds to `submitCheckout(ctx, items, ctx.callbackQuery.id)` (or if single item without `"Whole Bean"` / missing `grind_size`, seeds `draft:{chatId}` from `items[0]` with `brewing_method_confirmed: false` and renders `renderOrderSummary(draft)`).

### 2.2 `WF-02` Intake (`workflows/wf02-intake.json`)

- In `Route Deterministic Command` (`delegateCheckout`, around line 240):
  - Read `grind_size` from the `session:{chat_id}` Redis hash (already fetched in `WF-02`).
  - Forward `grind_size` on `items[0]` when non-empty:
    ```js
    items: [{
      sku: pendingSku,
      qty_kg: tierInfo.qtyKg,
      ...(sessionGrindSize ? { grind_size: sessionGrindSize } : {}),
    }]
    ```
  - `Invoke WF-07 Checkout` passes `items` through to `WF-07`.

### 2.4 `WF-02` `awaiting_grind` Intake State Machine (`RKB-013`, `RKB-014`, `TKT-027`, `TKT-029`)

`workflows/wf02-intake.json` is at the `25/25` node budget; all state machine updates MUST stay inside `Route Deterministic Command` without adding n8n nodes. `Send Telegram Message` already serializes `$json.reply_markup` when present, and `Is Deterministic Reply?` routes `customer_form` / `grind_confirm_required` outputs directly to `Has Valid Chat ID?` -> `Send Telegram Message`.

1. **State Order & `evaluateCustomerGate`**:
   - Step order: `awaiting_grind` -> `awaiting_name` -> `awaiting_email` -> `awaiting_address` -> `awaiting_confirm`.
   - `evaluateCustomerGate` fetches `customer_name`, `customer_email`, `shipping_address`, `grind_size`, `brewing_method_confirmed` from `session:{chatId}`:
     - `validGrind = normGrind(rawGrind)`
     - `grindOk = Boolean(validGrind) && (validGrind === 'Whole Bean' || brewConfirmed)`
     - `nextStep = !grindOk ? 'awaiting_grind' : (!nameOk ? 'awaiting_name' : (!emailOk ? 'awaiting_email' : (!addrOk ? 'awaiting_address' : 'awaiting_confirm')))`.
   - If `session:{chatId}` already has a valid `grind_size` and `brewing_method_confirmed === true` (or `Whole Bean`), `awaiting_grind` is skipped automatically. If `validGrind` is ground (`Giling Kasar` / `Giling Sedang` / `Giling Halus`) with `brewing_method_confirmed !== true`, `stepPrompt('awaiting_grind', ...)` prompts only for `brew_confirm:true` (showing the selected grind size).
2. **Per-Order `grind_size` Reset vs. Preservation (`RKB-014`, `TKT-029`)**:
   - **MUST Reset (`grind_size = ''`, `brewing_method_confirmed = 'false'`)** in `session:{chatId}` whenever a new order starts via:
     1. `/order <SKU> <qty>` WITHOUT an explicit valid `grind_size` argument.
     2. `order:<SKU>:<qty>` inline callback.
     3. Hermes `order_draft` checkout handoff.
   - **MUST Preserve / Apply**:
     1. `/order <SKU> <qty> <grind_size>` with an explicit valid `grind_size` argument: persist `HSET session:{chatId} grind_size <validGrind> brewing_method_confirmed <validGrind === 'Whole Bean' ? 'true' : 'false'>` before calling `evaluateCustomerGate`.
     2. `checkout:edit` (`Ubah Data`): preserve existing `grind_size` and `brewing_method_confirmed` in `session:{chatId}` while resetting customer fields for re-entry.
3. **Summary & Prompt Labeling (`RKB-014`, `TKT-029`)**:
   - `stepPrompt('awaiting_confirm', ..., validGrind)`: `<b>Konfirmasi Pesanan</b>` MUST include `Grind Size: <b>${escapeHtml(validGrind || '-')}</b>` directly below `Kemasan:` (strictly `"Grind Size"`, NEVER `"Gilingan"`).
   - `stepPrompt('awaiting_name', ..., validGrind)`: `Data Pemesan (1/3)` header MUST include `Grind Size: <b>${escapeHtml(validGrind || '-')}</b>` (strictly `"Grind Size"`, NEVER `"Gilingan"`).
   - `stepPrompt('awaiting_grind', ...)`: MUST use `"Grind Size"` consistently (e.g., `<b>Pilih Grind Size</b>` and `Grind Size: <b>${escapeHtml(validGrind)}</b>` in `Konfirmasi Metode Seduh`), never `"Gilingan"`.
4. **Inline Keyboard + Text Fallback in `awaiting_grind`**:
   - `stepPrompt('awaiting_grind', sku, tier, ..., { validGrind, brewConfirmed })`:
     - When `!validGrind`: returns `reply_markup.inline_keyboard` with `grind:Whole Bean`, `grind:Giling Kasar`, `grind:Giling Sedang`, `grind:Giling Halus` (all `<= 19` UTF-8 bytes) and text explaining free-text fallback.
     - When `validGrind && validGrind !== 'Whole Bean' && !brewConfirmed`: returns `reply_markup.inline_keyboard` with `{ text: 'Konfirmasi Metode Seduh', callback_data: 'brew_confirm:true' }` (17 bytes) plus option to change grind.
   - **Callback Handlers (`isSensitiveCb` enforces `<= 64` bytes & `fromId === chatId`)**:
     - `callbackData.startsWith('grind:')`: normalizes `grind:<opsi>`; if `'Whole Bean'`, sets `grind_size = 'Whole Bean'`, `brewing_method_confirmed = 'true'`, and calls `evaluateCustomerGate`; if ground, sets `grind_size = validGrind`, `brewing_method_confirmed = 'false'`, and prompts `brew_confirm:true`.
     - `callbackData === 'brew_confirm:true'`: requires existing valid `session:{chatId}.grind_size`; sets `brewing_method_confirmed = 'true'` and calls `evaluateCustomerGate`.
   - **Free-Text Fallback (`step === 'awaiting_grind'`)**:
     - Accepts canonical/alias grind text (`"whole bean"`, `"giling kasar"`, `"giling sedang"`, `"giling halus"`, `"whole"`, `"kasar"`, `"sedang"`, `"halus"`).
     - When `validGrind` is already ground and `!brewConfirmed`, accepts `/^(ya|ok|oke|lanjut|konfirmasi|setuju)$/i` to set `brewing_method_confirmed = 'true'` and advance via `evaluateCustomerGate`.
5. **Strict Empty-Grind Rejection at `checkout:confirm` & `awaiting_confirm`**:
   - Replace `if (rawGrind && (!validGrind || ...))` with `if (!validGrind || (validGrind !== 'Whole Bean' && !brewConfirmed))`.
   - If `!validGrind` or unconfirmed ground, never call `delegateCheckout`; return `evaluateCustomerGate` (`awaiting_grind`) with inline keyboard (`reply_markup`) so the user cannot bypass `grind_size`.

### 2.5 `scripts/qa-live` Runner Contract (`TKT-028`, `TKT-030`)

- `scripts/qa-live/src/runner.ts` (`driveWf02Intake` / `UF2-05` / `UF2-06`):
  - Turn budget `8` turns to accommodate `awaiting_grind` + `brew_confirm:true` + customer fields.
  - Handle `awaiting_grind` prompts by clicking a grind button (e.g. `"Giling Sedang"` or `"Whole Bean"`) or sending text fallback, and clicking `"Konfirmasi Metode Seduh"` (`brew_confirm:true`) when prompted.
  - Assert in `UF2-05` (after `/reset_preferensi`) that the `awaiting_grind` prompt/buttons were observed before `Konfirmasi & Bayar`.
  - Assert in both `UF2-05` and `UF2-06` that the resulting `<b>Konfirmasi Pesanan</b>` summary message contains `Grind Size:` (throwing `QaError("QA_TG_TIMEOUT", ...)` if missing).

### 2.3 `WF-07` Checkout (`workflows/wf07-checkout.json`)

1. **`Validate & Reserve Stock`**:
   - Accept optional/nullable `it.grind_size`.
   - If `it.grind_size !== undefined && it.grind_size !== null && it.grind_size !== ""`:
     - Validate against `VALID_GRIND_SIZES = ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"]`.
     - If invalid, return `422` (`validationFailed = true`, `errorCode = "INVALID_GRIND_SIZE"`).
   - Include `...(grindSize ? { grind_size: grindSize } : {})` on each `resolvedItems[i]`.
2. **`Alloc Paycode & Init Order`**:
   - Persist `...(it.grind_size ? { grind_size: it.grind_size } : {})` on each element of `metaItems` written to `order:{orderId}:meta`.
3. **`Append Pesanan_B2B`**:
   - Format `items_summary` as:
     `it.grind_size ? `${it.sku} (${it.qty_kg} kg, ${it.grind_size})` : `${it.sku} (${it.qty_kg} kg)``

---

## 3. Verification Matrix

- **`TKT-023` (`bot/`)**:
  - `bun test bot/tests/` (`L1`)
  - `tsc --noEmit -p bot/tsconfig.json` (`L0`)
- **`TKT-024` (`workflows/`)**:
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json` (`L2`)
  - `mise run validate:workflows:deep`
- **`TKT-027` & `TKT-029` (`workflows/wf02-intake.json`, `workflows/tests/intake.test.ts`)**:
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json` (`L2`)
  - `mise run validate:workflows:deep`
- **`TKT-028` & `TKT-030` (`scripts/qa-live/`)**:
  - `bun test scripts/qa-live/tests/runner.test.ts` (`L3`)
