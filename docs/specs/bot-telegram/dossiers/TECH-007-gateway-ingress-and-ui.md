---
id: TECH-007
title: "Telegram Bot Gateway, Dual-Mode Ingress, HTML Templates & Startup Resilience"
status: accepted
feature_slug: bot-telegram
last_updated: 2026-12-25
supersedes: [TECH-004, TECH-012, TECH-017, TECH-021, TECH-022, TECH-039, TECH-042, TECH-051]
---

# TECH-007: Telegram Bot Gateway, Dual-Mode Ingress, HTML Templates & Startup Resilience

> **Note:** Consolidates `TECH-004`, `bot-telegram/TECH-012`, `TECH-017`, `TECH-021`, `TECH-022` (preprod tunnel/TZ subset), `TECH-039`, `TECH-042`, and `TECH-051`. Obsolete FastAPI paths (`hermes/src/api/app.py`, `TerroirGate`, `validate_order_draft()`) from the pre-reactivation era have been removed; `services.bot` (`bot/`, Bun + `grammy@1.48.0`, `:3000`) is the active Telegram gateway in front of `n8n` (`:5678`) and `hermes` (`:8642`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs the `telegram-gateway` bounded context (`bot/`), owning Telegram ingress (`BOT_MODE=polling|webhook`, `POST /webhook/tg`, and `GET /health` on `:3000`), `idemp:tg:{update_id}` deduplication, centralized Telegram HTML templates, interactive `InlineKeyboard` builders (`detail:<SKU>`, `brew:<SKU>`, `order:<SKU>:<0.1|0.2|1>`, `editInPlace`), `:8642` cognitive calls, resilient startup `registerBotCommands`, and deterministic webhook delegation to `n8n` (`WF-04`, `WF-06`, `WF-07`).
  - Also preserves the preprod tunnel/timezone hardening rules (`GENERIC_TIMEZONE: Asia/Jakarta`, `cloudflared` path allowlist) and legacy `WF-01`/`WF-02` `$env.*` parameterization parity.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating Redis Stock, ZSET Payment Codes, or QRIS/PDF Generation in `bot/`:** Settlement, Lua CAS stock reservation, dynamic QRIS, expiry rollback, and PDF invoices remain owned by `n8n`, `scripts/lua/**`, and `workers/`.
  - **Direct Google Sheets Access:** Violates Zero-Write Sheets and `rkb_internal` isolation; `bot/` reads catalog solely from Redis `cache:katalog_kopi` + `MGET stock:{sku}` (`harga_100g_idr`).
  - **Modifying `hermes/` Plugins or `rkb_wiki`:** Owned by `hermes-nousresearch`; `bot/` only consumes the `:8642` wire envelope (see `TECH-009`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (bot/ :3000 + n8n :5678)"]
        BOT["services.bot (Bun + grammY :3000, BOT_MODE=polling|webhook)"]
        N8N["n8n Workflows (WF-04/06/07 :5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
    end

    TG -->|"BOT_MODE=polling (deleteWebhook + getUpdates)"| BOT
    TG -->|"BOT_MODE=webhook (/webhook/tg)"| CF --> BOT
    CF -->|"/webhook/settlement-matching, /webhook/refresh_catalog"| N8N
    BOT -->|"SET idemp:tg:{id} NX EX 900 + MGET stock"| REDIS
    BOT -->|"POST /v1/chat/completions (Bearer + X-Hermes-Session-Id)"| HERMES
    BOT -->|"POST /webhook/checkout|cancel-order|settlement-matching"| N8N
    N8N -->|"Lua CAS + ZSET"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

1. **Single Presentation Owner (`bot/`):** Centralize Telegram HTML templates, `InlineKeyboard` builders, and `editInPlace` UX in `bot/`, keeping `hermes/` free of Telegram Bot API coupling.
2. **Dual-Mode Ingress (`BOT_MODE=polling|webhook`):** Support `polling` (`deleteWebhook({ drop_pending_updates: false })` + `bot.start()` while keeping `Bun.serve` `/health` up on `:3000`) and `webhook` (`setWebhook` + `POST /webhook/tg` with SHA-256 `timingSafeEqual` verification of `X-Telegram-Bot-Api-Secret-Token`).
3. **Pola A Fast-ACK (`< 50 ms`):** Acquire `idemp:tg:{update_id}` (`SET ... NX EX 900`) before async `handleUpdate`; duplicate `update_id` returns `200 duplicate`; Redis unavailability fails closed with `503`.
4. **Startup Command Scope Fault Isolation:** `registerBotCommands(bot, adminChatIds)` fails fast if `setMyCommands(PUBLIC_COMMANDS)` rejects (invalid `BOT_TOKEN` or outage), while wrapping each per-`chatId` `adminChatIds` `setMyCommands` in `try/catch` + `console.warn` so an unstarted `ADMIN_CHAT_ID` (`400 Bad Request: chat not found`) never triggers a container restart loop.
5. **Preprod Tunnel & Timezone Hardening:** `services.n8n.environment` sets `GENERIC_TIMEZONE: Asia/Jakarta`; `services.bot` runs on `rkb_internal` + `rkb_preprod_egress` with healthcheck `/health` and zero host `ports:`; `cloudflared` public ingress allows only `/webhook/tg` (`-> http://bot:3000`), `/webhook/settlement-matching` (`-> http://n8n:5678`), and `/webhook/refresh_catalog` (`-> http://n8n:5678`), returning `404` for all other paths (closing public access to n8n Editor UI).
6. **Legacy `WF-01`/`WF-02` `$env.*` Parity:** Retain `WF-01` (15 nodes, `< 50 ms`) and `WF-02` (`<= 25` nodes) parameterized via `$env.*` (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`), redacting `bot<TOKEN>` in `wf02-log-err`, keeping `/settle <order_id>` gated strictly to `ADMIN_CHAT_ID`, and using `errctx:exec:{$execution.id}` (`EX 3600`) for `WF-06` error-trigger correlation.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` (`webhook` mode) | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` (SHA-256 `timingSafeEqual`) | `< 50 ms` ack (`200 accepted`) | `idemp:tg:{update_id}` (`NX EX 900`) |
| `getUpdates` (`polling` mode) | Outbound (`bot -> TG`) | HTTPS + `TELEGRAM_BOT_TOKEN` | Long-poll (`bot.start()`) | `idemp:tg:{update_id}` |
| `GET /health` | Internal (Docker healthcheck) | HTTP `:3000` | `< 100 ms` | Read-only (`{ ok: true, service: "rkb-bot", mode }`) |
| `registerBotCommands(bot, adminChatIds)` | Outbound (Startup) | HTTPS `setMyCommands` | `< 5 s` per call | Stateless overwrite |
| `POST /v1/chat/completions` | Internal (`bot -> hermes:8642`) | HTTP + `Bearer API_SERVER_KEY` + `X-Hermes-Session-Id` | `60000 ms` default (see `TECH-009`) | `rkb:tg:{chatId}:v{epoch}` |
| `POST /webhook/checkout` | Internal (`bot -> n8n:5678`) | HTTP + `X-Internal-Secret` | `10000 ms` | `order_id` |
| `POST /webhook/cancel-order` | Internal (`bot -> n8n:5678`) | HTTP + `X-Internal-Secret` | `10000 ms` | `order_id` |
| `POST /webhook/settlement-matching` | Internal (`bot -> n8n:5678`) | HTTP + `X-Settlement-Secret` | `10000 ms` | `order_id` |

### 3.2 Ingress, Health & Command Contracts

- **`BOT_MODE` Resolution (`bot/src/index.ts`, `bot/src/server.ts`):**
  - `"webhook" | "polling"`; defaults to `"webhook"` when `TELEGRAM_WEBHOOK_URL` is non-empty and `BOT_MODE` is unset.
  - `polling`: `await bot.api.deleteWebhook({ drop_pending_updates: false })`, keep `Bun.serve` listening for `/health`, call `bot.start()`.
  - `webhook`: call `registerWebhook(bot, config)` and serve `POST /webhook/tg`.
- **Telegram `PUBLIC_COMMANDS` (`setMyCommands`):**
  - `start`, `menu`, `order`, `status`, `batal`, `settle` (admin scope), `reset_preferensi` (per `TECH-008`).
- **`BotHealthResponse`:**
  ```typescript
  export type BotIngressMode = "polling" | "webhook";
  export interface BotHealthResponse {
    readonly ok: true;
    readonly service: "rkb-bot";
    readonly mode: BotIngressMode;
  }
  ```
- **Admin Command Scope Skip Event:**
  - `console.warn("registerBotCommands skipped admin chat scope", { chatId, error })` where `error` is `error instanceof Error ? error.message : String(error)` (never logging `BOT_TOKEN` or request URLs).
  - `/settle` command authorization enforces `config.adminChatIds` independently of `setMyCommands`.

### 3.3 Persistence, Cache & HTML/Callback Guardrails

- **Keyspace & TTL Policy:**
  - `idemp:tg:{update_id}` -> `SET ... NX EX 900` (`503` if Redis unavailable, `200 duplicate` if already present).
  - `errctx:exec:{$execution.id}` -> JSON (`{ chat_id, update_id }`), `EX 3600` (legacy n8n error trigger context).
  - `session:{chat_id}` -> Hash, `EX 86400`.
  - `cache:katalog_kopi` -> Read-only JSON catalog array using `harga_100g_idr`, overlaid with `MGET stock:{sku}`.
  - `cb:state:hermes`, `cb:failures:hermes`, `cb:probe:hermes` -> Circuit breaker state (see `TECH-009`).
- **HTML & Callback Guardrails:**
  - Every `callback_data` MUST pass `Buffer.byteLength(data, "utf8") <= 64` (never throw uncaught `RangeError`).
  - `answerCallbackQuery` MUST execute `< 3,000 ms` before slow downstream work; `400 Bad Request: query is too old` is caught as an idempotent warning.
  - Pre-formatted Hermes HTML `reply` (`<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<pre>`, `<a href="...">`, `<blockquote>`) MUST NOT be passed through `escapeTelegramHtml` (no double escaping). Only dynamic catalog/user strings interpolated by `bot/` templates pass through `escapeTelegramHtml` (`&` -> `<` -> `>`).
  - `chunkTelegramHtml` MUST preserve `openTags` across chunks within `4096` chars even when `current.length <= reopenPrefix(openTags).length`.
  - `editMessageText` `400: message is not modified` is ignored; deleted/uneditable messages fall back to `ctx.reply`.
  - `autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 })` handles Telegram `429`/`HttpError`; `bot.catch(...)` prevents polling crashes.

## 4. Failure Modes & Security Matrix

| Failure Mode / Threat | Trust Zone | Mitigation |
| :--- | :--- | :--- |
| Forged `POST /webhook/tg` | `TZ_PUBLIC -> TZ_EDGE` | SHA-256 `timingSafeEqual` on `X-Telegram-Bot-Api-Secret-Token` (`401`) |
| Duplicate Telegram retry | `TZ_PUBLIC -> TZ_EDGE` | `idemp:tg:{update_id}` `SET NX EX 900` (`200 duplicate`) |
| Redis down at webhook ingress | `TZ_EDGE -> TZ_INTERNAL` | Fail closed with `503` |
| `409 Conflict` polling vs webhook | `TZ_EDGE -> TZ_PUBLIC` | Call `deleteWebhook({ drop_pending_updates: false })` before `bot.start()` |
| Unstarted `ADMIN_CHAT_ID` (`400 chat not found`) | `TZ_EDGE -> TZ_PUBLIC` | Per-`chatId` `try/catch` + `console.warn`; `PUBLIC_COMMANDS` remains fail-fast |
| Unauthorized `/settle` command | `TZ_PUBLIC -> TZ_EDGE` | Runtime `config.adminChatIds` allowlist check |
| `BOT_TOKEN` / secret leak in logs | `TZ_EDGE` | Log sanitized `error.message` only; strip `bot<TOKEN>` in `wf02-log-err` |
| Public exposure of n8n Editor UI | `TZ_PUBLIC -> TZ_EDGE` | `cloudflared` allowlist: `/webhook/tg`, `/webhook/settlement-matching`, `/webhook/refresh_catalog` only (`404` elsewhere) |

## 5. Normative Invariants & Verification Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer |
| :--- | :--- | :--- |
| **INV-GW-01** | `POST /webhook/tg` MUST verify `X-Telegram-Bot-Api-Secret-Token` via SHA-256 `timingSafeEqual`, acquire `idemp:tg:{update_id}` (`NX EX 900`), return `200` in `< 50 ms`, and fail closed `503` if Redis is unavailable. | `L1` / `L3` (`bot/tests/routing.test.ts`) |
| **INV-GW-02** | `bot/` MUST support `BOT_MODE=polling` (`deleteWebhook` + `bot.start()` with `/health` live) and `BOT_MODE=webhook`, reporting active `mode` on `GET /health`. | `L1` / `L3` (`bot/tests/routing.test.ts`) |
| **INV-GW-03** | `answerCallbackQuery` MUST execute `< 3,000 ms` with `query is too old` caught as a non-fatal warning; all `callback_data` MUST be `<= 64` UTF-8 bytes; `chunkTelegramHtml` MUST preserve `openTags` within `4096` chars without double-escaping Hermes HTML. | `L1` (`bot/tests/html.test.ts`, `routing.test.ts`) |
| **INV-GW-04** | `registerBotCommands` MUST fail fast on `PUBLIC_COMMANDS` errors, catch per-`chatId` `adminChatIds` errors with sanitized `console.warn`, and keep `/settle` authorization independent of `setMyCommands`. | `L1` (`bot/tests/routing.test.ts`) |
| **INV-GW-05** | `cloudflared` public ingress MUST allowlist only `/webhook/tg` (`-> bot:3000`), `/webhook/settlement-matching`, and `/webhook/refresh_catalog` (`-> n8n:5678`), returning `404` otherwise, with `GENERIC_TIMEZONE: Asia/Jakarta` on `n8n`. | `L0` (`mise run lint:containers`) |
| **INV-GW-06** | `bot/` MUST install `bot.catch(...)` and pass `bunx tsc --noEmit -p bot/tsconfig.json` with `0` errors. | `L0` (`tsc --noEmit`) + `L1` |
