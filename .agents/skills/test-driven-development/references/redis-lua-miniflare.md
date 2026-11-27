# Ephemeral Redis, Lua, and Miniflare Testing (`L3`)

## Redis and Lua Verification (`L3`)

Lua scripts under `scripts/lua/**` enforce atomic state transitions and concurrency guarantees. Verify them against a real ephemeral `redis-server` instance (port `16379`) rather than mocked Redis clients:

```bash
mise run test:redis:lua
```

When running the underlying shell harness directly inside an isolated environment, invoke the project's Redis Lua test runner script (`*.sh`) with an ephemeral port and clean temporary data directory so parallel runs never collide.

## Ephemeral Redis Lifecycle

1. Spawn `redis-server --port 0 --save "" --appendonly no` or bind a free localhost port per test suite.
2. Load Lua scripts via `SCRIPT LOAD` and invoke with `EVALSHA` to match production execution semantics.
3. Assert atomic invariants under concurrent `Promise.all` or multi-client contention:
   - Zero negative stock or double-decrement under parallel requests.
   - Idempotent retry behavior when the same idempotency key arrives twice.
4. Terminate the ephemeral `redis-server` process in `afterAll` cleanup.

## Miniflare Worker Integration (`L3`)

For `L3` Cloudflare Worker integration tests (`mise run test:edge:local`) that require KV, Queue, Durable Object, or `tg-mock` bindings, run Miniflare with isolated in-memory storage per test suite:

- Seed only the minimum bindings required by the slice.
- Verify request-to-response contracts and binding side effects without relying on external network calls.
- Keep end-to-end cross-service flows in `tests/e2e/**` (`L4`) under Evaluator (`planner` / `architect`) ownership.
