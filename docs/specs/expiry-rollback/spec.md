---
title: Expiry & Cancellation Rollback Draft Specification
feature_slug: expiry-rollback
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-06"
approved_dossiers:
  - TECH-006-expiry-rollback.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.1
verified_commit: e8b73db3d09135da9ffdbfc945e2a38afcd9097a
last_updated: 2026-12-01
---
# Living Spec: Expiry & Cancellation Rollback

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/expiry-rollback/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/expiry-rollback/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature expiry-rollback --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
This feature provides an idempotent 4-step atomic rollback pipeline triggered by either a 60-second expiry cron (`EXPIRED`) or a customer inline cancel button (`CANCELLED`), guarded by `lock:order:{order_id}` and a Lua CAS check against `PAID` so stock and unique payment codes are never double-restored or rolled back after settlement.

### Problem Statement
- **Trigger**: Unpaid `PENDING_PAYMENT` orders expire after `1800s` (30 minutes) or are manually cancelled by customers via Telegram inline button, potentially racing with `PAID` settlement webhooks or concurrent cron ticks.
- **Current Behavior**: No 60-second expiry scanner, manual cancel handler, or CAS-guarded 4-step rollback exists in `workflows/` or `scripts/lua/`.
- **Impact**: Abandoned orders hold scarce Argopuro coffee stock and unique payment codes (`10..999`) indefinitely, or a naive rollback overwrites a `PAID` order and corrupts inventory.

### Proposed Solution
A 60-second n8n Schedule Trigger scans `orders:pending_expiry` (`ZRANGEBYSCORE ... -inf <now>`) for `EXPIRED` orders, and a Telegram `cancel:{order_id}` callback handler ACKs `answerCallbackQuery` (`< 3,000 ms`) for `CANCELLED` orders; both invoke one rollback routine under `lock:order:{order_id}` (`PX 10000`) that runs a 4-step pipeline: (1) Lua CAS transition from `PENDING_PAYMENT` (aborting cleanly if `PAID`/`EXPIRED`/`CANCELLED`) + n8n `Pesanan_B2B` update, (2) sorted `lock:inventory:{sku}` (`PX 5000`) integer-gram stock restoration + `ZREM orders:pending_expiry`, (3) `ZREM active_codes:{subtotal_idr}`, and (4) HTML Telegram notification with `[🔄 Pesan Ulang Sekarang]` (`reorder:{order_id}`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): CAS-Guarded Expiry Cron (`EXPIRED`) & Stock Restoration
- **Actor**: `n8n 60-Second Expiry Cron`
- **Why this priority**: Prevents stale unpaid orders from locking inventory and payment codes while protecting `PAID` orders from race-condition rollbacks.
- **Independent Test**: Run `bun test workflows/tests/expiry.test.ts` and `scripts/test-redis-lua.sh` against Redis (`16379`) and `tg-mock` (`8081`) with expired `PENDING_PAYMENT` and settled `PAID` fixtures.
- **Acceptance Scenarios**:
  1. **Given** an order in `PENDING_PAYMENT` with `expires_at_epoch <= now` in `orders:pending_expiry`, **When** the 60s cron executes, **Then** it transitions the order to `EXPIRED`, restores `stock:{sku}` via integer-gram Lua CAS, removes the unique code from `active_codes:{subtotal_idr}`, removes the order from `orders:pending_expiry`, updates `Pesanan_B2B`, and sends the Telegram notification.
  2. **Given** an order whose `order:{order_id}:status` is already `PAID`, **When** the 60s expiry cron or cancel handler runs concurrently, **Then** Lua CAS rejects the transition, restores `0` stock, leaves `active_codes` untouched, and exits cleanly.

### Story 2 (P2): Manual Inline Cancel (`CANCELLED`) & Fast Callback ACK
- **Actor**: `Customer / Telegram Callback Handler`
- **Why this priority**: Lets customers release reserved stock immediately without waiting 30 minutes for expiry.
- **Independent Test**: Trigger `cancel:{order_id}` callback in `bun test workflows/tests/expiry.test.ts` verifying `answerCallbackQuery` (`< 3,000 ms`), `CANCELLED` state transition, stock/code release, and `tg-mock` payload parity.
- **Acceptance Scenarios**:
  1. **Given** a `PENDING_PAYMENT` order and a customer clicking `cancel:{order_id}`, **When** n8n receives the `callback_query`, **Then** it calls `answerCallbackQuery` in `< 3,000 ms` and runs the 4-step rollback with target status `CANCELLED`.
  2. **Given** a customer clicks `cancel:{order_id}` twice rapidly, **When** the second callback arrives after `CANCELLED` is committed, **Then** Step 1 CAS exits as an idempotent no-op without double-restoring `stock:{sku}`.

### Story 3 (P3): Proactive Notification & Re-Order Inline UX
- **Actor**: `Customer / Telegram Bot API`
- **Why this priority**: Converts expired or cancelled sessions into immediate re-orders using valid HTML escaping and `<= 64`-byte `callback_data`.
- **Independent Test**: Assert `tg-mock` (`8081`) receives `parse_mode: "HTML"` with escaped `&`, `<`, `>` and `reorder:{order_id}` button `<= 64` UTF-8 bytes.
- **Acceptance Scenarios**:
  1. **Given** Step 1-3 complete for an `EXPIRED` or `CANCELLED` order, **When** Step 4 dispatches `sendMessage`, **Then** the message uses `parse_mode: "HTML"` and includes `[🔄 Pesan Ulang Sekarang]` with `callback_data: "reorder:{order_id}"` (`<= 64` UTF-8 bytes).

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**:
  - Repeated cron ticks or double-clicked `cancel:{order_id}` are absorbed by Step 1 CAS (`PENDING_PAYMENT` check) with zero double-restoration.
  - Stale `answerCallbackQuery` returning `"query is too old"` (`400`) is treated as an idempotent no-op.
- **Dependency Unavailability**:
  - If `Pesanan_B2B` update fails temporarily, bounded n8n retries (`maxTries: 3`, `waitBetweenTries: 5000`) run before alerting `WF-06`.
- **Malformed or Oversized Payload**:
  - `cancel:{order_id}` or `reorder:{order_id}` exceeding `64` UTF-8 bytes is rejected at payload construction.
- **Concurrency & Race Conditions**:
  - `lock:order:{order_id}` (`PX 10000`) serializes settlement (`PAID`), 60s cron (`EXPIRED`), and manual cancel (`CANCELLED`).

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Dual-Trigger Entry & `lock:order` Serialization
When either the 60-second expiry cron (`ZRANGEBYSCORE orders:pending_expiry -inf <now>`) or a `cancel:{order_id}` callback triggers rollback, n8n SHALL acquire `lock:order:{order_id}` (`PX 10000`) before executing Step 1.

#### Scenario: Dual triggers enter one serialized rollback routine
```gherkin
Background:
  Given Redis 7.2 is running with maxmemory-policy noeviction

Scenario: Dual triggers enter one serialized rollback routine
  Given order "ORD-2001" is in PENDING_PAYMENT
  When either the 60s cron expires "ORD-2001" or a customer clicks "cancel:ORD-2001"
  Then n8n acquires "lock:order:ORD-2001" with PX 10000
  And executes the 4-step rollback under that mutex
```

### Requirement: [REQ-002] Step 1 CAS Guard Against `PAID` & Terminal States
While executing Step 1, Redis Lua CAS SHALL transition `order:{order_id}:status` to `EXPIRED` or `CANCELLED` ONLY if the current status is `PENDING_PAYMENT`, aborting cleanly with zero stock or code mutation if status is `PAID`, `EXPIRED`, or `CANCELLED`.

#### Scenario: CAS guard prevents rollback of PAID order
```gherkin
Scenario: CAS guard prevents rollback of PAID order
  Given order "ORD-2002" has status "PAID" in Redis
  And "stock:RKB-ARG-CIKAS" is "47.50"
  When the 60s expiry cron attempts to mark "ORD-2002" as "EXPIRED"
  Then Step 1 Lua CAS aborts without changing status from "PAID"
  And "stock:RKB-ARG-CIKAS" remains "47.50"
  And no stock or unique code is released
```

### Requirement: [REQ-003] Atomic Stock Restoration, Code Release & Re-Order UX
When Step 1 CAS succeeds, n8n SHALL (Step 2) acquire sorted `lock:inventory:{sku}` (`PX 5000`), restore `stock:{sku}` via integer-gram Lua (`%.2f`), and `ZREM orders:pending_expiry`, (Step 3) `ZREM active_codes:{subtotal_idr}`, and (Step 4) send an HTML Telegram notice with `reorder:{order_id}` (`<= 64` bytes).

#### Scenario: Complete 4-step rollback restores stock, releases code, and notifies customer
```gherkin
Scenario: Complete 4-step rollback restores stock, releases code, and notifies customer
  Given order "ORD-2003" is PENDING_PAYMENT with 1.0 kg of "RKB-ARG-CIKAS" and unique code 77
  And "stock:RKB-ARG-CIKAS" is "47.50"
  When Step 1 CAS transitions "ORD-2003" to "EXPIRED"
  Then "stock:RKB-ARG-CIKAS" is restored to "48.50"
  And "ORD-2003" is removed from "orders:pending_expiry"
  And code 77 is removed from "active_codes:{subtotal_idr}"
  And Telegram sendMessage delivers HTML with button "reorder:ORD-2003"
```

## MODIFIED Requirements
None.

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `OrderLifecycle` | `order:{order_id}:status` | `PENDING_PAYMENT -> PAID \| EXPIRED \| CANCELLED` | `PAID`, `EXPIRED`, `CANCELLED` are terminal; no rollback from `PAID` |
| `ExpiryIndex` | `orders:pending_expiry` | `ZSET` scored by `expires_at_epoch` | Member removed upon `PAID`, `EXPIRED`, or `CANCELLED` |
| `UniqueCodePool` | `active_codes:{subtotal_idr}` | `ZSET` member `10..999` | Released via `ZREM` in Step 3 only if Step 1 CAS succeeded |
| `StockBalance` | `stock:{sku}` | Decimal `kg` string (`"%.2f"`) | Restored via sorted `lock:inventory:{sku}` + integer-gram Lua |

### State Transition Guardrails
- **Terminal Monotonicity**: Once `PAID`, `EXPIRED`, or `CANCELLED`, `order:{order_id}:status` MUST NOT transition again.
- **Sheets Ownership**: Only n8n updates `Pesanan_B2B` (`EXPIRED` / `CANCELLED`); `STOCK_RELEASED` is emitted as a Domain Event, not a `status_pesanan` enum value.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Rollback of `PAID` orders under race | `0` occurrences | `bun test workflows/tests/expiry.test.ts` + Lua L3 |
| `SC-002` | Double-restoration on duplicate trigger | `0` occurrences | `bun test workflows/tests/expiry.test.ts` |
| `SC-003` | `callback_query` ACK latency (`cancel:*`) | `< 3,000 ms` | `bun test` against `tg-mock` (`8081`) |
| `SC-004` | `reorder:{order_id}` callback size & HTML safety | `<= 64` UTF-8 bytes, `100%` escaped | `bun test workflows/tests/expiry.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-006-expiry-rollback.md` — 60s cron + `cancel:{order_id}` dual triggers, `lock:order:{order_id}` mutex, Step 1 `PAID` CAS guard, 4-step atomic rollback, and Telegram re-order UX.
- **Bounded Surfaces Modified**:
  - `scripts/lua/**` (`cas_order_transition.lua`, `restore_stock.lua`)
  - `workflows/**` (n8n `WF-04` expiry/cancel rollback + `workflows/tests/expiry.test.ts`)
- **Cross-Boundary Interactions**:
  - n8n -> Redis (`TZ_INTERNAL`): `ZRANGEBYSCORE orders:pending_expiry`, `lock:order:{id}`, Lua CAS, sorted `lock:inventory:{sku}`, `ZREM active_codes:{subtotal_idr}`.
  - n8n -> Telegram (`TZ_PUBLIC`): `answerCallbackQuery` (`< 3,000 ms`) + `sendMessage` (`parse_mode: "HTML"`).
  - n8n -> Google Sheets (`Pesanan_B2B`): Update `status_pesanan` to `EXPIRED` or `CANCELLED`.
- **Public-Seam Testing Decisions**:
  - Test 60s expiry scan, manual `cancel:{order_id}`, `PAID` race guard, and `tg-mock` (`8081`) payloads via `bun test workflows/tests/expiry.test.ts`.
  - Test Lua CAS state guard and integer-gram stock restoration via `scripts/test-redis-lua.sh` (`16379`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Order line items (`order_items_json`) and `subtotal_idr` / `unique_code` are persisted in Redis (`order:{order_id}:meta`) at `PENDING_PAYMENT` reservation so rollback does not need to poll Google Sheets.

### Open Clarifications (Strictly <= 3 Markers)
None; resolved in `dossiers/TECH-006-expiry-rollback.md` pending `[One-Way Door]` human approval.

### Out of Scope
- Initial stock deduction and `PENDING_PAYMENT` commit (`inventory-reservation`, `TECH-005`).
- Settlement reconciliation transitioning `PENDING_PAYMENT -> PAID` (`SettlementReconciliation`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Acquire `lock:order:{order_id}` before Step 1 CAS and check `status == "PENDING_PAYMENT"`. | Restore stock before verifying `status != "PAID"`. |
| Scan `orders:pending_expiry` ZSET every `60s` instead of polling Google Sheets. | Poll `Pesanan_B2B` every `60s` (breaches Sheets quota). |
| Escape `&`, `<`, `>` in HTML and enforce `reorder:{order_id}` `<= 64` UTF-8 bytes. | Use `MarkdownV2` or emit unescaped customer/SKU strings. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters and describes observable behavior without raw file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Every requirement uses EARS + RFC 2119 (`SHALL`/`MUST`), is `<= 500` characters, and has >= 1 Gherkin scenario.
- [x] Every `#### Scenario: <Name>` matches its nested `Scenario: <Name>` verbatim.
- [x] `Key Entities & State Invariants` and `Success Criteria (SC-NNN)` are populated with measurable thresholds.
- [x] `[NEEDS CLARIFICATION: ...]` count is `0`.
