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
version: 1.0.3
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Expiry & Cancellation Rollback

---

## 1. Purpose & Problem Framing

### Capability Purpose
Provide an idempotent, CAS-guarded atomic rollback pipeline (`WF-06`, `workflows/wf06-expiry-rollback.json`, `25` nodes `<= 25`, `active: false`) triggered by a 60-second expiry cron (`EXPIRED`), a Telegram `cancel:{order_id}` callback (`CANCELLED`), or an internal cancel webhook (`POST /webhook/cancel-order`), with pre-production `$env.*` parameterization and least-privilege Google Sheets `Pesanan_B2B` credential wiring so stock and unique payment codes are cleanly restored across dev and `env.preprod`.

### Implemented Architecture
- **Single Atomic Lua Script (`scripts/lua/rollback_order.lua`, `wf06-atomic-rollback`)**: Acquires `lock:order:{id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`) (releasing both in `finally`), guards `order:{order_id}:status == "PENDING_PAYMENT"` (`PAID -> ABORTED_ALREADY_PAID`, other -> `ABORTED_ALREADY_TERMINAL`), validates all `stock:{sku}` keys before any mutation, restores all SKUs in integer grams formatted as `%.2f`, performs score-guarded `ZREM` on `active_codes:{subtotal_idr}`, owner-safe `DEL` on `pending_nominal:{total}`, and `ZREM orders:pending_expiry order_id`.
- **Dual Triggers + Internal Cancel Webhook (`workflows/wf06-expiry-rollback.json`)**:
  - `wf06-schedule-trigger` (`*/1 * * * *`) + `wf06-scan-zset` (`ZRANGEBYSCORE orders:pending_expiry`).
  - `wf06-exec-trigger` + `wf06-answer-cb` (`timeout: 2500`, `< 3000 ms`) + `wf06-stale-cb-handler`.
  - `wf06-cancel-webhook` (`POST /cancel-order`) + `wf06-verify-cancel-secret` (`x-internal-secret` against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`).
- **Preprod `$env.*` Wiring & Sheets/Telegram**: Resolves `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, `REDIS_PORT`; binds `rkb-google-sheets-sa` (`Editor` on `Pesanan_B2B` only; `Katalog_Kopi` remains `Viewer`); updates both `status` and `status_pesanan`; isolates Sheets errors (`wf06-sheets-error`) without re-running Lua CAS or blocking Telegram notice; supports negative group `chat_id`s; sends HTML with `reorder:{order_id}` (`<= 64` bytes).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): CAS-Guarded Expiry Cron (`EXPIRED`) & Stock Restoration
- **Actor**: `WF-06 60-Second Expiry Cron`
- **Why this priority**: Prevents stale unpaid orders from locking inventory and payment codes while protecting `PAID` orders from race-condition rollbacks.
- **Independent Test**: Run `bun test workflows/tests/expiry.test.ts` and `scripts/test-redis-lua.sh` against Redis (`16379`) and `tg-mock` (`8081`) with expired `PENDING_PAYMENT` and settled `PAID` fixtures.
- **Acceptance Scenarios**:
  1. **Given** an order in `PENDING_PAYMENT` with `expires_at_epoch <= now` in `orders:pending_expiry`, **When** the 60s cron executes `rollback_order.lua`, **Then** it transitions the order to `EXPIRED`, restores `stock:{sku}`, releases `active_codes:{subtotal_idr}` and `pending_nominal:{total}`, removes the order from `orders:pending_expiry`, updates `Pesanan_B2B` (`status` and `status_pesanan`) via `rkb-google-sheets-sa`, and sends the Telegram notice.
  2. **Given** an order whose `order:{order_id}:status` is already `PAID`, **When** `rollback_order.lua` runs concurrently, **Then** it returns `ABORTED_ALREADY_PAID`, restores `0` stock, and leaves `active_codes` untouched.

### Story 2 (P2): Manual Inline Cancel (`CANCELLED`), Internal Cancel Webhook & Pre-Production Wiring
- **Actor**: `Customer / WF-02 Cancel Dispatch / Telegram Callback Handler`
- **Why this priority**: Lets customers release reserved stock immediately and ensures `WF-06` resolves Telegram, Redis, and Google Sheets `Pesanan_B2B` credentials in `env.preprod` without leaking secrets.
- **Independent Test**: Trigger `cancel:{order_id}` callback or `POST /webhook/cancel-order` in `bun test workflows/tests/expiry.test.ts` verifying `answerCallbackQuery` (`< 3,000 ms`), `$env.*` expression resolution, `rkb-google-sheets-sa` credential binding, and `tg-mock` payload parity.
- **Acceptance Scenarios**:
  1. **Given** a `PENDING_PAYMENT` order and a customer clicking `cancel:{order_id}` (or `WF-02` calling `POST /webhook/cancel-order` with `x-internal-secret`), **When** `WF-06` runs, **Then** it ACKs `answerCallbackQuery` (`< 3,000 ms`) when applicable and runs `rollback_order.lua` with target status `CANCELLED`.
  2. **Given** a duplicate cancel trigger arrives after `CANCELLED` is committed, **When** `rollback_order.lua` runs, **Then** it returns `ABORTED_ALREADY_TERMINAL` without double-restoring `stock:{sku}`.

### Story 3 (P3): Proactive Notification & Re-Order Inline UX
- **Actor**: `Customer / Telegram Bot API`
- **Why this priority**: Converts expired or cancelled sessions into immediate re-orders using valid HTML escaping and `<= 64`-byte `callback_data`.
- **Independent Test**: Assert `tg-mock` (`8081`) receives `parse_mode: "HTML"` with escaped `&`, `<`, `>` and `reorder:{order_id}` button `<= 64` UTF-8 bytes.
- **Acceptance Scenarios**:
  1. **Given** rollback completes for an `EXPIRED` or `CANCELLED` order, **When** `WF-06` dispatches `sendMessage`, **Then** the message uses `parse_mode: "HTML"` and includes `[🔄 Pesan Ulang Sekarang]` with `callback_data: "reorder:{order_id}"` (`<= 64` UTF-8 bytes).

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: Repeated cron ticks or double-clicked `cancel:{order_id}` are absorbed by Lua CAS (`PENDING_PAYMENT` check) with zero double-restoration. Stale `answerCallbackQuery` returning `"query is too old"` (`400`) is handled by `wf06-stale-cb-handler` as an idempotent no-op.
- **Dependency Unavailability**: If `Pesanan_B2B` update fails (`403`/`429`/`5xx`), `WF-06` logs the audit error via `wf06-sheets-error` without re-running Lua CAS and without blocking the Telegram notice.
- **Malformed or Oversized Payload**: `cancel:{order_id}` or `reorder:{order_id}` exceeding `64` UTF-8 bytes is rejected at payload construction.
- **Concurrency & Race Conditions**: `lock:order:{order_id}` (`PX 10000`) serializes settlement (`PAID`), 60s cron (`EXPIRED`), and manual cancel (`CANCELLED`).

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Dual-Trigger Entry & `lock:order` Serialization
When either the 60-second expiry cron (`ZRANGEBYSCORE orders:pending_expiry -inf <now>`), a `cancel:{order_id}` callback, or `POST /webhook/cancel-order` triggers rollback, `WF-06` SHALL acquire `lock:order:{order_id}` (`PX 10000`) before executing the atomic rollback.

#### Scenario: Dual triggers enter one serialized rollback routine
```gherkin
Background:
  Given Redis 7.2 is running with maxmemory-policy noeviction

Scenario: Dual triggers enter one serialized rollback routine
  Given order "ORD-2001" is in PENDING_PAYMENT
  When either the 60s cron expires "ORD-2001" or a customer clicks "cancel:ORD-2001"
  Then n8n acquires "lock:order:ORD-2001" with PX 10000
  And executes the atomic rollback under that mutex
```

### Requirement: [REQ-002] Step 1 CAS Guard Against `PAID` & Terminal States
While executing `scripts/lua/rollback_order.lua`, Redis Lua CAS SHALL transition `order:{order_id}:status` to `EXPIRED` or `CANCELLED` ONLY if the current status is `PENDING_PAYMENT`, aborting with `ABORTED_ALREADY_PAID` or `ABORTED_ALREADY_TERMINAL` and zero stock or code mutation otherwise.

#### Scenario: CAS guard prevents rollback of PAID order
```gherkin
Scenario: CAS guard prevents rollback of PAID order
  Given order "ORD-2002" has status "PAID" in Redis
  And "stock:RKB-ARG-CIKAS" is "47.50"
  When rollback_order.lua attempts to mark "ORD-2002" as "EXPIRED"
  Then it aborts with ABORTED_ALREADY_PAID without changing status from "PAID"
  And "stock:RKB-ARG-CIKAS" remains "47.50"
  And no stock or unique code is released
```

### Requirement: [REQ-003] Atomic Stock Restoration, Code Release & Re-Order UX
When the Lua CAS guard succeeds, `scripts/lua/rollback_order.lua` SHALL acquire sorted `lock:inventory:{sku}` (`PX 5000`), validate all `stock:{sku}` keys before mutation, restore `stock:{sku}` via integer-gram Lua (`%.2f`), execute score-guarded `ZREM active_codes:{subtotal_idr}`, owner-safe `DEL pending_nominal:{total}`, and `ZREM orders:pending_expiry`, and `WF-06` SHALL send an HTML Telegram notice with `reorder:{order_id}` (`<= 64` bytes).

#### Scenario: Complete atomic rollback restores stock, releases code, and notifies customer
```gherkin
Scenario: Complete atomic rollback restores stock, releases code, and notifies customer
  Given order "ORD-2003" is PENDING_PAYMENT with 1.0 kg of "RKB-ARG-CIKAS" and unique code 77
  And "stock:RKB-ARG-CIKAS" is "47.50"
  When rollback_order.lua transitions "ORD-2003" to "EXPIRED"
  Then "stock:RKB-ARG-CIKAS" is restored to "48.50"
  And "ORD-2003" is removed from "orders:pending_expiry"
  And code 77 is removed from "active_codes:{subtotal_idr}"
  And Telegram sendMessage delivers HTML with button "reorder:ORD-2003"
```

### Requirement: [REQ-020-01] Pre-Production `$env.*` Parameterization, `Pesanan_B2B` SA Binding & Cancel Webhook
`WF-06` (`25 <= 25` nodes, `active: false`) SHALL resolve `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, and `REDIS_PORT` via `$env.*` expressions, bind `wf06-update-sheets` to `credentials.googleApi.id = "rkb-google-sheets-sa"` (`Editor` on `Pesanan_B2B` only; `Katalog_Kopi` remains `Viewer`) updating both `status` and `status_pesanan`, isolate Sheets errors (`wf06-sheets-error`) without blocking Telegram `reorder:{order_id}` notices, and authenticate `POST /cancel-order` via `x-internal-secret`.

#### Scenario: WF-06 preserves Redis CAS rollback when Pesanan_B2B Sheets update fails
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
| `OrderLifecycle` | `order:{order_id}:status` | `PENDING_PAYMENT -> PAID \| EXPIRED \| CANCELLED` | `PAID`, `EXPIRED`, `CANCELLED` are terminal; no rollback from `PAID` |
| `ExpiryIndex` | `orders:pending_expiry` | `ZSET` scored by `expires_at_epoch` | Member removed upon `PAID`, `EXPIRED`, or `CANCELLED`; `1800 s` TTL |
| `UniqueCodePool` | `active_codes:{subtotal_idr}` | `ZSET` member `10..999` | Released via score-guarded `ZREM` only if Lua CAS succeeded |
| `StockBalance` | `stock:{sku}` | Decimal `kg` string (`"%.2f"`) | Restored via sorted `lock:inventory:{sku}` + integer-gram Lua |
| `Wf06PreprodEnvContract` | `PESANAN_B2B_DOC_ID` + `TELEGRAM_API_BASE` | `configured -> active` | `rkb-google-sheets-sa` has `Editor` on `Pesanan_B2B` only and `Viewer` on `Katalog_Kopi` |

### State Transition Guardrails
- **Terminal Monotonicity**: Once `PAID`, `EXPIRED`, or `CANCELLED`, `order:{order_id}:status` MUST NOT transition again.
- **Sheets Ownership**: Only n8n updates `Pesanan_B2B` (`EXPIRED` / `CANCELLED`); `Katalog_Kopi` remains strictly read-only (`Viewer`).

---

## 5. Success Criteria (`SC-NNN`)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Rollback of `PAID` orders under race | `0` occurrences | `bun test workflows/tests/expiry.test.ts` + Lua L3 |
| `SC-002` | Double-restoration on duplicate trigger | `0` occurrences | `bun test workflows/tests/expiry.test.ts` |
| `SC-003` | `callback_query` ACK latency (`cancel:*`) | `< 3,000 ms` (`timeout: 2500`) | `bun test` against `tg-mock` (`8081`) |
| `SC-004` | `reorder:{order_id}` callback size & HTML safety | `<= 64` UTF-8 bytes, `100%` escaped | `bun test workflows/tests/expiry.test.ts` |
| `SC-005` | Node budget, `$env.*` secret hygiene & SA credential binding | `25 <= 25` nodes, `active: false`, `0` literal secrets | `mise run validate:workflows:deep` + `lint:security` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - [`TECH-006-expiry-rollback.md`](dossiers/TECH-006-expiry-rollback.md) — 60s cron + `cancel:{order_id}` dual triggers, `lock:order:{order_id}` mutex, `PAID` CAS guard, atomic rollback, and Telegram re-order UX.
  - [`TECH-019-wf06-expiry-column-alignment.md`](dossiers/TECH-019-wf06-expiry-column-alignment.md) — Dual-column `Pesanan_B2B` update (`status` and `status_pesanan`).
  - [`TECH-020-expiry-preprod-wiring.md`](dossiers/TECH-020-expiry-preprod-wiring.md) — `[One-Way Door]` Parameterizes `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, and `REDIS_PORT` via `$env.*` and binds `wf06-update-sheets` to `rkb-google-sheets-sa`.
  - [`TECH-025-wf06-cancel-webhook.md`](dossiers/TECH-025-wf06-cancel-webhook.md) — Internal `/webhook/cancel-order` (`X-Internal-Secret` / `X-Settlement-Secret`) and negative group `chat_id` support.
- **Bounded Surfaces**:
  - `scripts/lua/rollback_order.lua`
  - `workflows/wf06-expiry-rollback.json` and `workflows/tests/expiry.test.ts`
- **Cross-Boundary Interactions**:
  - n8n -> Redis (`TZ_INTERNAL`): `ZRANGEBYSCORE orders:pending_expiry`, `lock:order:{id}`, `rollback_order.lua`, sorted `lock:inventory:{sku}`, score-guarded `ZREM active_codes:{subtotal_idr}`, owner-safe `DEL pending_nominal:{total}` over `$env.REDIS_HOST || 'rkb-redis'`.
  - n8n -> Telegram (`TZ_PUBLIC`): `answerCallbackQuery` (`< 3,000 ms`) + `sendMessage` (`parse_mode: "HTML"`) via `$env.TELEGRAM_API_BASE`.
  - n8n -> Google Sheets (`$env.PESANAN_B2B_DOC_ID`): Update `status` and `status_pesanan` to `EXPIRED` or `CANCELLED` via `rkb-google-sheets-sa`.
- **Public-Seam Testing Decisions**:
  - Test 60s expiry scan, manual `cancel:{order_id}`, `PAID` race guard, `$env.*` parameterization, and `tg-mock` (`8081`) payloads via `bun test workflows/tests/expiry.test.ts`.
  - Test Lua CAS state guard and integer-gram stock restoration via `mise run test:redis:lua` (`scripts/test-redis-lua.sh` on port `16379`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Order line items (`order_items_json`) and `subtotal_idr` / `unique_code` are persisted in Redis (`order:{order_id}:meta`) at `PENDING_PAYMENT` reservation so rollback does not need to poll Google Sheets.
- `rkb-google-sheets-sa` is granted `Editor` on `PESANAN_B2B_DOC_ID` only and `Viewer` on `KATALOG_KOPI_DOC_ID`.

### Open Clarifications
None; resolved in `TECH-006`, `TECH-019`, `TECH-020`, and `TECH-025`.

### Out of Scope
- Initial stock deduction and `PENDING_PAYMENT` commit (`inventory-reservation`, `TECH-005`).
- Settlement reconciliation transitioning `PENDING_PAYMENT -> PAID` (`SettlementReconciliation`).
- Direct edits to `workflows/wf04-settlement.json`.

---

## Pre-Production Integration Addendum (`TECH-019`)

- **`WF-06` Dual-Column Expiry Alignment:** `WF-06` (`Update Pesanan_B2B`) updates both `status` and `status_pesanan` to `$json.target_status` (`EXPIRED`) in `Pesanan_B2B` alongside Redis stock/paycode rollback.

## Staging Remediation Addendum (`TECH-025`)

- **`WF-06` Internal Cancel Webhook & Group `chat_id` (`TECH-025`):** Adds internal `/webhook/cancel-order` (`X-Internal-Secret` / `X-Settlement-Secret`, blocked from public `cloudflared`) for `bot/` manual cancellations, and accepts non-zero negative group `chat_id`s (`<= 25` nodes, `active: false` in git).
