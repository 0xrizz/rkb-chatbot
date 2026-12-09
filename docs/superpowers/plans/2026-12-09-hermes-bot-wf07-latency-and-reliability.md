# Hermes, Bot & WF-07 Latency and Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate silent Telegram no-reply failures, 5-turn Hermes tool-discovery/compaction stalls, and 6.5 s synchronous WF-07 checkout latency across `hermes-nousresearch`, `bot-telegram`, and `inventory-reservation`.

**Architecture:** Wave 1 executes three disjoint slices in parallel: Hermes config-only hot-path & eager core tools (`TECH-062`), Bot Redis circuit-breaker 300 s TTL + 24 h idle session epoch rotation (`TECH-063`), and WF-07 `Respond 200 Checkout` decoupling before Sheets/QRIS (`TECH-064`). Wave 2 wires Bot observability, HTML-400 breaker isolation, non-blocking `"typing"`, and 24 h epoch rotation into `bot/src/bot.ts` (`TKT-002`), followed by Wave 3 concurrent `safeAnswerCallbackQuery` and instant WF-07 checkout ack (`TKT-003`).

**Tech Stack:** Python 3.11 + PyYAML/pytest (`hermes/`), Bun + TypeScript + grammY + Redis (`bot/`), n8n JSON workflow + Bun test harness (`workflows/`).

**Specs & Dossiers:**
- `.scratch/hermes-nousresearch/spec.draft.md` & `.scratch/hermes-nousresearch/dossiers/TECH-062-hermes-fast-hotpath-and-eager-tools.md`
- `.scratch/bot-telegram/spec.draft.md` & `.scratch/bot-telegram/dossiers/TECH-063-bot-observability-cb-and-typing.md`
- `.scratch/inventory-reservation/spec.draft.md` & `.scratch/inventory-reservation/dossiers/TECH-064-wf07-async-qris-and-sheets.md`

## Global Constraints

- Never touch `tests/e2e/**` during Stage 4 `implementer` execution (`evaluateTestsE2eLock` evaluator-only lock).
- Acquire an `ExecutionLease` with exact `scope_paths` and `approved_one_way_doors` (`["hermes/**"]` for `hermes-nousresearch/TKT-001`, `["workflows/wf07-checkout.json"]` for `inventory-reservation/TKT-001`) before editing protected files; transition `RED -> GREEN -> REFACTOR` via `sdd/cli.ts lease set-phase`.
- Never use aggregate `mise run lint` or `mise run test` (use granular targets and `tdd/cli.ts verify --layer L0|L1|L2`).
- Keep `workflows/wf07-checkout.json` `active: false` in git and `<= 25` nodes.
- Never log `BOT_TOKEN`, `API_SERVER_KEY`, `INTERNAL_WEBHOOK_SECRET`, `SETTLEMENT_SECRET`, or full prompt bodies in structured `console.error` payloads.
- Keep `hermes/config.yaml` and `hermes/.hermes/config.yaml` byte-identical.

## Review Focus

- `rkb:last_active:{chatId}` missing (brand-new user) or non-numeric corrupted value: `rotateIdleSessionEpoch` MUST NOT increment `rkb:epoch:{chatId}` and MUST return `0` while writing `rkb:last_active:{chatId}` (`604800 s` TTL).
- `replyHtml` throwing Telegram `400 Bad Request: can't parse entities` after Hermes returns `HTTP 200`: MUST log `event: "telegram_reply_failed"` and MUST NOT increment `cb:failures:hermes`.
- `WF-07` post-200 failure in `Append Pesanan_B2B` or `Send QRIS Photo`: `Compensate Rollback Order` -> `Send Rollback Notice` -> `Prepare Webhook Ack` MUST suppress `isWebhook` via `$('Respond 200 Checkout').isExecuted` so `Respond 422 Checkout Error` is never invoked twice.
- `safeAnswerCallbackQuery(ctx)` fired concurrently on `detail:*` / `order:*` / `checkout:confirm`: MUST preserve `callbackQueryId` forwarding to `submitCheckout` and catch stale `400 query is too old` without unhandled rejections.
- `hermes/config.yaml` `gateway.platforms.api_server.direct_model_requests: true` alongside `gateway.api_server.history_tool_output_max_chars: 1500`: `test_lockdown_config.py` must validate the exact nested `gateway.platforms.api_server` path.

---

## Wave Summary & Collision Matrix

| Wave | Ticket(s) | Scope Paths (Disjoint within Wave) | One-Way Doors | Depends On |
| :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `hermes-nousresearch/TKT-001` | `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/tests/test_lockdown_config.py` | `hermes/**` | `—` |
| **Wave 1** | `bot-telegram/TKT-001` | `bot/src/redis.ts`, `bot/tests/routing.test.ts` | `—` | `—` |
| **Wave 1** | `inventory-reservation/TKT-001` | `workflows/wf07-checkout.json`, `workflows/tests/checkout.test.ts` | `workflows/wf07-checkout.json` | `—` |
| **Wave 2** | `bot-telegram/TKT-002` | `bot/src/bot.ts`, `bot/tests/bot.test.ts` | `—` | `bot-telegram/TKT-001` |
| **Wave 3** | `bot-telegram/TKT-003` | `bot/src/bot.ts`, `bot/tests/routing.test.ts` | `—` | `bot-telegram/TKT-002` |

---

## Wave 1 (Parallel, Disjoint Scopes)

### Task 1: Hermes Fast Hot-Path, Prompt Caching & Eager Core Tools (`hermes-nousresearch/TKT-001`)

**Files:**
- Modify: `hermes/tests/test_lockdown_config.py:11-24,119-171`
- Modify: `hermes/config.yaml:1-63`
- Modify: `hermes/.hermes/config.yaml:1-63`

**Interfaces:**
- Consumes: `TECH-062` YAML contract (`providers.custom.models.coding-china-auto.prompt_caching`, `prompt_caching.cache_ttl`, `gateway.platforms.api_server.direct_model_requests`, `agent.max_turns`, `agent.reasoning_effort`, `tools.tool_search.enabled`, `tools.connectors.enabled`, `compression.*`, `auxiliary.*`)
- Produces: Locked-down `hermes/config.yaml` + `hermes/.hermes/config.yaml` validated by `validate_lockdown_config`

- [ ] **Step 1: Write failing lockdown assertions (`RED`)**

Update `FORBIDDEN_TOOLSETS` and `validate_lockdown_config` in `hermes/tests/test_lockdown_config.py` to assert:
- `"skills"` in `FORBIDDEN_TOOLSETS`
- `cfg["agent"]["max_turns"] == 2` and `cfg["agent"]["reasoning_effort"] == "low"`
- `cfg["providers"]["custom"]["models"]["coding-china-auto"]["prompt_caching"] is True` and `cfg["prompt_caching"]["cache_ttl"] == "1h"`
- `cfg["gateway"]["platforms"]["api_server"]["direct_model_requests"] is True` and `cfg["gateway"]["api_server"]["history_tool_output_max_chars"] == 1500`
- `cfg["tools"]["tool_search"]["enabled"] == "off"` and `cfg["tools"]["connectors"]["enabled"] is False`
- `comp["threshold_tokens"] == 32000`, `comp["idle_compact_after_seconds"] == 1800`, `comp["micro_compact"] is False`
- `aux["title_generation"]["enabled"] is False`, `aux["title_generation"]["model_upgrade_enabled"] is False`, `aux["compression"]["reasoning_effort"] == "low"`, `aux["compression"]["timeout"] == 15`, `aux["background_review"]["enabled"] is True`
- `assert (ROOT / "hermes" / ".hermes" / "config.yaml").read_text() == (ROOT / "hermes" / "config.yaml").read_text()`

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL on `Missing forbidden toolsets in disabled_toolsets: ['skills']` and `max_turns == 4 != 2`.

- [ ] **Step 3: Update `hermes/config.yaml` and `hermes/.hermes/config.yaml` (`GREEN`)**

Apply `TECH-062` §3.1 verbatim to `hermes/config.yaml` (preserving `model`, `plugins`, and `mcp_servers.exa` blocks) and copy identically to `hermes/.hermes/config.yaml`.

- [ ] **Step 4: Run test to verify it passes (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS (0 warnings, all lockdown assertions green).

- [ ] **Step 5: Commit**

```bash
git add hermes/config.yaml hermes/.hermes/config.yaml hermes/tests/test_lockdown_config.py
git commit -m "perf(hermes): enable low reasoning, 1h prompt caching, eager core tools, and off-hot-path maintenance"
```

---

### Task 2: Bot Redis 300s CB TTL & 24h Idle Session Epoch Auto-Rotation (`bot-telegram/TKT-001`)

**Files:**
- Modify: `bot/src/redis.ts:3-50,184-205`
- Modify: `bot/tests/routing.test.ts` (update `RedisStore` test fakes to implement `expire`, add unit tests for CB TTL and `rotateIdleSessionEpoch`)

**Interfaces:**
- Consumes: `RedisStore` in `bot/src/redis.ts`
- Produces:
  - `RedisStore.expire(key: string, ttlSeconds: number): Promise<number>`
  - `BunRedisStore.expire(key: string, ttlSeconds: number): Promise<number>`
  - `rotateIdleSessionEpoch(redis: RedisStore, chatId: number, nowMs?: number): Promise<number>`

- [ ] **Step 1: Write failing tests in `bot/tests/routing.test.ts` (`RED`)**

Add `expire(key: string, ttlSeconds: number): Promise<number>` to fake `RedisStore` helpers in `bot/tests/routing.test.ts`, and add 4 tests:
1. `recordHermesOutcome(redis, "TRANSIENT_FAILURE", false)` increments `cb:failures:hermes` and calls `expire("cb:failures:hermes", 300)`.
2. `rotateIdleSessionEpoch(redis, 42, nowMs)` increments `rkb:epoch:42` from `1` to `2` when `rkb:last_active:42` is `90_000 s` old, updates `rkb:last_active:42` with `604800 s` TTL, and returns `2`.
3. `rotateIdleSessionEpoch(redis, 42, nowMs)` preserves `rkb:epoch:42 = 1` when `rkb:last_active:42` is `3_600 s` old and returns `1`.
4. `rotateIdleSessionEpoch(redis, 99, nowMs)` does NOT increment `rkb:epoch:99` when `rkb:last_active:99` is `null` or `"not-a-number"`, sets `rkb:last_active:99` with `604800 s` TTL, and returns `0`.

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd bot && bun test tests/routing.test.ts)`
Expected: FAIL with `rotateIdleSessionEpoch is not a function` / missing `expire`.

- [ ] **Step 3: Implement `expire` and `rotateIdleSessionEpoch` in `bot/src/redis.ts` (`GREEN`)**

- Add `expire(key: string, ttlSeconds: number): Promise<number>` to `RedisStore` and implement via `Number(await this.client.send("EXPIRE", [key, String(ttlSeconds)]))` in `BunRedisStore`.
- In `recordHermesOutcome(redis, "TRANSIENT_FAILURE", false)`, call `await redis.expire("cb:failures:hermes", 300)` immediately after `await redis.incr("cb:failures:hermes")`.
- Export `IDLE_SESSION_TTL_MS = 86_400_000` and `LAST_ACTIVE_TTL_SECONDS = 604_800`, and implement `rotateIdleSessionEpoch(redis, chatId, nowMs = Date.now()): Promise<number>` per `TECH-063` §3.2.

- [ ] **Step 4: Run tests & typecheck to verify (`GREEN`)**

Run: `(cd bot && bun test tests/routing.test.ts && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS + zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add bot/src/redis.ts bot/tests/routing.test.ts
git commit -m "feat(bot): add 300s TTL on cb:failures:hermes and 24h idle session epoch rotation"
```

---

### Task 3: WF-07 Async QRIS Generation & Google Sheets Decoupling (`inventory-reservation/TKT-001`)

**Files:**
- Modify: `workflows/tests/checkout.test.ts` (update `respondToWebhook` simulator at line ~601 to enqueue downstream `main[0]` targets; add `INV-WF07-ASYNC-01..04` tests)
- Modify: `workflows/wf07-checkout.json` (One-Way Door; keep `active: false`, `<= 25` nodes)

**Interfaces:**
- Consumes: `reserve_stock.lua`, `alloc_paycode.lua`, `rollback_order.lua`
- Produces: `Wf07WebhookAckOutput` (`{ isWebhook, ok, body, order_id?, chat_id?, total_tagihan_idr?, items_summary?, created_at? }`) and decoupled `Respond 200 Checkout` -> `Append Pesanan_B2B` -> `Generate Dynamic QRIS` -> `Render QR PNG & Caption` -> `Send QRIS Photo` graph.

- [ ] **Step 1: Update `workflows/tests/checkout.test.ts` simulator & add failing tests (`RED`)**

- In `workflows/tests/checkout.test.ts` (`n8n-nodes-base.respondToWebhook` handler around line 624), enqueue `conns[0] ?? []` with `step.items` before `continue` so post-200 async nodes execute in the test harness.
- Add 3 tests asserting:
  1. Valid webhook checkout executes `Respond 200 Checkout` **before** `Append Pesanan_B2B` and `Send QRIS Photo`, returns `statusCode === 200` with `PENDING_PAYMENT` + `order_id`, and still completes `Append Pesanan_B2B` and `Send QRIS Photo`.
  2. Invalid input (`422`) or insufficient stock fails closed before `Respond 200 Checkout` (zero Sheets/QRIS calls).
  3. Post-200 failure in `Append Pesanan_B2B` or `Send QRIS Photo` triggers `Compensate Rollback Order` + `Send Rollback Notice` without invoking `Respond 422 Checkout Error` (single `200` in `webhookResponses`).

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `bun test workflows/tests/checkout.test.ts`
Expected: FAIL because `Append Pesanan_B2B` currently executes before `Respond 200 Checkout`.

- [ ] **Step 3: Rewire `workflows/wf07-checkout.json` per `TECH-064` §3.2 (`GREEN`)**

- Route `Alloc Paycode & Init Order [0]` -> `Prepare Webhook Ack` (passing `order_id`, `total_tagihan_idr`, `chat_id`, `items_summary`, `created_at` alongside `isWebhook`, `ok: true`, `body`, and guarding `$('Respond 200 Checkout').isExecuted` so post-200 rollbacks emit `{ isWebhook: false, ok: false, body: {} }`).
- Route `Prepare Webhook Ack` -> `Is Webhook Request?`:
  - `[0]` -> `Checkout Webhook Succeeded?` (`[0]` -> `Respond 200 Checkout` -> `Append Pesanan_B2B` -> `Generate Dynamic QRIS` -> `Render QR PNG & Caption` -> `Send QRIS Photo`; `[1]` -> `Respond 422 Checkout Error`).
  - `[1]` -> `Should Append Async?` (`$json.ok === true` -> `[0]` -> `Append Pesanan_B2B` -> ... -> `Send QRIS Photo`; `[1]` -> terminate).
- Verify `active: false` and node count `<= 25` (23 nodes).

- [ ] **Step 4: Run tests & workflow lint (`GREEN`)**

Run: `bun test workflows/tests/checkout.test.ts && mise run lint:workflows`
Expected: PASS (all checkout tests + workflow lint green).

- [ ] **Step 5: Commit**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "perf(wf07): respond 200 before async Google Sheets append and QRIS sendPhoto"
```

---

## Wave 2 (Depends on `bot-telegram/TKT-001`)

### Task 4: Bot Structured Error Logging, HTML-400 Breaker Isolation, Typing Action & 24h Epoch Wiring (`bot-telegram/TKT-002`)

**Files:**
- Modify: `bot/tests/bot.test.ts` (update `RedisStore` fake with `expire` if needed; add structured logging, HTML-400 isolation, typing action, and 24h epoch wiring tests)
- Modify: `bot/src/bot.ts:760-867`

**Interfaces:**
- Consumes: `rotateIdleSessionEpoch(redis, chatId, nowMs?)` from `bot/src/redis.ts` (`Task 2`)
- Produces: Hardened `bot.on("message:text")` handler in `bot/src/bot.ts`

- [ ] **Step 1: Write failing tests in `bot/tests/bot.test.ts` (`RED`)**

Add 3 tests in `bot/tests/bot.test.ts`:
1. When `callHermesChat` rejects with `TimeoutError`, `sendChatAction` (`"typing"`) is dispatched before `/v1/chat/completions`, `console.error` receives `{ event: "hermes_call_failed", chatId: 7227123826, sessionId, errorName, errorMessage, latencyMs }` (no `BOT_TOKEN` or `API_SERVER_KEY`), `cb:failures:hermes` is incremented with `300 s` TTL, and fallback menu is sent.
2. When `callHermesChat` returns `200` and `replyHtml` throws Telegram `400 Bad Request: can't parse entities`, `console.error` receives `{ event: "telegram_reply_failed", chatId, sessionId, errorName, errorMessage, latencyMs }` and `cb:failures:hermes` is NOT incremented.
3. When `rkb:last_active:{chatId}` is `> 86400 s` old, `callHermesChat` receives the incremented `sessionVersion`.

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd bot && bun test tests/bot.test.ts)`
Expected: FAIL (no `sendChatAction` call, silent `catch {}`, `replyHtml` error trips `cb:failures:hermes`).

- [ ] **Step 3: Update `bot.on("message:text")` in `bot/src/bot.ts` (`GREEN`)**

- Compute `sessionVersion = await rotateIdleSessionEpoch(redis, chatId)` before calling `callHermesChat`.
- Fire `void ctx.replyWithChatAction("typing").catch(() => undefined)` non-blockingly before `callHermesChat`.
- Track `const startedAt = Date.now()`, isolate `callHermesChat` errors vs `replyHtml` delivery errors:
  - Hermes failure (`!result.ok` or thrown in `callHermesChat`): log `console.error({ event: "hermes_call_failed", chatId, sessionId, errorName, errorMessage, latencyMs })`, call `recordHermesOutcome(redis, "TRANSIENT_FAILURE", breaker.isProbe)`, send fallback menu.
  - `replyHtml` failure after `recordHermesOutcome(redis, "SUCCESS", breaker.isProbe)`: log `console.error({ event: "telegram_reply_failed", chatId, sessionId, errorName, errorMessage, latencyMs })` without calling `recordHermesOutcome("TRANSIENT_FAILURE")`.

- [ ] **Step 4: Run tests & typecheck to verify (`GREEN`)**

Run: `(cd bot && bun test tests/bot.test.ts && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS + zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add bot/src/bot.ts bot/tests/bot.test.ts
git commit -m "fix(bot): add structured Hermes error logging, HTML-400 breaker isolation, typing action, and 24h epoch rotation"
```

---

## Wave 3 (Depends on `bot-telegram/TKT-002`)

### Task 5: Concurrent `safeAnswerCallbackQuery` & Instant WF-07 Checkout Ack (`bot-telegram/TKT-003`)

**Files:**
- Modify: `bot/tests/routing.test.ts` (add concurrent callback ack & instant `submitCheckout` ack tests)
- Modify: `bot/src/bot.ts:300-656` (`callback_query` handlers and `submitCheckout`)

**Interfaces:**
- Consumes: `safeAnswerCallbackQuery`, `safeEditOrReply`, `clearOrderDraft`, `invokeWf07Checkout` in `bot/src/bot.ts`
- Produces: Non-blocking `void safeAnswerCallbackQuery(ctx).catch(...)` across inline handlers + instant `safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")` on `WF-07` `HTTP 200`

- [ ] **Step 1: Write failing tests in `bot/tests/routing.test.ts` (`RED`)**

Add 2 tests in `bot/tests/routing.test.ts`:
1. On `detail:RKB-ARG-CIKAS` with a delayed `answerCallbackQuery` mock, `editMessageText` is dispatched **before** `answerCallbackQuery` resolves, and stale `"400 query is too old"` errors are still caught with `console.warn`.
2. On `checkout:confirm` when `invokeWf07Checkout` returns `HTTP 200`, `clearOrderDraft(redis, chatId)` is called and `safeEditOrReply` sends `"⏳ Reservasi stok berhasil, menyiapkan QRIS..."` (preserving `callback_query_id` forwarding to `WF-07`).

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd bot && bun test tests/routing.test.ts)`
Expected: FAIL (`editMessageText` blocked on `answerCallbackQuery`, and `submitCheckout` sends no status message on `200`).

- [ ] **Step 3: Update `callback_query` handlers and `submitCheckout` in `bot/src/bot.ts` (`GREEN`)**

- Replace blocking `await safeAnswerCallbackQuery(ctx, ...)` in inline `callback_query` handlers (`bot/src/bot.ts:302-655`) with `void safeAnswerCallbackQuery(ctx, ...).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err))` (keeping `callbackQueryId` forwarding to `submitCheckout`).
- In `submitCheckout` (`bot/src/bot.ts:412`), after `await clearOrderDraft(redis, chatId)`, call `await safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")`.

- [ ] **Step 4: Run full bot test suite & typecheck (`GREEN`)**

Run: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (all `bot/tests/*.test.ts` + `tsc --noEmit` green).

- [ ] **Step 5: Commit**

```bash
git add bot/src/bot.ts bot/tests/routing.test.ts
git commit -m "perf(bot): fire safeAnswerCallbackQuery concurrently and emit instant WF-07 checkout ack"
```

---

## Full Verification Matrix (L0 / L1 / L2 / L3)

Run all layers sequentially after Wave 3 completes:

```bash
# L0: Static lint, workflow lint, edge & TDD audit
mise run lint:code
mise run lint:workflows
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0

# L1: Service unit suites (Python, Bot, Workflows) + L1 gate
mise run test:python
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
bun test workflows/tests/checkout.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1

# L2: Contract tests
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2
```

---

## Phase B: EC2 Production Deployment & Live QA Notes

1. **Hermes (`rkb-hermes-prod`):** Sync updated `hermes/config.yaml` (and `hermes/.hermes/config.yaml`) to the EC2 host volume/config path and restart `rkb-hermes-prod` (`docker compose -f docker-compose.prod.yml restart hermes`), then verify `cache_read > 0` and zero `D32` connector errors in `rkb-hermes-prod` logs.
2. **Bot (`rkb-bot-prod`):** Rebuild and recreate `rkb-bot-prod` (`docker compose -f docker-compose.prod.yml up -d --build bot`), then verify `sendChatAction("typing")` and structured `console.error` telemetry on fault injection.
3. **n8n (`rkb-n8n-prod`):** Re-import `workflows/wf07-checkout.json` into `rkb-n8n-prod` (`n8n import:workflow --input=workflows/wf07-checkout.json` or UI import) and confirm the workflow is active in n8n runtime (while remaining `active: false` in git).
4. **Live QA Verification (`QA_LIVE_RUN=1`):** Run `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts` against the EC2 stack to confirm `UF2-03`, `UF2-06`, and `UF3-01` pass within latency budgets (`WF-07` ack `< 500 ms`, Hermes turn `< 45 s`).
