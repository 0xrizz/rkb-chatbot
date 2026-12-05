# Troubleshooting Guide

Symptom → Cause → Fix matrix for common issues across `workflows/`, `hermes/`, `workers/`, and `Redis 7.2`.

---

## 1. Telegram Webhook & Ingress (`WF-01` / `WF-02`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **Telegram webhook returns `401` / `403`** | `TELEGRAM_WEBHOOK_SECRET` mismatch between `setWebhook` and `n8n` `WF-01` | Re-run `setWebhook` with `url=https://<domain>/webhook/tg` and the exact `TELEGRAM_WEBHOOK_SECRET` in `.env.*`. |
| **Telegram retries duplicate messages** | Webhook ACK took `> 1,000 ms` or `idemp:tg:*` Redis check failed | Verify `WF-01` responds `200 OK` before invoking `WF-02`; check `rkb-redis-preprod` health. |
| **Bot replies with static inline keyboards only** | Tier 1 (`hermes:8642`) or Tier 2 (`Gemini Flash`) circuit breaker tripped (`> 4,000 ms`) | Check `cb:failures:hermes` in Redis, verify `9router` / `ROUTER_BASE_URL` connectivity, and inspect `docker logs rkb-hermes-preprod`. |
| **`/menu` shows *"data katalog sedang diperbarui"*** | `cache:katalog_kopi` expired or `WF-03` failed to sync `Katalog_Kopi` | Trigger `POST /webhook/refresh_catalog` or run `WF-03` manually in `n8n`; verify Google Service Account read access. |

---

## 2. Redis 7.2 & Lua Scripts (`scripts/lua/`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **`OOM command not allowed`** | `rkb-redis` reached `128mb` `maxmemory` with `noeviction` | Inspect stale keys (`redis-cli info memory`); confirm `WF-06` 60s expiry sweep is active and pruning `orders:pending_expiry`. |
| **`PAYMENT_CODE_EXHAUSTED` error on checkout** | All 990 unique payment code slots (`10..999`) for `subtotal_idr` are active or leaked | Inspect `ZRANGE active_codes:{subtotal_idr} 0 -1 WITHSCORES`; run `WF-06` expiry sweep or `alloc_paycode.lua` pruning. |
| **`SKU_NOT_FOUND` on `reserve_stock.lua`** | `stock:{sku}` key missing in Redis | Trigger `WF-03` (`/webhook/refresh_catalog`) to seed all active `stock:{sku}` keys from `Katalog_Kopi`. |
| **Stock count not restored after `/batal`** | `order:{id}:status` already `PAID` or `CANCELLED` (`ABORTED_ALREADY_PAID` / `ABORTED_ALREADY_TERMINAL`) | Inspect `GET order:{id}:status` in Redis and `Pesanan_B2B` row; `rollback_order.lua` intentionally refuses to roll back `PAID` orders. |

---

## 3. Cloudflare Workers (`qris`, `pdf`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **`rkb-qris-worker` returns `401`** | `X-Settlement-Secret` header does not match `SETTLEMENT_SECRET` Wrangler secret | Re-sync `SETTLEMENT_SECRET` via `bunx wrangler secret put SETTLEMENT_SECRET --env preprod` (must match `.env.preprod`). |
| **E-wallet rejects QRIS as invalid CRC** | Static QRIS payload corrupted or Tag `63` CRC-16/CCITT-FALSE mismatch | Verify `STATIC_QRIS_PAYLOAD` in `.env.*`; run `mise run test:edge:local` to validate Tag `010212`, `54`, and `63`. |
| **`rkb-pdf-worker` returns `401`** | `Authorization: Bearer <INVOICE_API_SECRET>` mismatch | Re-sync `INVOICE_API_SECRET` in Wrangler and `.env.*`. |
| **PDF text shows garbled characters** | Non-WinAnsi Unicode characters passed to Standard 14 fonts | Check `workers/src/pdf/sanitize.ts` mapping; avoid unsupported glyphs in product names or customer addresses. |

---

## 4. Hermes Cognitive Co-Processor (`hermes/`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **Bot refuses valid Argopuro query with `ORIGIN_REJECTED`** | Prompt mentioned a forbidden origin (`Gayo`, `Toraja`, `Kintamani`, `java preanger`, etc.) | Expected `rkb_terroir` behavior; verify `hermes/plugins/rkb_terroir/__init__.py` `FORBIDDEN_ORIGINS`. |
| **Hermes forgets or leaks previous session context** | `X-Hermes-Session-Id` header missing or `session_epoch:<chat_id>` not incremented on `/reset_preferensi` | Verify `WF-02` sends `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` and `/reset_preferensi` increments `session_epoch:<chat_id>`. |
| **`hermes` container fails healthcheck** | `wiki.db` missing or `API_SERVER_KEY` unset | Rebuild `hermes` image (`docker compose -f docker-compose.preprod.yml build hermes`) and verify `HERMES_API_SERVER_KEY` is >= 16 chars. |
