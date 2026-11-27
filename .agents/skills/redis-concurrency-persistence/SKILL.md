---
name: redis-concurrency-persistence
description: "Use when writing or reviewing RKB Redis 7.2 persistence configs, atomic Lua CAS stock scripts, ZSET payment code allocators, Redlock mutexes, or L3 Lua tests."
origin: inspired
inspired_by: "redis/redis-py"
---

# Redis Concurrency and Persistence

## Overview

Enforce durable Redis 7.2 persistence (`noeviction` + AOF), atomic Lua compare-and-swap (CAS) mutations, partitioned ZSET `10..99` / `100..999` unique payment code allocation, token-checked Redlock mutexes, Zero-Write Google Sheets isolation, and `L3` (`16379`) verification.

**Core Principle:** Every stock decrement, payment-code lease, and distributed lock release MUST be atomic inside Redis Lua—never read-modify-write across network round trips.

## Persistence & Keyspace Governance

Configure Redis 7.2 with `maxmemory-policy noeviction` and Append-Only File (`appendonly yes`, `appendfsync everysec`). Never use `allkeys-lru` or `volatile-lru`; evicting `idemp:tg:{update_id}`, `lock:order:{order_id}`, or `order:{order_id}:status` reopens duplicate webhook processing and overselling.

```conf
maxmemory-policy noeviction
appendonly yes
appendfsync everysec
```

| Keyspace | Purpose | Persistence / TTL |
| :--- | :--- | :--- |
| `idemp:tg:{update_id}` | Telegram Pola A idempotency lock | `SET ... NX EX 900` |
| `lock:order:{order_id}` | Redlock order checkout mutex | `SET ... NX PX <ms>` + token |
| `order:{order_id}:status` | Order lifecycle state (`intake`, `reserved`, `paid`, `settled`) | Atomic Lua CAS |
| `paycode:pool` (ZSET) | Unique payment code allocation (`10..99` primary, `100..999` fallback) | Lease expiry score |

**Zero-Write Google Sheets:** Redis and PostgreSQL own all mutable order state. Google Sheets remains strictly read-only.

## `redis-py` `register_script`, `EVALSHA` & Lua Pitfalls

Always register Lua scripts via `client.register_script(lua_source)` rather than calling raw `EVAL` on every request:

1. **`EVALSHA` & `NoScriptError` Recovery**: `register_script` computes the SHA-1 digest, executes `EVALSHA`, and automatically catches `NoScriptError` (for example after a Redis restart or `SCRIPT FLUSH`) to reload via `SCRIPT LOAD` and retry once.
2. **`false` vs `nil` Trap**: In Redis Lua, `redis.call("GET", KEYS[1])` returns Lua boolean `false` when a key is missing—**never** `nil`. Always check `if current == false then` or `if not current then`. Comparing `current == nil` silently misses absent keys.
3. **`tonumber(ARGV[n])` Trap**: Every `ARGV[n]` arrives as a Lua string. Call `tonumber(ARGV[n])` before numeric arithmetic or comparisons.
4. **Cluster/Slot Key Scoping**: Pass every touched Redis key through `KEYS[...]`. Never construct key names dynamically inside Lua.
5. **Banned Commands**: Strictly forbid `KEYS *`, `FLUSHALL`, and `FLUSHDB` in application code and Lua scripts.

```lua
-- KEYS[1]: stock:{sku}
-- ARGV[1]: requested quantity
local qty = tonumber(ARGV[1])
local available = redis.call("GET", KEYS[1])
if available == false then
  return { err = "SKU_NOT_FOUND" }
end
if tonumber(available) < qty then
  return { err = "INSUFFICIENT_STOCK" }
end
return redis.call("DECRBY", KEYS[1], qty)
```

## ZSET `10..99` / `100..999` Payment Code Allocation

Partition unique QRIS/transfer payment-code suffixes strictly by ZSET range:

- **Primary Band (`10..99`)**: Allocate from `10..99` first with an atomic lease timestamp score so concurrent orders receive distinct suffixes.
- **Fallback Band (`100..999`)**: Overflow into `100..999` only when all `10..99` codes hold active leases.
- **Lifecycle Separation**: Store order lifecycle states (`intake`, `reserved`, `paid`, `settled`) in `order:{order_id}:status` via Lua CAS—never overload payment-code ZSET scores with order status values.

```lua
-- KEYS[1]: paycode:pool | ARGV[1]: now_epoch | ARGV[2]: ttl_seconds
local now = tonumber(ARGV[1])
local expires_at = now + tonumber(ARGV[2])
for code = 10, 99 do
  local score = redis.call("ZSCORE", KEYS[1], tostring(code))
  if score == false or tonumber(score) <= now then
    redis.call("ZADD", KEYS[1], expires_at, tostring(code))
    return tostring(code)
  end
end
```

## Redlock Mutexes & Token-Checked Release

- **Acquisition**: Acquire locks with `SET lock:order:{order_id} <token> NX PX <timeout_ms>`. Use `acquire(blocking=False)` or a bounded `blocking_timeout`; unbounded locks without `PX`/`EX` are prohibited.
- **Token Isolation (`thread_local=True`)**: Keep per-thread/per-caller unique tokens (`thread_local=True` in `redis-py` `Lock`) so concurrent workers never share lock ownership.
- **Atomic Release (`LUA_RELEASE_SCRIPT`)**: Release locks exclusively with a Lua script checking `redis.call("get", KEYS[1]) == ARGV[1]` before `DEL`, preventing an expired holder from deleting a successor's lock:

```lua
-- LUA_RELEASE_SCRIPT: KEYS[1] = lock key, ARGV[1] = caller token
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

### `redis-py` `Lock` Configuration

```python
lock = client.lock(
    name=f"lock:order:{order_id}",
    timeout=10.0,
    blocking=False,
    blocking_timeout=2.0,
    thread_local=True,
)
```

## One-Way Door & `L3` Verification Gate

All Lua mutations under `scripts/lua/**` are **One-Way Door** changes:
- Require `--one-way-door "scripts/lua/**"` approval before editing.
- Verify every branch against the ephemeral `L3` Redis instance on port `16379`:
  ```bash
  mise run test:redis:lua
  ```

## Pre-Merge Checklist

- [ ] `redis.conf` sets `maxmemory-policy noeviction` and `appendonly yes` (`appendfsync everysec`).
- [ ] All Lua scripts invoked via `register_script` (`EVALSHA` + `NoScriptError` auto-reload).
- [ ] Every `GET`/`ZSCORE` miss checked against `false` (not `nil`), and every numeric `ARGV` wrapped in `tonumber(ARGV[n])`.
- [ ] ZSET `10..99` / `100..999` allocates payment codes only; lifecycle state stays in `order:{order_id}:status`.
- [ ] Redlock uses `thread_local=True`, bounded `blocking_timeout`, and `LUA_RELEASE_SCRIPT`.
- [ ] `mise run test:redis:lua` passes against `L3` port `16379`.

## Troubleshooting Lua & Concurrency Failures

| Symptom / Error | Root Cause | Fix |
| :--- | :--- | :--- |
| `NOSCRIPT No matching script` | Raw `EVALSHA` after Redis restart | Use `register_script` (`NoScriptError` auto-reload) |
| Missing key treated as present | Checked `val == nil` instead of `val == false` | Use `if val == false then` |
| `attempt to compare string with number` | Uncast `ARGV[n]` in Lua | Wrap with `tonumber(ARGV[n])` |
| Expired worker deletes active lock | Bare `DEL` without token check | Use `LUA_RELEASE_SCRIPT` (`KEYS[1] == ARGV[1]`) |
| Payment code collision under load | Non-atomic ZSET read-then-write | Allocate and set lease expiry in one Lua script |
| Keys vanish under memory load | Configured `allkeys-lru` eviction | Switch to `maxmemory-policy noeviction` |

## Deep References

- Read [lua-cas-and-zset.md](references/lua-cas-and-zset.md) for runnable `register_script` / `NoScriptError` wrappers, atomic Lua CAS stock/status scripts, and the reconciled ZSET `10..99` / `100..999` payment code allocator.
- Read [redlock-and-zero-write.md](references/redlock-and-zero-write.md) for `LUA_RELEASE_SCRIPT`, `thread_local=True` + `blocking_timeout` patterns, `redis.conf` (`noeviction`, AOF), and Zero-Write Google Sheets guards.
