---
id: TECH-014
title: "WF-02 Checkout Delegation & WF-07 Atomic Lua Stock Reservation"
category: technical-spec
status: accepted
domain: "inventory-reservation"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-103"]
supersedes: []
---

# TECH-014: WF-02 Checkout Delegation & WF-07 Atomic Lua Stock Reservation

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 3 (`InventoryReservation`), governing issue `RKB-103` extending `TECH-005` (`reserve_stock.lua`) and `TECH-004` (`WF-02`).
  - `[One-Way Door]` classification: Modifies `workflows/wf02-intake.json` (currently 21/25 nodes) and introduces `workflows/wf07-checkout.json` (`WF-07`), executing `scripts/lua/reserve_stock.lua` and `scripts/lua/alloc_paycode.lua`.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `reserve_stock.lua` or `alloc_paycode.lua`:** Excluded — *Rationale:* Existing Lua scripts in `scripts/lua/` already satisfy L3 atomic integer-gram CAS and ZSET payment-code invariants.
  - **Granting `Hermes` Checkout Authority:** Excluded — *Rationale:* `Hermes` remains Tier 1 read-only; all stock decrements and `order:{id}:status` writes execute inside n8n `WF-07`.

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n <= 25 nodes each)"]
        WF02["WF-02 Intake (<= 25 nodes)"]
        WF07["WF-07 Checkout Sub-Workflow (<= 25 nodes)"]
        QRIS["Workers QRIS Endpoint (QRIS_WORKER_URL)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        LUA_RES["scripts/lua/reserve_stock.lua"]
        LUA_PAY["scripts/lua/alloc_paycode.lua"]
    end

    WF02 -->|"Execute Workflow (order:sku:gram / /order)"| WF07
    WF07 -->|"EVALSHA reserve_stock.lua"| LUA_RES --> REDIS
    WF07 -->|"HSET order:{id}:status & meta"| REDIS
    WF07 -->|"EVALSHA alloc_paycode.lua"| LUA_PAY --> REDIS
    WF07 -->|"POST dynamic QRIS"| QRIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Keep `WF-02` within the 25-node n8n governance cap (currently 21 nodes; `TECH-012` + `TECH-014` must fit `<= 25`).
  2. Execute `scripts/lua/reserve_stock.lua` atomically and initialize `order:{order_id}:status = PENDING_PAYMENT` and `order:{order_id}:meta` so `/settle <orderId>`, `WF-04`, and `WF-06` run organically from Telegram.
  3. Never overload ZSET payment-code scores (`10..99` / `100..999`) with order lifecycle state.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep checkout unwired | Zero workflow edits | End-to-end Telegram orders cannot start | **Rejected** — blocks preprod E2E |
| **Option 1: `WF-02` Checkout Trigger -> `Execute Workflow` `WF-07`** | `WF-02` matches `order:<sku>:<gram>` or `/order <sku> <qty>` and delegates to `WF-07` | Keeps `WF-02 <= 25` nodes; isolates `reserve_stock.lua`, `order:*` init, `alloc_paycode.lua`, and QRIS in `WF-07` | Requires `WF07_CHECKOUT_WORKFLOW_ID` env var | **Accepted** — clean separation & node budget |
| **Option 2: Inline Checkout in `WF-02`** | Add Lua, `order:*` init, `alloc_paycode.lua`, and QRIS directly in `WF-02` | Single workflow file | Exceeds 25-node limit (`21 + 8 > 25`) | **Rejected** — violates n8n node governance |

- **Decision Outcome & Consequences:**
  - *Positive:* `WF-02` stays `<= 25` nodes; `WF-07` executes `reserve_stock.lua`, initializes `order:{id}:status` + `order:{id}:meta`, allocates payment code via `alloc_paycode.lua`, and sends QRIS invoice to Telegram.
  - *Negative / Debt:* `docker-compose.preprod.yml` / `.env.preprod` must supply `WF07_CHECKOUT_WORKFLOW_ID` alongside `WF02_INTAKE_WORKFLOW_ID`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf02-intake.json` and adds `workflows/wf07-checkout.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Import `workflows/wf07-checkout.json` into n8n, set `WF07_CHECKOUT_WORKFLOW_ID`, and update `workflows/wf02-intake.json` with the checkout trigger branch.
- **Rollback Path:** `git restore workflows/wf02-intake.json` and remove/deactivate `workflows/wf07-checkout.json`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `WF-02 -> WF-07` (`Execute Workflow`) | Internal | n8n sub-workflow (`WF07_CHECKOUT_WORKFLOW_ID`) | `< 5,000 ms` | `idemp:tg:{update_id}` |
| `reserve_stock.lua` | Internal (`WF-07`) | Redis `EVALSHA` / `EVAL` (`KEYS[1..N]=stock:{sku}`, `ARGV[1..N]=kg`) | `< 250 ms` | `order_id` |
| `order:{id}:status` & `order:{id}:meta` | Internal (`WF-07`) | Redis `SET` / `HSET` (`EX 1800` TTL alignment) | `< 250 ms` | `order_id` |
| `alloc_paycode.lua` | Internal (`WF-07`) | Redis `EVALSHA` (ZSET `10..99` / `100..999`) | `< 250 ms` | `order_id` |
| `QRIS_WORKER_URL` | Outbound (`WF-07`) | HTTPS (`INVOICE_API_SECRET`) | `< 3,000 ms` | `order_id` |

### 3.2 Persistence, Cache & Lock Contracts

- **`stock:{sku}`:** Decimal kg string (`>= 0.1` per item), decremented atomically only by `scripts/lua/reserve_stock.lua`.
- **`order:{order_id}:status`:** Redis `String` initialized to `"PENDING_PAYMENT"` (`EX 1800`).
- **`order:{order_id}:meta`:** Redis `Hash` storing `chat_id`, `items` (JSON), `base_amount_idr`, `paycode`, `total_amount_idr`, and `created_at` (`EX 1800`).
- **Trigger Formats in `WF-02`:**
  - Callback data: `order:<sku>:<gram>` (e.g., `order:RKB-ARG-CIKAS:100g` -> `0.1` kg).
  - Slash command: `/order <sku> <qty_kg>` (e.g., `/order RKB-ARG-CIKAS 1` -> `1.0` kg).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Parsed: WF-07 Triggered
    Parsed --> StockReserved: reserve_stock.lua OK
    Parsed --> Rejected: INVALID_NUMBER / SKU_NOT_FOUND / INSUFFICIENT_STOCK
    StockReserved --> OrderInitialized: SET order:{id}:status PENDING_PAYMENT
    OrderInitialized --> PaycodeAllocated: alloc_paycode.lua OK
    PaycodeAllocated --> QrisSent: Send QRIS & Total to Telegram
    Rejected --> [*]: Notify User Error
    QrisSent --> [*]: Await /settle or WF-06 Expiry
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Parsed` | `WF07_INVOKED` | Valid `sku`, `qty_kg >= 0.1`, `chat_id` | `Parsed` | Generate `order_id` (`RKB-...`) |
| `Parsed -> StockReserved` | `RESERVE_STOCK` | `reserve_stock.lua` returns balances | `StockReserved` | `stock:{sku}` decremented atomically |
| `Parsed -> Rejected` | `LUA_ERR` | `SKU_NOT_FOUND` / `INSUFFICIENT_STOCK` / `MIN_ORDER_0_1_KG` | `Rejected` | Send deterministic Telegram error |
| `StockReserved -> OrderInitialized` | `INIT_ORDER` | `stock` reserved | `OrderInitialized` | Write `order:{id}:status` + `order:{id}:meta` |
| `OrderInitialized -> PaycodeAllocated` | `ALLOC_CODE` | `alloc_paycode.lua` returns code | `PaycodeAllocated` | Compute `total_amount_idr = base + code` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-014-wf07-checkout.json",
  "title": "Wf07CheckoutInput",
  "$defs": {
    "CheckoutItem": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "pattern": "^RKB-[A-Z0-9-]+$" },
        "qty_kg": { "type": "string", "pattern": "^[0-9]+(\\.[0-9]{1,2})?$" }
      },
      "required": ["sku", "qty_kg"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "chat_id": { "type": "integer", "minimum": 1 },
    "order_id": { "type": "string", "minLength": 4 },
    "items": {
      "type": "array",
      "items": { "$ref": "#/$defs/CheckoutItem" },
      "minItems": 1
    }
  },
  "required": ["chat_id", "order_id", "items"],
  "unevaluatedProperties": false
}
```

```typescript
export interface CheckoutItem {
  readonly sku: string;
  readonly qty_kg: string;
}

export interface Wf07CheckoutInput {
  readonly chat_id: number;
  readonly order_id: string;
  readonly items: readonly CheckoutItem[];
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `reserve_stock.lua` | `NoScriptError` or `INSUFFICIENT_STOCK` | Reservation fails | Redis `-NOSCRIPT` / `err` | Fallback to `EVAL` once; surface deterministic stock message on `err` |
| `alloc_paycode.lua` | ZSET pool exhausted after `reserve_stock` | Stock held without paycode | Lua returns `err` | Compensate via `scripts/lua/rollback_order.lua` before replying |
| `QRIS_WORKER_URL` | `5xx` or timeout `> 3,000 ms` | Customer lacks QRIS | HTTP error / timeout | Compensate via `rollback_order.lua` or allow `/status` retry |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INSUFFICIENT_STOCK` | `409` | No (`4xx`) | Atomic Lua reject; stock unchanged | Notify customer of available stock |
| `RKB_SKU_NOT_FOUND` | `404` | No (`4xx`) | Atomic Lua reject; stock unchanged | Prompt customer to pick active SKU |
| `RKB_MIN_ORDER_0_1_KG` | `400` | No (`4xx`) | Atomic Lua reject; stock unchanged | Require `>= 0.1` kg (`100g`) |
| `RKB_PAYCODE_EXHAUSTED` | `503` | Yes (`5xx`) | Rollback reserved stock first | Retry checkout after backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `WF-02 -> WF-07` | n8n Internal | Pass verified `chat_id`, `sku`, `qty_kg` | Direct Lua `EVAL` from user text |
| `WF-07 -> Redis` | n8n `WF-07` | Execute `reserve_stock.lua`, `alloc_paycode.lua`, `order:*` | Modifying `cache:katalog_kopi` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `/order` from untrusted webhook | `WF-01` secret token + `WF-02` `chat_id` validation | `L1` (`workflows/tests/`) |
| **Tampering** | Negative or >2-decimal `qty_kg` drains stock | `reserve_stock.lua` regex & `qty_g < 100` guard | `L3` (`test:redis:lua`) |
| **Repudiation** | Order created without traceable metadata | `order:{id}:meta` stores `chat_id`, `items`, `paycode` | `L1`/`L3` |
| **Info Disclosure** | Lua error or Redis key leaked to Telegram | Map Lua `err` to user-safe Indonesian message | `L1` (`workflows/tests/`) |
| **Denial of Service** | Concurrent `/order` oversells stock | Single-threaded Redis Lua CAS + `noeviction` | `L3` (`test:redis:lua`) |
| **Elevation of Privilege** | Customer triggers `/settle` via `/order` | `WF-07` only sets `PENDING_PAYMENT`; `PAID` requires `WF-04` | `L1` (`workflows/tests/`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit `traceId`, `orderId`, `chatId`, `sku`, `qtyKg`, and `paycode` on reservation; never log secrets.
- **Rollback Triggers:**
  - Revert if `WF-02` or `WF-07` exceeds 25 nodes or `reserve_stock.lua` L3 tests fail.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-02` MUST delegate checkout triggers (`order:<sku>:<gram>` / `/order`) to `WF-07` via `Execute Workflow` while remaining `<= 25` nodes. | `L0`/`L1` (`validate:workflows:deep`, `bun test`) | `RKB-103` |
| **INV-02** | `WF-07` MUST reserve stock exclusively via `scripts/lua/reserve_stock.lua` and initialize `order:{id}:status = PENDING_PAYMENT` + `order:{id}:meta`. | `L1`/`L3` (`bun test`, `test:redis:lua`) | `RKB-103` |
| **INV-03** | On post-reservation failure (`alloc_paycode` / QRIS error), `WF-07` MUST invoke `rollback_order.lua` so stock is never leaked. | `L1`/`L3` (`bun test`, `test:redis:lua`) | `RKB-103` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `WF-02` & `WF-07` node count `<= 25` & schema | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | Trigger parsing, Lua error mapping, rollback path | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-02 -> WF-07 -> QRIS` integration | Docker `rkb_internal` + `tg-mock` | `tdd/cli.ts verify --layer L2` |
| `L3` | `reserve_stock.lua`, `alloc_paycode.lua`, `rollback_order.lua` | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end Telegram `/order` -> `/settle` | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
