---
id: TECH-008
title: "Mandatory Buyer-Info Checkout Gate, grind_size FSM, /reset_preferensi & WF Bridge"
status: accepted
feature_slug: bot-telegram
last_updated: 2026-12-25
supersedes: [TECH-027, TECH-029, TECH-046, TECH-057, TECH-060]
---

# TECH-008: Mandatory Buyer-Info Checkout Gate, `grind_size` FSM, `/reset_preferensi` & WF Bridge

> **Note:** Consolidates `TECH-027`, `TECH-029`, `TECH-046`, `TECH-057`, and `TECH-060`. **Conflict resolution:** `TECH-060`'s rule forbidding any post-`WF-07` edit in `submitCheckout` is **superseded** by `TECH-009` (`INV-CB-06`), which updates the checkout message in-place via `safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")` with no separate trailing `"Pesanan diterima!"` text message.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - In production (`BOT_MODE=webhook`), `POST /webhook/tg` routes directly to `bot:3000`, bypassing `workflows/wf02-intake.json`.
  - Governs the complete sequential checkout gate (`awaiting_grind -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm -> delegated`) in `bot/` (`bot/src/clients.ts`, `bot/src/templates.ts`, `bot/src/bot.ts`, `bot/src/redis.ts`), deterministic `/reset_preferensi`, live stock read-boundary overlay, and legacy `WF-02` Task Runner compatibility.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `WF-03` or Google Sheets:** Zero-Write Sheets invariant remains strict; `rkb_catalog` and `bot/` overlay live `stock:<SKU>` at read time.
  - **Changing `WF-05` or `workers/src/pdf/`:** Already forward `customer_email` and `shipping_address` when present in `order:${orderId}:meta`.

```mermaid
stateDiagram-v2
    [*] --> awaiting_grind: /order | order:SKU:tier | reorder | order_draft
    awaiting_grind --> awaiting_name: Grind & Brew OK (name missing)
    awaiting_grind --> awaiting_email: Grind & Brew OK (name OK, email missing)
    awaiting_grind --> awaiting_address: Grind & Brew OK (name+email OK, address missing)
    awaiting_grind --> awaiting_confirm: Grind & Brew OK + all buyer info valid
    awaiting_name --> awaiting_email: Valid customer_name
    awaiting_email --> awaiting_address: Valid customer_email
    awaiting_address --> awaiting_confirm: Valid shipping_address
    awaiting_confirm --> delegated: checkout:confirm [isCheckoutAllowed == true]
    awaiting_confirm --> awaiting_name: checkout:edit (preserve grind_size)
    awaiting_confirm --> [*]: checkout:cancel (clear pending, keep buyer profile)
    awaiting_grind --> [*]: /cancel or /reset_preferensi
    delegated --> [*]
```

## 2. Architecture Decisions (MADR 4.0)

1. **Canonical `GrindSize` & Irreversibility Gate:**
   - `"Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus"`.
   - `"Whole Bean"` requires no `brewing_method_confirmed`. Ground profiles (`"Giling Kasar"`, `"Giling Sedang"`, `"Giling Halus"`) require `brewing_method_confirmed === true`. Changing `grind_size` resets `brewing_method_confirmed` to `false`.
   - Alias parsing for `/order <SKU> <qty_kg> [grind_size]` and free-text fallback: `whole -> "Whole Bean"`, `kasar -> "Giling Kasar"`, `sedang -> "Giling Sedang"`, `halus -> "Giling Halus"`.
2. **Per-Order `grind_size` Reset vs. Preservation:**
   - **Reset** (`grind_size = null`, `brewing_method_confirmed = false`) on new order via `/order <SKU> <qty>` without explicit grind, `order:<SKU>:<tier>` callback, or Hermes `order_draft`.
   - **Preserve** on `/order <SKU> <qty> <grind_size>` (with explicit valid grind) and `checkout:edit`.
   - **Legacy `order:{orderId}:meta` Compatibility:** `reorder:<orderId>` reading items without `grind_size` seeds `draft:{chatId}` with `grind_size: null, brewing_method_confirmed: false` and enters `renderOrderSummary(draft)`.
3. **Mandatory Buyer-Info Gate (`draft:{chatId}`):**
   - `customer_name`: `trimmed.length >= 2 && trimmed.length <= 100`.
   - `customer_email`: `trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)`.
   - `shipping_address`: `trimmed.length >= 5 && trimmed.length <= 500`.
   - `bot.on("message:text")` intercepts `awaiting_name`, `awaiting_email`, and `awaiting_address` **before** `checkHermesBreaker` / `callHermesChat`; buyer-info turns never go to Hermes `:8642`.
   - `/order <SKU> <qty> whole` and `reorder:<orderId>` MUST NOT bypass `isCheckoutAllowed(draft)`; if buyer info is incomplete, persist `draft:{chatId}` with `checkout_step: nextMissingStep(draft)`.
4. **Mandatory `awaiting_confirm` Summary (New + Returning Users) & 3 Inline Buttons:**
   - Always pause at `awaiting_confirm` for **both new and returning users** across all checkout entrypoints.
   - Summary displays `nama_produk` (with `sku` fallback), `tier`/`qty_kg`, tier price (`harga_100g_idr`/`harga_200g_idr`/`harga_1kg_idr`), `Grind Size: <b>...</b>` (strictly `"Grind Size"`, NEVER `"Gilingan"`), `Nama`, `Email`, and `Alamat` (all HTML-escaped).
   - 3 inline buttons (`<= 64` bytes): `Konfirmasi & Bayar QRIS` (`checkout:confirm`, 16B — **omitted** unless `isCheckoutAllowed(draft)`), `Ubah Data Pengiriman` (`checkout:edit`, 13B — preserves `grind_size`), `Batal` (`checkout:cancel`, 15B — clears pending SKU/tier/step while keeping buyer profile data).
   - Also accept affirmative text `/^(ya|ok|oke|lanjut|konfirmasi|setuju)$/i` at `awaiting_confirm` (when `isCheckoutAllowed(draft)`) and during unconfirmed ground `awaiting_grind`.
5. **Deterministic `/reset_preferensi`:**
   - Registered via `bot.command("reset_preferensi", ...)` **before** `bot.on("message:text", ...)` and listed in `PUBLIC_COMMANDS`.
   - Atomically `INCR rkb:epoch:{chatId}`, calls `clearOrderDraft(redis, chatId)`, calls `redis.del(\`rkb:pref:${chatId}\`)`, and replies deterministically in `< 50 ms` with `0` Hermes `:8642` calls.
6. **Live Stock Read-Boundary Overlay & Canonical Tiers:**
   - `rkb_lookup_catalog` and `bot/` read `stok_tersedia_kg` (with `stok` fallback) from `cache:katalog_kopi` and overlay live `MGET stock:<SKU>`, failing closed to `0.0` kg when a key is absent in Redis.
   - Canonical tiers are `100g` (`0.1`), `200g` (`0.2`), `1kg` (`1`). Reject non-canonical tiers (no silent `std -> 0.25` fallback).
7. **Legacy `WF-02` Task Runner VM Compatibility (`<= 25` nodes):**
   - Inside `@n8n/task-runner` `node:vm`, `fetch` and `AbortSignal` are undefined. Code nodes in `workflows/wf02-intake.json` (`wf02-route-deterministic` calling `WF-06 /webhook/cancel-order` and `wf02-log-error` calling Telegram) MUST use `this.helpers.httpRequest({ method: 'POST', url, headers, body, json: true, timeout: 5000, returnFullResponse: true, ignoreHttpStatusErrors: true })`.
   - `WF-02` `Invoke WF-07 Checkout` uses `WF07_CHECKOUT_WORKFLOW_ID` with `continueErrorOutput` routed to `Log Delivery Error` (`wf02-log-err`).
8. **Post-`WF-07` Ack Resolution (`TECH-060` vs `TECH-063`):**
   - `submitCheckout` clears `draft:{chatId}` and calls `safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")` (see `TECH-009` `INV-CB-06`). It does **not** send a separate trailing `"Pesanan diterima!"` text message.

## 3. Interface & Schema Contracts

### 3.1 `OrderDraft` & `Wf07CheckoutPayload` (`bot/src/clients.ts`)

```typescript
export type CanonicalTier = "100g" | "200g" | "1kg";
export type GrindSize = "Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus";
export type CheckoutStep =
  | "awaiting_grind"
  | "awaiting_name"
  | "awaiting_email"
  | "awaiting_address"
  | "awaiting_confirm";

export interface CheckoutItem {
  readonly sku: string;
  readonly qty_kg: number;
  readonly grind_size?: GrindSize | null;
}

export interface OrderDraft {
  readonly sku: string;
  readonly tier: CanonicalTier;
  readonly qty_kg?: number | null;
  readonly grind_size?: GrindSize | null;
  readonly brewing_method_confirmed: boolean;
  readonly customer_name?: string | null;
  readonly customer_email?: string | null;
  readonly shipping_address?: string | null;
  readonly checkout_step?: CheckoutStep;
  readonly confirmed: boolean;
}

export interface Wf07CheckoutPayload {
  readonly order_id: string;
  readonly chat_id: number;
  readonly customer_name: string;
  readonly customer_email: string;
  readonly shipping_address: string;
  readonly items: readonly CheckoutItem[];
  readonly callback_query_id?: string;
}
```

- `invokeWf07Checkout` maps `items` with `qty_kg: String(it.qty_kg)` and omits `grind_size` when absent.
- `qtyKgToTier(qtyKg)`: `0.1 -> "100g"`, `0.2 -> "200g"`, `1 -> "1kg"` (display fallback `"100g"` when custom `qty_kg` is set; `draft.qty_kg ?? tierToQtyKg(draft.tier)` prevents silent rounding).
- `WF-07` (`workflows/wf07-checkout.json`) persists `customer_email`, `shipping_address`, and optional `grind_size` into `order:${orderId}:meta` (returning `422 INVALID_GRIND_SIZE` for invalid non-empty `grind_size`) and formats `Append Pesanan_B2B` `items_summary` as `sku (qty kg, grind_size)`.

### 3.2 `nextMissingStep(draft)` Priority

1. `!draft.grind_size` -> `"awaiting_grind"`
2. `draft.grind_size !== "Whole Bean" && !draft.brewing_method_confirmed` -> `"awaiting_grind"`
3. `!isValidCustomerName(draft.customer_name)` -> `"awaiting_name"`
4. `!isValidCustomerEmail(draft.customer_email)` -> `"awaiting_email"`
5. `!isValidShippingAddress(draft.shipping_address)` -> `"awaiting_address"`
6. Otherwise -> `"awaiting_confirm"`

### 3.3 `ResetPreferensiResult`

```typescript
export interface ResetPreferensiResult {
  readonly chatId: number;
  readonly nextEpoch: number;
  readonly clearedDraft: boolean;
  readonly clearedPref: boolean;
}
```

### 3.4 `scripts/qa-live` Runner Parity

- `driveWf02Intake` uses an `8`-turn budget to cover `awaiting_grind` + `brew_confirm:true` + buyer-info steps.
- `UF2-05` asserts `awaiting_grind` prompt/buttons appear after `/reset_preferensi`; both `UF2-05` and `UF2-06` assert `<b>Konfirmasi Pesanan</b>` contains `Grind Size:`.

## 4. Security & Failure Modes

| Failure Mode / Threat | Mitigation |
| :--- | :--- |
| HTML injection in `customer_name` / `shipping_address` | Escape all buyer fields via `escapeTelegramHtml` before rendering |
| Oversized buyer input | Enforce `name <= 100`, `email <= 254`, `address <= 500` |
| Direct `/order ... whole` or `reorder:` bypass | Both route through `isCheckoutAllowed(draft)` before `submitCheckout` |
| Unconfirmed `/batal` cancels active order | Two-step `/batal` -> `Ya, Batalkan` (`cancel:<order_id>`) confirming `chat_id` ownership |
| `fetch` missing inside n8n Task Runner VM | Use `this.helpers.httpRequest`; shadow `fetch = undefined` & `AbortSignal = undefined` in `workflows/tests/intake.test.ts` |
| `WF-07` `422` / `5xx` error | Surface error; preserve `draft:{chatId}` for retry |
| Stale/missing `stock:<SKU>` in Redis | Fail closed to `0.0` kg |

## 5. Normative Invariants & Verification Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer |
| :--- | :--- | :--- |
| **INV-CHK-01** | `isCheckoutAllowed(draft)` MUST return `false` unless `grind_size`, `brewing_method_confirmed` (if ground), `customer_name`, valid `customer_email`, and `shipping_address` are all present and valid. | `L1` (`bot/tests/bot.test.ts`) |
| **INV-CHK-02** | `bot.on("message:text")` MUST intercept `awaiting_name`, `awaiting_email`, and `awaiting_address` before Hermes `:8642` and advance `draft:{chatId}` deterministically. | `L1` (`bot/tests/routing.test.ts`) |
| **INV-CHK-03** | All checkout entrypoints (`order:`, `/order`, `reorder:`, Hermes `order_draft`) MUST enforce the mandatory `awaiting_confirm` summary (new + returning users) with `Grind Size:` labeling and 3 buttons (`checkout:confirm`, `checkout:edit` preserving `grind_size`, `checkout:cancel` preserving buyer profile). | `L1` (`bot/tests/bot.test.ts`, `routing.test.ts`) |
| **INV-CHK-04** | `invokeWf07Checkout` MUST include `customer_name`, `customer_email`, `shipping_address`, and per-item `grind_size` when present; `WF-07` validates `grind_size` and persists all fields in `order:{orderId}:meta`. | `L1` / `L2` (`bot/tests/`, `workflows/tests/checkout.test.ts`) |
| **INV-CHK-05** | `/reset_preferensi` MUST be registered before `bot.on("message:text")` and in `PUBLIC_COMMANDS`, atomically `INCR rkb:epoch:{chatId}`, clear `draft:{chatId}` and `rkb:pref:{chatId}`, reply in `< 50 ms`, and make `0` Hermes calls. | `L1` (`bot/tests/bot.test.ts`, `routing.test.ts`) |
| **INV-CHK-06** | Legacy `WF-02` Code nodes (`<= 25` nodes) MUST use `this.helpers.httpRequest` (never bare `fetch`/`AbortSignal`) and route `WF-07` errors via `continueErrorOutput` to `wf02-log-err`. | `L0` / `L2` (`validate:workflows:deep`, `workflows/tests/intake.test.ts`) |
