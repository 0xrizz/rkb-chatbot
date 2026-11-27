# Lua CAS, `register_script` & ZSET Payment Code Allocation

Authoritative Lua scripts, `redis-py` `EVALSHA`/`NoScriptError` wrappers, and reconciled ZSET `10..99` / `100..999` payment-code allocation contracts for `rkb-chatbot`.

## 1. `redis-py` `register_script` & `NoScriptError` Handling

`redis.register_script(script)` caches the SHA-1 digest, executes `EVALSHA`, and transparently recovers from `NoScriptError` via `SCRIPT LOAD` if Redis restarts or `SCRIPT FLUSH` runs.

```python
import redis
from redis.exceptions import NoScriptError

CAS_ORDER_STATUS_LUA = """
-- KEYS[1]: order:{order_id}:status
-- ARGV[1]: expected current status (or "__EMPTY__" if key must not exist)
-- ARGV[2]: next status
-- ARGV[3]: TTL in seconds (0 for no expiry)

local current = redis.call("GET", KEYS[1])

if ARGV[1] == "__EMPTY__" then
  if current ~= false then
    return { err = "CONFLICT_ALREADY_EXISTS" }
  end
else
  if current == false then
    return { err = "NOT_FOUND" }
  end
  if current ~= ARGV[1] then
    return { err = "CONFLICT_STATE_MISMATCH" }
  end
end

local ttl = tonumber(ARGV[3])
if ttl ~= nil and ttl > 0 then
  redis.call("SET", KEYS[1], ARGV[2], "EX", ttl)
else
  redis.call("SET", KEYS[1], ARGV[2])
end

return { ok = ARGV[2] }
"""

def transition_order_status(
    client: redis.Redis,
    order_id: str,
    expected: str,
    next_status: str,
    ttl_seconds: int = 0,
) -> dict:
    cas_script = client.register_script(CAS_ORDER_STATUS_LUA)
    try:
        return cas_script(
            keys=[f"order:{order_id}:status"],
            args=[expected, next_status, ttl_seconds],
        )
    except NoScriptError:
        # register_script retries once with SCRIPT LOAD; surface persistent failure
        raise
```

### Atomic Stock Reservation & Rollback Script

```lua
-- KEYS[1]: stock:{sku}
-- KEYS[2]: order:{order_id}:status
-- ARGV[1]: quantity to reserve
-- ARGV[2]: order TTL seconds

local qty = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
if qty == nil or qty <= 0 then
  return { err = "INVALID_QTY" }
end

local available = redis.call("GET", KEYS[1])
if available == false then
  return { err = "SKU_NOT_FOUND" }
end
if tonumber(available) < qty then
  return { err = "INSUFFICIENT_STOCK" }
end

local existing_order = redis.call("GET", KEYS[2])
if existing_order ~= false then
  return { err = "ORDER_ALREADY_EXISTS" }
end

redis.call("DECRBY", KEYS[1], qty)
redis.call("SET", KEYS[2], "reserved", "EX", ttl)
return { ok = "reserved" }
```

## 2. Lua `false` vs `nil`, `tonumber(ARGV[n])` & Key Scoping

| Pitfall | Broken Lua | Safe Lua |
| :--- | :--- | :--- |
| Missing key check | `if val == nil then` (never true for `GET` miss) | `if val == false then` |
| Numeric `ARGV` | `if stock < ARGV[1] then` (string comparison error) | `local qty = tonumber(ARGV[1])` |
| Dynamic key access | `redis.call("GET", "stock:" .. ARGV[1])` | Pass `KEYS[1]` explicitly |
| Full-keyspace scan | `redis.call("KEYS", "*")` | Maintain explicit index sets or ZSETs |

## 3. Reconciled ZSET `10..99` / `100..999` Payment Code Allocator

Per `rkb-redis-lua.md`, ZSET bands `10..99` (primary) and `100..999` (fallback) allocate **unique payment-code suffixes** with atomic lease expiry—never order lifecycle states. Order lifecycle states (`intake`, `reserved`, `paid`, `settled`) live exclusively in `order:{order_id}:status`.

| ZSET Band | Purpose | Lease Semantics |
| :--- | :--- | :--- |
| `10..99` | Primary unique IDR payment code suffix | Member = code (`"10"`..`"99"`), score = `expires_at_epoch` |
| `100..999` | Fallback unique IDR payment code suffix | Used only when all `10..99` codes have active leases (`score > now`) |

### Atomic Payment Code Lease Script

```lua
-- KEYS[1]: ZSET key (e.g. paycode:pool)
-- ARGV[1]: current unix timestamp (seconds)
-- ARGV[2]: lease TTL in seconds (e.g. 1800)

local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local expires_at = now + ttl

local function try_range(min_code, max_code)
  for code = min_code, max_code do
    local member = tostring(code)
    local score = redis.call("ZSCORE", KEYS[1], member)
    if score == false or tonumber(score) <= now then
      redis.call("ZADD", KEYS[1], expires_at, member)
      return member
    end
  end
  return false
end

local allocated = try_range(10, 99)
if allocated ~= false then
  return allocated
end

allocated = try_range(100, 999)
if allocated ~= false then
  return allocated
end

return { err = "PAYMENT_CODE_EXHAUSTED" }
```

## 4. `L3` Verification Gate (`scripts/lua/**`)

Run `mise run test:redis:lua` against the isolated `L3` Redis instance on port `16379` after any change under `scripts/lua/**`.
