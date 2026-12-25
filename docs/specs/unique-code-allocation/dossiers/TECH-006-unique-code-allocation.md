---
id: TECH-006
title: "Redis 7.2 ZSET Unique Code Allocator, WF-07 Saga & Direct L3 Lua Harness"
category: technical-spec
status: accepted
feature_slug: unique-code-allocation
last_updated: 2026-12-25
supersedes:
  - TECH-007 (unique-code-allocation)
  - TECH-015 (WF-07 paycode allocation, Pesanan_B2B append & rollback)
  - TECH-035 (direct Lua file loading in scripts/test-redis-lua.sh)
---

# TECH-006: Redis 7.2 ZSET Unique Code Allocator, `WF-07` Saga & Direct L3 Lua Harness

> **[One-Way Door]**: Governs `scripts/lua/**`, `scripts/test-redis-lua.sh`, and `workflows/wf07-checkout.json` (`ONE_WAY_DOOR_GLOBS`). Requires explicit human approval before Stage 4 execution.
> **Consolidation Note**: Canonical SSOT merging `TECH-007`, `TECH-015`, and `TECH-035`. Reconciles stale filenames (`allocate_unique_code.lua`/`release_unique_code.lua` -> live **`scripts/lua/alloc_paycode.lua`** / **`scripts/lua/release_paycode.lua`** / **`scripts/lua/rollback_order.lua`**) and resolves the `409`/`503` error-code contradiction (canonical **`RKB_PAYMENT_CODE_EXHAUSTED` `409`**, non-retryable while pool is full; `503` reserved strictly for `RKB_REDIS_UNAVAILABLE`).

## 1. Context, Scope & Non-Goals

- Allocates a collision-free unique payment code (`10..99` primary, `100..999` overflow = **`990`** slots) per B2B checkout order inside Redis `7.2.4` (`maxmemory-policy noeviction`, `appendonly yes`, `appendfsync everysec`) so incoming QRIS settlements match deterministically by exact `total_tagihan_idr = subtotal_idr + k` via O(1) `pending_nominal:{total_tagihan_idr}`.
- Formally retires legacy Redis `Hash` prose (Redis 7.2 lacks per-field Hash TTLs) in favor of Redis `ZSET` with Unix expiry epoch scores.
- **Explicit Non-Goals**:
  - EMVCo QRIS payload generation (`dynamic-qris`).
  - Email settlement matching & `PENDING_PAYMENT -> PAID` transition (`settlement-matching`).
  - Google Sheets reads during checkout/matching.

## 2. Keyspace, Lua Script Contracts (`scripts/lua/`)

### 2.1 Redis Keyspace & TTL Policy
- `active_codes:{subtotal_idr}` (`ZSET`): Member is stringified integer `"10"`..`"999"`; score is Unix expiry epoch `now + 1800`. Key-level `EXPIRE` refreshed when `TTL < ttl`.
- `pending_nominal:{total_tagihan_idr}` (`String` JSON): `{"order_id":"...","subtotal_idr":150000,"unique_code":10,"expires_at":1732955400}`, written via `SET ... NX EX 1800` **before** `ZADD`.
- `order:{order_id}:status` (`String`): `PENDING_PAYMENT | PAID | CANCELLED | EXPIRED` (never overload ZSET scores with lifecycle state).
- `orders:pending_expiry` (`ZSET`): Member `order_id`, score `expires_at` (registered by `WF-07`, removed by `rollback_order.lua` or `WF-06` expiry sweep).

### 2.2 Live Lua Script Contracts (Verified vs `scripts/lua/*.lua`)

1. **`scripts/lua/alloc_paycode.lua`**:
   - `KEYS[1]`: `active_codes:{subtotal_idr}`, `KEYS[2]`: `pending_nominal:` (prefix)
   - `ARGV[1]`: `order_id` (non-empty), `ARGV[2]`: `subtotal_idr` (`1000..9999999999000`), `ARGV[3]`: `now` (epoch s >= 0), `ARGV[4]`: `ttl` (`1800`)
   - Behavior: Validates args (`INVALID_ARGUMENT` / `RKB_INVALID_SUBTOTAL`) before mutating; runs `ZREMRANGEBYSCORE KEYS[1] -inf now`; scans `k = 10..999` checking `score == false or tonumber(score) <= now` and `EXISTS pending_key == 0`; executes `SET pending_key payload NX EX ttl` first and verifies `res.ok == "OK"` before `ZADD` + `EXPIRE`; returns `{ k, total, expires_at }`.
   - Exhaustion: Returns `redis.error_reply("PAYMENT_CODE_EXHAUSTED")` with zero mutations.
2. **`scripts/lua/release_paycode.lua`**:
   - `KEYS[1]`: `active_codes:{subtotal_idr}`, `KEYS[2]`: `pending_nominal:{total_tagihan_idr}`
   - `ARGV[1]`: `unique_code` (`10..999`), `ARGV[2]`: `expected_expires_at` (epoch s >= 0), `ARGV[3]`: `order_id`
   - Behavior: Score-guarded `ZSCORE` check (`score ~= false and tonumber(score) <= expected_expires_at`); reads `KEYS[2]` **before** `ZREM` and returns `0` immediately on owner mismatch; otherwise executes `ZREM` + `DEL` (only when `decoded.order_id == order_id`) and returns `1`.
3. **`scripts/lua/rollback_order.lua`**:
   - `KEYS[1]`: `order:{order_id}:status`, `KEYS[2]`: `stock:{sku_1}`, `KEYS[3]`: `active_codes:{subtotal_idr}`, `KEYS[4]`: optional `orders:pending_expiry`, `KEYS[5]`: optional `pending_nominal:{total_tagihan_idr}`, `KEYS[6..N]`: optional `stock:{sku_2..k}`
   - `ARGV[1]`: `target_status` (`"EXPIRED" | "CANCELLED"`), `ARGV[2]`: `qty_kg_1` (<= 2 decimal places), `ARGV[3]`: `unique_code_str`, `ARGV[4]`: optional `order_id` (required when `KEYS[4]` non-empty), `ARGV[5]`: optional `expected_expires_at`, `ARGV[6..N]`: optional `qty_kg_2..k`
   - Behavior: Guards `status == "PENDING_PAYMENT"` (`PAID -> ABORTED_ALREADY_PAID`, other -> `ABORTED_ALREADY_TERMINAL`); validates all SKU balances before any mutation; restores balances in integer grams formatted `"%.2f"`; sets target status; performs score-guarded `ZREM` + owner-safe `DEL` on `pending_nominal`; removes `order_id` from `orders:pending_expiry`; returns `{ target_status, next_balances... }`.

- **Lua Pitfall Guard**: Wrap every `ARGV[n]` in strict integer/decimal parsing; remember RESP2 Nil maps to Lua boolean `false` (never `nil`). Callers use `EVALSHA` with single-retry `EVAL` reload on `-NOSCRIPT`.

## 3. `WF-07` Saga Wiring & `Pesanan_B2B` Append (`<= 25` Nodes)

```mermaid
flowchart TD
    RES["Reserve Stock"] --> ALLOC["EVALSHA alloc_paycode.lua"]
    ALLOC -->|"OK: k, total, expires_at"| INIT["SET order:{id}:status/meta + ZADD orders:pending_expiry"]
    INIT --> SHEETS["Append Pesanan_B2B (PENDING_PAYMENT)"]
    SHEETS -->|"OK"| QRIS["Dynamic QRIS + Telegram sendPhoto"]
    ALLOC -->|"PAYMENT_CODE_EXHAUSTED"| COMP["EVALSHA rollback_order.lua (CANCELLED)"]
    SHEETS -->|"Sheets Error"| COMP
    QRIS -->|"QRIS/TG Error"| COMP
```

- **`Pesanan_B2B` Row Columns**: `order_id`, `status: "PENDING_PAYMENT"`, `status_pesanan: "PENDING_PAYMENT"`, `settlement_ref_id: ""`, `amount_paid: total_tagihan_idr`, `chat_id`, `items_summary`, `created_at` (ISO-8601). `WF-07` hardcodes `PENDING_PAYMENT` and MUST NEVER write `PAID`.
- Any failure in `alloc_paycode.lua`, `Pesanan_B2B` append, or downstream QRIS/Telegram delivery routes to `rollback_order.lua` (`CANCELLED`). If concurrent `/settle` wins (`ABORTED_ALREADY_PAID`), log safely and do not emit a failure message.

## 4. Reconciled Error-Code Matrix (RFC 9457)

| Code | HTTP | Retryable? | Action |
| :--- | :--- | :--- | :--- |
| `RKB_PAYMENT_CODE_EXHAUSTED` | `409` | No (`4xx`) | Canonical error for Lua `PAYMENT_CODE_EXHAUSTED` (supersedes `TECH-015`'s `RKB_PAYCODE_EXHAUSTED` `503`); `WF-07` compensates reserved stock and informs buyer pool is temporarily full |
| `RKB_INVALID_SUBTOTAL` | `400` | No (`4xx`) | Zero state mutated; fix `subtotal_idr` (`1000..9999999999000`) |
| `RKB_SHEETS_APPEND_FAILED` | `502` | Yes (`5xx`) | Stock + paycode rolled back atomically via `rollback_order.lua` |
| `RKB_ROLLBACK_FAILED` | `500` | Yes (`5xx`) | Emit `audit:checkout:rollback_error`; ops alerted, `WF-06` reaps after TTL |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Reserved strictly for Redis connectivity/timeout/OOM; fail closed, never issue unindexed codes |

## 5. Direct L3 Verification (`scripts/test-redis-lua.sh`)

- `scripts/test-redis-lua.sh` directly `SCRIPT LOAD`s the 3 production files (`scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, `scripts/lua/rollback_order.lua`) against ephemeral Redis on port `16379` (no inline duplicate Lua snippets).
- Must pass `shellcheck`, `shfmt` (`mise run lint:code`), and `mise run test:redis:lua` with exit code `0`.

## 6. STRIDE Controls & Normative Invariants

- **Spoofing / Tampering**: Code allocated server-side inside single-threaded Lua CAS + `SET NX EX`; stale sweeps blocked by score-guarded `ZREM` + owner-checked `DEL`.
- **DoS**: `1800s` TTL + `ZREMRANGEBYSCORE` + `900` overflow slots + immediate `rollback_order.lua` compensation on checkout failure.
- **Elevation of Privilege**: `WF-07` hardcodes `PENDING_PAYMENT` and cannot mark `PAID`.

| Invariant ID | Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **INV-UC-01** | `active_codes:{subtotal_idr}` MUST be a Redis 7.2 `ZSET` (`now + 1800` scores) scanning `[10, 99]` then `[100, 999]` (`990` slots) via `scripts/lua/alloc_paycode.lua`, writing `pending_nominal:{total}` with `SET NX EX 1800` before `ZADD`. | `L3` `mise run test:redis:lua` |
| **INV-UC-02** | Pool exhaustion MUST fail closed with Lua `PAYMENT_CODE_EXHAUSTED` / HTTP `409` `RKB_PAYMENT_CODE_EXHAUSTED` and zero Redis mutations. | `L3` `mise run test:redis:lua` |
| **INV-UC-03** | Release MUST use score-guarded `ZREM` (`score <= expected_expires_at`) and owner-checked `DEL` via `scripts/lua/release_paycode.lua`. | `L3` `mise run test:redis:lua` |
| **INV-UC-04** | `WF-07` (`<= 25` nodes) MUST register `orders:pending_expiry`, append `Pesanan_B2B` (`status` + `status_pesanan` = `PENDING_PAYMENT`), and run `scripts/lua/rollback_order.lua` (`CANCELLED`) on downstream failure. | `L1`/`L3` `workflows/tests/`, `mise run test:redis:lua` |
| **INV-UC-05** | `scripts/test-redis-lua.sh` MUST directly `SCRIPT LOAD` all 3 production `.lua` files against ephemeral Redis `16379`. | `L3` `mise run test:redis:lua` |
