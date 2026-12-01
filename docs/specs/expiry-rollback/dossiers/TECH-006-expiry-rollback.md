---
id: TECH-006
title: "Expiry & Cancellation 4-Step Atomic Rollback & PAID CAS Guard"
category: technical-spec
status: accepted
domain: "expiry-rollback"
date: "2026-11-30"
decision_makers: ["architect"]
governing_tickets: ["BOT-06"]
supersedes: []
---

# TECH-006: Expiry & Cancellation 4-Step Atomic Rollback & PAID CAS Guard

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 2 (`OrderLifecycle`), governing issue `BOT-06` (`US-06`).
  - `[One-Way Door]` classification: Modifies `scripts/lua/**` and `workflows/**`, requiring explicit human approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Initial Stock Reservation:** Excluded — *Rationale:* Owned by `TECH-005` (`inventory-reservation`).
  - **Settlement Reconciliation (`PAID` Transition):** Excluded — *Rationale:* Owned by `SettlementReconciliation`; `TECH-006` only guards against overwriting `PAID`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram cancel:{order_id} / Customer Notice"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        CRON["n8n 60s Schedule Trigger"]
        CB["n8n Callback Handler (answerCallbackQuery < 3s)"]
        RB["n8n WF-04 4-Step Rollback"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        SHEETS["Google Sheets Pesanan_B2B (n8n-only write)"]
    end

    CRON -->|"ZRANGEBYSCORE orders:pending_expiry -inf now"| REDIS
    TG --> CB -->|"target=CANCELLED"| RB
    CRON -->|"target=EXPIRED"| RB
    RB -->|"1. lock:order:{id} + Lua CAS (PENDING_PAYMENT only)"| REDIS
    RB -->|"2. Sorted lock:inventory:{sku} + restore_stock.lua"| REDIS
    RB -->|"3. ZREM active_codes:{subtotal_idr}"| REDIS
    RB -->|"Update EXPIRED / CANCELLED"| SHEETS
    RB -->|"4. sendMessage (HTML + reorder:{id})"| TG
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Single idempotent 4-step rollback pipeline shared by 60s expiry cron (`EXPIRED`) and inline cancel (`CANCELLED`).
  2. Strict CAS guard under `lock:order:{order_id}` (`PX 10000`) preventing rollback of `PAID` or already-terminal orders.
  3. Zero Google Sheets polling on the 60s cron tick (scan Redis `orders:pending_expiry` ZSET instead).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Manual or unguarded expiry cleanup | Zero new code | Leaks stock/codes; risks overwriting `PAID` orders | **Rejected** — fails atomicity and `PAID` guard |
| **Option 1: ZSET Expiry Index + `lock:order` + 4-Step Lua CAS Rollback** | 60s `ZRANGEBYSCORE` + `cancel:{id}` -> `lock:order` -> Lua CAS (`PENDING_PAYMENT` only) -> sorted `restore_stock.lua` -> `ZREM active_codes` -> HTML re-order UX | Zero Sheets polling, race-safe against `PAID`, no double-restore | Requires storing `order:{id}:meta` in Redis at checkout | **Accepted** — satisfies all hard drivers |
| **Option 2: Poll `Pesanan_B2B` Every 60s** | Query Google Sheets every minute for expired rows | No `orders:pending_expiry` ZSET | Exhausts Sheets API quota and introduces read-lag races with `PAID` | **Rejected** — fails quota and concurrency drivers |

- **Decision Outcome & Consequences:**
  - *Positive:* Both `EXPIRED` and `CANCELLED` share one deterministic, race-safe rollback path; `PAID` orders are immune to cron/cancel races.
  - *Negative / Debt:* `TECH-005` checkout must populate `orders:pending_expiry` and `order:{order_id}:meta`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — touches `scripts/lua/**` and `workflows/**`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy `cas_order_transition.lua` and `restore_stock.lua`, verify with `scripts/test-redis-lua.sh`, then activate `WF-04`.
- **Rollback Path:** Disable `WF-04` 60s Schedule Trigger and `git restore scripts/lua/ workflows/`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| n8n 60s Schedule (`WF-04`) | Internal | Cron (`*/1 * * * *`) | `< 5,000 ms` batch | `order:{order_id}:status` |
| Telegram `cancel:{order_id}` | Inbound | HTTPS Webhook (`WF-01` -> `WF-04`) | `< 3,000 ms` `answerCallbackQuery` | `order:{order_id}:status` |
| `cas_order_transition.lua` / `restore_stock.lua` | Internal | Redis RESP3 (`rkb_internal`) | `< 10 ms` | `lock:order:{order_id}` |
| Telegram `sendMessage` (Step 4) | Outbound | HTTPS Bot API (`parse_mode: "HTML"`) | `< 3,000 ms` | `order_id` + `targetStatus` |

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `lock:order:{order_id}` -> `String` (`SET ... {token_uuid} NX PX 10000`), released via `release_lock.lua`.
  - `order:{order_id}:status` -> `String` (`PENDING_PAYMENT` | `PAID` | `CANCELLED` | `EXPIRED`).
  - `order:{order_id}:meta` -> `String` JSON (`items[]`, `subtotal_idr`, `unique_code`, `chat_id`), `EX 86400`.
  - `orders:pending_expiry` -> `ZSET` (member `order_id`, score `expires_at_epoch`).
  - `active_codes:{subtotal_idr}` -> `ZSET` (member `unique_code`, removed via `ZREM` in Step 3).
  - `lock:inventory:{sku}` -> `String` (`SET ... {token_uuid} NX PX 5000`), acquired in sorted SKU order in Step 2.
  - `stock:{sku}` -> `String` decimal `kg` (`"%.2f"`), incremented via integer-gram Lua (`math.floor(x * 1000 + 0.5)`).
- **4-Step Atomic Rollback Sequence:**
  1. **Step 1 (CAS State Mutation):** Under `lock:order:{order_id}`, execute `cas_order_transition.lua` (`if status ~= "PENDING_PAYMENT" then return { err = "ALREADY_" .. status }`). If already `PAID`, `EXPIRED`, or `CANCELLED`, release `lock:order:{order_id}` and exit cleanly. Otherwise set `order:{order_id}:status` to `EXPIRED` or `CANCELLED` and update `Pesanan_B2B` via n8n.
  2. **Step 2 (Atomic Stock Restoration):** Acquire `lock:inventory:{sku}` (`PX 5000`) in sorted SKU order, add `qty_kg` via integer-gram Lua (`restore_stock.lua`, formatted `"%.2f"`), `ZREM orders:pending_expiry {order_id}`, release `lock:inventory:{sku}`.
  3. **Step 3 (Unique Code Deallocation):** `ZREM active_codes:{subtotal_idr} {unique_code}`.
  4. **Step 4 (Notification & Re-Order UX):** `sendMessage` (`parse_mode: "HTML"`, `&` -> `<` -> `>` escaped) with inline button `[🔄 Pesan Ulang Sekarang]` (`callback_data: "reorder:{order_id}"`, `Buffer.byteLength <= 64`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> PENDING_PAYMENT: From TECH-005
    PENDING_PAYMENT --> PAID: Settlement Webhook (External)
    PENDING_PAYMENT --> EXPIRED: 60s Cron (CAS == PENDING_PAYMENT)
    PENDING_PAYMENT --> CANCELLED: Inline cancel:{id} (CAS == PENDING_PAYMENT)
    EXPIRED --> [*]
    CANCELLED --> [*]
    PAID --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `PENDING_PAYMENT -> EXPIRED` | `CRON_EXPIRY_SCAN` | `expires_at_epoch <= now` & CAS `== PENDING_PAYMENT` | `EXPIRED` | Steps 1-4: Sheets `EXPIRED`, restore `stock:{sku}`, `ZREM` code & expiry index, HTML notice |
| `PENDING_PAYMENT -> CANCELLED` | `INLINE_CANCEL_CLICK` | `cancel:{id}` & CAS `== PENDING_PAYMENT` | `CANCELLED` | `answerCallbackQuery` (`< 3s`), Steps 1-4: Sheets `CANCELLED`, restore `stock:{sku}`, `ZREM`, HTML notice |
| `PAID -> PAID` | `CRON_OR_CANCEL_RACE` | `order:{id}:status == "PAID"` | `PAID` | Abort Step 1 cleanly; `0` stock/code mutation |
| `EXPIRED/CANCELLED -> NoOp` | `DUPLICATE_ROLLBACK` | `status != "PENDING_PAYMENT"` | Unchanged | Idempotent exit; `0` double-restoration |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-006-rollback.json",
  "title": "OrderRollbackResult",
  "$defs": {
    "RestoredItem": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "pattern": "^RKB-[A-Z0-9-]+$" },
        "restoredKg": { "type": "string", "pattern": "^[0-9]+\\.[0-9]{2}$" },
        "newBalanceKg": { "type": "string", "pattern": "^[0-9]+\\.[0-9]{2}$" }
      },
      "required": ["sku", "restoredKg", "newBalanceKg"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "orderId": { "type": "string", "minLength": 1 },
    "outcome": {
      "type": "string",
      "enum": ["EXPIRED", "CANCELLED", "ABORTED_ALREADY_PAID", "ABORTED_ALREADY_TERMINAL"]
    },
    "restoredItems": {
      "type": "array",
      "items": { "$ref": "#/$defs/RestoredItem" }
    },
    "releasedCode": { "type": ["integer", "null"], "minimum": 10, "maximum": 999 },
    "notificationSent": { "type": "boolean" }
  },
  "required": ["orderId", "outcome", "notificationSent"],
  "unevaluatedProperties": false
}
```

```typescript
export type RollbackOutcome =
  | "EXPIRED"
  | "CANCELLED"
  | "ABORTED_ALREADY_PAID"
  | "ABORTED_ALREADY_TERMINAL";

export interface RestoredItem {
  readonly sku: string;
  readonly restoredKg: string;
  readonly newBalanceKg: string;
}

export interface OrderRollbackResult {
  readonly orderId: string;
  readonly outcome: RollbackOutcome;
  readonly restoredItems?: readonly RestoredItem[];
  readonly releasedCode?: number | null;
  readonly notificationSent: boolean;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Settlement vs. Expiry Race | Both run at `t = 1800s` | Risk of rolling back `PAID` | `lock:order:{id}` + Step 1 CAS | Winner commits `PAID`; loser sees `ALREADY_PAID` and aborts |
| `answerCallbackQuery` | Stale click (`> 60s`) | Telegram `400 query is too old` | HTTP `400` body check | Treat `"query is too old"` as idempotent no-op |
| `Pesanan_B2B` Update | Sheets `429` / `5xx` | Ledger lags Redis | HTTP error in `WF-04` | Retry (`maxTries: 3`, `waitBetweenTries: 5000`) + `WF-06` alert; continue Steps 2-3 |
| Telegram `sendMessage` | Transient `429`/`5xx` | Notice delayed | `onError: "continueErrorOutput"` | Bounded retry (`maxTries: 3`, `waitBetweenTries: 5000`); never revert stock restoration |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ROLLBACK_ALREADY_PAID` | `409` | No (`4xx`) | Safe; no stock/code mutated | Exit rollback cleanly; order is `PAID` |
| `RKB_CALLBACK_DATA_TOO_LONG` | `400` | No (`4xx`) | Safe; validated pre-send | Truncate/shorten `order_id` format (`<= 64` bytes) |
| `RKB_SHEETS_SYNC_FAILED` | `502` | Yes (`5xx`) | Safe; Redis CAS already terminal | Retry `Pesanan_B2B` update via `WF-06` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Customer | Click `cancel:{order_id}` / `reorder:{order_id}` inline buttons | Cancelling another `chat_id`'s order (verify `chat_id` ownership) |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-04` | `ZRANGEBYSCORE`, `lock:order`, Lua CAS, `restore_stock.lua`, `ZREM` | Modifying `PAID` orders or deleting `stock:{sku}` |
| `TZ_INTERNAL -> Sheets` | n8n `WF-04` | Update `Pesanan_B2B` `status_pesanan` (`EXPIRED` / `CANCELLED`) | Writes from Hermes or Cloudflare Workers |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `cancel:{order_id}` from wrong user | Verify `callback_query.message.chat.id == order_meta.chat_id` | `bun test workflows/tests/expiry.test.ts` |
| **Tampering** | Race overwrites `PAID` order to `EXPIRED` | `lock:order:{id}` + Step 1 Lua CAS (`== "PENDING_PAYMENT"`) | `scripts/test-redis-lua.sh` (`16379`) |
| **Repudiation** | Silent stock restoration without audit trail | Emit `STOCK_RELEASED` structured log (`traceId`, `orderId`, `outcome`) | `bun test workflows/tests/expiry.test.ts` |
| **Info Disclosure** | Unescaped HTML in Telegram notice | Escape `&`, `<`, `>` in order; `parse_mode: "HTML"` | `bun test` + `tg-mock` (`8081`) |
| **Denial of Service** | 60s cron polls Google Sheets and hits quota | Scan Redis `orders:pending_expiry` ZSET (`ZRANGEBYSCORE`) | `bun test workflows/tests/expiry.test.ts` |
| **Elevation of Privilege** | Customer triggers `reorder` for unowned order | Validate `chat_id` ownership before pre-filling draft | `bun test workflows/tests/expiry.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit single-line JSON with `traceId`, `orderId`, `trigger` (`"cron_60s" | "manual_cancel"`), `outcome`, `restoredItems`, and `latencyMs`.
- **Rollback Triggers:**
  - Halt rollout if any `PAID` order is modified by `WF-04` or if `stock:{sku}` restoration diverges from integer-gram exactness.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | Both 60s cron (`EXPIRED`) and `cancel:{order_id}` (`CANCELLED`) MUST acquire `lock:order:{order_id}` (`PX 10000`) and pass Step 1 Lua CAS (`== "PENDING_PAYMENT"`). | `L3` (`scripts/test-redis-lua.sh`) + `L1` (`expiry.test.ts`) | `BOT-06` |
| **INV-02** | Step 2 MUST restore `stock:{sku}` via sorted `lock:inventory:{sku}` + integer-gram Lua (`"%.2f"`) and `ZREM orders:pending_expiry`; Step 3 MUST `ZREM active_codes:{subtotal_idr}`. | `L3` (`scripts/test-redis-lua.sh`) | `BOT-06` |
| **INV-03** | Step 4 MUST send `parse_mode: "HTML"` escaped notice with `reorder:{order_id}` (`<= 64` UTF-8 bytes) and `answerCallbackQuery` (`< 3,000 ms`). | `L2` (`bun test workflows/tests/expiry.test.ts` + `tg-mock`) | `BOT-06` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `OrderRollbackResult` & callback_data `<= 64` byte guards | `bun test` | `tdd/cli.ts verify --layer L0` |
| `L1` | 4-step rollback orchestration, `PAID` guard, HTML escaping | `bun test workflows/tests/expiry.test.ts` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-04` cron + `cancel:*` callback + `tg-mock` (`8081`) | `bun test` + Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | `cas_order_transition.lua` + `restore_stock.lua` + ZSET cleanup | `scripts/test-redis-lua.sh` (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end expiry & cancel race evaluator | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
