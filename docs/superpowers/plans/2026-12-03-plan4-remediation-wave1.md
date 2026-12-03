# Plan 4: Remediation Wave 1 (`RKB-210`, `RKB-211`, `RKB-212`, `RKB-214`, `RKB-215`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement all five disjoint Wave 1 remediation tickets: stand up the Bun + `grammY` Telegram Bot Gateway in `bot/` (`RKB-210`), harden Hermes lifespan Redis probing and `422` safety gates (`RKB-211`), seed missing Redis `stock:{sku}` keys with `NX` in `WF-03` (`RKB-212`), add `POST /webhook/cancel-order` and negative group `chat_id` support in `WF-06` (`RKB-214`), and wire `dispatchSettlementWebhook` + `env.preprod` in `workers/src/email-ingest` alongside `__rl` / `serviceAccount` repo sync in `WF-01` and `WF-04` (`RKB-215`).

**Architecture:** Wave 1 cleanly separates Telegram interactive ingress (`bot/` on Bun + `grammY` with `@grammyjs/auto-retry`, SHA-256 `timingSafeEqual`, and `SET idemp:tg:{update_id} 1 NX EX 900`) from internal n8n orchestration (`WF-04`, `WF-06`, `WF-07`) and Python cognitive inference (`Hermes` FastAPI with non-fatal `lifespan` Redis check, `TerroirGate`, `validate_order_draft()`, and Telegram-safe HTML directives). `WF-03` initializes missing `stock:{sku}` keys via `SET ... NX` only after `Katalog_Kopi` validation passes, `WF-06` exposes internal `X-Internal-Secret` cancellation for private and negative group `chat_id`s within 25 nodes, and `email-ingest` dispatches parsed settlement payloads to `WF-04` while keeping `WF-01`/`WF-04` workflow exports repo-synced (`active: false`, `__rl`, `serviceAccount`).

**Tech Stack:** TypeScript / Bun `1.4.4`, `grammy`, `@grammyjs/auto-retry`, `Bun.RedisClient`, Python `3.12.8`, FastAPI, Pydantic v2, `redis-py`, `pytest`, Cloudflare Workers (`postal-mime`, `wrangler`), n8n workflow JSON (`<= 25` nodes), `n8n-lint`, `n8n-workflow-validator`.

**Spec:**
- `.scratch/conversational-intake/dossiers/TECH-021-grammy-bot-gateway.md` (`RKB-210`, `RKB-215`)
- `.scratch/conversational-intake/dossiers/TECH-022-hermes-tunnel-hardening.md` (`RKB-211`)
- `.scratch/catalog-discovery/dossiers/TECH-023-wf03-stock-nx-seeding.md` (`RKB-212`)
- `.scratch/expiry-rollback/dossiers/TECH-025-wf06-cancel-webhook.md` (`RKB-214`)
- `.scratch/settlement-matching/dossiers/TECH-026-email-ingest-dispatch.md` (`RKB-215`)
- Ticket contracts: `.scratch/conversational-intake/tickets/RKB-210.md`, `.scratch/conversational-intake/tickets/RKB-211.md`, `.scratch/catalog-discovery/tickets/RKB-212.md`, `.scratch/expiry-rollback/tickets/RKB-214.md`, `.scratch/settlement-matching/tickets/RKB-215.md`

## Global Constraints

- `ExecutionLease` & `tdd_phase` Gate: `hermes/**`, `workers/**`, and `workflows/**` are protected by `.agents/scripts/sdd/cli.ts guard pre-tool` (`workflows/**`, `hermes/**`, `workers/**` are also `[One-Way Door]` paths). Stage 4 `lead-orchestrator` MUST grant an `ExecutionLease` matching each ticket's exact `scope_paths` + `approved_one_way_doors` and advance `tdd_phase` (`RED -> GREEN -> REFACTOR`) via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase` before edits.
- All 5 Wave 1 tickets have disjoint `scope_paths` and may execute in parallel under separate leases.
- `workflows/wf01-ingress.json`, `workflows/wf03-refresh-catalog.json`, `workflows/wf04-settlement.json`, and `workflows/wf06-expiry-rollback.json` MUST each stay `<= 25` nodes, have `"active": false`, strip `instanceId`, and pass `mise run lint:workflows && mise run validate:workflows:deep`.
- Never log `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `INTERNAL_WEBHOOK_SECRET`, `SETTLEMENT_SECRET`, `ROUTER_API_KEY`, `REDIS_URL` credentials, or raw email PII.
- Keep `hermes/pyproject.toml` and `workers/package.json` completely free of agent harness tooling; zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages or configs may enter `rkb-chatbot`.
- Do NOT edit `tests/e2e/**` in any implementer task (`evaluateTestsE2eLock` reserves `tests/e2e/**` for Stage 3 `planner` / `architect`).

## Review Focus

1. **`RKB-215` Cross-file assertion in `workflows/tests/intake-ingress.test.ts:194` & legacy `eod_audit` tests in `workers/tests/email-ingest.test.ts:834-973,1165`:** Updating `wf01-dispatch-wf02.parameters.workflowId` to `__rl` leaves `workflows/tests/intake-ingress.test.ts:194` (outside `RKB-215` `scope_paths`) expecting a string, and wiring `dispatchSettlementWebhook` + `env.preprod` invalidates 4 legacy `eod_audit` / `wrangler.jsonc` assertions in `workers/tests/email-ingest.test.ts`. Task 5 updates `workers/tests/email-ingest.test.ts` and `workflows/tests/settlement.test.ts`, and flags `workflows/tests/intake-ingress.test.ts:194` for `lead-orchestrator` lease amendment before running full `mise run test:contracts`.
2. **`RKB-211` Legacy startup-failure assertions in `hermes/tests/test_app_env.py:80-183` & `validate_order_draft` `422` contract:** Moving `redis.ping()` from `create_app()` into `lifespan` breaks `test_redis_url_pings_at_startup_and_binds_client` (which checks `ping_count == 1` pre-lifespan) and `test_unreachable_redis_url_fails_fast_at_startup` (which expects `ConnectionError` on `create_app()`), while `POST /v1/chat/completions` must still enforce `ChatCompletionRequest` `extra="forbid"` and return structured `422` `RKB_ORIGIN_REJECTED` / `RKB_VALIDATION_FAILED` (pinned in Task 2).
3. **`RKB-214` Negative group `chat_id` rejection inside `wf06-atomic-rollback`:** Fixing only `wf06-valid-chat-id` (`wf06-expiry-rollback.json:326`) leaves `jobChatId <= 0` and `metaChatId <= 0` inside `wf06-atomic-rollback` rejecting negative group IDs (e.g. `-1001234567890`) as `RKB_UNAUTHORIZED_CANCEL`, while `chat_id === 0` must still reject before lock acquisition (pinned in Task 4).
4. **`RKB-212` `WF-03` `stock:{sku}` `NX` clobbering or invalid-row mutation:** `Seed Missing Stock NX` must run strictly after `All Rows Valid?` (`true`), filter `item.status_aktif === true`, format `Number(item.stok_tersedia_kg).toFixed(2)`, and issue `SET stock:{sku} <val> NX` so existing decremented balances are never overwritten (pinned in Task 3).
5. **`RKB-210` `bot/` SHA-256 secret timing safety, `grammY` `handleUpdate` readiness, and HTML/64-byte limits:** `POST /webhook/tg` must SHA-256 hash both secret strings before `crypto.timingSafeEqual` and reject empty secrets (`401` with zero Redis/Telegram calls), initialize `botInfo` before `bot.handleUpdate()`, accept both `100g`/`200g`/`1kg` and `0.1`/`0.2`/`1` tiers, and chunk Telegram HTML at `4096` chars without unclosed tags or broken entities (pinned in Task 1).

---

## File Structure

- **Task 1 (`RKB-210`, `scope_paths: ["bot/**"]`):**
  - Create: `bot/package.json` — Bun service manifest with `grammy` and `@grammyjs/auto-retry` only (zero excluded packages).
  - Create: `bot/tsconfig.json` — Strict TypeScript compiler config for Bun.
  - Create: `bot/Dockerfile` — Non-root Bun `1.4.4` container image on port `3000` (consumed by Wave 2 `RKB-216`).
  - Create: `bot/src/config.ts` — Typed env configuration loader (`BotConfig`).
  - Create: `bot/src/html.ts` — `escapeTelegramHtml`, `chunkTelegramHtml` (`<= 4096` tag-balanced chunks), and `assertCallbackData` (`<= 64` UTF-8 bytes).
  - Create: `bot/src/redis.ts` — `RedisStore` adapter (`Bun.RedisClient`), `acquireUpdateIdempotency`, catalog/status/order readers, and `HermesCircuitBreaker`.
  - Create: `bot/src/clients.ts` — Internal HTTP clients for `Hermes` (`timeout >= 5500 ms`), `WF-07`, `WF-06`, and `WF-04`.
  - Create: `bot/src/bot.ts` — `createRkbBot` (`grammy` `Bot`, `autoRetry`, `registerBotCommands` with `BotCommandScopeChat`, `registerWebhook`, `/start`, `/menu`, `/order`, `/status`, `/batal`, `/settle`, callbacks, and free-text chat).
  - Create: `bot/src/server.ts` — `createWebhookHandler` (`GET /health`, `POST /webhook/tg` SHA-256 `timingSafeEqual`, `SET idemp:tg:{update_id} 1 NX EX 900`, fast `200 OK` async dispatch).
  - Create: `bot/src/index.ts` — Runtime entrypoint (`bot.init()`, command/webhook registration, `Bun.serve`).
  - Create: `bot/tests/html.test.ts`, `bot/tests/webhook.test.ts`, `bot/tests/routing.test.ts` — Bun unit & integration tests.
- **Task 2 (`RKB-211`, `scope_paths: ["hermes/**"]`):**
  - Modify: `hermes/src/api/models.py:33-43` — Add optional `sku` and `order_draft` fields to `ChatCompletionRequest` while preserving `extra="forbid"`.
  - Modify: `hermes/src/api/app.py:130-153, 218-351` — Move `redis.ping()` into non-fatal `lifespan`, prepend `TELEGRAM_HTML_FORMAT_DIRECTIVE`, and run `TerroirGate.validate_sku` + `validate_order_draft` in `POST /v1/chat/completions`.
  - Modify: `hermes/tests/test_app_env.py:80-183` — Update Redis startup/lifespan tests for non-fatal cold start and `/ready` `503`.
  - Modify: `hermes/tests/test_brew_rag.py` — Add tests pinning `TerroirGate`, `validate_order_draft`, `422` payloads, and Telegram HTML prompt directive.
- **Task 3 (`RKB-212`, `scope_paths: ["workflows/wf03-refresh-catalog.json", "workflows/tests/catalog.test.ts"]`):**
  - Modify: `workflows/wf03-refresh-catalog.json:145-174, 218-236, 574-591` — Add `authentication: "serviceAccount"` on `wf03-read-sheets` and insert `Seed Missing Stock NX` (`wf03-seed-stock-nx`, node #23) after `All Rows Valid?` (`true`).
  - Modify: `workflows/tests/catalog.test.ts:118-124, 179-193, 245-261` — Update node count `22 -> 23`, assert `authentication: "serviceAccount"`, and test `SET stock:{sku} <stok_kg_fixed_2> NX` preservation.
- **Task 4 (`RKB-214`, `scope_paths: ["workflows/wf06-expiry-rollback.json", "workflows/tests/expiry.test.ts"]`):**
  - Modify: `workflows/wf06-expiry-rollback.json:182-196, 256-339, 413-614` — Add `POST /webhook/cancel-order` (5 nodes, total `25 <= 25`), allow non-zero negative group `chat_id`s in `wf06-atomic-rollback` and `wf06-valid-chat-id`, and set `authentication: "serviceAccount"` on `wf06-update-sheets`.
  - Modify: `workflows/tests/expiry.test.ts:459-511, 2631-2675` — Support `webhook_cancel` in `executeWorkflowGraph`, update node count `20 -> 25`, assert `serviceAccount`, and test `/webhook/cancel-order` `401`/`200` + negative group `chat_id`.
- **Task 5 (`RKB-215`, `scope_paths: ["workers/src/email-ingest/handler.ts", "workers/src/email-ingest/wrangler.jsonc", "workers/tests/email-ingest.test.ts", "workflows/wf01-ingress.json", "workflows/wf04-settlement.json", "workflows/tests/settlement.test.ts"]`):**
  - Modify: `workers/src/email-ingest/handler.ts:140-292` — Return dispatch outcome from `dispatchSettlementWebhook` and invoke `await dispatchSettlementWebhook(env, payload, traceId, options)` inside `handleSettlementEmail` with redacted audit logging.
  - Modify: `workers/src/email-ingest/wrangler.jsonc:1-14` — Add `env.preprod` (`name: "rkb-email-ingest-worker-preprod"`, `workers_dev: true`).
  - Modify: `workers/tests/email-ingest.test.ts:834-973, 1143-1170` — Update legacy `eod_audit` / `wrangler.jsonc` assertions and add `handleSettlementEmail` dispatch + failure/redaction tests.
  - Modify: `workflows/wf01-ingress.json:258-285` — Sync `wf01-dispatch-wf02.parameters.workflowId` to `{ "__rl": true, "mode": "id", "value": "={{ $env.WF02_INTAKE_WORKFLOW_ID }}" }`.
  - Modify: `workflows/wf04-settlement.json:189-230, 258-293` — Add `authentication: "serviceAccount"` on `wf04-update-sheets` and sync `wf04-dispatch-wf05.parameters.workflowId` to `{ "__rl": true, "mode": "id", "value": "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}" }`.
  - Modify: `workflows/tests/settlement.test.ts:377-407, 552-555` — Assert `serviceAccount`, `__rl` `workflowId` on `WF-04`, and `__rl` `workflowId` on `WF-01`.

---

### Task 1 (`RKB-210`): Implement `grammY` Telegram Bot Gateway Service in `bot/`

**Files:**
- Create: `bot/package.json`, `bot/tsconfig.json`, `bot/Dockerfile`
- Create: `bot/src/config.ts`, `bot/src/html.ts`, `bot/src/redis.ts`, `bot/src/clients.ts`, `bot/src/bot.ts`, `bot/src/server.ts`, `bot/src/index.ts`
- Test: `bot/tests/html.test.ts`, `bot/tests/webhook.test.ts`, `bot/tests/routing.test.ts`

**Interfaces:**
- Consumes:
  - Inbound Telegram Webhook `POST /webhook/tg` with header `X-Telegram-Bot-Api-Secret-Token` and `Update` JSON (`update_id`, `message`, `callback_query`).
  - Redis keys: `idemp:tg:{update_id}` (`SET ... 1 NX EX 900`), `cache:katalog_kopi`, `session:{chat_id}` (`HGET order_id`), `order:{order_id}:status`, `order:{order_id}:meta`, `cb:state:hermes`, `cb:failures:hermes`, `cb:probe:hermes`.
  - Downstream services: `Hermes` (`POST ${HERMES_BASE_URL}/v1/chat/completions`), `WF-07` (`POST ${N8N_BASE_URL}/webhook/checkout` + `X-Internal-Secret`), `WF-06` (`POST ${N8N_BASE_URL}/webhook/cancel-order` + `X-Internal-Secret`), `WF-04` (`POST ${N8N_BASE_URL}/webhook/settlement-matching` + `X-Settlement-Secret`).
- Produces:
  - `createWebhookHandler(deps: WebhookServerDeps): (req: Request) => Promise<Response>`
  - `createRkbBot(deps: RkbBotDeps): Bot`
  - `registerBotCommands(bot: Bot, adminChatIds: readonly number[]): Promise<void>`
  - `registerWebhook(bot: Bot, config: BotConfig): Promise<void>`
  - `escapeTelegramHtml(input: string): string`, `chunkTelegramHtml(html: string, maxLen?: number): string[]`, `assertCallbackData(data: string): string`

- [ ] **Step 1: Scaffold `bot/` package manifest and write failing tests (`RED`)**

Create `bot/package.json` (`grammy`, `@grammyjs/auto-retry`, `"test": "bun test"`) and `bot/tsconfig.json` (using `bun-types` / strict mode, zero `happy-dom`/`vitest`/`drizzle`/`d1`), install dependencies (`(cd bot && bun install)`), and write the failing test suites:
- `bot/tests/html.test.ts`: pins `escapeTelegramHtml`, tag-balanced `chunkTelegramHtml` (`<= 4096` chars across `<b>`, `<i>`, `<code>`, `<a href="...">`, surrogate pairs, and `&amp;` entities), and `assertCallbackData` rejecting `> 64` UTF-8 bytes.
- `bot/tests/webhook.test.ts`: pins `POST /webhook/tg`:
  1. Missing, empty, or mismatched `X-Telegram-Bot-Api-Secret-Token` (including unequal-length tokens and empty `TELEGRAM_WEBHOOK_SECRET`) returns `401` without calling Redis or Telegram API.
  2. Valid secret + fresh `/start` update calls `SET idemp:tg:{update_id} 1 NX EX 900`, returns `200 OK` `{ ok: true, status: "accepted", update_id }` immediately (`< 50 ms`), and dispatches `bot.handleUpdate(update)` sending an HTML welcome message with `menu`, `order:RKB-ARG-CIKAS:0.1`, and `status` inline buttons.
  3. Duplicate `update_id` returns `200 OK` `{ ok: true, status: "duplicate", update_id }` without calling `bot.handleUpdate`.
  4. Redis failure on idempotency returns `503`.
- `bot/tests/routing.test.ts`: pins all command/callback routes using an in-memory `RedisStore` + mock `fetch`:
  1. `registerBotCommands` configures default public commands (`start`, `menu`, `order`, `status`, `batal`) and `BotCommandScopeChat` (`{ type: "chat", chat_id }`) adding `settle` for `ADMIN_CHAT_ID`; `registerWebhook` passes `allowed_updates: ["message", "callback_query"]` and `secret_token`.
  2. `/menu` & `callback_query` `"menu"` read `cache:katalog_kopi` and emit active SKUs with `order:<sku>:<tier>` buttons (`<= 64` bytes).
  3. `/order RKB-ARG-CIKAS 0.2`, `order:RKB-ARG-CIKAS:100g` (normalized to `"0.1"`), and `reorder:ORD-1` POST to `${N8N_BASE_URL}/webhook/checkout` with `X-Internal-Secret`.
  4. `/status` & `callback_query` `"status"` read `session:{chat_id}` (`order_id`) + `order:{id}:status` / `meta`.
  5. `/batal` & `cancel:ORD-1` POST `{ order_id, chat_id, target_status: "CANCELLED", reason: "user_cancelled", callback_query_id }` to `${N8N_BASE_URL}/webhook/cancel-order` with `X-Internal-Secret`.
  6. `/settle ORD-1` invokes `${N8N_BASE_URL}/webhook/settlement-matching` with `X-Settlement-Secret` ONLY when `chat_id` is in `ADMIN_CHAT_ID`; non-admins receive denial without calling `WF-04`.
  7. Free-text calls `${HERMES_BASE_URL}/v1/chat/completions` with `timeout >= 5500 ms`, trips `cb:state:hermes` after 3 failures, opens Tier-3 fallback buttons when `OPEN`, and emits brew buttons when Hermes returns `422 RKB_VALIDATION_FAILED` + `EMIT_INLINE_KEYBOARD`.

```ts
// bot/tests/webhook.test.ts (excerpt)
import { expect, test } from "bun:test";
import { createRkbBot } from "../src/bot";
import { createWebhookHandler } from "../src/server";

test("POST /webhook/tg with valid secret and /start acquires idemp:tg:{update_id}, returns fast 200, and replies with menu keyboard", async () => {
  // Mock RedisStore returning "OK" on setNxEx, mock fetch recording Telegram sendMessage
  // Expect res.status === 200 and JSON { ok: true, status: "accepted", update_id: 9001 }
  // Await dispatched update promise -> expect sendMessage HTML text + inline_keyboard containing "menu", "order:RKB-ARG-CIKAS:0.1", "status"
});

test("POST /webhook/tg rejects invalid or empty X-Telegram-Bot-Api-Secret-Token with 401 before Redis or Telegram", async () => {
  // Send invalid secret header -> expect res.status === 401, redisCalls === 0, tgCalls === 0
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `(cd bot && bun test)`
Expected: FAIL with missing modules (`../src/bot`, `../src/server`, `../src/html`).

- [ ] **Step 3: Implement `bot/` service modules (`GREEN`)**

Implement the focused modules under `bot/`:
1. `bot/src/config.ts`: `loadBotConfig(env?: Record<string, string | undefined>): BotConfig` parsing `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_API_BASE` (`https://api.telegram.org`), `TELEGRAM_WEBHOOK_URL`, `REDIS_URL` (`redis://rkb-redis:6379`), `HERMES_BASE_URL` (`http://hermes:8642`), `N8N_BASE_URL` (`http://n8n:5678`), `INTERNAL_WEBHOOK_SECRET` (fallback `SETTLEMENT_SECRET`), `SETTLEMENT_SECRET`, `ADMIN_CHAT_ID` (comma-separated integer list), `HERMES_TIMEOUT_MS` (`Math.max(5500, Number(env.HERMES_TIMEOUT_MS ?? 6000))`), and `PORT` (`3000`).
2. `bot/src/html.ts`:
   - `escapeTelegramHtml(input: string): string` (`&`, `<`, `>`, `"`).
   - `chunkTelegramHtml(html: string, maxLen = 4096): string[]` walking HTML tags/entities and UTF-16 surrogates so every chunk is `<= maxLen`, closing open tags (`<b>`, `<i>`, `<code>`, `<pre>`, `<blockquote>`, `<u>`, `<s>`, `<a>`) before splitting and reopening them on the next chunk.
   - `assertCallbackData(data: string): string` throwing `RangeError` if `Buffer.byteLength(data, "utf8") > 64`.
3. `bot/src/redis.ts`:
   - `RedisStore` interface (`get`, `setNxEx`, `setEx`, `set`, `hget`, `incr`, `del`) + `BunRedisStore` wrapping `Bun.RedisClient`.
   - `acquireUpdateIdempotency(redis, updateId)` -> `SET idemp:tg:${updateId} 1 NX EX 900`.
   - `loadActiveCatalog(redis)` -> parse `cache:katalog_kopi` envelope (`items.filter(i => i.status_aktif)`).
   - `readOrderStatus(redis, chatId)` -> `HGET session:${chatId} order_id` -> `GET order:${orderId}:status` + `GET order:${orderId}:meta`.
   - `resolveOrderNominal(redis, orderId)` & `resolveReorderItems(redis, orderId)`.
   - `CircuitBreaker`: `checkHermesBreaker(redis)` (`cb:state:hermes`, `cb:failures:hermes`, `cb:probe:hermes`) and `recordHermesOutcome(redis, outcome, isProbe)` (`OPEN` `60s` after 3 failures, `120s` on probe failure, reset `0` on `SUCCESS` or `DOMAIN_REJECTED`).
4. `bot/src/clients.ts`:
   - `callHermesChat(config, params, fetchFn)` (`POST ${config.hermesBaseUrl}/v1/chat/completions`, `signal: AbortSignal.timeout(config.hermesTimeoutMs)` with `>= 5500 ms` floor).
   - `invokeWf07Checkout(config, payload, fetchFn)` (`POST ${config.n8nBaseUrl}/webhook/checkout` with `X-Internal-Secret: config.internalWebhookSecret`).
   - `invokeWf06Cancel(config, payload, fetchFn)` (`POST ${config.n8nBaseUrl}/webhook/cancel-order` with `X-Internal-Secret: config.internalWebhookSecret`).
   - `invokeWf04Settle(config, payload, fetchFn)` (`POST ${config.n8nBaseUrl}/webhook/settlement-matching` with `X-Settlement-Secret: config.settlementSecret`).
5. `bot/src/bot.ts`:
   - `createRkbBot(deps)` constructing `new Bot(config.telegramBotToken, { botInfo: deps.botInfo, client: { apiRoot: config.telegramApiBase, fetch: deps.tgFetch } })`, installing `bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }))`.
   - Helper `replyHtml(ctx, html, replyMarkup?)` splitting via `chunkTelegramHtml(html, 4096)` and sending with `{ parse_mode: "HTML", reply_markup }`.
   - Register command and callback handlers:
     - `/start`: welcome HTML + inline keyboard (`menu`, `order:RKB-ARG-CIKAS:0.1`, `status`).
     - `/menu` & `callback_query` `"menu"`: load `cache:katalog_kopi` from Redis and render active SKUs + `order:<sku>:0.1` / `0.2` / `1` buttons (validated `<= 64` bytes).
     - `/order <sku> <qty>` & `order:<sku>:<tier>` (normalizing `100g`->`0.1`, `200g`->`0.2`, `1kg`->`1`) & `reorder:<order_id>`: generate `ORD-${Date.now()}-${...}` and call `invokeWf07Checkout`.
     - `/status` & `callback_query` `"status"`: query `readOrderStatus` and reply in HTML.
     - `/batal` & `cancel:<order_id>`: resolve `order_id` (from arg, callback, or `session:{chat_id}`), call `invokeWf06Cancel`, and `answerCallbackQuery`.
     - `/settle <order_id>`: verify `config.adminChatIds.includes(chatId)`, call `resolveOrderNominal` + `invokeWf04Settle`, reply in HTML.
     - Free-text `message:text`: guard with `CircuitBreaker`, call `callHermesChat`, handle `422 RKB_VALIDATION_FAILED` (`EMIT_INLINE_KEYBOARD` brew buttons) / `RKB_ORIGIN_REJECTED`, and fall back to Tier-3 deterministic Argopuro menu on failure/open breaker.
   - `registerBotCommands(bot, adminChatIds)` calling `bot.api.setMyCommands` for default public commands and `{ scope: { type: "chat", chat_id } }` (`BotCommandScopeChat`) adding `settle` for each admin.
   - `registerWebhook(bot, config)` calling `bot.api.setWebhook(config.telegramWebhookUrl, { allowed_updates: ["message", "callback_query"], secret_token: config.telegramWebhookSecret })`.
6. `bot/src/server.ts` & `bot/src/index.ts`:
   - `verifyTelegramWebhookSecret(provided, expected)` hashing both strings with SHA-256 (`createHash("sha256")`) before `timingSafeEqual` (rejecting empty expected/provided secrets).
   - `createWebhookHandler(deps)`: `GET /health` -> `200`; `POST /webhook/tg` -> `401` on invalid secret -> `400` on invalid `update_id` -> `acquireUpdateIdempotency` (`503` on Redis error, `200` duplicate if not `"OK"`) -> fire `const p = bot.handleUpdate(update)` (tracked via optional `onDispatch(p)` hook for deterministic tests) and immediately return `200 { ok: true, status: "accepted", update_id }`.
7. `bot/Dockerfile`: non-root `oven/bun:1.4.4-alpine` image installing prod deps (`bun install --frozen-lockfile --production`) and exposing port `3000`.

- [ ] **Step 4: Run tests and L0 verification to verify they pass**

Run: `(cd bot && bun test)`
Expected: All tests in `bot/tests/html.test.ts`, `bot/tests/webhook.test.ts`, and `bot/tests/routing.test.ts` PASS.

- [ ] **Step 5: Commit**

```bash
git add bot/
git commit -m "feat(bot): implement grammY Telegram Bot Gateway service (RKB-210)"
```

---

### Task 2 (`RKB-211`): Harden Hermes Lifespan Redis Probe, `TerroirGate`, Draft Validator, and Telegram Directive

**Files:**
- Modify: `hermes/src/api/models.py:33-43`
- Modify: `hermes/src/api/app.py:19-23, 130-157, 218-351`
- Modify: `hermes/tests/test_app_env.py:80-183`
- Modify: `hermes/tests/test_brew_rag.py`

**Interfaces:**
- Consumes:
  - `TerroirGate.validate_sku(payload, active_skus, stock_by_sku, trace_id)` (`hermes/src/terroir/gate.py:78-123`)
  - `validate_order_draft(payload)` (`hermes/src/slots/validator.py:13-65`)
  - `ALLOWED_SKUS` (`hermes/src/catalog/models.py:20-29`)
- Produces:
  - `TELEGRAM_HTML_FORMAT_DIRECTIVE: str` in `hermes/src/api/app.py`
  - `ChatCompletionRequest` in `hermes/src/api/models.py` with optional `sku: Annotated[str | None, Field(min_length=1, max_length=64)] = None` and `order_draft: Annotated[dict[str, Any] | None, Field()] = None` (keeping `extra="forbid"`)
  - Non-fatal Redis `ping()` inside FastAPI `lifespan`
  - Structured HTTP `422` responses: `RKB_ORIGIN_REJECTED` and `RKB_VALIDATION_FAILED` (`{ error: "validation_failed", code: "RKB_VALIDATION_FAILED", status: 422, action_required, errors, detail, traceId }`)

- [ ] **Step 1: Write the failing tests (`RED`)**

Advance lease phase to `RED` (`sdd/cli.ts lease set-phase --lease RKB-211 --phase RED`).
Update `hermes/tests/test_app_env.py:80-183` and add tests in `hermes/tests/test_brew_rag.py`:
1. In `hermes/tests/test_app_env.py`, update `test_redis_url_pings_at_startup_and_binds_client` so `ping_count == 0` right after `create_app()` and `ping_count == 1` once `async with app.router.lifespan_context(app):` enters; replace `test_unreachable_redis_url_fails_fast_at_startup` with `test_unreachable_redis_url_starts_cleanly_and_ready_reports_503` asserting `create_app()` + `lifespan_context(app)` do NOT raise `redis.ConnectionError` and `GET /ready` returns `503` with `checks["redis"] is False`.
2. In `hermes/tests/test_brew_rag.py`, add tests for `POST /v1/chat/completions`:
   - Sending `sku: "EXT-GAYO-100"` (or `tool` message `{"sku": "EXT-GAYO-100"}`) triggers `TerroirGate.validate_sku` and returns HTTP `422` with `code == "RKB_ORIGIN_REJECTED"` without calling upstream LLM.
   - Sending `order_draft` with `grind_size: "Giling Halus"` and `brewing_method_confirmed: False` triggers `validate_order_draft()` and returns HTTP `422` with `code == "RKB_VALIDATION_FAILED"` and `action_required == "EMIT_INLINE_KEYBOARD"` without calling upstream LLM.
   - Sending a normal chat turn injects `TELEGRAM_HTML_FORMAT_DIRECTIVE` into outbound `system` messages instructing Telegram-safe HTML (`<b>`, `<i>`, `<code>`) without raw Markdown (`**`, `` ` ``).

```python
# hermes/tests/test_brew_rag.py (excerpt)
@pytest.mark.anyio
async def test_chat_completions_enforces_terroir_gate_and_draft_validator_422(tmp_path: Path) -> None:
    # 1. Request with sku="EXT-GAYO-100" -> 422 {"code": "RKB_ORIGIN_REJECTED", ...}
    # 2. Request with order_draft having Giling Halus + brewing_method_confirmed=False
    #    -> 422 {"code": "RKB_VALIDATION_FAILED", "action_required": "EMIT_INLINE_KEYBOARD", ...}
    # 3. Normal request -> upstream outbound_messages contains system directive forbidding ** and `
```

- [ ] **Step 2: Run pytest to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_app_env.py hermes/tests/test_brew_rag.py`
Expected: FAIL because `create_app()` still calls `resolved_redis_client.ping()` synchronously, `ChatCompletionRequest` rejects `sku`/`order_draft`, `TerroirGate`/`validate_order_draft` are not wired, and `TELEGRAM_HTML_FORMAT_DIRECTIVE` is absent.

- [ ] **Step 3: Implement lifespan probe, safety gates, and Telegram HTML directive (`GREEN`)**

Advance lease phase to `GREEN` (`sdd/cli.ts lease set-phase --lease RKB-211 --phase GREEN`):
1. In `hermes/src/api/models.py:33-43`, add optional `sku: Annotated[str | None, Field(min_length=1, max_length=64)] = None` and `order_draft: Annotated[dict[str, Any] | None, Field()] = None` to `ChatCompletionRequest` (keeping `model_config = ConfigDict(extra="forbid", frozen=True)`).
2. In `hermes/src/api/app.py`:
   - Define `TELEGRAM_HTML_FORMAT_DIRECTIVE` instructing plain text or Telegram-supported HTML (`<b>`, `<i>`, `<code>`) only and forbidding raw Markdown (`**`, `` ` ``).
   - Remove synchronous `resolved_redis_client.ping()` from `create_app()` (`lines 130-141`). Inside `lifespan(app_instance)` (`lines 142-153`), if `resolved_redis_client is not None`, execute `await asyncio.to_thread(resolved_redis_client.ping)` inside `try ... except Exception:` and store `app_instance.state.redis_reachable` (`bool`) without raising on `ConnectionError`.
   - Inside `chat_completions`:
     - Prepend `{"role": "system", "content": TELEGRAM_HTML_FORMAT_DIRECTIVE}` to `outbound_messages`.
     - After loading `active_products` (or falling back to `active_skus = set(ALLOWED_SKUS)`, `stock_by_sku = None` when `resolved_redis_client is None`):
       - If `payload.sku is not None`, call `TerroirGate.validate_sku({"sku": payload.sku}, active_skus=active_skus, stock_by_sku=stock_by_sku, trace_id=trace_id or "local")` (raising `OriginRejectedException` -> `422 RKB_ORIGIN_REJECTED`; if `sold_out`, append redirect SKUs to system context).
       - Also inspect any `payload.messages` with `role == "tool"` whose JSON object contains `"sku"` (via `TerroirGate.validate_sku`) or `"items"` (via `validate_order_draft`).
       - If `payload.order_draft is not None`, run `slot_res = validate_order_draft(payload.order_draft)`; on `slot_res.status == "VALIDATION_FAILED"`, return `JSONResponse(status_code=422, content={"error": "validation_failed", "code": "RKB_VALIDATION_FAILED", "status": 422, "action_required": slot_res.action_required, "errors": slot_res.errors, "detail": "; ".join(slot_res.errors), "traceId": trace_id or "local"})`; when valid, validate each `item.sku` with `TerroirGate.validate_sku`.
     - In non-streaming upstream `body`, if `choices[0].message.tool_calls` includes function arguments with `"sku"` or `"items"`, run `TerroirGate.validate_sku` / `validate_order_draft` before returning `200` (never leaking `payload.sku`/`payload.order_draft` in `upstream_payload`).

- [ ] **Step 4: Run full Python suite to verify it passes**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider && mise run lint:code`
Expected: PASS across all `hermes/tests/` (`>= 85%` coverage) and `ruff check .` exits `0`.

- [ ] **Step 5: Commit**

```bash
git add hermes/src/api/models.py hermes/src/api/app.py hermes/tests/test_app_env.py hermes/tests/test_brew_rag.py
git commit -m "fix(hermes): move redis ping to lifespan and wire TerroirGate, draft validator, and HTML directive (RKB-211)"
```

---

### Task 3 (`RKB-212`): `WF-03` Seed Redis `stock:{sku}` with `NX` and Sync `serviceAccount`

**Files:**
- Modify: `workflows/wf03-refresh-catalog.json:145-174, 218-236, 574-591`
- Modify: `workflows/tests/catalog.test.ts:118-124, 179-193, 245-261`

**Interfaces:**
- Consumes: `Validate Canonical 8 SKUs` output `{ valid: true, errors, lockToken, envelopeJson }` (`items` array of `{ sku, stok_tersedia_kg, status_aktif }`) and `$env.REDIS_HOST || 'rkb-redis'`, `$env.REDIS_PORT || 6379`.
- Produces:
  - `wf03-read-sheets.parameters.authentication = "serviceAccount"`
  - `wf03-seed-stock-nx` (`Seed Missing Stock NX`, `n8n-nodes-base.code`, node #23 `<= 25`) executing `SET stock:<sku> <Number(stok_tersedia_kg).toFixed(2)> NX` for every item with `status_aktif === true` and forwarding `$input.first().json` (`envelopeJson`) to `Set Catalog Cache EX 300`, with `main[1]` (`onError: "continueErrorOutput"`) wired to `Release Refresh Lock On Transport Error`.

- [ ] **Step 1: Write the failing tests in `workflows/tests/catalog.test.ts` (`RED`)**

Advance lease phase to `RED` (`sdd/cli.ts lease set-phase --lease RKB-212 --phase RED`).
Update `workflows/tests/catalog.test.ts`:
1. Update expected node count from `22` to `23` (`<= 25`) on lines `121` and `248`.
2. In the `wf03-read-sheets` test (`lines 179-193`), assert `expect(sheetsNode.parameters.authentication).toBe("serviceAccount")`.
3. Add a test pinning `wf03-seed-stock-nx` (`Seed Missing Stock NX`):
   - Assert `All Rows Valid?` `main[0]` connects to `Seed Missing Stock NX`, `Seed Missing Stock NX` `main[0]` connects to `Set Catalog Cache EX 300`, and `main[1]` (`onError: "continueErrorOutput"`) connects to `Release Refresh Lock On Transport Error`.
   - Execute `wf03-seed-stock-nx` against a live mock RESP2 server (`withMockRedisServer`) or ephemeral `redis-server` where `stock:RKB-ARG-CIKAS = "12.50"` and `stock:RKB-DRP-ASSORT` is unset, passing `RKB-ARG-CIKAS` (`stok_tersedia_kg: 50`, `status_aktif: true`), `RKB-DRP-ASSORT` (`stok_tersedia_kg: 20`, `status_aktif: true`), and an inactive SKU (`RKB-ARG-TAPAI`, `status_aktif: false`). Verify commands sent are `SET stock:RKB-ARG-CIKAS 50.00 NX` and `SET stock:RKB-DRP-ASSORT 20.00 NX` (skipping inactive SKU), `stock:RKB-ARG-CIKAS` remains `"12.50"`, `stock:RKB-DRP-ASSORT` becomes `"20.00"`, and `envelopeJson` is preserved on output.

```ts
// workflows/tests/catalog.test.ts (excerpt)
test("RKB-212: wf03-seed-stock-nx seeds active stock:{sku} with NX without clobbering existing balances", async () => {
  // Seed ephemeral Redis with stock:RKB-ARG-CIKAS = "12.50"
  // Run Seed Missing Stock NX with RKB-ARG-CIKAS (50, active), RKB-DRP-ASSORT (20, active), RKB-ARG-TAPAI (15, inactive)
  // Expect stock:RKB-ARG-CIKAS === "12.50", stock:RKB-DRP-ASSORT === "20.00", stock:RKB-ARG-TAPAI === null
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/catalog.test.ts)`
Expected: FAIL because `wf03-seed-stock-nx` does not exist, node count is `22`, and `wf03-read-sheets.parameters.authentication` is undefined.

- [ ] **Step 3: Update `workflows/wf03-refresh-catalog.json` (`GREEN`)**

Advance lease phase to `GREEN` (`sdd/cli.ts lease set-phase --lease RKB-212 --phase GREEN`):
1. On `wf03-read-sheets` (`workflows/wf03-refresh-catalog.json:160`), add `"authentication": "serviceAccount"` inside `parameters`.
2. Add node `wf03-seed-stock-nx` (`name: "Seed Missing Stock NX"`, `type: "n8n-nodes-base.code"`, `typeVersion: 2`, `onError: "continueErrorOutput"`):
   - Uses `node:net` RESP2 TCP (`$env.REDIS_HOST || 'rkb-redis'`, `Number($env.REDIS_PORT || 6379)`).
   - Parses `envelopeJson` from `$input.first().json.envelopeJson`, iterates `envelope.items.filter((it) => it && it.status_aktif === true)`, and executes `sendRedis(['SET', `stock:${item.sku}`, Number(item.stok_tersedia_kg).toFixed(2), 'NX'])`.
   - Returns `[{ json: { ...inputJson, seededSkus } }]` so `Set Catalog Cache EX 300` keeps `$json.envelopeJson` intact.
3. Update `connections` (`lines 574-591`): `All Rows Valid?` `main[0]` -> `Seed Missing Stock NX`; `Seed Missing Stock NX` `main[0]` -> `Set Catalog Cache EX 300`, `main[1]` -> `Release Refresh Lock On Transport Error`. Verify `active: false` and `nodes.length === 23 <= 25`.

- [ ] **Step 4: Run tests and workflow validators to verify they pass**

Run: `(cd workflows && bun test tests/catalog.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS on `catalog.test.ts` and zero errors from `n8n-lint` and `n8n-workflow-validator`.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf03-refresh-catalog.json workflows/tests/catalog.test.ts
git commit -m "feat(workflows): seed WF-03 stock:{sku} with NX and sync serviceAccount (RKB-212)"
```

---

### Task 4 (`RKB-214`): `WF-06` Internal Cancel Webhook, Negative Group `chat_id`, and `serviceAccount`

**Files:**
- Modify: `workflows/wf06-expiry-rollback.json:182-196, 256-339, 413-614`
- Modify: `workflows/tests/expiry.test.ts:459-511, 2631-2675`

**Interfaces:**
- Consumes:
  - Internal `POST /webhook/cancel-order` with `X-Internal-Secret` (`$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`) and body `{ order_id, chat_id, target_status?: "CANCELLED", reason?: string, customer_name?: string, callback_query_id?: string }`.
- Produces:
  - 5 new nodes in `workflows/wf06-expiry-rollback.json` (`20 -> 25 <= 25`, `active: false`):
    1. `wf06-cancel-webhook` (`Cancel Order Webhook`, `n8n-nodes-base.webhook` v2, `POST`, `path: "cancel-order"`, `responseMode: "responseNode"`, `options: { rawBody: true }`)
    2. `wf06-verify-cancel-secret` (`Verify Cancel Secret`, `n8n-nodes-base.code` v2)
    3. `wf06-if-cancel-auth` (`Cancel Secret Valid?`, `n8n-nodes-base.if` v2)
    4. `wf06-respond-cancel-401` (`Respond 401 Cancel Unauthorized`, `n8n-nodes-base.respondToWebhook` v1, `401`)
    5. `wf06-respond-cancel-200` (`Respond 200 Cancel Accepted`, `n8n-nodes-base.respondToWebhook` v1, `200`) -> `Prepare Manual Cancel Job` (`wf06-prep-cancel`)
  - Non-zero safe integer `chat_id` check (`!== 0`) across `wf06-atomic-rollback` and `wf06-valid-chat-id`.
  - `wf06-update-sheets.parameters.authentication = "serviceAccount"`.

- [ ] **Step 1: Write the failing tests in `workflows/tests/expiry.test.ts` (`RED`)**

Advance lease phase to `RED` (`sdd/cli.ts lease set-phase --lease RKB-214 --phase RED`).
Update `workflows/tests/expiry.test.ts`:
1. Extend `executeWorkflowGraph` (`lines 459-511`) to accept `triggerMode: "schedule" | "manual_cancel" | "webhook_cancel"` (mapping `"webhook_cancel"` to `wf06-cancel-webhook` and capturing `n8n-nodes-base.respondToWebhook` status/body).
2. Update Test 17 (`lines 2635`) from `20` to `25` nodes (`<= 25`) and assert `sheetsNode.parameters.authentication === "serviceAccount"`.
3. Add Test 20 pinning `RKB-214`:
   - Invalid/missing `X-Internal-Secret` on `POST /webhook/cancel-order` returns `401` (`RKB_INTERNAL_UNAUTHORIZED`) without mutating Redis `order:ORD-100:status` or `stock:{sku}`.
   - Valid `X-Internal-Secret` with `{ order_id: "ORD-100", chat_id: -1001234567890, target_status: "CANCELLED", reason: "user_cancelled" }` returns `200`, executes `rollback_order.lua` (`CANCELLED`), updates `Pesanan_B2B`, and posts Telegram rollback notice to `chat_id: -1001234567890`.
   - `chat_id: 0` on `POST /webhook/cancel-order` still aborts with `RKB_UNAUTHORIZED_CANCEL` before acquiring `lock:order:{id}`.

```ts
// workflows/tests/expiry.test.ts (excerpt)
test("20. RKB-214: POST /webhook/cancel-order verifies X-Internal-Secret (401/200) and rolls back negative group chat_id (-1001234567890)", async () => {
  // 1. Wrong X-Internal-Secret -> 401, Redis PENDING_PAYMENT untouched
  // 2. Valid X-Internal-Secret + chat_id: -1001234567890 -> 200, order status CANCELLED, stock restored, tgMessages[0].chat_id === -1001234567890
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/expiry.test.ts)`
Expected: FAIL because `wf06-cancel-webhook` does not exist, `wf06-update-sheets.parameters.authentication` is missing, and negative `chat_id` is rejected in `wf06-atomic-rollback` and `wf06-valid-chat-id`.

- [ ] **Step 3: Update `workflows/wf06-expiry-rollback.json` (`GREEN`)**

Advance lease phase to `GREEN` (`sdd/cli.ts lease set-phase --lease RKB-214 --phase GREEN`):
1. Add the 5 webhook nodes (`wf06-cancel-webhook` -> `wf06-verify-cancel-secret` -> `wf06-if-cancel-auth` -> `main[1]` `wf06-respond-cancel-401` / `main[0]` `wf06-respond-cancel-200` -> `Prepare Manual Cancel Job`):
   - `wf06-verify-cancel-secret` reads `x-internal-secret` case-insensitively, SHA-256 hashes both provided and `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`, compares with `crypto.timingSafeEqual` (requiring non-empty expected and provided secrets), and parses `body` (string or object) into `{ authorized: true, skip: false, order_id, chat_id, target_status: 'CANCELLED', reason: body.reason || 'user_cancelled', customer_name, callback_query_id }`.
2. In `wf06-atomic-rollback` (`line 195`), replace `jobChatId <= 0` with `jobChatId === 0` and `metaChatId <= 0` with `metaChatId === 0` (`!Number.isSafeInteger(...) || ... === 0`), keeping `chat_id === 0` rejected with `RKB_UNAUTHORIZED_CANCEL`.
3. In `wf06-valid-chat-id` (`line 326`), update condition to `={{ Number($('Execute Atomic Rollback').item.json.chat_id) !== 0 && Number.isSafeInteger(Number($('Execute Atomic Rollback').item.json.chat_id)) }}`.
4. In `wf06-update-sheets` (`line 272`), add `"authentication": "serviceAccount"` inside `parameters`. Keep `active: false` and total `25 <= 25` nodes.

- [ ] **Step 4: Run tests and workflow validators to verify they pass**

Run: `(cd workflows && bun test tests/expiry.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS on all 20 tests in `expiry.test.ts`, `n8n-lint`, and `n8n-workflow-validator`.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf06-expiry-rollback.json workflows/tests/expiry.test.ts
git commit -m "feat(workflows): add WF-06 /webhook/cancel-order, group chat_id, and serviceAccount (RKB-214)"
```

---

### Task 5 (`RKB-215`): Wire `email-ingest` `dispatchSettlementWebhook`, Add `env.preprod`, and Sync `WF-01`/`WF-04` `__rl` & `serviceAccount`

**Files:**
- Modify: `workers/src/email-ingest/handler.ts:140-292`
- Modify: `workers/src/email-ingest/wrangler.jsonc:1-14`
- Modify: `workers/tests/email-ingest.test.ts:834-973, 1143-1170`
- Modify: `workflows/wf01-ingress.json:258-285`
- Modify: `workflows/wf04-settlement.json:189-230, 258-293`
- Modify: `workflows/tests/settlement.test.ts:377-407, 552-555`

> **Lease Scope Warning (`workflows/tests/intake-ingress.test.ts:194`):** Changing `wf01-dispatch-wf02.parameters.workflowId` to `__rl` is inside `RKB-215`'s `scope_paths`, whereas `workflows/tests/intake-ingress.test.ts` is NOT in `RKB-215`'s `scope_paths`. Do NOT edit `workflows/tests/intake-ingress.test.ts` under an `RKB-215`-only lease; run `RKB-215`'s `verification_command` (`tests/email-ingest.test.ts` and `tests/settlement.test.ts`), and request a follow-up/amended lease from `lead-orchestrator` to update `workflows/tests/intake-ingress.test.ts:194` before running full `mise run test:contracts`.

**Interfaces:**
- Consumes: `parseSettlementEmail`, `dispatchSettlementWebhook`, `buildEodAuditRecord`, `$env.WF02_INTAKE_WORKFLOW_ID`, `$env.WF05_DELIVERY_WORKFLOW_ID`
- Produces:
  - `dispatchSettlementWebhook(env, payload, traceId, options?): Promise<{ ok: boolean; webhook_status: number | null; attempts: number }>`
  - `handleSettlementEmail(message, env, ctx, options?)` calling `await dispatchSettlementWebhook(env, payload, traceId, options)` and logging structured `email_ingest_eod_audit` with `dispatch_ok`, `webhook_status`, and `dispatch_attempts` (zero secrets/PII)
  - `workers/src/email-ingest/wrangler.jsonc` `env.preprod`: `{ "name": "rkb-email-ingest-worker-preprod", "workers_dev": true }`
  - `workflows/wf01-ingress.json` `wf01-dispatch-wf02.parameters.workflowId`: `{ "__rl": true, "mode": "id", "value": "={{ $env.WF02_INTAKE_WORKFLOW_ID }}" }`
  - `workflows/wf04-settlement.json` `wf04-update-sheets.parameters.authentication`: `"serviceAccount"` and `wf04-dispatch-wf05.parameters.workflowId`: `{ "__rl": true, "mode": "id", "value": "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}" }`

- [ ] **Step 1: Write the failing tests (`RED`)**

Advance lease phase to `RED` (`sdd/cli.ts lease set-phase --lease RKB-215 --phase RED`).
1. In `workers/tests/email-ingest.test.ts`:
   - Update the three legacy `eod_audit` tests (`lines 834-973`) so they pass `{ retryDelaysMs: [0, 0] }` (or invoke `handleSettlementEmail`) and assert `fetchCalls` contains 1 `POST` to `defaultEnv.SETTLEMENT_WEBHOOK_URL` with `x-settlement-secret: defaultEnv.SETTLEMENT_SECRET`, body matching `{ settlement_ref_id, amount_paid, sender_domain, received_at_epoch }`, and structured `email_ingest_eod_audit` log containing `dispatch_ok: true`, `webhook_status: 200` and excluding `SETTLEMENT_SECRET` and email headers/body PII.
   - Update `wrangler.jsonc` test (`lines 1143-1170`) to assert `parsed.env?.preprod` equals `{ name: "rkb-email-ingest-worker-preprod", workers_dev: true }`.
   - Add a test asserting `handleSettlementEmail` retries `503 -> 200` cleanly via `dispatchSettlementWebhook` with `options: { retryDelaysMs: [0, 0] }` and logs `dispatch_ok: false, webhook_status: 503` on exhausted 503 without throwing or leaking secrets.
2. In `workflows/tests/settlement.test.ts`:
   - Update lines `395` and `553` to expect `{ __rl: true, mode: "id", value: "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}" }`.
   - Assert `sheetsNode!.parameters.authentication === "serviceAccount"` (`lines 378-389`).
   - Add an assertion loading `workflows/wf01-ingress.json` and verifying `wf01-dispatch-wf02.parameters.workflowId` equals `{ __rl: true, mode: "id", value: "={{ $env.WF02_INTAKE_WORKFLOW_ID }}" }`, `active === false`, and `nodes.length <= 25`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `(cd workers && bun test tests/email-ingest.test.ts) && (cd workflows && bun test tests/settlement.test.ts)`
Expected: FAIL because `handleSettlementEmail` does not call `dispatchSettlementWebhook`, `wrangler.jsonc` lacks `env.preprod`, and `wf01`/`wf04` lack `__rl` `workflowId` and `serviceAccount`.

- [ ] **Step 3: Implement Worker dispatch wiring, `env.preprod`, and `WF-01`/`WF-04` repo sync (`GREEN`)**

Advance lease phase to `GREEN` (`sdd/cli.ts lease set-phase --lease RKB-215 --phase GREEN`):
1. In `workers/src/email-ingest/handler.ts`:
   - Update `dispatchSettlementWebhook` (`lines 140-222`) to return `{ ok: !isServerError && response.ok, webhook_status: response.status, attempts: attempt + 1 }` on completion (or `{ ok: false, webhook_status: lastStatus, attempts: maxAttempts }` when retries exhaust).
   - In `handleSettlementEmail` (`lines 228-283`), rename `_options` to `options`, call `const dispatchOutcome = await dispatchSettlementWebhook(env, payload, traceId, options);`, and include `dispatch_ok: dispatchOutcome.ok, webhook_status: dispatchOutcome.webhook_status, dispatch_attempts: dispatchOutcome.attempts` in the structured `email_ingest_eod_audit` log (zero secrets or PII).
2. In `workers/src/email-ingest/wrangler.jsonc`, add `"env": { "preprod": { "name": "rkb-email-ingest-worker-preprod", "workers_dev": true } }`.
3. In `workflows/wf01-ingress.json:266`, change `wf01-dispatch-wf02.parameters.workflowId` to `{ "__rl": true, "mode": "id", "value": "={{ $env.WF02_INTAKE_WORKFLOW_ID }}" }`.
4. In `workflows/wf04-settlement.json`, add `"authentication": "serviceAccount"` inside `wf04-update-sheets.parameters` (`line 205`) and change `wf04-dispatch-wf05.parameters.workflowId` (`line 266`) to `{ "__rl": true, "mode": "id", "value": "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}" }`.

- [ ] **Step 4: Run tests and static validators to verify they pass**

Run: `(cd workers && bun test tests/email-ingest.test.ts) && (cd workflows && bun test tests/settlement.test.ts) && mise run lint:workflows && mise run validate:workflows:deep && mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0`
Expected: PASS on `email-ingest.test.ts`, `settlement.test.ts`, `lint:workflows`, `validate:workflows:deep`, and `tdd verify --layer L0` (including `.agents/scripts/edge/cli.ts check` confirming zero banned V8 APIs in `workers/`).

- [ ] **Step 5: Commit**

```bash
git add workers/src/email-ingest/handler.ts workers/src/email-ingest/wrangler.jsonc workers/tests/email-ingest.test.ts workflows/wf01-ingress.json workflows/wf04-settlement.json workflows/tests/settlement.test.ts
git commit -m "feat(settlement): wire email-ingest dispatch, env.preprod, and WF-01/WF-04 __rl sync (RKB-215)"
```
