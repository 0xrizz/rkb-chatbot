---
id: TECH-015
title: "WF-07 Payment Code Allocation, Pesanan_B2B Append & Compensating Rollback"
category: technical-spec
status: accepted
domain: "unique-code-allocation"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-104"]
supersedes: []
---

# TECH-015: WF-07 Payment Code Allocation, Pesanan_B2B Append & Compensating Rollback

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 4 (`UniqueCodeAllocation`), governing issue `RKB-104` extending `TECH-007` (`alloc_paycode.lua`) and `TECH-014` (`WF-07` checkout).
  - `[One-Way Door]` classification: Modifies `workflows/wf07-checkout.json` to wire `scripts/lua/alloc_paycode.lua`, `orders:pending_expiry` ZSET registration, `Pesanan_B2B` row append, and automatic `scripts/lua/rollback_order.lua` compensation on downstream failure.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `alloc_paycode.lua` or `rollback_order.lua`:** Excluded — *Rationale:* Existing Lua scripts in `scripts/lua/` already enforce ZSET slot scanning (`10..999`), `pending_nominal:{total}` NX EX locks, and atomic CAS rollback.
  - **QRIS Generation & Telegram `sendPhoto`:** Excluded from `TECH-015` — *Rationale:* Owned by `TECH-016` (`RKB-105`), which consumes the `total_tagihan_idr` and `expires_at` produced here and triggers the same compensating rollback path on failure.

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge Gateway (WF-07 <= 25 nodes)"]
        RES["Reserve Stock (TECH-014)"]
        ALLOC["EVALSHA alloc_paycode.lua"]
        INIT["Init order:{id}:status, meta & orders:pending_expiry"]
        SHEETS["Google Sheets Append Pesanan_B2B (PENDING_PAYMENT)"]
        QRIS["TECH-016 QRIS + sendPhoto"]
        COMP["Compensate: EVALSHA rollback_order.lua (CANCELLED)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        GS[("Google Sheets: Pesanan_B2B")]
    end

    RES --> ALLOC --> REDIS
    ALLOC -->|"OK: k, total, expires_at"| INIT --> REDIS
    ALLOC -->|"PAYMENT_CODE_EXHAUSTED"| COMP
    INIT --> SHEETS --> GS
    SHEETS -->|"Sheets Error"| COMP
    SHEETS -->|"OK"| QRIS
    QRIS -->|"QRIS/TG Error"| COMP
    COMP --> REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Guarantee zero leaked stock or dangling payment codes when `alloc_paycode.lua`, `Pesanan_B2B` append, or `TECH-016` QRIS fails.
  2. Maintain exact `KEYS`/`ARGV` parity with `scripts/lua/alloc_paycode.lua` and `scripts/lua/rollback_order.lua` so `WF-04` and `WF-06` operate without schema drift.
  3. Keep `WF-07` within the 25-node n8n governance limit.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `WF-07` without `alloc_paycode` / `Pesanan_B2B` append / rollback | Zero edits | No `pending_nominal:*` key for `WF-04`; stock leaks on failure | **Rejected** — breaks E2E checkout |
| **Option 1: Linear Saga in `WF-07` with `rollback_order.lua` Compensation** | Run `alloc_paycode.lua`, persist `order:*` + `orders:pending_expiry`, append `Pesanan_B2B`, and route any error branch to `rollback_order.lua` (`CANCELLED`) | Zero leaked stock/codes; reuses battle-tested Lua CAS | Requires careful `unique_code` dummy/actual arg handling if `alloc_paycode` itself failed | **Accepted** — deterministic Saga compensation |
| **Option 2: Rely Only on `WF-06` 30-Minute Expiry** | Let failed checkouts expire after 1800 s | Fewer error branches in `WF-07` | Stock remains locked for 30 minutes on transient Sheets/QRIS errors | **Rejected** — poor inventory availability |

- **Decision Outcome & Consequences:**
  - *Positive:* Every successful reservation gets a unique nominal `subtotal + k`, `pending_nominal:{total}` (`EX 1800`), `orders:pending_expiry` ZSET entry, and `Pesanan_B2B` row (`status = "PENDING_PAYMENT"`, `status_pesanan = "PENDING_PAYMENT"`); every failure immediately restores stock and releases keys.
  - *Negative / Debt:* `WF-07` shares its 25-node budget with `TECH-014` and `TECH-016`; consolidated Code nodes are required.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf07-checkout.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `workflows/wf07-checkout.json` with `alloc_paycode.lua`, `Pesanan_B2B` append, and `rollback_order.lua` compensation, then re-import into n8n.
- **Rollback Path:** `git restore workflows/wf07-checkout.json` and flush test `order:*` / `pending_nominal:*` keys in staging Redis.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `alloc_paycode.lua` | Internal (`WF-07 -> Redis`) | `EVALSHA`/`EVAL` (`KEYS`: `active_codes:{subtotal}`, `pending_nominal:`; `ARGV`: `order_id`, `subtotal`, `now`, `1800`) | `< 250 ms` | `order_id` |
| `order:*` & `orders:pending_expiry` | Internal (`WF-07 -> Redis`) | `SET order:{id}:status PENDING_PAYMENT`, `SET order:{id}:meta <json>`, `ZADD orders:pending_expiry <expires_at> <order_id>` | `< 250 ms` | `order_id` |
| `Pesanan_B2B` Append | Outbound (`WF-07 -> Sheets`) | Google Sheets SA (`$env.PESANAN_B2B_DOC_ID`, sheet `Pesanan_B2B`) | `< 5,000 ms` | `order_id` |
| `rollback_order.lua` | Internal (`WF-07 -> Redis`) | `EVALSHA`/`EVAL` (`target_status = "CANCELLED"`, `expected_expires_at`) | `< 250 ms` | `order_id` |

### 3.2 Persistence, Cache & Lock Contracts

- **`alloc_paycode.lua` Exact Contract:**
  - `KEYS[1]`: `active_codes:{subtotal_idr}`
  - `KEYS[2]`: `pending_nominal:`
  - `ARGV[1]`: `order_id`, `ARGV[2]`: `subtotal_idr` (`1000..9999999999000`), `ARGV[3]`: `now` (epoch s), `ARGV[4]`: `1800` (TTL s).
  - Returns `[unique_code, total_tagihan_idr, expires_at]`.
- **`rollback_order.lua` Exact Contract (Compensating Path):**
  - `KEYS[1]`: `order:{order_id}:status`, `KEYS[2]`: `stock:{sku_1}`, `KEYS[3]`: `active_codes:{subtotal_idr}`, `KEYS[4]`: `orders:pending_expiry`, `KEYS[5]`: `pending_nominal:{total_tagihan_idr}`, `KEYS[6..N]`: `stock:{sku_2..k}`.
  - `ARGV[1]`: `"CANCELLED"`, `ARGV[2]`: `qty_kg_1`, `ARGV[3]`: `unique_code_str`, `ARGV[4]`: `order_id`, `ARGV[5]`: `expected_expires_at`, `ARGV[6..N]`: `qty_kg_2..k`.
- **`Pesanan_B2B` Appended Row Columns:**
  - `order_id`, `status: "PENDING_PAYMENT"`, `status_pesanan: "PENDING_PAYMENT"`, `settlement_ref_id: ""`, `amount_paid: total_tagihan_idr`, `chat_id`, `items_summary`, `created_at` (ISO-8601).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> StockReserved: TECH-014 OK
    StockReserved --> PaycodeAllocated: alloc_paycode.lua OK
    StockReserved --> RolledBack: PAYMENT_CODE_EXHAUSTED
    PaycodeAllocated --> SheetsAppended: Pesanan_B2B append OK
    PaycodeAllocated --> RolledBack: Sheets Error
    SheetsAppended --> ReadyForQris: Proceed to TECH-016
    SheetsAppended --> RolledBack: TECH-016 Error
    RolledBack --> [*]: Notify User Checkout Failed
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `StockReserved -> PaycodeAllocated` | `ALLOC_PAYCODE` | `alloc_paycode.lua` returns `[k, total, exp]` | `PaycodeAllocated` | Write `pending_nominal:{total}`, `order:{id}:meta`, `orders:pending_expiry` |
| `PaycodeAllocated -> SheetsAppended` | `APPEND_SHEET` | Google Sheets append `200 OK` | `SheetsAppended` | Row visible in `Pesanan_B2B` as `PENDING_PAYMENT` |
| `* -> RolledBack` | `DOWNSTREAM_ERR` | `status == PENDING_PAYMENT` | `RolledBack` | Run `rollback_order.lua` (`CANCELLED`); restore `stock:{sku}` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-015-wf07-paycode-allocation.json",
  "title": "Wf07PaycodeAllocation",
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "minLength": 4 },
    "subtotal_idr": { "type": "integer", "minimum": 1000 },
    "unique_code": { "type": "integer", "minimum": 10, "maximum": 999 },
    "total_tagihan_idr": { "type": "integer", "minimum": 1010 },
    "expires_at": { "type": "integer", "minimum": 1 },
    "status": { "type": "string", "const": "PENDING_PAYMENT" }
  },
  "required": ["order_id", "subtotal_idr", "unique_code", "total_tagihan_idr", "expires_at", "status"],
  "unevaluatedProperties": false
}
```

```typescript
export interface Wf07PaycodeAllocation {
  readonly order_id: string;
  readonly subtotal_idr: number;
  readonly unique_code: number;
  readonly total_tagihan_idr: number;
  readonly expires_at: number;
  readonly status: "PENDING_PAYMENT";
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `alloc_paycode.lua` | `PAYMENT_CODE_EXHAUSTED` (all 990 slots busy) | Order cannot get unique nominal | Redis error reply | Compensate stock via `rollback_order.lua` (or direct restore if `status` unset) and reply retry hint |
| `Pesanan_B2B` Append | Sheets API `429`/`5xx`/timeout | Ledger row missing | n8n node error output | Route to `rollback_order.lua` (`CANCELLED`) and notify user cleanly |
| `rollback_order.lua` | `ABORTED_ALREADY_PAID` | Concurrent `/settle` won race | Lua error reply | Do not notify failure; log race safely |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_PAYCODE_EXHAUSTED` | `503` | Yes (`5xx`) | Stock rolled back atomically | Prompt user to retry checkout |
| `RKB_SHEETS_APPEND_FAILED` | `502` | Yes (`5xx`) | Stock + paycode rolled back atomically | Prompt user to retry checkout |
| `RKB_ROLLBACK_FAILED` | `500` | Yes (`5xx`) | Emit `audit:checkout:rollback_error` | Alert ops; `WF-06` reaps after TTL |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `WF-07 -> Redis` | n8n `WF-07` | `EVALSHA` `alloc_paycode.lua`, `rollback_order.lua`, `order:*` | Setting `order:{id}:status = PAID` |
| `WF-07 -> Sheets` | Google SA | Append `PENDING_PAYMENT` row to `Pesanan_B2B` | Modifying `Katalog_Kopi` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `pending_nominal:{total}` collision | `alloc_paycode.lua` checks `EXISTS` + `SET NX EX` before `ZADD` | `L3` (`test:redis:lua`) |
| **Tampering** | Partial state left on Sheets failure | `rollback_order.lua` CAS restores stock & deletes `pending_nominal` | `L3` (`test:redis:lua`) |
| **Repudiation** | Missing audit trail for checkout failure | Log `traceId`, `orderId`, `outcome` on rollback | `L1` (`workflows/tests/`) |
| **Info Disclosure** | Sheets/Redis error leaked to Telegram | Surface Indonesian user-safe retry message only | `L1` (`workflows/tests/`) |
| **Denial of Service** | Failed orders exhaust stock & ZSET pool | Immediate `rollback_order.lua` compensation on error | `L1`/`L3` |
| **Elevation of Privilege** | `WF-07` writes `PAID` status | `WF-07` hardcodes `PENDING_PAYMENT` | `L1` (`workflows/tests/`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit `traceId`, `orderId`, `subtotalIdr`, `uniqueCode`, `totalTagihanIdr`, and `rollbackOutcome`; redact secrets.
- **Rollback Triggers:**
  - Revert if `WF-07` exceeds 25 nodes or `alloc_paycode.lua`/`rollback_order.lua` L3 tests fail.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-07` MUST allocate payment codes exclusively via `scripts/lua/alloc_paycode.lua` and register `order_id` in `orders:pending_expiry`. | `L1`/`L3` (`bun test`, `test:redis:lua`) | `RKB-104` |
| **INV-02** | `WF-07` MUST append a `PENDING_PAYMENT` row to `Pesanan_B2B` (`status` and `status_pesanan`) matching `order_id`. | `L1`/`L2` (`bun test`, staging Sheets) | `RKB-104` |
| **INV-03** | On `alloc_paycode`, `Pesanan_B2B`, or downstream `TECH-016` failure, `WF-07` MUST execute `scripts/lua/rollback_order.lua` (`CANCELLED`). | `L1`/`L3` (`bun test`, `test:redis:lua`) | `RKB-104` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `WF-07` node count `<= 25` & schema | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | Paycode wiring, Sheets row shape, rollback branch | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-07 -> Redis + Sheets` integration | Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | `alloc_paycode.lua` & `rollback_order.lua` | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end Telegram `/order` -> `Pesanan_B2B` | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
