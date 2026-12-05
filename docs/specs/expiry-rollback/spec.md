---
title: Expiry & Cancellation Rollback Specification
feature_slug: expiry-rollback
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-06"
approved_dossiers:
  - TECH-006-expiry-rollback.md
  - TECH-019-wf06-expiry-column-alignment.md
  - TECH-020-expiry-preprod-wiring.md
  - TECH-025-wf06-cancel-webhook.md
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-05
version: 1.0.3
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: "2026-12-05"
---
# Living Spec: Expiry & Cancellation Rollback

## 1. Purpose & Architecture Overview

Provide an idempotent, CAS-guarded atomic rollback pipeline (`WF-06`, `workflows/wf06-expiry-rollback.json`, `25` nodes `<= 25`, `active: false`) triggered by a 60-second expiry cron (`EXPIRED`), a Telegram `cancel:{order_id}` callback (`CANCELLED`), or an internal cancel webhook (`POST /webhook/cancel-order`).

- **Single Atomic Lua Script (`scripts/lua/rollback_order.lua`, `wf06-atomic-rollback`)**: Acquires `lock:order:{id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`) (releasing both in `finally`), guards `order:{order_id}:status == "PENDING_PAYMENT"` (`PAID -> ABORTED_ALREADY_PAID`, other -> `ABORTED_ALREADY_TERMINAL`), validates all `stock:{sku}` keys before any mutation, restores all SKUs in integer grams formatted as `%.2f`, performs score-guarded `ZREM` on `active_codes:{subtotal_idr}`, owner-safe `DEL` on `pending_nominal:{total}`, and `ZREM orders:pending_expiry order_id`.
- **Dual Triggers + Internal Cancel Webhook (`workflows/wf06-expiry-rollback.json`)**:
  - `wf06-schedule-trigger` (`*/1 * * * *`) + `wf06-scan-zset` (`ZRANGEBYSCORE orders:pending_expiry`).
  - `wf06-exec-trigger` + `wf06-answer-cb` (`timeout: 2500`, `< 3000 ms`) + `wf06-stale-cb-handler`.
  - `wf06-cancel-webhook` (`POST /cancel-order`) + `wf06-verify-cancel-secret` (`x-internal-secret` against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`).
- **Preprod `$env.*` Wiring & Sheets/Telegram**: Resolves `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, `REDIS_PORT`; binds `rkb-google-sheets-sa` (`Editor` on `Pesanan_B2B` only); updates both `status` and `status_pesanan`; isolates Sheets errors (`wf06-sheets-error`) without re-running Lua CAS or blocking Telegram notice; supports negative group `chat_id`s; sends HTML with `reorder:{order_id}` (`<= 64` bytes).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): CAS-Guarded Expiry Cron (`EXPIRED`) & Stock Restoration
- **Actor**: `WF-06 60-Second Expiry Cron`
- **Acceptance Scenarios**:
  1. **Given** an order in `PENDING_PAYMENT` with `expires_at_epoch <= now` in `orders:pending_expiry`, **When** the 60s cron executes `rollback_order.lua`, **Then** it transitions the order to `EXPIRED`, restores `stock:{sku}`, releases `active_codes:{subtotal_idr}` and `pending_nominal:{total}`, removes the order from `orders:pending_expiry`, updates `Pesanan_B2B` (`status` and `status_pesanan`), and sends the Telegram notice.
  2. **Given** an order whose `order:{order_id}:status` is already `PAID`, **When** `rollback_order.lua` runs concurrently, **Then** it returns `ABORTED_ALREADY_PAID`, restores `0` stock, and leaves `active_codes` untouched.

### Story 2 (P2): Manual Inline Cancel (`CANCELLED`) & Internal Cancel Webhook
- **Actor**: `Customer / WF-02 Cancel Dispatch`
- **Acceptance Scenarios**:
  1. **Given** a `PENDING_PAYMENT` order and a customer clicking `cancel:{order_id}` (or `WF-02` calling `POST /webhook/cancel-order` with `x-internal-secret`), **When** `WF-06` runs, **Then** it ACKs `answerCallbackQuery` (`< 3,000 ms`) when applicable and runs `rollback_order.lua` with target status `CANCELLED`.
  2. **Given** a duplicate cancel trigger arrives after `CANCELLED` is committed, **When** `rollback_order.lua` runs, **Then** it returns `ABORTED_ALREADY_TERMINAL` without double-restoring `stock:{sku}`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Atomic CAS Rollback (`scripts/lua/rollback_order.lua`)
Under `lock:order:{order_id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`), `scripts/lua/rollback_order.lua` SHALL transition `order:{order_id}:status` only from `PENDING_PAYMENT`, restore all `stock:{sku}` balances (`%.2f`), perform score-guarded `ZREM active_codes:{subtotal_idr}`, owner-safe `DEL pending_nominal:{total}`, and `ZREM orders:pending_expiry`.

```gherkin
Scenario: CAS guard prevents rollback of PAID order
  Given order "ORD-2002" has status "PAID" in Redis
  And "stock:RKB-ARG-CIKAS" is "47.50"
  When rollback_order.lua attempts to mark "ORD-2002" as "EXPIRED"
  Then it aborts with ABORTED_ALREADY_PAID without changing status from "PAID"
  And "stock:RKB-ARG-CIKAS" remains "47.50"
  And no stock or unique code is released
```

### Requirement: [REQ-002] Preprod `$env.*` Wiring, Sheets Isolation & Cancel Webhook
`WF-06` (`25 <= 25` nodes, `active: false`) SHALL resolve `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, and `REDIS_PORT` via `$env.*`, bind `rkb-google-sheets-sa` to update both `status` and `status_pesanan`, isolate Sheets errors without blocking Telegram `reorder:{order_id}` notices, and authenticate `POST /cancel-order` via `x-internal-secret`.

```gherkin
Scenario: WF-06 preserves Redis CAS rollback when Pesanan_B2B Sheets update fails
  Given WF-06 resolves PESANAN_B2B_DOC_ID and googleApi credential "rkb-google-sheets-sa"
  And order "ORD-2004" has committed atomic Redis rollback to "EXPIRED"
  When Google Sheets Pesanan_B2B returns HTTP 503
  Then WF-06 logs the Sheets audit error without re-running Lua CAS
  And still delivers the Telegram expiry notice via $env.TELEGRAM_API_BASE
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `OrderLifecycle` | `order:{order_id}:status` | `PENDING_PAYMENT -> PAID \| EXPIRED \| CANCELLED` | Terminal states are monotonic; never rollback `PAID` |
| `ExpiryIndex` | `orders:pending_expiry` | `ZSET` scored by `expires_at_epoch` | Removed on `PAID`, `EXPIRED`, or `CANCELLED` |

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Rollback of `PAID` orders & double-restoration | `0` occurrences | `bun test workflows/tests/expiry.test.ts` |
| `SC-002` | `callback_query` ACK latency (`cancel:*`) | `< 3,000 ms` (`timeout: 2500`) | `bun test workflows/tests/expiry.test.ts` |
| `SC-003` | Node budget & `$env.*` secret hygiene | `25 <= 25` nodes, `active: false`, `0` literal secrets | `mise run validate:workflows:deep` |

- **Owned Dossiers**:
  - [TECH-006-expiry-rollback.md](dossiers/TECH-006-expiry-rollback.md)
  - [TECH-019-wf06-expiry-column-alignment.md](dossiers/TECH-019-wf06-expiry-column-alignment.md)
  - [TECH-020-expiry-preprod-wiring.md](dossiers/TECH-020-expiry-preprod-wiring.md)
  - [TECH-025-wf06-cancel-webhook.md](dossiers/TECH-025-wf06-cancel-webhook.md)
- **Follow-Up Staging**: Direct invocation of `rollback_order.lua` in `scripts/test-redis-lua.sh` is staged in `.scratch/unique-code-allocation/` (alongside `alloc_paycode.lua` and `release_paycode.lua`).
