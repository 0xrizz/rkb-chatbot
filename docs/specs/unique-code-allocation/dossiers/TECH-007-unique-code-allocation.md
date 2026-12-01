---
id: TECH-007
title: "Redis 7.2 ZSET Unique Code Allocator and O(1) Nominal Index"
category: technical-spec
status: accepted
domain: "unique-code-allocation"
date: "2026-11-30"
decision_makers: []
governing_tickets: [BOT-07]
supersedes: []
---

# TECH-007: Redis 7.2 ZSET Unique Code Allocator and O(1) Nominal Index

> **[One-Way Door]** This dossier governs `scripts/lua/**` and `workflows/**` (`ONE_WAY_DOOR_GLOBS`). Human approval is required before setting `status: accepted` or granting a Stage 4 `ExecutionLease`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-02` unique payment code allocation in Bounded Context 3 (`SettlementReconciliation`), originating from `BOT-07`.
  - Brownfield constraint: `.mise.toml` pins `redis = "7.2.4"` (which lacks per-field Hash TTLs), and `scripts/test-redis-lua.sh` already uses a Redis `ZSET` pattern on port `16379`. This contract formally retires legacy `Hash` prose for `active_codes:{subtotal_idr}` in favor of `ZSET` and adds the `[100, 999]` overflow band, score-guarded `ZREM` release, and `pending_nominal:{total_tagihan_idr}` O(1) index.
- **Explicit Non-Goals (with Rationale):**
  - **EMVCo QRIS Payload Generation:** Excluded — governed by `TECH-008` (`dynamic-qris`).
  - **Email Settlement Matching & `PAID` Transition:** Excluded — governed by `TECH-009` (`settlement-matching`).
  - **Google Sheets Reads During Checkout/Matching:** Excluded — violates Zero-Write / O(1) Redis lookup invariants.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Buyer"]
        CF["Cloudflare Tunnel"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n Checkout / Expiry Workflows"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2.4 (noeviction + AOF)")]
        LUA["Lua CAS Allocator & Release Scripts"]
    end

    TG --> CF --> N8N
    N8N -->|"EVALSHA allocate_code / release_code"| REDIS
    REDIS --> LUA
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Redis `7.2.4` does not support per-field Hash TTLs; per-code `1800s` expiry requires native score pruning.
  2. Concurrent checkouts for identical `subtotal_idr` must never produce colliding `total_tagihan_idr` values (`0` collisions across `990` slots).
  3. Delayed `60s` expiry sweeps must never delete a newly re-allocated lease for the same numeric code `k`.
  4. `settlement-matching` (`TECH-009`) requires O(1) lookup from `amount_paid` to `order_id` without scanning Google Sheets.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep legacy `Hash` prose and `10..99`-only test script | Zero migration effort | Impossible per-field TTL in Redis 7.2; caps capacity at 90 | **Rejected** — fails Redis 7.2 capability & 990-slot capacity |
| **Option 1: ZSET `active_codes:{subtotal_idr}` + `pending_nominal:{total}` Lua CAS** | Single atomic Lua `EVALSHA` prunes `score <= now`, scans `[10, 99]` then `[100, 999]`, writes ZSET + `pending_nominal` `EX 1800` | Native O(log N) expiry pruning, 990 slots, O(1) nominal index, race-free | Requires `EVALSHA` `NoScriptError` reload handling | **Accepted** — satisfies all hard drivers |
| **Option 2: Separate `code:{subtotal}:{k}` Keys + `SCAN`** | Individual string keys per slot | Simple `SET NX EX 1800` | `O(N)` roundtrips or `KEYS`/`SCAN` latency spikes | **Rejected** — breaks atomic single-roundtrip budget |

- **Decision Outcome & Consequences:**
  - *Positive:* Atomic single-roundtrip allocation across `990` slots (`10..99` primary, `100..999` overflow), O(1) nominal lookup for `TECH-009`, and ABA-safe score-guarded `ZREM` release.
  - *Negative / Debt:* Callers must use `register_script` / `EVALSHA` with `NoScriptError` single-retry `EVAL` fallback.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` touching `scripts/lua/**` and `workflows/**`. Requires `approved_one_way_doors` on `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy updated `scripts/lua/` scripts, verify against isolated Redis `16379` via `scripts/test-redis-lua.sh`, then update n8n checkout and expiry workflows to pass `order_id` and `expected_expires_at`.
- **Rollback Path:** `git restore scripts/lua/ workflows/` and flush transient `active_codes:*` / `pending_nominal:*` keys only during maintenance window (active `PENDING_PAYMENT` orders retain their existing `1800s` TTL).

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `allocate_unique_code.lua` | Internal (`n8n -> Redis`) | Redis RESP2/3 (`rkb_internal`) | `< 10 ms` | `order_id` + `subtotal_idr` |
| `release_unique_code.lua` | Internal (`n8n -> Redis`) | Redis RESP2/3 (`rkb_internal`) | `< 10 ms` | `(subtotal_idr, unique_code, expected_expires_at)` |
| `scripts/test-redis-lua.sh` | Verification (`L3`) | Redis CLI / Bun (`127.0.0.1:16379`) | `< 5 s` | Isolated test DB |

- **Contract Stability:** Breaking changes to `KEYS` / `ARGV` ordering MUST increment contract version or set `supersedes: [TECH-007]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `active_codes:{subtotal_idr}` (`ZSET`): Member is stringified integer code `"10"`..`"999"`; score is Unix expiry epoch `now + 1800`. Key-level `EXPIRE active_codes:{subtotal_idr} 1800` is refreshed on every allocation as a safety net for abandoned subtotals.
  - `pending_nominal:{total_tagihan_idr}` (`String` JSON): Value `{"order_id":"...","subtotal_idr":150000,"unique_code":10,"expires_at":1732955400}`, written with `SET ... NX EX 1800`. Enables O(1) lookup in `TECH-009`.
  - `order:{order_id}:status` (`Hash` / `String`): Stores `PENDING_PAYMENT | PAID | CANCELLED | EXPIRED` separately; NEVER overload ZSET scores with order lifecycle state.
- **Locking & Lua Pitfalls:**
  - Wrap every `ARGV[n]` in `tonumber(...)` before arithmetic.
  - Redis `ZSCORE` returns RESP2 Nil, which maps to Lua boolean `false` (never `nil`); check `score == false or tonumber(score) <= now`.
  - **Allocation (`allocate_unique_code.lua`)**:
    1. `ZREMRANGEBYSCORE KEYS[1] -inf now`
    2. Scan `k = 10..99` (primary), then `k = 100..999` (overflow).
    3. For each candidate `k`: if `ZSCORE KEYS[1] tostring(k)` is `false` (or `<= now`) AND `EXISTS pending_nominal:{subtotal + k} == 0`, execute `ZADD KEYS[1] expires_at tostring(k)`, `EXPIRE KEYS[1] ttl`, `SET pending_nominal:{subtotal + k} payloadJson NX EX ttl`, and return `{ k, total_tagihan_idr, expires_at }`.
    4. If all `990` slots are occupied, return `{ err = "PAYMENT_CODE_EXHAUSTED" }` (or `-1` sentinel in raw integer mode).
  - **Release (`release_unique_code.lua`)**:
    1. Read `local score = redis.call("ZSCORE", KEYS[1], ARGV[1])`.
    2. If `score ~= false and tonumber(score) <= tonumber(ARGV[2])`, execute `ZREM KEYS[1] ARGV[1]`.
    3. Read `pending_nominal:{total}` (`KEYS[2]`); if present and `cjson.decode(val).order_id == ARGV[3]`, execute `DEL KEYS[2]`.
  - **Persistence:** Redis 7.2 MUST run with `maxmemory-policy noeviction`, `appendonly yes`, and `appendfsync everysec`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Free: Initial / Pruned
    Free --> Leased: allocate_unique_code (score = now + 1800)
    Leased --> Released: release_unique_code (PAID / CANCELLED, score <= expected)
    Leased --> Expired: score <= now (ZREMRANGEBYSCORE or sweep)
    Released --> [*]
    Expired --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Free -> Leased` | `ALLOCATE_CODE` | Slot in `[10, 999]` free & `pending_nominal` absent | `Leased` | `ZADD` score `now+1800`, `SET pending_nominal` `EX 1800` |
| `Free -> Free` | `ALLOCATE_CODE` | All `990` slots have `score > now` | `Free` | Return `PAYMENT_CODE_EXHAUSTED`; zero mutations |
| `Leased -> Released` | `RELEASE_CODE` | `score <= expected_expires_at` | `Released` | `ZREM` code; owner-checked `DEL pending_nominal` |
| `Leased -> Leased` | `RELEASE_CODE` (stale) | `score > expected_expires_at` | `Leased` | No-op; log stale release ignored |
| `Leased -> Expired` | `TTL_ELAPSED` | `now >= score` | `Expired` | Pruned on next `ZREMRANGEBYSCORE` or sweep |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-007-unique-code-allocation.json",
  "title": "UniqueCodeAllocationEnvelope",
  "$defs": {
    "PendingNominalRecord": {
      "type": "object",
      "properties": {
        "order_id": { "type": "string", "minLength": 1 },
        "subtotal_idr": { "type": "integer", "minimum": 1000 },
        "unique_code": { "type": "integer", "minimum": 10, "maximum": 999 },
        "expires_at": { "type": "integer", "minimum": 1 }
      },
      "required": ["order_id", "subtotal_idr", "unique_code", "expires_at"],
      "unevaluatedProperties": false
    },
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "orderId": { "type": "string", "minLength": 1 },
    "subtotalIdr": { "type": "integer", "minimum": 1000 },
    "uniqueCode": { "type": "integer", "minimum": 10, "maximum": 999 },
    "totalTagihanIdr": { "type": "integer", "minimum": 1010 },
    "ttlSeconds": { "type": "integer", "const": 1800 },
    "expiresAt": { "type": "integer", "minimum": 1 },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["orderId", "subtotalIdr", "uniqueCode", "totalTagihanIdr", "ttlSeconds", "expiresAt"],
  "unevaluatedProperties": false
}
```

```typescript
export interface PendingNominalRecord {
  readonly order_id: string;
  readonly subtotal_idr: number;
  readonly unique_code: number;
  readonly expires_at: number;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}

export interface UniqueCodeAllocationResult {
  readonly orderId: string;
  readonly subtotalIdr: number;
  readonly uniqueCode: number;
  readonly totalTagihanIdr: number;
  readonly ttlSeconds: 1800;
  readonly expiresAt: number;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Redis Lua CAS | `NoScriptError` on restart/flush | `EVALSHA` fails | `-NOSCRIPT` error | Reload via `EVAL` once (`register_script`), then fail closed |
| Redis Connection | Timeout (`> 250 ms`) or OOM | Checkout blocked | Socket timeout / `-OOM` | Fail closed with `503`; never issue unindexed codes |
| Pool Exhaustion | All `990` slots active | New checkout rejected | `PAYMENT_CODE_EXHAUSTED` | Return `409` / user prompt to retry later |
| Delayed Expiry Sweep | Sweep runs after slot re-used | Risk of deleting new lease | `score > expected_expires_at` | Score-guarded `ZREM` skips deletion |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_PAYMENT_CODE_EXHAUSTED` | `409` | No (`4xx`) | Zero state mutated | Inform buyer slot pool is temporarily full |
| `RKB_INVALID_SUBTOTAL` | `400` | No (`4xx`) | Zero state mutated | Fix `subtotal_idr` (`>= 1000`) |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Check `order:{order_id}:status` before retry | Retry with exponential backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Buyer | Initiate checkout via authenticated bot flow | Selecting or overriding `unique_code` |
| `TZ_EDGE -> TZ_INTERNAL` | n8n Workflow | Invoke `EVALSHA` on pre-registered Lua scripts over `rkb_internal` | Arbitrary `FLUSHALL`, `CONFIG`, or unguarded `DEL` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Buyer attempts to supply custom `unique_code` | Code allocated server-side only inside `TZ_INTERNAL` Lua | `L3` Lua test (`16379`) |
| **Tampering** | Race condition assigns duplicate code to two orders | Single-threaded Redis Lua CAS + `pending_nominal` `NX` | `L3` concurrency test |
| **Repudiation** | Missing trace of which order held `pending_nominal` | `PendingNominalRecord` embeds `order_id` + structured log | `L1` / `L3` test |
| **Info Disclosure** | Internal Redis keys leaked to buyer | Buyer sees only `total_tagihan_idr` and QRIS | `L2` workflow test |
| **Denial of Service** | Abandoned checkouts starve `[10, 99]` | `1800s` TTL + `ZREMRANGEBYSCORE` + `900` overflow slots | `L3` Lua test (`16379`) |
| **Elevation of Privilege** | Stale expiry sweep evicts newer order's code | Score-guarded `ZREM` (`score <= expected_expires_at`) | `L3` Lua test (`16379`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit single-line JSON on every allocation, exhaustion, and release: `traceId`, `orderId`, `subtotalIdr`, `uniqueCode`, `expiresAt`, `latencyMs`.
- **Rollback Triggers:**
  - Halt rollout if `scripts/test-redis-lua.sh` fails, any collision occurs in `pending_nominal`, or Redis `noeviction` is disabled.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `active_codes:{subtotal_idr}` MUST be a Redis 7.2 `ZSET` with Unix epoch scores (`now + 1800`), scanning `[10, 99]` before `[100, 999]` (`990` total slots). | `L3` (`scripts/test-redis-lua.sh`) | `BOT-07` |
| **INV-02** | Allocation MUST fail closed (`PAYMENT_CODE_EXHAUSTED`) when all `990` slots are active and MUST write `pending_nominal:{total_tagihan_idr}` atomically. | `L3` (`scripts/test-redis-lua.sh`) | `BOT-07` |
| **INV-03** | Release MUST use score-guarded `ZREM` (`score <= expected_expires_at`) and owner-checked `DEL` on `pending_nominal:{total_tagihan_idr}`. | `L3` (`scripts/test-redis-lua.sh`) | `BOT-07` |

```bash
# Phase 1 & Phase 2 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature unique-code-allocation --json
bash scripts/test-redis-lua.sh
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `PendingNominalRecord` & envelope schema validation | In-memory (`< 100 ms`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Caller wrapper & `NoScriptError` fallback unit tests | Bun test runner | `tdd/cli.ts verify --layer L1` |
| `L2` | n8n checkout + expiry sweep over `rkb_internal` | Docker bridge (`172.28.10.0/24`) | `tdd/cli.ts verify --layer L2` |
| `L3` | Real Redis 7.2.4 Lua ZSET `[10, 999]`, exhaustion, score-guarded `ZREM` | Isolated Redis (`16379`) | `scripts/test-redis-lua.sh` |
| `L4` | End-to-end checkout -> code -> settlement (`tests/e2e/**`) | `architect` / `planner` only | `evaluateTestsE2eLock` |
