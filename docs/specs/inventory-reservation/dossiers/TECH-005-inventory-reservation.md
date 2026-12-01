---
id: TECH-005
title: "Atomic Inventory Reservation, Redlock Mutexes & Decimal-kg Lua CAS"
category: technical-spec
status: accepted
domain: "inventory-reservation"
date: "2026-11-30"
decision_makers: ["architect"]
governing_tickets: ["BOT-05"]
supersedes: []
---

# TECH-005: Atomic Inventory Reservation, Redlock Mutexes & Decimal-kg Lua CAS

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 2 (`OrderLifecycle`), governing issue `BOT-05` (`US-07`).
  - `[One-Way Door]` classification: Modifies `scripts/lua/**` and `workflows/**`, requiring explicit human approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Conversational Slot Extraction:** Excluded — *Rationale:* Owned by `TECH-004` (`conversational-intake`).
  - **Expiry & Cancellation Rollback:** Excluded — *Rationale:* Owned by `TECH-006` (`expiry-rollback`).
  - **Hermes Direct Stock Mutation:** Excluded — *Rationale:* Only n8n (never Hermes) executes Tier 2 checkout and `Pesanan_B2B` writes.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Customer"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        N8N["n8n WF-03 Checkout (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        SHEETS["Google Sheets Pesanan_B2B (n8n-only write)"]
    end

    TG --> N8N
    N8N -->|"1. SET lock:order:{id} NX PX 10000"| REDIS
    N8N -->|"2. Sorted SET lock:inventory:{sku} NX PX 5000"| REDIS
    N8N -->|"3. EVALSHA reserve_stock.lua (integer grams)"| REDIS
    N8N -->|"4. ZADD active_codes & orders:pending_expiry"| REDIS
    N8N -->|"5. Single Commit Write (PENDING_PAYMENT)"| SHEETS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero overselling or negative `stock:{sku}` under concurrent checkouts.
  2. Deadlock-free multi-SKU locking (`lock:order:{order_id}` 10s, sorted `lock:inventory:{sku}` 5s).
  3. Exact decimal `kg` arithmetic (`0.1`, `0.2`, `1.0`, `25.0 kg`) without `INCRBYFLOAT` binary float drift or RESP2 float truncation.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Legacy integer `DECRBY` / raw `INCRBYFLOAT` | Zero Lua changes | Binary float drift, no `< 0.1 kg` guard, masks `false` as `0` | **Rejected** — fails atomicity and precision drivers |
| **Option 1: Integer-Gram Lua CAS + Sorted Redlock** | Scale `kg` to integer grams (`* 1000`), validate all SKUs before `SET`, return `string.format("%.2f")`, sorted SKU locks | Exact arithmetic, all-or-nothing multi-SKU, deadlock-free | Requires `EVALSHA` `NoScriptError` reload handling | **Accepted** — satisfies all hard drivers |
| **Option 2: Optimistic `WATCH`/`MULTI` in n8n** | Client-side Redis `WATCH` retry loop | No Lua scripts | High retry contention under burst load; multi-RTT | **Rejected** — inferior latency and contention behavior |

- **Decision Outcome & Consequences:**
  - *Positive:* Guarantees all-or-nothing multi-SKU stock deduction, eliminates `0.19999999999999998` drift, and keeps `Pesanan_B2B` to a single commit write.
  - *Negative / Debt:* `scripts/test-redis-lua.sh` must be updated from integer `DECRBY` (`100 - 15`) to decimal `kg` CAS assertions while preserving `active_codes` ZSET tests.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — touches `scripts/lua/**` and `workflows/**`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy `scripts/lua/reserve_stock.lua` and `scripts/lua/release_lock.lua`, update `scripts/test-redis-lua.sh` (`L3`), then deploy `WF-03`.
- **Rollback Path:** `git restore scripts/lua/ scripts/test-redis-lua.sh workflows/` and flush transient `lock:*` keys.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `reserve_stock.lua` (`EVALSHA`) | Internal | Redis RESP3 (`rkb_internal`) | `< 10 ms` | `lock:order:{order_id}` |
| `release_lock.lua` (`EVALSHA`) | Internal | Redis RESP3 (`rkb_internal`) | `< 5 ms` | `owner_token` (`UUID`) |
| `Pesanan_B2B` Append/Commit | Outbound | Google Sheets API (n8n OAuth2) | `< 3,000 ms` | `order_id` |

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `lock:order:{order_id}` -> `String` (`SET ... {token_uuid} NX PX 10000`, retry budget `500 ms` with `50-100 ms` random jitter).
  - `lock:inventory:{sku}` -> `String` (`SET ... {token_uuid} NX PX 5000`, acquired in sorted lexicographical SKU order).
  - `stock:{sku}` -> `String` decimal `kg` (e.g., `"48.50"`) under `maxmemory-policy noeviction` + `appendonly yes`.
  - `order:{order_id}:status` -> `String` (`PENDING_PAYMENT` | `PAID` | `CANCELLED` | `EXPIRED`), `EX 86400`.
  - `active_codes:{subtotal_idr}` -> `ZSET` (member `code` in `10..999`, score `expires_at_epoch = now + 1800`).
  - `orders:pending_expiry` -> `ZSET` (member `order_id`, score `expires_at_epoch = now + 1800`).
- **Canonical Lua CAS Algorithm (`reserve_stock.lua`):**
  - `KEYS[1..N]` = `stock:{sku_1} .. stock:{sku_N}`; `ARGV[1..N]` = aggregated `qty_kg` decimal strings per SKU.
  - Validate every `KEYS[i]` (`if raw == false then return { err = "SKU_NOT_FOUND" }`), parse `qty_g = math.floor(qty_kg * 1000 + 0.5)` (`if qty_g < 100 then return { err = "MIN_ORDER_0_1_KG" }`), check `current_g >= qty_g` (`else return { err = "INSUFFICIENT_STOCK" }`).
  - Only after all `N` SKUs pass, execute `redis.call("SET", KEYS[i], string.format("%.2f", (current_g - qty_g) / 1000))` and return the array of updated `"%.2f"` strings.
- **Token-Checked Lock Release (`release_lock.lua`):**
  - `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> AcquiringOrderLock: Checkout Triggered
    AcquiringOrderLock --> AcquiringSkuLocks: lock:order acquired (10s)
    AcquiringOrderLock --> Failed: 500ms Retry Budget Exhausted
    AcquiringSkuLocks --> ReservingLuaCAS: Sorted lock:inventory acquired (5s)
    ReservingLuaCAS --> PENDING_PAYMENT: All SKUs OK + Code + Pesanan_B2B Commit
    ReservingLuaCAS --> Failed: SKU_NOT_FOUND / MIN_ORDER_0_1_KG / INSUFFICIENT_STOCK
    PENDING_PAYMENT --> [*]: Handed off to Settlement / TECH-006
    Failed --> [*]: Release Held Locks
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> AcquiringOrderLock` | `CHECKOUT_REQUESTED` | Valid `OrderDraftPayload` | `AcquiringOrderLock` | `SET lock:order:{id} {tok} NX PX 10000` |
| `AcquiringOrderLock -> AcquiringSkuLocks` | `ORDER_LOCK_OK` | Acquired within `500 ms` | `AcquiringSkuLocks` | Acquire `lock:inventory:{sku}` in sorted order |
| `AcquiringSkuLocks -> ReservingLuaCAS` | `SKU_LOCKS_OK` | All SKU locks acquired | `ReservingLuaCAS` | Run `reserve_stock.lua` (`EVALSHA`) |
| `ReservingLuaCAS -> PENDING_PAYMENT` | `RESERVATION_OK` | All SKUs `>= qty_g` & `>= 100g` | `PENDING_PAYMENT` | Allocate `active_codes`, `ZADD orders:pending_expiry`, 1x `Pesanan_B2B` write |
| `ReservingLuaCAS -> Failed` | `CAS_REJECTED` | Any SKU fails validation | `Failed` | Zero `stock:{sku}` or `Pesanan_B2B` writes; release locks |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-005-reservation.json",
  "title": "InventoryReservationResult",
  "$defs": {
    "ReservedItem": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "pattern": "^RKB-[A-Z0-9-]+$" },
        "deductedKg": { "type": "string", "pattern": "^[0-9]+\\.[0-9]{2}$" },
        "remainingKg": { "type": "string", "pattern": "^[0-9]+\\.[0-9]{2}$" }
      },
      "required": ["sku", "deductedKg", "remainingKg"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "orderId": { "type": "string", "minLength": 1 },
    "status": { "type": "string", "enum": ["PENDING_PAYMENT", "REJECTED"] },
    "uniqueCode": { "type": "integer", "minimum": 10, "maximum": 999 },
    "expiresAtEpoch": { "type": "integer", "minimum": 1 },
    "reservedItems": {
      "type": "array",
      "items": { "$ref": "#/$defs/ReservedItem" },
      "minItems": 1
    },
    "errorCode": {
      "type": "string",
      "enum": ["SKU_NOT_FOUND", "MIN_ORDER_0_1_KG", "INSUFFICIENT_STOCK", "LOCK_CONTENTION"]
    }
  },
  "required": ["orderId", "status"],
  "unevaluatedProperties": false
}
```

```typescript
export type ReservationErrorCode =
  | "SKU_NOT_FOUND"
  | "MIN_ORDER_0_1_KG"
  | "INSUFFICIENT_STOCK"
  | "LOCK_CONTENTION";

export interface ReservedItem {
  readonly sku: string;
  readonly deductedKg: string;
  readonly remainingKg: string;
}

export interface InventoryReservationResult {
  readonly orderId: string;
  readonly status: "PENDING_PAYMENT" | "REJECTED";
  readonly uniqueCode?: number;
  readonly expiresAtEpoch?: number;
  readonly reservedItems?: readonly ReservedItem[];
  readonly errorCode?: ReservationErrorCode;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `reserve_stock.lua` | `NoScriptError` after Redis restart | `EVALSHA` fails | `-NOSCRIPT` reply | Reload via `SCRIPT LOAD` / `register_script` once |
| `lock:order:{id}` | Contention `> 500 ms` | Duplicate submit blocked | Retry budget exhausted | Return `RKB_LOCK_CONTENTION` (`409`); no stock change |
| `Pesanan_B2B` Write | Sheets `429`/`5xx` after Lua CAS | Ledger out of sync | HTTP error on `WF-03` | Bounded retry (`maxTries: 3`, `waitBetweenTries: 5000`); if still failing, invoke `TECH-006` rollback |
| Lock Release | Worker stalls past `5s`/`10s` TTL | Lock auto-expires | Token mismatch (`0` returned) | `release_lock.lua` refuses to delete another owner's lock |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_MIN_ORDER_0_1_KG` | `400` | No (`4xx`) | Safe; no `stock:{sku}` mutated | Reject `< 0.1 kg` request |
| `RKB_SKU_NOT_FOUND` | `404` | No (`4xx`) | Safe; no `stock:{sku}` mutated | Notify customer SKU unavailable |
| `RKB_INSUFFICIENT_STOCK` | `409` | No (`4xx`) | Safe; all-or-nothing Lua abort | Offer available stock quantity |
| `RKB_LOCK_CONTENTION` | `409` | Yes (`409`) | Check `order:{id}:status` before retry | Back off and reconcile |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Customer | Submit validated `OrderDraftPayload` via `WF-02` | Direct `stock:{sku}` or `Pesanan_B2B` access |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-03` | `SET NX PX`, `EVALSHA` pre-registered scripts, `ZADD` | Arbitrary ad-hoc `EVAL` or `FLUSHALL` |
| `TZ_INTERNAL -> Sheets` | n8n `WF-03` | Single `PENDING_PAYMENT` row write to `Pesanan_B2B` | Writes from Hermes or Cloudflare Workers |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Non-n8n caller attempts `Pesanan_B2B` write | Only n8n holds Sheets OAuth2 write credentials | `edge/cli.ts check` |
| **Tampering** | Concurrent orders drive `stock:{sku}` negative | Sorted `lock:inventory:{sku}` + atomic Lua CAS | `scripts/test-redis-lua.sh` (`16379`) |
| **Repudiation** | Unattributed stock deduction | Emit `traceId`, `orderId`, `sku`, `deductedKg` JSON log | `bun test workflows/tests/catalog.test.ts` |
| **Info Disclosure** | Internal Redis keys leaked to customer | RFC 9457 maps errors to user-safe Indonesian replies | `bun test` |
| **Denial of Service** | AB-BA deadlock across multi-SKU orders | Lexicographical SKU lock sorting + `5s` lock TTL | `scripts/test-redis-lua.sh` (`16379`) |
| **Elevation of Privilege** | Stale worker deletes active mutex | Token-checked `release_lock.lua` (`GET == ARGV[1]`) | `scripts/test-redis-lua.sh` (`16379`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Log `traceId`, `orderId`, `sortedSkus`, `uniqueCode`, `luaLatencyMs`, and `sheetsCommitMs`.
- **Rollback Triggers:**
  - Revert if `scripts/test-redis-lua.sh` fails any decimal-kg CAS, `< 0.1 kg` rejection, or multi-SKU abort assertion.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `lock:order:{order_id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`) MUST release via token-checked Lua. | `L3` (`scripts/test-redis-lua.sh`) | `BOT-05` |
| **INV-02** | `reserve_stock.lua` MUST scale `kg` to integer grams, reject `< 0.1 kg` and `false` (`SKU_NOT_FOUND`), validate all SKUs before `SET`, and return `"%.2f"` strings. | `L3` (`scripts/test-redis-lua.sh`) | `BOT-05` |
| **INV-03** | n8n MUST write `PENDING_PAYMENT` to `Pesanan_B2B` exactly once per successful reservation and zero times on CAS failure. | `L1`/`L2` (`bun test workflows/tests/catalog.test.ts`) | `BOT-05` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `InventoryReservationResult` & unit-gram conversion helpers | `bun test` | `tdd/cli.ts verify --layer L0` |
| `L1` | Lock ordering, jitter retry, and single-commit `Pesanan_B2B` | `bun test workflows/tests/catalog.test.ts` | `tdd/cli.ts verify --layer L1` |
| `L2` | n8n `WF-03` checkout reservation flow | Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | Real Redis 7.2 Lua CAS, `< 0.1 kg`, multi-SKU, Redlock, ZSET | `scripts/test-redis-lua.sh` (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end concurrent reservation evaluator | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
