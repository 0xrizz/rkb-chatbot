---
title: Inventory Reservation Draft Specification
feature_slug: inventory-reservation
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-07"
approved_dossiers:
  - TECH-005-inventory-reservation.md
  - TECH-014-wf07-checkout-lua-reservation.md
  - TECH-058-wf07-buyer-info-fail-closed.md
  - TECH-064-wf07-async-qris-and-sheets.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-09
version: 1.0.4
verified_commit: b392a6c74938fe9eb54c7628441e96df861f3ac2
last_updated: 2026-12-09
---
# Living Spec: Inventory Reservation

> **Lifecycle Status: DRAFT (Re-opened for v1.0.4 Async `WF-07` QRIS & Google Sheets Decoupling)**
> Staged at `.scratch/inventory-reservation/spec.draft.md`
> Graduates to `docs/specs/inventory-reservation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature inventory-reservation --json`

## 1. Purpose & Architecture Overview

Provide atomic, all-or-nothing multi-SKU inventory reservation using integer-gram scaled Redis Lua CAS (`scripts/lua/reserve_stock.lua`), invoked by `WF-07` (`workflows/wf07-checkout.json`), alongside unique paycode allocation, fail-closed buyer metadata validation, `< 500 ms` webhook acknowledgment before asynchronous Google Sheets / QRIS fulfillment, and automatic rollback compensation on failure.

- **Atomic Lua CAS (`scripts/lua/reserve_stock.lua`)**: Scales decimal `kg` to integer grams (`math.floor(x * 1000 + 0.5)`), rejects `< 100g` (`MIN_ORDER_0_1_KG`), rejects missing keys (`raw_stock == false` -> `SKU_NOT_FOUND`), rejects malformed/negative/>2-decimal inputs (`INVALID_NUMBER`), tracks cumulative remaining grams for duplicate `KEYS`, validates all `KEYS` before any `SET`, and returns `string.format("%.2f", new_g / 1000)`.
- **`WF-07` Checkout Reservation (`workflows/wf07-checkout.json`)**: `wf07-validate-reserve` validates required checkout inputs (including non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address` — failing closed with `INVALID_INPUT` before stock deduction), embeds `reserve_stock.lua`, executes via `EVALSHA` with `NOSCRIPT -> SCRIPT LOAD` recovery, and resolves `cache:katalog_kopi` pricing.
- **Async Post-200 Fulfillment (`TECH-064`)**: `WF-07` returns `HTTP 200` (`Respond 200 Checkout`) immediately after `reserve_stock.lua` and `alloc_paycode.lua` succeed (`< 500 ms` HTTP response), then executes `Append Pesanan_B2B`, Worker `/qris/generate`, PNG render, and Telegram `sendPhoto` asynchronously. Any post-200 failure triggers `Compensate Rollback Order` + Telegram rollback notice without sending a duplicate HTTP response.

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

### Story 3 (P1): Async `WF-07` Webhook Ack Before Google Sheets & QRIS Delivery
- **Actor**: `bot/ Telegram Gateway` / `n8n WF-07 Checkout`
- **Acceptance Scenarios**:
  1. **Given** a valid `WF-07` webhook checkout request, **When** Redis stock reservation and paycode allocation succeed, **Then** `Respond 200 Checkout` responds immediately (`< 500 ms` target) before `Append Pesanan_B2B`, Worker `/qris/generate`, PNG render, and Telegram `sendPhoto` execute asynchronously.
  2. **Given** an invalid secret (`401`), `INVALID_INPUT` (`422`), or `INSUFFICIENT_STOCK` (`409`/error), **When** `WF-07` validates the request, **Then** it fails closed before `Respond 200 Checkout` and never triggers `Append Pesanan_B2B` or `sendPhoto`.
  3. **Given** `Append Pesanan_B2B` or `sendPhoto` fails after `Respond 200 Checkout`, **When** the error output fires, **Then** `Compensate Rollback Order` restores Redis stock/paycode and notifies the user in Telegram without sending a duplicate HTTP error response.

### Story 4 (P2): Multi-SKU All-or-Nothing Reservation & Single `Pesanan_B2B` Commit
- **Actor**: `n8n WF-07 Checkout`
- **Acceptance Scenarios**:
  1. **Given** SKU 1 has sufficient stock and SKU 2 has insufficient stock, **When** `reserve_stock.lua` executes across both `KEYS`, **Then** it returns `INSUFFICIENT_STOCK` and deducts `0` grams from SKU 1.
  2. **Given** `reserve_stock.lua` and `alloc_paycode.lua` both succeed, **When** `WF-07` commits, **Then** it adds `order_id` to `orders:pending_expiry` and appends one `PENDING_PAYMENT` row to `Pesanan_B2B`; on Lua failure, zero rows are written.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Integer-Gram Lua CAS & `< 0.1 kg` Guard
`scripts/lua/reserve_stock.lua` SHALL scale decimal `kg` values to integer grams (`math.floor(x * 1000 + 0.5)`), reject `< 100g` (`MIN_ORDER_0_1_KG`), missing keys (`SKU_NOT_FOUND`), malformed numbers (`INVALID_NUMBER`), or insufficient stock (`INSUFFICIENT_STOCK`) before any `SET`, and return `string.format("%.2f", ...)`.

#### Scenario: Decimal kg Lua CAS deducts grams and rejects sub-100g deltas
```gherkin
Scenario: Decimal kg Lua CAS deducts grams and rejects sub-100g deltas
  Given Redis key "stock:RKB-ARG-CIKAS" has value "48.50"
  When reserve_stock.lua deducts "0.2"
  Then "stock:RKB-ARG-CIKAS" is updated to "48.30"
  And a subsequent deduction of "0.05" is rejected with "MIN_ORDER_0_1_KG"
```

### Requirement: [REQ-002] Single Commit Write to `Pesanan_B2B` via `WF-07`
When `WF-07` completes `reserve_stock.lua` and `alloc_paycode.lua`, it SHALL register the order in `orders:pending_expiry` and perform a single `PENDING_PAYMENT` commit write to `Pesanan_B2B`.

#### Scenario: Single Pesanan_B2B commit write on successful reservation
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

#### Scenario: WF-07 rejects checkout missing buyer info with INVALID_INPUT
```gherkin
Scenario: WF-07 rejects checkout missing buyer info with INVALID_INPUT
  Given a WF-07 checkout request with empty customer_email or missing shipping_address
  When wf07-validate-reserve validates the request
  Then WF-07 returns stockReserved false and errorCode "INVALID_INPUT"
  And reserve_stock.lua is not executed
  And Pesanan_B2B receives zero writes
```

### Requirement: [REQ-004] Async Post-200 Google Sheets & QRIS Delivery in `WF-07`
`WF-07` (`workflows/wf07-checkout.json`) SHALL return `Respond 200 Checkout` immediately after Redis stock reservation and paycode allocation succeed, and SHALL execute `Append Pesanan_B2B`, Worker `/qris/generate`, PNG render, and Telegram `Send QRIS Photo` asynchronously downstream of `Respond 200 Checkout` while preserving fail-closed pre-200 rejections and post-200 rollback compensation.

#### Scenario: WF-07 responds 200 before Google Sheets append and Telegram sendPhoto
```gherkin
Scenario: WF-07 responds 200 before Google Sheets append and Telegram sendPhoto
  Given a valid WF-07 webhook checkout payload with sufficient stock
  When WF-07 executes the checkout workflow
  Then Respond 200 Checkout executes before Append Pesanan_B2B and Send QRIS Photo
  And the webhook response returns status "PENDING_PAYMENT" with order_id and total_tagihan_idr
  And Append Pesanan_B2B and Send QRIS Photo still complete asynchronously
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
| `SC-005` | `WF-07` `Respond 200 Checkout` precedes `Append Pesanan_B2B` & `Send QRIS Photo` | `100%` async post-200 (`< 500 ms` HTTP ack) | `bun test workflows/tests/checkout.test.ts` |

- **Owned Dossiers**:
  - [TECH-005-inventory-reservation.md](dossiers/TECH-005-inventory-reservation.md)
  - [TECH-014-wf07-checkout-lua-reservation.md](dossiers/TECH-014-wf07-checkout-lua-reservation.md)
  - [TECH-058-wf07-buyer-info-fail-closed.md](dossiers/TECH-058-wf07-buyer-info-fail-closed.md)
  - [TECH-064-wf07-async-qris-and-sheets.md](dossiers/TECH-064-wf07-async-qris-and-sheets.md)
- **Idempotency & Concurrency Model**: `WF-07` `wf07-validate-reserve` relies on atomic `reserve_stock.lua` and unique generated `order_id`s per checkout without a separate `lock:order:{order_id}` mutex.
