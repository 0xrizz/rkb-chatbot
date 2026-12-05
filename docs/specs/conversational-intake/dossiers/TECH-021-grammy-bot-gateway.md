# TECH-021: `grammY` Telegram Bot Gateway, Full Command Routing, and n8n Repo Sync

- **Issue:** `RKB-109`
- **Feature:** `conversational-intake` (`.scratch/conversational-intake/spec.draft.md`)
- **Status:** Superseded by `TECH-004` (`docs/specs/hermes-nousresearch/dossiers/TECH-004-preprod-runtime-parity-and-soul.md`) — `services.bot` retired in favor of Pola A n8n (`WF-01`/`WF-02`).

## 1. Decision

Deploy a dedicated **TypeScript/Bun + `grammY`** Bot Gateway service under `bot/` in `docker-compose.preprod.yml` (`rkb_internal` + `rkb_preprod_egress`, internal port `3000`, zero published host `ports:`) to own Telegram webhook ingress (`/webhook/tg`) and all interactive command/callback UX.

## 2. Architecture & Contracts

- **Webhook Ingress (`POST /webhook/tg`):**
  - Verifies `X-Telegram-Bot-Api-Secret-Token` against `TELEGRAM_WEBHOOK_SECRET` using SHA-256 `crypto.timingSafeEqual` (so unequal lengths never short-circuit).
  - Returns HTTP `200 OK` immediately (`< 50 ms`) after atomic Redis `SET idemp:tg:{update_id} 1 NX EX 900` deduplication, dispatching `grammY` `bot.handleUpdate(update)` asynchronously.
  - Registers Telegram `setWebhook` with `allowed_updates: ["message", "callback_query"]`, and `setMyCommands` scoped cleanly: public commands (`start`, `menu`, `order`, `status`, `batal`) + `BotCommandScopeChat` for `ADMIN_CHAT_ID` (`/settle`).
  - Uses `@grammyjs/auto-retry` (respecting Telegram `429 retry_after`) and safe HTML formatting/escaping (`4096`-char chunking without breaking HTML tags).
- **Command & Callback Routing:**
  - `/start` -> welcome HTML + inline keyboard (`menu`, `order:RKB-ARG-CIKAS:0.1`, `status`).
  - `/menu` & `callback_data === "menu"` -> read `cache:katalog_kopi` from Redis and render active SKUs + `order:<sku>:<tier>` buttons.
  - `/order <sku> <qty_kg>`, `order:<sku>:<qty_kg>`, `reorder:<order_id>` -> invoke `WF-07` (`POST http://n8n:5678/webhook/checkout` with `X-Internal-Secret`).
  - `/status` & `callback_data === "status"` -> read `session:{chat_id}` (`HGET order_id`) + `order:{id}:status` / `meta` from Redis.
  - `/batal` & `cancel:<order_id>` -> invoke `WF-06` (`POST http://n8n:5678/webhook/cancel-order` with `X-Internal-Secret`).
  - `/settle <order_id>` (only when `chat_id === ADMIN_CHAT_ID`) -> invoke `WF-04` (`POST http://n8n:5678/webhook/settlement-matching` with `X-Settlement-Secret`).
  - Free-form text -> `POST http://hermes:8642/v1/chat/completions` (`timeout >= 5500 ms`) guarded by Redis circuit breaker (`cb:state:hermes`, `cb:failures:hermes`).
- **n8n Deactivation & Repo Sync:**
  - Deactivate `WF-01` and `WF-02` in `rkb-n8n-preprod` (`active: false`) once `bot/` is live.
  - Sync `workflowId: { "__rl": true, "mode": "id", "value": ... }` (`wf01-ingress.json`, `wf04-settlement.json`) and `authentication: "serviceAccount"` (`wf03`, `wf04`, `wf06`, `wf07`) to git.
