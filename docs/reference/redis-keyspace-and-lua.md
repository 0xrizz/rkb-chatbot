# Redis Keyspace & Atomic Lua Scripts

`rkb-chatbot` runs **Redis 7.2 Alpine** with `--appendonly yes` and `--maxmemory-policy noeviction` (`128M` limit). All financial and stock mutations execute atomically via the 5 Lua scripts in `scripts/lua/` (and embedded `settleLua` in `WF-04`).

---

## 1. Keyspace Schema

| Key Pattern | Redis Type | TTL | Owner / Purpose |
| :--- | :--- | :--- | :--- |
| `idemp:tg:{update_id}` | `String` | `900 s` (15m) | `bot/` (`bot/src/redis.ts`) webhook update deduplication (`NX EX 900`) |
| `draft:{chatId}` | `String` (JSON) | `3600 s` (1h) | `bot/` (`bot/src/bot.ts`) interactive order draft (`sku`, `tier`, `qty_kg`, `grind_size`, `brewing_method_confirmed`, customer fields) |
| `session:{chatId}` | `Hash` | `86400 s` (24h) | `WF-02` & `bot/` intake state (`order_id`, `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step`, `grind_size`, `brewing_method_confirmed`, `customer_name`, `customer_email`, `shipping_address`). `/reset_preferensi` runs `HDEL session:{chatId} grind_size brewing_method_confirmed`. |
| `rkb:epoch:{chatId}` | `String` (int) | Persistent | Incremented by `/reset_preferensi` and on `> 86400 s` idle rotation to isolate `rkb_memory.db` sessions |
| `rkb:last_active:{chatId}` | `String` (epoch ms) | `604800 s` (7d) | `bot/` (`bot/src/redis.ts`) turn activity timestamp; rotates `rkb:epoch:{chatId}` when idle `> 86400 s` |
| `cb:state:hermes` | `String` | `60 s` / `120 s` | `bot/` & `WF-02` Hermes circuit-breaker state (`OPEN` / `HALF_OPEN`) |
| `cb:failures:hermes` | `String` (int) | `300 s` | `bot/` & `WF-02` Hermes consecutive failure counter (trips `OPEN` at `>= 3`; `EXPIRE 300` on failure) |
| `cb:probe:hermes` | `String` | `30 s` (`bot/`) / `5 s` (`WF-02`) | Half-open canary probe mutex (`NX`) |
| `cache:katalog_kopi` | `String` (JSON) | `300 s` | `WF-03` read-only snapshot of `Katalog_Kopi`; read by `bot/`, `WF-02`, & `rkb_catalog` |
| `stock:{sku}` | `String` (`"%.2f"`) | Persistent | Live available stock in kg (updated via integer-gram Lua `SET`, zero `INCRBYFLOAT`) |
| `active_codes:{subtotal_idr}` | `ZSET` | `1800 s` | Active unique payment codes (`10..99`, overflow `100..999`); score = `expires_at` epoch |
| `pending_nominal:{total_tagihan_idr}` | `String` (JSON) | `1800 s` | Maps exact payable amount (`subtotal + k`) to `{order_id, subtotal_idr, unique_code, expires_at}` for `WF-04` |
| `order:{orderId}:status` | `String` | Persistent / TTL | Tier 2 status (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`) |
| `order:{orderId}:meta` | `String` (JSON) | Persistent / TTL | Order metadata (`order_id`, `invoice_number`, `chat_id`, `customer_name`, `customer_email`, `shipping_address`, `items` with optional `grind_size`, `nominal_unik`, `grand_total_idr`) read by `bot/` & `WF-04` |
| `orders:pending_expiry` | `ZSET` | — | Pending orders scored by `waktu_kedaluwarsa` epoch for `WF-06` 60s sweep |
| `idemp:settle:{refId}` | `String` (JSON) | `86400 s` (24h) | `WF-04` settlement idempotency record (`{ exec_id, result }`) |
| `idemp:fulfill:tg:{orderId}` | `String` | `86400 s` (24h) | `WF-05` Telegram invoice delivery claim lock (released on non-retryable `4xx` fail-fast) |
| `fulfill:tg:msgid:{orderId}` | `String` (int) | `86400 s` (24h) | `WF-05` stored Telegram `message_id` for idempotent retry recovery |
| `idemp:fulfill:smtp:{orderId}` | `String` | `86400 s` (24h) | `WF-05` SMTP/Resend email delivery claim lock |
| `outreach:optout:{chat_id}` | `String` (`"1"`) | Persistent | Customer opt-out flag for `WF-08` |
| `outreach:daily:{chat_id}:{YYYYMMDD}` | `String` (int) | `86400 s` | Daily outreach cap counter |
| `outreach:cooldown:{chat_id}:{trigger}` | `String` | `cooldownTtlSec` | Per-trigger cooldown lock |

---

## 2. Atomic Lua Scripts (`scripts/lua/`)

### `reserve_stock.lua`
- **Keys:** `KEYS[1..N]` = `stock:{sku_1} .. stock:{sku_N}`
- **Args:** `ARGV[1..N]` = decimal kg strings (e.g. `"0.1"`, `"0.2"`, `"1.0"`, `"25.0"`)
- **Behaviour:** All-or-nothing integer-gram CAS (zero `INCRBYFLOAT`, zero raw floats). Validates all keys and quantities (`>= 0.1 kg` / `100g`) before any `SET`. Rejects missing keys with `SKU_NOT_FOUND`, insufficient stock with `INSUFFICIENT_STOCK`, and writes `string.format("%.2f", ...)`.

### `alloc_paycode.lua`
- **Keys:** `KEYS[1]` = `active_codes:{subtotal_idr}` (`ZSET`), `KEYS[2]` = `pending_nominal:` (prefix)
- **Args:** `ARGV[1]` = `order_id`, `ARGV[2]` = `subtotal_idr`, `ARGV[3]` = `now` (Unix epoch s), `ARGV[4]` = `ttl` (s)
- **Behaviour:** Prunes expired leases (`ZREMRANGEBYSCORE KEYS[1] -inf now`), scans `k = 10..99` then `100..999` for a free `ZSET` slot (`ZSCORE` Nil maps to `false` in Lua) and absent `pending_nominal:{subtotal + k}`, writes `pending_nominal:{total} NX EX ttl`, and records `ZADD` + `EXPIRE`. Fails closed with `PAYMENT_CODE_EXHAUSTED`.

### `release_paycode.lua`
- **Keys:** `KEYS[1]` = `active_codes:{subtotal_idr}`, `KEYS[2]` = `pending_nominal:{total_tagihan_idr}`
- **Args:** `ARGV[1]` = `unique_code`, `ARGV[2]` = `expected_expires_at`, `ARGV[3]` = `order_id`
- **Behaviour:** Score-guarded `ZREM` (`score <= expected_expires_at`) and owner-checked `pending_nominal` `DEL` (verifies `decoded.order_id == order_id` before deleting). Returns `1` if released, `0` on absent/stale/owner mismatch.

### `rollback_order.lua`
- **Keys:** `KEYS[1]` = `order:{order_id}:status`, `KEYS[2]` = `stock:{sku_1}`, `KEYS[3]` = `active_codes:{subtotal_idr}`, `KEYS[4]` = optional `orders:pending_expiry`, `KEYS[5]` = optional `pending_nominal:{total_tagihan_idr}`, `KEYS[6..N]` = optional `stock:{sku_2..k}`
- **Args:** `ARGV[1]` = `target_status` (`"EXPIRED"` | `"CANCELLED"`), `ARGV[2]` = `qty_kg_1`, `ARGV[3]` = `unique_code_str`, `ARGV[4]` = optional `order_id`, `ARGV[5]` = optional `expected_expires_at`, `ARGV[6..N]` = optional `qty_kg_2..k`
- **Behaviour:** Guards `order:{id}:status == "PENDING_PAYMENT"` (aborts with `ABORTED_ALREADY_PAID` or `ABORTED_ALREADY_TERMINAL`), restores all SKU balances in integer grams, updates order status, releases `active_codes` + `pending_nominal`, and removes `order_id` from `orders:pending_expiry`.

### `outreach_cap.lua`
- **Keys:** `KEYS[1]` = `outreach:optout:{chat_id}`, `KEYS[2]` = `outreach:daily:{chat_id}:{YYYYMMDD}`, `KEYS[3]` = `outreach:cooldown:{chat_id}:{trigger}`
- **Args:** `ARGV[1]` = `trigger`, `ARGV[2]` = `cooldownTtlSec`, `ARGV[3]` = `dailyLimit`
- **Behaviour:** Rejects opted-out users (`ERR_OPTED_OUT`) and active cooldowns (`ERR_COOLDOWN`); enforces daily cap for non-`qris` triggers; acquires cooldown lock and returns `"OK"`.
