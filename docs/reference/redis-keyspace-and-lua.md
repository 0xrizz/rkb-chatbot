# Redis Keyspace & Atomic Lua Scripts

`rkb-chatbot` runs **Redis 7.2 Alpine** with `--appendonly yes` and `--maxmemory-policy noeviction` (`128M` limit). All financial/stock mutations execute atomically via the 5 Lua scripts in `scripts/lua/`.

---

## 1. Keyspace Schema

| Key Pattern | Redis Type | TTL | Owner / Purpose |
| :--- | :--- | :--- | :--- |
| `idemp:tg:{update_id}` | `String` | `900 s` (15m) | `WF-01` webhook deduplication |
| `cache:katalog_kopi` | `String` (JSON) | `300 s` | `WF-03` read-only snapshot of `Katalog_Kopi`; read by `WF-02` & `rkb_catalog` |
| `stock:{sku}` | `String` (`"%.2f"`) | Persistent | Live available stock in kg (updated via integer-gram Lua `SET`, zero `INCRBYFLOAT`) |
| `active_codes:{subtotal_idr}` | `ZSET` | `1800 s` | Active unique payment codes (`10..99`, overflow `100..999`); score = `expires_at` epoch |
| `pending_nominal:{total_tagihan_idr}` | `String` (JSON) | `1800 s` | Maps exact payable amount (`subtotal + k`) to `{order_id, ...}` for `WF-04` |
| `order:{order_id}:status` | `String` | Persistent / TTL | Tier 2 status (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`) |
| `orders:pending_expiry` | `ZSET` | — | Pending orders scored by `waktu_kedaluwarsa` epoch for `WF-06` 60s sweep |
| `session_epoch:{chat_id}` | `String` (int) | Persistent | Incremented by `/reset_preferensi` to isolate `rkb_memory.db` sessions |
| `cb:failures:hermes` | `String` (int) | Rolling | Circuit-breaker failure counter for `WF-02` |
| `outreach:optout:{chat_id}` | `String` (`"1"`) | Persistent | Customer opt-out flag for `WF-08` |
| `outreach:daily:{chat_id}:{YYYYMMDD}` | `String` (int) | `86400 s` | Daily outreach cap counter |
| `outreach:cooldown:{chat_id}:{trigger}` | `String` | `cooldownTtlSec` | Per-trigger cooldown lock |

---

## 2. Atomic Lua Scripts (`scripts/lua/`)

### `reserve_stock.lua`
- **Keys:** `KEYS[1..N]` = `stock:{sku_1} .. stock:{sku_N}`
- **Args:** `ARGV[1..N]` = decimal kg strings (e.g. `"0.1"`, `"0.2"`, `"1.0"`, `"25.0"`)
- **Behavior:** All-or-nothing integer-gram CAS (`zero INCRBYFLOAT, zero raw floats`). Validates all keys and quantities (`>= 0.1 kg` / `100g`) before any `SET`. Rejects missing keys with `SKU_NOT_FOUND`, insufficient stock with `INSUFFICIENT_STOCK`, and writes `string.format("%.2f", ...)`.

### `alloc_paycode.lua`
- **Keys:** `KEYS[1]` = `active_codes:{subtotal_idr}` (`ZSET`), `KEYS[2]` = `pending_nominal:` (prefix)
- **Args:** `ARGV[1]` = `order_id`, `ARGV[2]` = `subtotal_idr`, `ARGV[3]` = `now` (Unix epoch s), `ARGV[4]` = `ttl` (s)
- **Behavior:** Prunes expired leases (`ZREMRANGEBYSCORE KEYS[1] -inf now`), scans `k = 10..99` then `100..999` for a free `ZSET` slot (`ZSCORE` Nil maps to `false` in Lua) and absent `pending_nominal:{subtotal + k}`, writes `pending_nominal:{total} NX EX ttl`, and records `ZADD` + `EXPIRE`. Fails closed with `PAYMENT_CODE_EXHAUSTED`.

### `release_paycode.lua`
- **Keys:** `KEYS[1]` = `active_codes:{subtotal_idr}`, `KEYS[2]` = `pending_nominal:{total_tagihan_idr}`
- **Args:** `ARGV[1]` = `unique_code`, `ARGV[2]` = `expected_expires_at`, `ARGV[3]` = `order_id`
- **Behavior:** Score-guarded `ZREM` (`score <= expected_expires_at`) and owner-checked `pending_nominal` `DEL` (verifies `decoded.order_id == order_id` before deleting). Returns `1` if released, `0` on absent/stale/owner mismatch.

### `rollback_order.lua`
- **Keys:** `KEYS[1]` = `order:{order_id}:status`, `KEYS[2]` = `stock:{sku_1}`, `KEYS[3]` = `active_codes:{subtotal_idr}`, `KEYS[4]` = optional `orders:pending_expiry`, `KEYS[5]` = optional `pending_nominal:{total_tagihan_idr}`, `KEYS[6..N]` = optional `stock:{sku_2..k}`
- **Args:** `ARGV[1]` = `target_status` (`"EXPIRED"` | `"CANCELLED"`), `ARGV[2]` = `qty_kg_1`, `ARGV[3]` = `unique_code_str`, `ARGV[4]` = optional `order_id`, `ARGV[5]` = optional `expected_expires_at`, `ARGV[6..N]` = optional `qty_kg_2..k`
- **Behavior:** Guards `order:{id}:status == "PENDING_PAYMENT"` (aborts with `ABORTED_ALREADY_PAID` or `ABORTED_ALREADY_TERMINAL`), restores all SKU balances in integer grams, updates order status, releases `active_codes` + `pending_nominal`, and removes `order_id` from `orders:pending_expiry`.

### `outreach_cap.lua`
- **Keys:** `KEYS[1]` = `outreach:optout:{chat_id}`, `KEYS[2]` = `outreach:daily:{chat_id}:{YYYYMMDD}`, `KEYS[3]` = `outreach:cooldown:{chat_id}:{trigger}`
- **Args:** `ARGV[1]` = `trigger`, `ARGV[2]` = `cooldownTtlSec`, `ARGV[3]` = `dailyLimit`
- **Behavior:** Rejects opted-out users (`ERR_OPTED_OUT`) and active cooldowns (`ERR_COOLDOWN`); enforces daily cap for non-`qris` triggers; acquires cooldown lock and returns `"OK"`.
