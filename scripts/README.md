# Operational & Redis Lua Scripts (`scripts/`)

Atomic Redis 7.2 Lua CAS scripts, `k6` SLA benchmarks, and local development/test helpers.

---

## Contents

### Atomic Redis Lua Scripts (`scripts/lua/`)

| Script | Purpose | Key Redis Structures |
| :--- | :--- | :--- |
| `reserve_stock.lua` | All-or-nothing integer-gram stock reservation (`zero INCRBYFLOAT`) | `stock:{sku}` (`String` `"%.2f"`) |
| `alloc_paycode.lua` | Collision-free unique payment code allocation (`k` in `10..99`, overflow `100..999`) | `active_codes:{subtotal_idr}` (`ZSET`), `pending_nominal:{total}` |
| `release_paycode.lua` | Score-guarded `ZREM` and owner-checked `pending_nominal` cleanup | `active_codes:{subtotal_idr}` (`ZSET`), `pending_nominal:{total}` |
| `rollback_order.lua` | Atomic CAS rollback from `PENDING_PAYMENT` to `CANCELLED` or `EXPIRED` | `order:{id}:status`, `stock:{sku}`, `active_codes:{subtotal_idr}`, `orders:pending_expiry` |
| `outreach_cap.lua` | Proactive outreach opt-out, cooldown, and daily cap guard | `outreach:optout:{chat_id}`, `outreach:daily:{chat_id}:{YYYYMMDD}`, `outreach:cooldown:{chat_id}:{trigger}` |

### Operational & Benchmark Scripts

- `scripts/test-redis-lua.sh` — Runs the L3 Lua regression suite against ephemeral `redis-server` on port `16379`.
- `scripts/setup-local-dev.sh` — Bootstraps local dev dependencies and `.env.dev`.
- `scripts/dev-tunnel.sh` — Starts an ephemeral `cloudflared` quick tunnel for local webhook testing.
- `scripts/k6/preprod-sla.js` — `k6` SLA smoke benchmark (`pola_a_ack` `p(99)<50ms`, `pdf_generate` `p(95)<200ms`).

### Workstation-Only Doc Renderers

Neither renderer directory is imported, referenced, or mounted by `bot/`, `hermes/`, `workers/`, `workflows/`, or `docker-compose*.yml`.

| Directory | Purpose | CLI / `mise` Task | Env Overrides | Offline Test Command |
| :--- | :--- | :--- | :--- | :--- |
| `scripts/render-diagram/` | Render Mermaid architecture diagrams to dark-monochrome Excalifont SVGs | `mise run render:diagram -- <args>` (`bun run scripts/render-diagram/index.ts`) | `PELE_PATH` | `bun test scripts/render-diagram/render.test.ts` |
| `scripts/render-artifact/` | Render shadcn dark-zinc eval artifact PNG from JSON manifest | `mise run render:artifact -- <args>` (`bun run scripts/render-artifact/index.ts`) | `CHROME_BIN` | `bun test scripts/render-artifact/render.test.ts` |

---

## Usage

```bash
# Run Redis Lua L3 tests
mise run test:redis:lua

# Run k6 SLA benchmark (requires running preprod/staging endpoints)
mise run bench:preprod

# Lint shell scripts
mise run lint:code
```

For exact `KEYS` and `ARGV` contracts, see [`docs/reference/redis-keyspace-and-lua.md`](../docs/reference/redis-keyspace-and-lua.md).
