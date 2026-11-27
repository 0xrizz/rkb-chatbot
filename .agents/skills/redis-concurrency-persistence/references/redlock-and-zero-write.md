# Redlock Release Safety, Persistence & Zero-Write Guards

Authoritative Redis 7.2 persistence settings, `redis-py` `thread_local=True` Redlock mutexes, `LUA_RELEASE_SCRIPT`, and Zero-Write Google Sheets boundaries for `rkb-chatbot`.

## 1. Redis 7.2 Persistence Configuration (`noeviction` + AOF)

Configure `rkb-redis` (`172.28.10.0/24:6379`) with `noeviction` and `AOF` persistence so idempotency keys, order statuses, payment-code leases, and Redlock mutexes survive restarts without silent eviction:

```conf
maxmemory-policy noeviction
appendonly yes
appendfsync everysec
auto-aof-rewrite-percentage 100
auto-aof-rewrite-min-size 64mb
```

Never configure `allkeys-lru` or `volatile-lru` on the RKB state instance. Evicting `idemp:tg:{update_id}` prematurely reopens duplicate Telegram webhook execution, and evicting `paycode:pool` allows duplicate IDR payment amounts.

## 2. `LUA_RELEASE_SCRIPT` & `thread_local=True` Redlock Pattern

A worker MUST verify its unique lock token before deleting `lock:order:{order_id}`. Issuing an unconditional `DEL` risks deleting a lock that expired and was re-acquired by another worker.

```python
import uuid
import redis
from redis.exceptions import LockError

LUA_RELEASE_SCRIPT = """
-- KEYS[1]: lock key (e.g. lock:order:ORD-9482)
-- ARGV[1]: caller unique lock token
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
"""

def acquire_order_lock(
    client: redis.Redis,
    order_id: str,
    timeout_seconds: float = 10.0,
    blocking: bool = False,
    blocking_timeout: float = 2.0,
):
    lock = client.lock(
        name=f"lock:order:{order_id}",
        timeout=timeout_seconds,
        blocking=blocking,
        blocking_timeout=blocking_timeout,
        thread_local=True,
    )
    acquired = lock.acquire(blocking=blocking, blocking_timeout=blocking_timeout)
    return lock if acquired else None


def release_order_lock_safe(client: redis.Redis, order_id: str, token: str) -> int:
    release_script = client.register_script(LUA_RELEASE_SCRIPT)
    return int(release_script(keys=[f"lock:order:{order_id}"], args=[token]))
```

### Raw `SET NX PX` & Token Release Contract

| Operation | Command / Pattern | Safety Guarantee |
| :--- | :--- | :--- |
| **Non-blocking acquire** | `SET lock:order:{id} {token} NX PX 10000` (`acquire(blocking=False)`) | Pola A webhook paths never stall waiting on locks |
| **Bounded worker acquire** | `acquire(blocking=True, blocking_timeout=2.0)` | Prevents indefinite worker starvation |
| **Token isolation** | `thread_local=True` on `redis-py` `Lock` | Concurrent threads never overwrite each other's token |
| **Atomic release** | `LUA_RELEASE_SCRIPT` (`KEYS[1] == ARGV[1]`) | Expired holder cannot `DEL` successor's active lock |

### Safe Context-Manager Usage

```python
lock = acquire_order_lock(client, "ORD-9482", blocking=True, blocking_timeout=2.0)
if lock is None:
    raise RuntimeError("Order lock busy; retry later")
try:
    # Execute atomic Lua CAS or payment-code allocation here
    pass
finally:
    try:
        lock.release()
    except LockError:
        # Lock TTL expired before work finished; do not force-DEL
        pass
```

## 3. Zero-Write Google Sheets & `L3` Audit Guards

1. **Zero-Write Google Sheets**: Application services (`rkb-n8n`, `rkb-hermes`, `workers/**`) MUST treat Google Sheets as strictly read-only. Persist all order mutations in `rkb-redis` (`order:{order_id}:status`) and PostgreSQL.
2. **Read-Only Inspection**: Diagnostic paths MUST use `GET`, `ZSCORE`, `ZRANGEBYSCORE`, or `TTL` without mutating state.
3. **Command Bans**: Reject any Lua script containing `KEYS *`, `FLUSHALL`, or `FLUSHDB`.
4. **`L3` Verification Gate**: Run `mise run test:redis:lua` against ephemeral Redis on port `16379` for every change under `scripts/lua/**`.

### `L3` Ephemeral Test Checklist

- [ ] Verify `noeviction` + `appendonly yes` in test Redis config.
- [ ] Verify `NoScriptError` recovery after `SCRIPT FLUSH` via `register_script`.
- [ ] Verify `paycode:pool` allocates `10..99` first, overflows to `100..999`, and reclaims expired leases.
- [ ] Verify `LUA_RELEASE_SCRIPT` returns `0` when `ARGV[1]` mismatches `KEYS[1]`.

### Zero-Write Google Sheets Verification

Verify during code review and `L3` integration tests that no service holds a Google Sheets write scope (`https://www.googleapis.com/auth/spreadsheets` read/write) or invokes `spreadsheets.values.append` / `spreadsheets.values.update`. Use `spreadsheets.readonly` exclusively for catalog ingestion, and route all order, stock, and payment state transitions through `rkb-redis` (`172.28.10.0/24:6379`) and PostgreSQL.

```python
# Forbidden in RKB services:
# sheets_service.spreadsheets().values().append(...)
# Allowed read-only catalog refresh:
# sheets_service.spreadsheets().values().get(spreadsheetId=CATALOG_SHEET_ID, range="SKUs!A2:F20")
```

### Troubleshooting Redlock & Persistence

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| `LockError: Cannot release an unlocked lock` | TTL expired before `lock.release()` | Catch `LockError` cleanly; never force `DEL` |
| Duplicate checkout under concurrency | `acquire(blocking=True)` without `LUA_RELEASE_SCRIPT` | Pair `thread_local=True` with token-checked `LUA_RELEASE_SCRIPT` |
| Keys missing after container restart | AOF disabled or `allkeys-lru` configured | Set `appendonly yes` and `maxmemory-policy noeviction` |

### Running the `L3` Ephemeral Redis Suite

```bash
# Starts isolated Redis 7.2 on port 16379 and executes scripts/lua/** tests
mise run test:redis:lua
```
