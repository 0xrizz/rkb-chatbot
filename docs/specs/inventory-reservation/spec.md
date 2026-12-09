---
title: Inventory Reservation Specification
feature_slug: inventory-reservation
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-07"
approved_dossiers:
  - TECH-005-inventory-reservation.md
  - TECH-014-wf07-checkout-lua-reservation.md
  - TECH-058-wf07-buyer-info-fail-closed.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-09
version: 1.0.3
verified_commit: 74d53e88370fe08f6d525f4030176d131ccf1097
last_updated: 2026-12-09
---
# Living Spec: Inventory Reservation

> **Lifecycle Status: DRAFT (Re-opened for Fail-Closed Buyer Metadata Validation in `WF-07`)**
> Staged at `.scratch/inventory-reservation/spec.draft.md`
> Graduates to `docs/specs/inventory-reservation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature inventory-reservation --json`

## 1. Purpose & Architecture Overview

Provide atomic, all-or-nothing multi-SKU inventory reservation using integer-gram scaled Redis Lua CAS (`scripts/lua/reserve_stock.lua`), invoked by `WF-07` (`workflows/wf07-checkout.json`), alongside unique paycode allocation, fail-closed buyer metadata validation, and a single `PENDING_PAYMENT` commit write to `Pesanan_B2B`.

- **Atomic Lua CAS (`scripts/lua/reserve_stock.lua`)**: Scales decimal `kg` to integer grams (`math.floor(x * 1000 + 0.5)`), rejects `< 100g` (`MIN_ORDER_0_1_KG`), rejects missing keys (`raw_stock == false` -> `SKU_NOT_FOUND`), rejects malformed/negative/>2-decimal inputs (`INVALID_NUMBER`), tracks cumulative remaining grams for duplicate `KEYS`, validates all `KEYS` before any `SET`, and returns `string.format("%.2f", new_g / 1000)`.
- **`WF-07` Checkout Reservation (`workflows/wf07-checkout.json`)**: `wf07-validate-reserve` validates required checkout inputs (including non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address` — failing closed with `INVALID_INPUT` before stock deduction), embeds `reserve_stock.lua` (`EMBEDDED_RESERVE_LUA`), executes via `EVALSHA` with `NOSCRIPT -> SCRIPT LOAD` recovery, and resolves `cache:katalog_kopi` pricing. Single-threaded Redis Lua provides atomic multi-SKU reservation without `lock:inventory:*` Redlock overhead, and `WF-07` relies on unique generated `order_id`s per checkout without a separate `lock:order:{order_id}` mutex.
- **Single `Pesanan_B2B` Commit (`wf07-alloc-paycode`, `wf07-append-sheets`)**: Writes `order:${orderId}:status` (`PENDING_PAYMENT`, `EX 86400`), `order:${orderId}:meta` (`EX 86400`), `ZADD orders:pending_expiry`, `HSET session:${chatId} order_id`, and performs one `append` to `Pesanan_B2B` with `status: "PENDING_PAYMENT"` and `status_pesanan: "PENDING_PAYMENT"`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Atomic Decimal-kg Stock Reservation & `< 0.1 kg` Guard
- **Actor**: `n8n WF-07 Checkout`
- **Acceptance Scenarios**:
  1. **Given** `stock:RKB-ARG-CIKAS` is `"48.50"`, **When** `reserve_stock.lua` deducts `"0.2"` (`200g`), **Then** `stock:RKB-ARG-CIKAS` becomes `"48.30"` and the script returns `"48.30"`.
  2. **Given** a requested deduction of `"0.05"` (`50g < 0.1 kg`), **When** `reserve_stock.lua` executes, **Then** it rejects with `MIN_ORDER_0_1_KG` and leaves `stock:{sku}` unchanged.
  3. **Given** `stock:RKB-UNKNOWN` does not exist (`raw_stock == false`), **When** `reserve_stock.lua` executes, **Then** it rejects with `SKU_NOT_FOUND`.

### Story 2 (P1): Fail-Closed Buyer Metadata Validation in `WF-07`
- **Actor**: `n8n WF-07 Checkout`
- **Acceptance Scenarios**:
  1. **Given** a `WF-07` checkout payload missing `customer_name`, `customer_email`, or `shipping_address` (or with blank/invalid `customer_email`), **When** `wf07-validate-reserve` runs, **Then** it rejects immediately with `errorCode: "INVALID_INPUT"` (`stockReserved: false`), never defaults `customer_name` to `'Pelanggan RKB'` or `customer_email`/`shipping_address` to `''`, and leaves `stock:{sku}` and `Pesanan_B2B` untouched.
  2. **Given** a `WF-07` checkout payload with non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address`, **When** `wf07-validate-reserve` runs, **Then** it reserves stock and propagates all three fields to `order:${orderId}:meta` and `Pesanan_B2B`.

### Story 3 (P2): Multi-SKU All-or-Nothing Reservation & Single `Pesanan_B2B` Commit
- **Actor**: `n8n WF-07 Checkout`
- **Acceptance Scenarios**:
  1. **Given** SKU 1 has sufficient stock and SKU 2 has insufficient stock, **When** `reserve_stock.lua` executes across both `KEYS`, **Then** it returns `INSUFFICIENT_STOCK` and deducts `0` grams from SKU 1.
  2. **Given** `reserve_stock.lua` and `alloc_paycode.lua` both succeed, **When** `WF-07` commits, **Then** it adds `order_id` to `orders:pending_expiry` and appends one `PENDING_PAYMENT` row to `Pesanan_B2B`; on Lua failure, zero rows are written.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Integer-Gram Lua CAS & `< 0.1 kg` Guard
`scripts/lua/reserve_stock.lua` SHALL scale decimal `kg` values to integer grams (`math.floor(x * 1000 + 0.5)`), reject `< 100g` (`MIN_ORDER_0_1_KG`), missing keys (`SKU_NOT_FOUND`), malformed numbers (`INVALID_NUMBER`), or insufficient stock (`INSUFFICIENT_STOCK`) before any `SET`, and return `string.format("%.2f", ...)`.

```gherkin
Scenario: Decimal kg Lua CAS deducts grams and rejects sub-100g deltas
  Given Redis key "stock:RKB-ARG-CIKAS" has value "48.50"
  When reserve_stock.lua deducts "0.2"
  Then "stock:RKB-ARG-CIKAS" is updated to "48.30"
  And a subsequent deduction of "0.05" is rejected with "MIN_ORDER_0_1_KG"
```

### Requirement: [REQ-002] Single Commit Write to `Pesanan_B2B` via `WF-07`
When `WF-07` completes `reserve_stock.lua` and `alloc_paycode.lua`, it SHALL register the order in `orders:pending_expiry` and perform a single `PENDING_PAYMENT` commit write to `Pesanan_B2B`.

```gherkin
Scenario: Single Pesanan_B2B commit write on successful reservation
  Given WF-07 reserves "1.0" kg of "RKB-ARG-CIKAS" for order "ORD-1001"
  And unique code 42 is allocated in ZSET "active_codes:125000"
  When WF-07 commits the reservation
  Then "ORD-1001" is added to "orders:pending_expiry"
  And Pesanan_B2B receives exactly one append with status "PENDING_PAYMENT"
```

### Requirement: [REQ-003] Fail-Closed Buyer Metadata Validation in `WF-07`
`WF-07` (`wf07-validate-reserve` in `workflows/wf07-checkout.json`) SHALL require non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address` on every checkout invocation, and SHALL reject missing or invalid values with `INVALID_INPUT` prior to `reserve_stock.lua` execution without silent fallback defaults (`'Pelanggan RKB'` or `''`).

```gherkin
Scenario: WF-07 rejects checkout missing buyer info with INVALID_INPUT
  Given a WF-07 checkout request with empty customer_email or missing shipping_address
  When wf07-validate-reserve validates the request
  Then WF-07 returns stockReserved false and errorCode "INVALID_INPUT"
  And reserve_stock.lua is not executed
  And Pesanan_B2B receives zero writes
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `StockBalance` | `stock:{sku}` | Decimal `kg` string (`"48.50"`) | Never `< "0.00"`; delta `< 0.1 kg` (`100g`) rejected |
| `Tier2Order` | `Pesanan_B2B` (`order_id`) | `DRAFT -> PENDING_PAYMENT` | Mutated only by n8n; single commit write after Redis CAS; requires non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address` |

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Oversold or negative `stock:{sku}` under concurrency | `0` occurrences | `scripts/test-redis-lua.sh` (`16379`) |
| `SC-002` | Multi-SKU partial-failure & `< 0.1 kg` / missing-SKU abort | `100%` rejected | `scripts/test-redis-lua.sh` (`16379`) |
| `SC-003` | `WF-07` checkout reservation & single `Pesanan_B2B` write | `1` write on success, `0` on abort | `bun test workflows/tests/inventory.test.ts checkout.test.ts` |
| `SC-004` | `WF-07` fail-closed rejection on missing/invalid buyer info | `100%` rejected with `INVALID_INPUT` | `bun test workflows/tests/checkout.test.ts` |

- **Owned Dossiers**:
  - [TECH-005-inventory-reservation.md](dossiers/TECH-005-inventory-reservation.md)
  - [TECH-014-wf07-checkout-lua-reservation.md](dossiers/TECH-014-wf07-checkout-lua-reservation.md)
- **Idempotency & Concurrency Model**: `WF-07` `wf07-validate-reserve` relies on atomic `reserve_stock.lua` and unique generated `order_id`s per checkout without a separate `lock:order:{order_id}` mutex.
