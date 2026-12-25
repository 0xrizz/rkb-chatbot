---
id: TECH-026
title: "Atomic Inventory Reservation, Redlock Mutexes & Decimal-kg Lua CAS"
category: technical-spec
status: accepted
feature_slug: inventory-reservation
domain: "inventory-reservation"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect"]
governing_tickets: ["BOT-05"]
supersedes: ["TECH-005"]
---

# TECH-026: Atomic Inventory Reservation, Redlock Mutexes & Decimal-kg Lua CAS

> **[One-Way Door]** Governs `scripts/lua/**` and `workflows/wf07-checkout.json` (`workflows/**` in `ONE_WAY_DOOR_GLOBS`). Requires explicit human approval before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 2 (`OrderLifecycle`, `US-07`).
  - Fixes prior drift in `TECH-005`:
    - Checkout workflow is **`WF-07`** (`workflows/wf07-checkout.json`), **not** `WF-03` (which is `/webhook/refresh_catalog`, `TECH-021`).
    - Checkout test suite is **`workflows/tests/checkout.test.ts`**, **not** `workflows/tests/catalog.test.ts`.
    - `order:{order_id}:status` / `order:{order_id}:meta` TTL reconciled to **`EX 86400`** (superseding `EX 1800` in old `TECH-014`).
- **Explicit Non-Goals:**
  - **Conversational Slot Extraction:** Owned by `TECH-004` (`conversational-intake`).
  - **Expiry & Cancellation Rollback Policy:** Owned by `TECH-006` (`expiry-rollback`).
  - **Hermes Direct Stock Mutation:** Excluded — only n8n `WF-07` executes Tier 2 checkout and `Pesanan_B2B` writes.

```mermaid
flowchart TD
    WF07["n8n WF-07 Checkout (TECH-027, 23 nodes)"]
    REDIS[("Redis 7.2 (noeviction + AOF)")]
    SHEETS["Google Sheets Pesanan_B2B (n8n-only write)"]

    WF07 -->|"1. SET lock:order:{id} NX PX 10000"| REDIS
    WF07 -->|"2. Sorted SET lock:inventory:{sku} NX PX 5000"| REDIS
    WF07 -->|"3. EVALSHA reserve_stock.lua (integer grams)"| REDIS
    WF07 -->|"4. ZADD active_codes & orders:pending_expiry"| REDIS
    WF07 -->|"5. Single Commit Write (PENDING_PAYMENT, async post-200)"| SHEETS
```

## 2. Architecture Decisions (MADR 4.0)

| Option | Summary | Pros | Cons | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Legacy `DECRBY` / `INCRBYFLOAT`** | Raw float math | Zero Lua | Binary float drift, no `< 0.1 kg` guard | **Rejected** |
| **Option 1: Integer-Gram Lua CAS + Sorted Redlock** | Scale `kg` to integer grams (`* 1000`), validate all SKUs before any `SET`, return `"%.2f"`, sorted SKU locks | Exact arithmetic, all-or-nothing multi-SKU, deadlock-free | Requires `EVALSHA` `-NOSCRIPT` reload handling | **Accepted** |
| **Option 2: Optimistic `WATCH`/`MULTI`** | Client retry loop | No Lua | High contention & multi-RTT | **Rejected** |

- **Rollback Path:** `git restore scripts/lua/ scripts/test-redis-lua.sh workflows/wf07-checkout.json` and flush transient `lock:*` keys.

## 3. Persistence, Lock & Lua CAS Contracts

### 3.1 Keyspace & TTL Policy

- `lock:order:{order_id}` -> `String` (`SET ... {token_uuid} NX PX 10000`, retry budget `500 ms` with `50-100 ms` jitter).
- `lock:inventory:{sku}` -> `String` (`SET ... {token_uuid} NX PX 5000`, acquired in sorted lexicographical SKU order).
- `stock:{sku}` -> `String` decimal `kg` (e.g., `"48.50"`) under `maxmemory-policy noeviction` + `appendonly yes`.
- `order:{order_id}:status` -> `String` (`PENDING_PAYMENT` | `PAID` | `CANCELLED` | `EXPIRED`), **`EX 86400`**.
- `order:{order_id}:meta` -> `Hash` (`chat_id`, `customer_name`, `customer_email`, `shipping_address`, `items`, `base_amount_idr`, `paycode`, `total_amount_idr`, `created_at`), **`EX 86400`**.
- `active_codes:{subtotal_idr}` -> `ZSET` (member `code` in `10..999`, score `expires_at_epoch = now + 1800`).
- `orders:pending_expiry` -> `ZSET` (member `order_id`, score `expires_at_epoch = now + 1800`).

### 3.2 Canonical Lua Scripts

- **`scripts/lua/reserve_stock.lua`:**
  - `KEYS[1..N]` = `stock:{sku_1} .. stock:{sku_N}`; `ARGV[1..N]` = aggregated `qty_kg` decimal strings per SKU.
  - Validate every `KEYS[i]` (`if raw == false then return { err = "SKU_NOT_FOUND" }`), reject malformed/negative/>2-decimal numbers (`INVALID_NUMBER`), parse `qty_g = math.floor(qty_kg * 1000 + 0.5)` (`if qty_g < 100 then return { err = "MIN_ORDER_0_1_KG" }`), track cumulative remaining grams for duplicate `KEYS`, and check `current_g >= qty_g` (`else return { err = "INSUFFICIENT_STOCK" }`).
  - Only after **all** `N` SKUs pass, execute `redis.call("SET", KEYS[i], string.format("%.2f", (current_g - qty_g) / 1000))` and return updated `"%.2f"` strings.
- **`scripts/lua/release_lock.lua`:**
  - `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`.
- **`scripts/lua/alloc_paycode.lua`** & **`scripts/lua/rollback_order.lua`:**
  - Atomic ZSET payment-code allocation (`10..999`, `1800s` lease) and compensating stock/paycode rollback on post-reservation failure.

### 3.3 TypeScript & JSON Schema Contract

```typescript
export type ReservationErrorCode =
  | "SKU_NOT_FOUND"
  | "MIN_ORDER_0_1_KG"
  | "INSUFFICIENT_STOCK"
  | "INVALID_NUMBER"
  | "LOCK_CONTENTION";

export interface ReservedItem {
  readonly sku: string;
  readonly deductedKg: string;
  readonly remainingKg: string;
}

export interface InventoryReservationResult {
  readonly orderId: string;
  readonly status: "PENDING_PAYMENT" | "REJECTED";
  readonly uniqueCode?: number;
  readonly expiresAtEpoch?: number;
  readonly reservedItems?: readonly ReservedItem[];
  readonly errorCode?: ReservationErrorCode;
}
```

## 4. Failure Modes & RFC 9457 Error Matrix

| Code | HTTP | Retryable? | Action |
| :--- | :--- | :--- | :--- |
| `RKB_MIN_ORDER_0_1_KG` | `400` | No (`4xx`) | Reject `< 0.1 kg` (`100g`); zero stock mutated |
| `RKB_SKU_NOT_FOUND` | `404` | No (`4xx`) | Missing `stock:{sku}` (`raw == false`); notify SKU unavailable |
| `RKB_INSUFFICIENT_STOCK` | `409` | No (`4xx`) | All-or-nothing Lua abort; offer available quantity |
| `RKB_LOCK_CONTENTION` | `409` | Yes (`409`) | Check `order:{id}:status` before retry |
| `-NOSCRIPT` | — | Yes (once) | Reload via `SCRIPT LOAD` and retry `EVALSHA` |

## 5. Security Threat Model

- **Spoofing / Tampering:** Only n8n `WF-07` holds Sheets write credentials; sorted `lock:inventory:{sku}` + atomic Lua CAS prevents negative stock and AB-BA deadlocks.
- **Elevation / Stale Lock:** Token-checked `release_lock.lua` refuses to delete another owner's mutex.
- **Info Disclosure:** Map Lua `err` strings to user-safe Indonesian replies without leaking Redis keys.

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-RES-01** | `lock:order:{order_id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`) MUST release via token-checked `release_lock.lua`. | `scripts/test-redis-lua.sh` (`L3`, port `16379`) | `BOT-05` |
| **INV-RES-02** | `reserve_stock.lua` MUST scale `kg` to integer grams, reject `< 0.1 kg`, `false` (`SKU_NOT_FOUND`), and `INVALID_NUMBER`, validate all SKUs before any `SET`, and return `"%.2f"` strings. | `scripts/test-redis-lua.sh` (`L3`, port `16379`) | `BOT-05` |
| **INV-RES-03** | `order:{order_id}:status` and `order:{order_id}:meta` MUST use `EX 86400`, and `WF-07` MUST write `PENDING_PAYMENT` to `Pesanan_B2B` exactly once per successful reservation and zero times on CAS failure. | `bun test workflows/tests/checkout.test.ts` (`L1`/`L2`) | `BOT-05` |
