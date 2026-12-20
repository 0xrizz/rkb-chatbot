# Troubleshooting Guide

Symptom → Cause → Fix matrix across `bot/`, `workflows/`, `hermes/`, `workers/`, and `Redis 7.2`.

---

## 1. Telegram Gateway & Intake (`bot/` & `WF-02`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **Telegram webhook returns `401`** | `TELEGRAM_WEBHOOK_SECRET` mismatch between `setWebhook` and `bot/` (`POST /webhook/tg`) | Re-run `setWebhook` with `url=https://<domain>/webhook/tg` and the exact `TELEGRAM_WEBHOOK_SECRET` in `.env.*`. |
| **Telegram retries duplicate messages** | `idemp:tg:{update_id}` Redis check failed (`503`) or `BOT_MODE=webhook` ACK stalled | Check `rkb-bot-preprod` (`docker logs rkb-bot-preprod`) and `rkb-redis-preprod` health (`redis-cli ping`). |
| **Bot replies with static fallback (`/menu`)** | Hermes circuit breaker (`cb:state:hermes` = `OPEN`) tripped after 3 failures/timeouts (`HERMES_TIMEOUT_MS=90000` in Compose; `60000` default in `bot/src/config.ts`) | Inspect `GET cb:state:hermes`, `GET cb:failures:hermes`, and `GET cb:probe:hermes` in Redis; verify `9router` / `ROUTER_BASE_URL` and check `docker logs rkb-hermes-preprod` (or `rkb-hermes-prod`). |
| **`/menu` shows *"data katalog sedang diperbarui"*** | `cache:katalog_kopi` expired or `WF-03` failed to sync `Katalog_Kopi` | Trigger `POST /webhook/refresh_catalog` or run `WF-03` manually in `n8n`; verify Google Service Account read access. |
| **Checkout blocked or `grind_size` prompt loops** | Order lacks `grind_size` (`awaiting_grind`) or ground coffee lacks `brew_confirm:true` | Complete `grind:<size>` (and `brew_confirm:true` for ground coffee), or send `/reset_preferensi` to clear stale preferences and advance `rkb:epoch:{chatId}`. |

---

## 2. Redis 7.2 & Lua Scripts (`scripts/lua/`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **`OOM command not allowed`** | `rkb-redis` hit `128mb` `maxmemory` with `noeviction` | Inspect key counts (`redis-cli info memory`); confirm `WF-06` 60s expiry sweep is active and pruning `orders:pending_expiry`. |
| **`PAYMENT_CODE_EXHAUSTED` on checkout** | All 990 unique payment code slots (`10..999`) for `subtotal_idr` are active or leaked | Inspect `ZRANGE active_codes:{subtotal_idr} 0 -1 WITHSCORES`; run `WF-06` expiry sweep or check `alloc_paycode.lua` pruning. |
| **`SKU_NOT_FOUND` on `reserve_stock.lua`** | `stock:{sku}` key missing in Redis | Trigger `WF-03` (`/webhook/refresh_catalog`) to seed active `stock:{sku}` keys from `Katalog_Kopi`. |
| **Stock count not restored after `/batal`** | `order:{id}:status` is already `PAID` or `CANCELLED` (`ABORTED_ALREADY_PAID` / `ABORTED_ALREADY_TERMINAL`) | Check `GET order:{id}:status` in Redis and the `Pesanan_B2B` row; `rollback_order.lua` refuses to roll back `PAID` orders. |

---

## 3. Cloudflare Workers & `WF-05` Delivery (`qris`, `pdf`, `WF-05`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **`rkb-qris-worker` returns `401`** | `X-Settlement-Secret` header does not match `SETTLEMENT_SECRET` Wrangler secret | Re-sync `SETTLEMENT_SECRET` via `bunx wrangler secret put SETTLEMENT_SECRET --env preprod --config src/qris/wrangler.jsonc`. |
| **E-wallet rejects QRIS as invalid CRC** | Static QRIS payload corrupted or Tag `63` CRC-16/CCITT-FALSE mismatch | Verify `STATIC_QRIS_PAYLOAD` in `.env.*`; run `mise run test:edge:local` to validate Tag `010212`, `54`, and `63`. |
| **`rkb-pdf-worker` returns `401`** | `Authorization: Bearer <INVOICE_API_SECRET>` mismatch | Re-sync `INVOICE_API_SECRET` in Wrangler (`--config src/pdf/wrangler.jsonc`) and `.env.*`. |
| **`WF-05` fails fast on `400 RKB_INVALID_PAYLOAD` (`attemptCount: 1`)** | `rkb-pdf-worker-preprod` is out of date and rejects `shipping_address` or `items[].grind_size` | Deploy `workers/src/pdf/` (`bunx wrangler deploy --env preprod --config src/pdf/wrangler.jsonc`) so schema parity matches `sanitize.ts`. |
| **PDF text shows garbled characters** | Non-WinAnsi Unicode characters passed to Standard 14 fonts | Check `workers/src/pdf/sanitize.ts` mapping; avoid unsupported glyphs in product names or customer addresses. |

---

## 4. `n8n` Task Runners & Pre-Production Stability (`n8n`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **`Offer expired` or dropped Code-node runs in `n8n`** | External Task Runner disconnected, mismatched token, or runner config issue | Verify `N8N_RUNNERS_MODE=external`, matching `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars), `n8n/n8n-task-runners.json`, and `n8n-runners` health (`:5680/healthz`), then restart `n8n` and `n8n-runners`. |
| **Internal webhook calls (`WF-04` → `WF-05`, `bot` → `WF-07`) return `401`** | `X-Internal-Secret` mismatch between `INTERNAL_WEBHOOK_SECRET` / `SETTLEMENT_SECRET` | Ensure `INTERNAL_WEBHOOK_SECRET` (or `SETTLEMENT_SECRET` fallback) matches across `bot`, `n8n`, and `.env.preprod`. |

---

## 5. Hermes Cognitive Co-Processor (`hermes/`)

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| **Bot refuses valid Argopuro query with `ORIGIN_REJECTED`** | Prompt mentioned a forbidden origin (`Gayo`, `Toraja`, `Kintamani`, `java preanger`, etc.) | Expected `rkb_terroir` behaviour; check `hermes/plugins/rkb_terroir/__init__.py` `FORBIDDEN_ORIGINS`. |
| **Hermes forgets or leaks previous session context** | `X-Hermes-Session-Id` header missing, `rkb:epoch:{chatId}` not incremented on `/reset_preferensi`, or 24h idle rotation via `rkb:last_active:{chatId}` triggered | Verify `bot/` and `WF-02` send `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` and `/reset_preferensi` increments `rkb:epoch:{chatId}`. |
| **`hermes` container fails healthcheck** | `wiki.db` missing or `API_SERVER_KEY` unset | Rebuild `hermes` (`./scripts/preprod.sh rebuild`) and verify `API_SERVER_KEY` / `HERMES_API_SERVER_KEY` is `>= 16` chars. |
