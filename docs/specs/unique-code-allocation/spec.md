---
title: "Unique Code Allocation & Rollback L3 Lua Harness Parity"
feature_slug: unique-code-allocation
target: rkb-chatbot
tier: subfeature
bounded_context: settlement-reconciliation
prd_ref: "PRD.md#us-02-settlement-reconciliation"
approved_dossiers:
  - TECH-007-unique-code-allocation.md
  - TECH-015-wf07-paycode-pesanan-b2b.md
  - TECH-035-redis-lua-harness-direct-load.md
status: living
author: architect
created_date: 2026-11-30
version: 1.0.3
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Unique Code Allocation & Rollback L3 Lua Harness Parity

## 1. Purpose & Problem Framing

### Capability Purpose
Allocate an isolated, collision-free 2-digit or 3-digit unique payment code for every B2B checkout order so incoming QRIS settlements can be matched deterministically by exact transfer amount without payment gateway webhooks, and verify the real production Lua scripts directly via `scripts/test-redis-lua.sh` against ephemeral Redis `16379`.

### Problem Statement
- **Trigger**: Concurrent B2B customers check out orders with identical subtotals within the same 30-minute payment window, and CI/operators run `mise run test:redis:lua` (`scripts/test-redis-lua.sh`).
- **Resolved Risks**: Naive random code assignment risked colliding active payment totals or exhausting a 2-digit pool under burst traffic. Earlier revisions of `scripts/test-redis-lua.sh` also risked drift by using inline Lua snippets instead of directly loading `scripts/lua/*.lua`; `scripts/test-redis-lua.sh:160-245` now directly `SCRIPT LOAD`s `alloc_paycode.lua`, `release_paycode.lua`, and `rollback_order.lua`.
- **Impact**: Eliminating collisions and verifying the actual `.lua` files ensures customers never pay for another buyer's invoice and L3 tests fail immediately if production Lua scripts regress.

### Proposed Solution
Use an atomic Redis 7.2 Lua allocator backed by a Sorted Set (`active_codes:{subtotal_idr}`) with `1800s` epoch-score leases across `[10, 99]` primary and `[100, 999]` overflow bands (`990` total slots), paired with an O(1) nominal index (`pending_nominal:{total_tagihan_idr}`), score-guarded release on `PAID`, `CANCELLED`, or `EXPIRED`, `WF-07` rollback compensation (`TECH-015`), and direct `SCRIPT LOAD` execution in `scripts/test-redis-lua.sh` (`TECH-035`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Atomic Unique Code Allocation & O(1) Nominal Indexing
- **Actor**: `Checkout Orchestrator`
- **Why this priority**: Every QRIS checkout depends on a collision-free `total_tagihan_idr = subtotal_idr + k` before generating the dynamic QRIS payload.
- **Independent Test**: Execute concurrent Lua allocation calls against isolated Redis 7.2 (`16379`) for identical `subtotal_idr` values and verify distinct codes and `pending_nominal` index entries.
- **Acceptance Scenarios**:
  1. **Given** `active_codes:150000` has no active leases, **When** checkout requests a unique code for `order_id`, **Then** code `10` is leased for `1800s` and `pending_nominal:150010` maps to `order_id`.
  2. **Given** all `90` primary slots `[10, 99]` are active, **When** a new checkout requests a code for the same subtotal, **Then** the allocator spills into `[100, 999]` and returns `100`.
  3. **Given** all `990` slots `[10, 999]` hold active leases, **When** checkout requests a code, **Then** the allocator rejects the request (`-1` / `PAYMENT_CODE_EXHAUSTED`) without mutating state.

### Story 2 (P2): Score-Guarded Release on Settlement, Cancellation, or Expiry
- **Actor**: `Settlement Matcher / Expiry Sweeper`
- **Why this priority**: Timely code reclamation keeps primary `[10, 99]` slots available while preventing a delayed expiry sweep from deleting a newly re-allocated lease for the same code.
- **Independent Test**: Run Lua release with both matching and stale `expected_expires_at` timestamps against L3 Redis (`16379`) and verify only the matching/older lease is removed.
- **Acceptance Scenarios**:
  1. **Given** code `10` is leased until `T1`, **When** order transitions to `PAID` or `CANCELLED` with `expected_expires_at = T1`, **Then** `10` is removed from `active_codes:{subtotal_idr}` and `pending_nominal:{total_tagihan_idr}` is deleted.
  2. **Given** code `10` expired and was re-allocated to a new order with `T2 > T1`, **When** a delayed sweep runs with `expected_expires_at = T1`, **Then** `ZREM` is skipped and the `T2` lease remains intact.

### Story 3 (P3): Expired Lease Pruning & Persistence Safety
- **Actor**: `Operator / Redis Runtime`
- **Why this priority**: Guarantees expired leases do not permanently block slots and active leases survive container restarts under AOF persistence.
- **Independent Test**: Seed expired scores (`score <= now`) in L3 Redis (`16379`), invoke allocation, and verify expired entries are pruned before scanning `[10, 99]`.
- **Acceptance Scenarios**:
  1. **Given** code `10` has `score <= now`, **When** a new allocation runs at `now`, **Then** `ZREMRANGEBYSCORE` prunes `10` and re-allocates `10` immediately.
  2. **Given** Redis operates with `noeviction` and `appendonly yes`, **When** memory pressure occurs, **Then** active payment code leases are never silently evicted.

### Story 4 (P1): Direct L3 Verification of Production Lua Scripts (`TECH-035`)
- **Actor**: `L3 Redis Lua Test Harness (scripts/test-redis-lua.sh)`
- **Why this priority**: Eliminates drift between `scripts/lua/*.lua` and L3 shell verification.
- **Independent Test**: `mise run test:redis:lua`.
- **Acceptance Scenarios**:
  1. **Given** ephemeral Redis on port `16379`, **When** `scripts/test-redis-lua.sh` executes, **Then** it directly `SCRIPT LOAD`s and asserts `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` and passes with exit code `0`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: Re-running release for an already released code is idempotent (`0` removed, no error).
- **Dependency Unavailability**: If Redis is unreachable or returns `-NOSCRIPT`, fail closed (`503` / reload script once) without issuing unindexed payment codes.
- **Concurrency & Race Conditions**: Simultaneous checkouts for the same `subtotal_idr` serialize atomically inside single-threaded Redis Lua execution.
- **Cross-Subtotal Collision Boundary**: If `subtotal_idr` is not a multiple of `1,000` IDR, `subtotal_idr + k` could collide with another subtotal's `pending_nominal:{total_tagihan_idr}`; allocator checks `SET pending_nominal:{total} NX EX 1800` or enforces `subtotal_idr % 1000 == 0`.

---

## 3. Behavioral Requirements (OpenSpec + EARS + Gherkin)

## Core Requirements

### Requirement: [REQ-001] Atomic ZSET Unique Code Allocation (`TECH-007`)
When a B2B checkout requests a unique code for `subtotal_idr`, the `SettlementReconciliation` allocator SHALL atomically prune expired leases, allocate the lowest free code in `[10, 99]` then `[100, 999]` with an `1800s` lease, and write `pending_nominal:{total_tagihan_idr}`.

#### Scenario: Primary and overflow unique code allocation
```gherkin
Background:
  Given Redis 7.2 is running with noeviction and AOF enabled
  And the unique code allocator Lua script is loaded

Scenario: Primary and overflow unique code allocation
  Given active_codes:150000 has active leases for codes 10 through 99
  When checkout requests a unique code for order "ORD-100" with subtotal 150000 at epoch 1000
  Then the allocator returns unique code 100
  And ZSCORE active_codes:150000 "100" equals 2800
  And pending_nominal:150100 maps to order "ORD-100" with TTL 1800
```

### Requirement: [REQ-002] Pool Exhaustion Fail-Closed Rejection (`TECH-007`)
If all `990` slots across `[10, 99]` and `[100, 999]` hold active leases (`score > now`), then the allocator SHALL reject the request with `PAYMENT_CODE_EXHAUSTED` without mutating any Redis key.

#### Scenario: Rejection when all 990 slots are occupied
```gherkin
Scenario: Rejection when all 990 slots are occupied
  Given active_codes:150000 has active leases for all 990 codes from 10 through 999
  When checkout requests a unique code for order "ORD-991" with subtotal 150000
  Then the allocator rejects with error code "PAYMENT_CODE_EXHAUSTED"
  And no new pending_nominal key is created
```

### Requirement: [REQ-003] Score-Guarded Unique Code Release (`TECH-007`)
When an order transitions to `PAID`, `CANCELLED`, or `EXPIRED`, the allocator SHALL release the code from `active_codes:{subtotal_idr}` only if the stored ZSET score is `<= expected_expires_at`, and delete `pending_nominal:{total_tagihan_idr}` only if it still references `order_id`.

#### Scenario: Delayed expiry sweep does not evict newer lease
```gherkin
Scenario: Delayed expiry sweep does not evict newer lease
  Given active_codes:150000 has code "10" with score 4600 for order "ORD-NEW"
  And pending_nominal:150010 references order "ORD-NEW"
  When a delayed expiry sweep releases code "10" for "ORD-OLD" with expected_expires_at 2800
  Then code "10" remains in active_codes:150000 with score 4600
  And pending_nominal:150010 still references order "ORD-NEW"
```

### Requirement: [REQ-004] ZSET Replaces Legacy Hash Specification (`TECH-007`)
While managing active unique payment codes, `SettlementReconciliation` SHALL store `active_codes:{subtotal_idr}` as a Redis 7.2 `ZSET` keyed by code member with Unix expiry epoch scores instead of a Redis `Hash`.

#### Scenario: ZSET storage enables per-code 1800s expiry
```gherkin
Scenario: ZSET storage enables per-code 1800s expiry
  Given code "10" is allocated at epoch 1000 with score 2800 and code "11" at epoch 1100 with score 2900
  When an allocation runs at epoch 2805
  Then code "10" is pruned as expired while code "11" remains active
```

### Requirement: [REQ-005] Direct `.lua` File Execution in `scripts/test-redis-lua.sh` (`TECH-035`)
`scripts/test-redis-lua.sh` SHALL directly load and test `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` against ephemeral Redis `16379`.

#### Scenario: L3 Redis Lua harness exercises production Lua files directly
```gherkin
Scenario: L3 Redis Lua harness exercises production Lua files directly
  Given ephemeral redis-server is running on port 16379
  When scripts/test-redis-lua.sh runs
  Then it loads and tests scripts/lua/alloc_paycode.lua, scripts/lua/release_paycode.lua, and scripts/lua/rollback_order.lua
  And exits with status 0
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `UniqueCodeLease` | `active_codes:{subtotal_idr}` member `k` | `free -> leased (score=now+1800) -> released \| expired` | `10 <= k <= 999`; at most 990 active leases per subtotal |
| `PendingNominalIndex` | `pending_nominal:{total_tagihan_idr}` | `absent -> bound (EX 1800) -> deleted \| expired` | 1:1 mapping from active `total_tagihan_idr` to `order_id` |

### State Transition Guardrails
- **Monotonic Transitions**: Released or expired leases cannot be resurrected; re-use requires a fresh allocation with a new `expires_at`.
- **Ownership & Leases**: Every ZSET lease carries `score = now + 1800` and every `pending_nominal` key carries `order_id` + `expires_at` with `EX 1800`.
- **Auditability**: Every allocation, exhaustion, and release emits structured JSON containing `traceId`, `orderId`, `subtotalIdr`, `uniqueCode`, and `expiresAt`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Zero colliding `total_tagihan_idr` under concurrency | `0` collisions across 990 concurrent allocations | `scripts/test-redis-lua.sh` (`L3` port `16379`) |
| `SC-002` | Overflow band activation | `100%` of slots `100..999` usable after `10..99` fill | `scripts/test-redis-lua.sh` (`L3` port `16379`) |
| `SC-003` | Pool exhaustion fail-closed behavior | `100%` rejection at slot 991 | `scripts/test-redis-lua.sh` (`L3` port `16379`) |
| `SC-004` | Score-guarded release safety | `0` premature deletions of newer leases | `scripts/test-redis-lua.sh` (`L3` port `16379`) |
| `SC-005` | Direct `.lua` file load parity in L3 harness | `3/3` production `.lua` files loaded via `SCRIPT LOAD` | `mise run test:redis:lua` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-007-unique-code-allocation.md` — Redis 7.2 ZSET `active_codes:{subtotal_idr}` + `pending_nominal:{total_tagihan_idr}` atomic Lua allocator.
  - `dossiers/TECH-015-wf07-paycode-pesanan-b2b.md` — `WF-07` paycode allocation, `Pesanan_B2B` `PENDING_PAYMENT` append, and `rollback_order.lua` compensation.
  - `dossiers/TECH-035-redis-lua-harness-direct-load.md` — Direct `SCRIPT LOAD` execution of `alloc_paycode.lua`, `release_paycode.lua`, and `rollback_order.lua` in `scripts/test-redis-lua.sh`.
- **Bounded Surfaces Modified**:
  - `scripts/lua/`: Atomic Lua allocation, score-guarded release, and order rollback scripts.
  - `scripts/test-redis-lua.sh`: Direct `SCRIPT LOAD` L3 harness (`lines 160-245`).
  - `workflows/`: n8n checkout and expiry sweep callers invoking the Lua scripts over `rkb_internal`.
- **Cross-Boundary Interactions**:
  - Checkout -> Redis: Single atomic Lua `EVALSHA` writing both `active_codes:{subtotal_idr}` and `pending_nominal:{total_tagihan_idr}`.
  - Settlement / Expiry -> Redis: Score-guarded Lua `ZREM` + owner-checked `DEL` on `pending_nominal:{total_tagihan_idr}`.
- **Public-Seam Testing Decisions**:
  - Test Lua scripts directly against isolated Redis 7.2 on port `16379` via `scripts/test-redis-lua.sh` (`mise run test:redis:lua`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Redis runs version `7.2.4` with `maxmemory-policy noeviction` and `appendonly yes` / `appendfsync everysec`.
- Order lifecycle state (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`) is stored separately in `order:{order_id}:status`, never in ZSET scores.

### Open Clarifications
None. `TECH-007`, `TECH-015`, and `TECH-035` are accepted and verified against `scripts/test-redis-lua.sh`.

### Out of Scope
- EMVCo QRIS string generation (`TECH-008` in `dynamic-qris`).
- Email parsing and `PENDING_PAYMENT -> PAID` reconciliation (`TECH-009` in `settlement-matching`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Write requirements using EARS triggers + RFC 2119 `SHALL`/`MUST` (`<= 500` chars). | Write vague prose without testable bounds. |
| Match `#### Scenario: <Name>` and nested `Scenario: <Name>` verbatim. | Rename the Gherkin `Scenario:` line or omit the `#### Scenario:` heading. |
| Directly `SCRIPT LOAD` production `.lua` files in `scripts/test-redis-lua.sh`. | Duplicate Lua logic inline inside shell harnesses. |
| Reference accepted dossiers (`TECH-007`, `TECH-015`, `TECH-035`) and test at public seams. | Paste raw implementation files or couple tests to private helpers. |
| Use `bun run .agents/scripts/sdd/cli.ts ...` for all SDD CLI commands. | Reference external harness binaries or non-existent local paths. |

---

## 9. Verification Checklist

- [x] Frontmatter has canonical keys (`status: living`, `version: 1.0.3`, `last_updated`, `verified_commit`) and lists all accepted dossiers.
- [x] `Capability Purpose` is `>= 50` characters and describes observable behavior without raw file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Every requirement uses EARS + RFC 2119 (`SHALL`/`MUST`), is `<= 500` characters, and has >= 1 Gherkin scenario.
- [x] `scripts/test-redis-lua.sh:160-245` verified to directly `SCRIPT LOAD` all 3 production `.lua` files.

---

## Pre-Production Integration Addendum (`TECH-015`)

- **`WF-07` Paycode & `Pesanan_B2B`:** After stock reservation, `WF-07` executes `scripts/lua/alloc_paycode.lua` and appends a `PENDING_PAYMENT` row (populating both `status` and `status_pesanan`) to `Pesanan_B2B`, with automatic `scripts/lua/rollback_order.lua` compensation if Sheets or QRIS fails.
