---
title: Inventory Reservation Draft Specification
feature_slug: inventory-reservation
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-07"
approved_dossiers: []
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.1
verified_commit: 353f96edc5db2fd7be4de246886b91068f1d30a9
last_updated: 2026-12-03
---
# Living Spec: Inventory Reservation

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/inventory-reservation/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/inventory-reservation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature inventory-reservation --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
This feature provides deadlock-free, atomic multi-SKU inventory reservation using Redis 7.2 distributed locks (`lock:order:{order_id}` 10s, sorted-SKU `lock:inventory:{sku}` 5s), integer-gram scaled Lua CAS on `stock:{sku}` decimal `kg` strings, ZSET payment-code allocation, and a single n8n commit write to `Pesanan_B2B`.

### Problem Statement
- **Trigger**: Concurrent checkout requests for limited Argopuro coffee stock (including multi-item orders and `0.1 kg`, `0.2 kg`, `1.0 kg`, `25.0 kg` tiers) race on `stock:{sku}` or deadlock on out-of-order SKU locks.
- **Current Behavior**: Raw `INCRBYFLOAT` lacks a CAS floor guard and introduces binary float drift; the legacy `scripts/test-redis-lua.sh` check uses integer `DECRBY` (`100 - 15 = 85`) and masks missing SKUs as `0`.
- **Impact**: Oversold inventory, negative balances, AB-BA deadlocks on multi-item orders, and truncated decimal balances returned from Lua to RESP2.

### Proposed Solution
n8n acquires `lock:order:{order_id}` (`PX 10000`) and sorted-SKU `lock:inventory:{sku}` (`PX 5000`), invokes an all-or-nothing Redis Lua CAS script that scales decimal `kg` to integer grams (`math.floor(x * 1000 + 0.5)`), rejects deltas `< 0.1 kg`, writes `string.format("%.2f", ...)` balances, registers the order in `orders:pending_expiry`, allocates a unique code in `active_codes:{subtotal_idr}`, and performs a single commit write (`PENDING_PAYMENT`) to `Pesanan_B2B`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Atomic Decimal-kg Stock Reservation & `< 0.1 kg` Guard
- **Actor**: `n8n Checkout Orchestrator`
- **Why this priority**: Prevents overselling, float rounding corruption, and sub-`100g` invalid deductions under concurrent load.
- **Independent Test**: Run `scripts/test-redis-lua.sh` against isolated Redis (`127.0.0.1:16379`) verifying decimal `kg` CAS (`"48.50" - "0.2" -> "48.30"`), `< 0.1 kg` rejection, missing SKU rejection, and insufficient stock abort.
- **Acceptance Scenarios**:
  1. **Given** `stock:RKB-ARG-CIKAS` is `"48.50"`, **When** Lua CAS deducts `"0.2"` (`200g`), **Then** `stock:RKB-ARG-CIKAS` becomes `"48.30"` and the script returns the string `"48.30"`.
  2. **Given** a requested deduction of `"0.05"` (`50g < 0.1 kg`), **When** Lua CAS executes, **Then** it rejects with `MIN_ORDER_0_1_KG` and leaves `stock:{sku}` unchanged.
  3. **Given** `stock:RKB-UNKNOWN` does not exist (`redis.call("GET", ...)` returns `false`), **When** Lua CAS executes, **Then** it rejects with `SKU_NOT_FOUND` rather than treating `false` as `0`.

### Story 2 (P2): Multi-SKU Sorted-Lock & All-or-Nothing Reservation
- **Actor**: `n8n Checkout Orchestrator`
- **Why this priority**: Multi-item `OrderDraftPayload` orders must never deadlock or leave partial stock deducted when one SKU is out of stock.
- **Independent Test**: Execute `bun test workflows/tests/catalog.test.ts` and `scripts/test-redis-lua.sh` with multi-SKU concurrent reservations where the second SKU has insufficient stock.
- **Acceptance Scenarios**:
  1. **Given** a multi-item order for `RKB-DRP-ASSORT` and `RKB-ARG-CIKAS`, **When** n8n acquires inventory locks, **Then** it acquires `lock:inventory:RKB-ARG-CIKAS` before `lock:inventory:RKB-DRP-ASSORT` (`PX 5000`) and releases both via token-checked Lua.
  2. **Given** SKU 1 has sufficient stock and SKU 2 has insufficient stock, **When** multi-SKU Lua CAS executes, **Then** it returns `INSUFFICIENT_STOCK` and deducts `0` grams from SKU 1.

### Story 3 (P3): Single Commit Write to `Pesanan_B2B`
- **Actor**: `n8n Checkout Orchestrator`
- **Why this priority**: Keeps `Pesanan_B2B` clean by writing Tier 2 `PENDING_PAYMENT` only once after Redis CAS, unique code allocation, and expiry indexing succeed.
- **Independent Test**: Run `bun test workflows/tests/catalog.test.ts` with mocked Sheets client verifying zero writes on Lua CAS failure and exactly one `PENDING_PAYMENT` row write on success.
- **Acceptance Scenarios**:
  1. **Given** `lock:order:{order_id}`, `stock:{sku}` Lua CAS, and `active_codes:{subtotal_idr}` allocation all succeed, **When** checkout commits, **Then** n8n writes one `PENDING_PAYMENT` row to `Pesanan_B2B` and adds `order_id` to `orders:pending_expiry`.
  2. **Given** `stock:{sku}` Lua CAS fails with `INSUFFICIENT_STOCK`, **When** checkout aborts, **Then** n8n performs zero writes to `Pesanan_B2B`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**:
  - `lock:order:{order_id}` (`NX PX 10000`) with `500 ms` retry budget (`50-100 ms` random jitter) prevents double submission of the same `order_id`.
- **Dependency Unavailability**:
  - Redis `noeviction` + AOF ensures reservation keys are never evicted; if `EVALSHA` hits `NOSCRIPT`, caller reloads via `SCRIPT LOAD` / `register_script` once.
- **Malformed or Oversized Payload**:
  - Non-numeric `ARGV` values return `INVALID_NUMBER` without mutating `stock:{sku}`.
- **Concurrency & Race Conditions**:
  - Lock release uses Lua `if GET == ARGV[1] then DEL` so an expired lock is never deleted by a slow worker holding a stale token.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Deadlock-Free Order & Sorted-SKU Mutexes
When committing an `OrderDraftPayload`, n8n SHALL acquire `lock:order:{order_id}` (`NX PX 10000`) and `lock:inventory:{sku}` (`NX PX 5000`) in sorted lexicographical SKU order, releasing each lock only via token-checked Lua.

#### Scenario: Sorted SKU lock acquisition prevents AB-BA deadlock
```gherkin
Background:
  Given Redis 7.2 is running with maxmemory-policy noeviction

Scenario: Sorted SKU lock acquisition prevents AB-BA deadlock
  Given an order containing SKUs "RKB-DRP-ASSORT" and "RKB-ARG-CIKAS"
  When n8n acquires inventory locks for the order
  Then "lock:inventory:RKB-ARG-CIKAS" is acquired before "lock:inventory:RKB-DRP-ASSORT" with PX 5000
  And each lock is released only when its stored token matches the owner token
```

### Requirement: [REQ-002] Integer-Gram Lua CAS & `< 0.1 kg` Guard
When deducting `stock:{sku}`, Redis Lua CAS SHALL scale decimal `kg` values to integer grams (`math.floor(x * 1000 + 0.5)`), reject `< 100g` (`< 0.1 kg`) or missing/insufficient SKUs, validate all SKUs before any `SET`, and return `string.format("%.2f", ...)`.

#### Scenario: Decimal kg Lua CAS deducts grams and rejects sub-100g deltas
```gherkin
Scenario: Decimal kg Lua CAS deducts grams and rejects sub-100g deltas
  Given Redis key "stock:RKB-ARG-CIKAS" has value "48.50"
  When the Lua CAS script deducts "0.2"
  Then "stock:RKB-ARG-CIKAS" is updated to "48.30"
  And a subsequent deduction of "0.05" is rejected with "MIN_ORDER_0_1_KG"
```

### Requirement: [REQ-003] Single Commit Write to `Pesanan_B2B`
When Redis Lua CAS and `active_codes:{subtotal_idr}` ZSET allocation succeed, n8n SHALL add the order to `orders:pending_expiry` and perform a single `PENDING_PAYMENT` commit write to `Pesanan_B2B`.

#### Scenario: Single Pesanan_B2B commit write on successful reservation
```gherkin
Scenario: Single Pesanan_B2B commit write on successful reservation
  Given Lua CAS reserves "1.0" kg of "RKB-ARG-CIKAS" for order "ORD-1001"
  And unique code 42 is allocated in ZSET "active_codes:125000"
  When the checkout workflow commits the reservation
  Then "ORD-1001" is added to "orders:pending_expiry"
  And Pesanan_B2B receives exactly one write with status "PENDING_PAYMENT"
```

## MODIFIED Requirements

### Requirement: [REQ-004] Decimal-kg Verification in `scripts/test-redis-lua.sh`
While preserving the `active_codes` ZSET RESP Nil Bulk check, `scripts/test-redis-lua.sh` SHALL verify decimal `kg` Lua CAS (`"48.50" - "0.2"`), `< 0.1 kg` rejection, `SKU_NOT_FOUND` on `false`, multi-SKU atomic abort, and token-checked lock release instead of integer `DECRBY`.

#### Scenario: Updated L3 Redis Lua harness validates decimal-kg CAS
```gherkin
Scenario: Updated L3 Redis Lua harness validates decimal-kg CAS
  Given scripts/test-redis-lua.sh runs against isolated Redis on port 16379
  When the Lua test suite executes
  Then decimal kg CAS, MIN_ORDER_0_1_KG, SKU_NOT_FOUND, multi-SKU abort, and active_codes ZSET checks all pass
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `OrderMutex` | `lock:order:{order_id}` | `acquired (PX 10000) -> released \| expired` | Released only if `GET == owner_token` |
| `InventoryMutex` | `lock:inventory:{sku}` | `acquired (PX 5000) -> released \| expired` | Multi-SKU acquisition strictly sorted lexicographically |
| `StockBalance` | `stock:{sku}` | Decimal `kg` string (`"48.50"`) | Never `< "0.00"`; delta `< 0.1 kg` (`100g`) rejected |
| `Tier2Order` | `Pesanan_B2B` (`order_id`) | `DRAFT -> PENDING_PAYMENT` | Mutated ONLY by n8n; single commit write after Redis CAS |

### State Transition Guardrails
- **Lua Numeric Return Trap**: Lua scripts MUST return decimal `kg` balances formatted as strings (`string.format("%.2f", ...)`), never raw Lua numbers (which RESP2 truncates to integers).
- **Missing Key Guard**: Lua scripts MUST check `if raw_stock == false` explicitly before `tonumber`, never `tonumber(redis.call("GET", k) or "0")`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Oversold or negative `stock:{sku}` under concurrency | `0` occurrences | `scripts/test-redis-lua.sh` + `bun test` |
| `SC-002` | Multi-SKU partial-failure rollback | `100%` all-or-nothing | `scripts/test-redis-lua.sh` (`16379`) |
| `SC-003` | `< 0.1 kg` and missing-SKU rejection | `100%` rejected (`MIN_ORDER_0_1_KG`, `SKU_NOT_FOUND`) | `scripts/test-redis-lua.sh` (`16379`) |
| `SC-004` | `Pesanan_B2B` write count per successful checkout | Exactly `1` write | `bun test workflows/tests/catalog.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-005-inventory-reservation.md` — `lock:order:{order_id}` (10s), sorted `lock:inventory:{sku}` (5s), integer-gram Lua CAS on `stock:{sku}`, `active_codes:{subtotal_idr}` ZSET, and single `Pesanan_B2B` commit write.
- **Bounded Surfaces Modified**:
  - `scripts/lua/**` & `scripts/test-redis-lua.sh` (atomic Lua CAS + Redlock release + L3 test harness)
  - `workflows/**` (n8n `WF-03` checkout reservation + `workflows/tests/catalog.test.ts`)
- **Cross-Boundary Interactions**:
  - n8n -> Redis (`TZ_INTERNAL`): `SET NX PX`, `EVALSHA` (`reserve_stock.lua`, `release_lock.lua`), `ZADD orders:pending_expiry`, `ZADD active_codes:{subtotal_idr}`.
  - n8n -> Google Sheets (`Pesanan_B2B`): Single append/update row write with `status_pesanan = "PENDING_PAYMENT"`.
- **Public-Seam Testing Decisions**:
  - `scripts/test-redis-lua.sh` (`L3`) against `127.0.0.1:16379` verifies all Lua scripts directly.
  - `bun test workflows/tests/catalog.test.ts` (`L1`/`L2`) verifies lock ordering, jitter retry, and single-commit `Pesanan_B2B` behavior.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Packaging tiers map deterministically to unit weights: `100g -> 0.1`, `200g -> 0.2`, `1kg -> 1.0`, `25kg -> 25.0`.
- `active_codes:{subtotal_idr}` uses a Redis `ZSET` scored by `expires_at_epoch` (`1800s` TTL).

### Open Clarifications (Strictly <= 3 Markers)
None; resolved in `dossiers/TECH-005-inventory-reservation.md` pending `[One-Way Door]` human approval.

### Out of Scope
- Conversational 4-slot intake and 3-tier CB (`conversational-intake`, `TECH-004`).
- 60s expiry cron and manual cancel rollback (`expiry-rollback`, `TECH-006`).
- Dynamic QRIS payload mutation (`PaymentProcessing`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Scale `kg` to integer grams (`math.floor(x * 1000 + 0.5)`) and return `string.format("%.2f", ...)`. | Use `INCRBYFLOAT` or return raw Lua floats (truncated by RESP2). |
| Acquire `lock:inventory:{sku}` in sorted SKU order. | Acquire SKU locks in arbitrary cart order (AB-BA deadlock risk). |
| Keep `active_codes` ZSET Nil Bulk check in `scripts/test-redis-lua.sh`. | Break `verify-local-dev.sh` expectations on `active_codes`. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters and describes observable behavior without raw file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Every requirement uses EARS + RFC 2119 (`SHALL`/`MUST`), is `<= 500` characters, and has >= 1 Gherkin scenario.
- [x] Every `#### Scenario: <Name>` matches its nested `Scenario: <Name>` verbatim.
- [x] `Key Entities & State Invariants` and `Success Criteria (SC-NNN)` are populated with measurable thresholds.
- [x] `[NEEDS CLARIFICATION: ...]` count is `0`.

---

## Pre-Production Integration Addendum (`TECH-014`)

- **`WF-07` Checkout Sub-Workflow:** `WF-02` delegates checkout triggers (`order:<sku>:<gram>` / `/order`) via `Execute Workflow` to `workflows/wf07-checkout.json`, which executes `scripts/lua/reserve_stock.lua` and initializes `order:<id>:status` (`PENDING_PAYMENT`) and `order:<id>:meta` in Redis.
