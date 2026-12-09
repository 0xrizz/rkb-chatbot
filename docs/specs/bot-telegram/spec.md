---
title: "Telegram Bot Gateway, Conversational Intake & UI Templates Draft Specification"
feature_slug: bot-telegram
target: rkb-chatbot
tier: subfeature
bounded_context: telegram-gateway
prd_ref: "PRD.md#bot-telegram"
approved_dossiers:
  - TECH-004-conversational-intake.md
  - TECH-012-preprod-intake-egress.md
  - TECH-017-intake-preprod-wiring.md
  - TECH-022-hermes-tunnel-hardening.md
  - TECH-027-live-qa-fixes.md
  - TECH-028-live-qa-round2-fixes.md
  - TECH-029-live-qa-r3-checkout-cancel.md
  - TECH-039-bot-telegram-ui-templates.md
  - TECH-042-bot-telegram-ingress-routing.md
  - TECH-046-grind-size-checkout-e2e-enforcement.md
  - TECH-051-prod-admin-command-scope-resilience.md
  - TECH-057-buyer-info-checkout-gate.md
  - TECH-060-reset-preferensi-and-single-qris-checkout.md
  - TECH-063-bot-observability-cb-and-typing.md
  - TECH-065-resilient-wire-parsing-and-timeout-alignment.md
  - TECH-067-hermes-turn-observability.md
status: living
author: architect
created_date: 2026-12-06
updated_date: 2026-12-09
version: 1.0.6
verified_commit: 5149bfcf1e31f31f79808066b11db8b455bf85a2
last_updated: 2026-12-09
---
# Living Spec: Telegram Bot Gateway, Conversational Intake & UI Templates

> **Lifecycle Status: DRAFT (Re-opened for Structured PII-Free `hermes_turn` Observability — `TECH-067`)**
> Staged at `.scratch/bot-telegram/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/bot-telegram/spec.md` (`status: living`) via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature bot-telegram --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
`services.bot` (`bot/`) owns Telegram ingress (`BOT_MODE=polling|webhook`, `/webhook/tg`, and `GET /health` on `:3000` with `{ ok: true, service: "rkb-bot", mode }`), centralized HTML UI presentation, interactive callback routing in front of `n8n` (`WF-02`, `WF-04`, `WF-06`, `WF-07`) and `hermes` (`:8642`), and resilient startup command-scope registration for both public users and `ADMIN_CHAT_ID` operators.

### Problem Statement
- **Trigger**: Forensic investigation of live chat `7227123826` (`2026-12-09`) revealed that `rkb-hermes-prod` returned `HTTP 200` with `domain_status: "ORIGIN_REJECTED"` across 15 consecutive turns while `rkb-bot-prod` emitted zero log lines, masking domain rejections in production.
- **Current Behavior**:
  - `bot.on("message:text")` logs `hermes_call_failed` (`!result.ok`), `hermes_wire_fallback` (malformed fenced/`{` fallback), and `telegram_reply_failed` (`replyHtml` error), but emits no log on normal `HTTP 200` `HermesWireEnvelope` turns (`OK`, `ORIGIN_REJECTED`, `VALIDATION_FAILED`).
- **Impact**: Repeated `ORIGIN_REJECTED` or `VALIDATION_FAILED` loops in `rkb-hermes-prod` are invisible in `rkb-bot-prod` logs, delaying incident triage.

### Proposed Solution
Preserve all existing `bot-telegram` gateway, `WF-02` conversational intake, Hermes `:8642` wire contract, HTML template/chunking, `registerBotCommands` fault isolation, `grind_size` + buyer-info checkout gate, `/reset_preferensi`, `TECH-063` observability/breaker/typing, and `TECH-065` resilient wire parsing behaviors, while adding structured PII-free `hermes_turn` logging (`console.info` for `OK`, `console.warn` for `!== "OK"`) in `bot/src/bot.ts`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Fast Webhook Ingress, Stale Callback Safety & Startup Resilience
- **Actor**: `Telegram Bot API / Admin Operator`
- **Why this priority**: Production webhook availability and fast-ACK idempotency (`< 50 ms`) cannot be deferred; an unstarted `ADMIN_CHAT_ID` must not crash `rkb-bot-prod` at startup.
- **Independent Test**: Verify `registerBotCommands` and `POST /webhook/tg` standalone using injected `tgFetch` and in-memory Redis fakes in `bot/tests/routing.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** a valid `X-Telegram-Bot-Api-Secret-Token` update, **When** `POST /webhook/tg` runs, **Then** `idemp:tg:{update_id}` (`NX EX 900`) is acquired and HTTP `200` is returned in `< 50 ms`; duplicate `update_id` returns `200 duplicate` and invalid secret returns `401`.
  2. **Given** an `adminChatIds` entry whose chat has not started the bot (`400 Bad Request: chat not found`), **When** `registerBotCommands` runs, **Then** it logs `console.warn` for that `chatId`, continues registering remaining `adminChatIds`, and resolves without throwing.
  3. **Given** `setMyCommands(PUBLIC_COMMANDS)` rejects (e.g., `401 Unauthorized`), **When** `registerBotCommands` runs, **Then** it fails fast by rejecting so startup aborts.

### Story 2 (P1): Mandatory Buyer Info Collection & Checkout Gate (`customer_name`, `customer_email`, `shipping_address`)
- **Actor**: `Telegram End User`
- **Why this priority**: Without `customer_name`, `customer_email`, and `shipping_address`, `WF-05` skips customer email delivery (`skipped_no_email`) and PDF invoices omit `shipping_address`.
- **Independent Test**: Verify `isCheckoutAllowed`, `renderOrderSummary`, `OrderDraft` FSM transitions in `bot.on("message:text")`, `/order`, `reorder:<orderId>`, and `checkout:confirm` -> `Wf07CheckoutPayload` via `bot/tests/bot.test.ts` and `bot/tests/routing.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** an `OrderDraft` has valid `grind_size` (and `brewing_method_confirmed` if ground), **When** `customer_name`, `customer_email`, or `shipping_address` is missing/empty/invalid, **Then** `isCheckoutAllowed(draft)` returns `false`, `renderOrderSummary(draft)` omits the `checkout:confirm` button, and `bot/` prompts sequentially (`awaiting_name -> awaiting_email -> awaiting_address`).
  2. **Given** an order initiated via `/order <SKU> <qty> whole` or `reorder:<orderId>` without complete buyer info, **When** `bot/` handles the command or callback, **Then** it does NOT immediately invoke `submitCheckout`; it enters the missing buyer-info prompt step first.
  3. **Given** `OrderDraft` has valid `grind_size`, `brewing_method_confirmed` (if ground), `customer_name`, `customer_email`, and `shipping_address`, **When** `checkout:confirm` runs, **Then** `submitCheckout` sends `customer_name`, `customer_email`, and `shipping_address` in `Wf07CheckoutPayload` to `WF-07`.

### Story 3 (P1): Structured Error Observability, Circuit-Breaker Isolation & 24h Idle Epoch Rotation (`TECH-063`)
- **Actor**: `Telegram End User / SRE Operator`
- **Why this priority**: Eliminates silent `45 s` drops, false circuit-breaker trips on Telegram HTML errors, and unbounded idle session token growth.
- **Independent Test**: Verify structured `console.error` output, `cb:failures:hermes` `EXPIRE 300`, HTML `400` isolation, and `86400 s` idle epoch rotation via `bot/tests/bot.test.ts` and `bot/tests/routing.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** `callHermesChat` throws or times out, **When** `bot.on("message:text")` catches the error, **Then** it emits structured `console.error` with `chatId`, `sessionId`, `errorName`, `errorMessage`, and `latencyMs` (no secrets), increments `cb:failures:hermes` with `EXPIRE 300`, and sends the fallback menu.
  2. **Given** `callHermesChat` returns `200 OK` and `replyHtml` throws Telegram `400 Bad Request`, **When** the gateway handles the delivery error, **Then** it emits structured `console.error` and does NOT increment `cb:failures:hermes`.
  3. **Given** `rkb:last_active:{chatId}` is older than `86400 s`, **When** the user sends a free-text message, **Then** `rkb:epoch:{chatId}` increments before `callHermesChat` so Hermes starts a fresh session.

### Story 4 (P2): Typing Indicator, Concurrent Callback Ack & Async `WF-07` Instant Checkout Ack (`TECH-063`)
- **Actor**: `Telegram End User`
- **Why this priority**: Cuts `~400–500 ms` per inline click, provides immediate typing feedback before Hermes calls, and confirms checkout reservation immediately while `WF-07` renders QRIS asynchronously.
- **Independent Test**: Verify `sendChatAction("typing")`, non-blocking `safeAnswerCallbackQuery`, and `submitCheckout` `safeEditOrReply` via `bot/tests/bot.test.ts` and `bot/tests/routing.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** a customer free-text message reaches Hermes routing, **When** `callHermesChat` is about to execute, **Then** `ctx.replyWithChatAction("typing")` is dispatched non-blockingly first.
  2. **Given** an inline `callback_query` is handled, **When** the handler responds, **Then** `safeAnswerCallbackQuery(ctx)` is fired concurrently (`void`) without blocking `safeEditOrReply`.
  3. **Given** `invokeWf07Checkout` returns immediate `HTTP 200`, **When** `submitCheckout` completes, **Then** `clearOrderDraft` runs and `safeEditOrReply` updates the message to `"⏳ Reservasi stok berhasil, menyiapkan QRIS..."`.

### Story 5 (P1): Resilient Hermes Wire Parsing, Fallback Logging & 60s Timeout Alignment (`TECH-065`)
- **Actor**: `Telegram End User / SRE Operator`
- **Why this priority**: Prevents raw Markdown-fenced JSON (`"Respond bot kotor"`) from leaking to Telegram with dropped `rkb_ux.microCta` buttons, surfaces wire-format regressions via structured `console.warn`, and aligns `HERMES_TIMEOUT_MS` (`60000 ms`) with Hermes's `run_budget_seconds: 38` + `request_timeout_seconds: 20`.
- **Independent Test**: Verify `parseHermesWireEnvelope`, `loadBotConfig`, and `createRkbBot` via `bot/tests/clients.test.ts` and `bot/tests/bot.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** Hermes returns JSON wrapped in closed or unclosed ```` ```json ```` fences or surrounding prose, **When** `parseHermesWireEnvelope` parses the response, **Then** it extracts the clean `reply` HTML and preserves `rkb_ux`, `order_draft`, and `handoff_admin`.
  2. **Given** Hermes returns fenced or `{`-prefixed output that still fails envelope parsing, **When** `bot.on("message:text")` falls back to plain text, **Then** it emits `console.warn` (`event: "hermes_wire_fallback"`, `chatId`, `sessionId`, `rawLength`, zero PII).
  3. **Given** `HERMES_TIMEOUT_MS` is unset, **When** `loadBotConfig` initializes, **Then** `hermesTimeoutMs` defaults to `60000`.

### Story 6 (P1): Structured PII-Free `hermes_turn` Observability (`TECH-067`)
- **Actor**: `SRE Operator`
- **Why this priority**: Surfaces `HTTP 200` `ORIGIN_REJECTED` and `VALIDATION_FAILED` loops and turn latencies in `rkb-bot-prod` logs without leaking customer PII or secrets.
- **Independent Test**: Verify `console.info` (`OK`) and `console.warn` (`ORIGIN_REJECTED` / `VALIDATION_FAILED`) in `bot/tests/bot.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** `callHermesChat` returns `HTTP 200` with `domain_status: "OK"`, **When** `bot.on("message:text")` parses the envelope, **Then** it emits `console.info` with `{ event: "hermes_turn", chatId, sessionId, domain_status: "OK", latencyMs }` and zero PII/secrets.
  2. **Given** `callHermesChat` returns `HTTP 200` with `domain_status: "ORIGIN_REJECTED"` or `"VALIDATION_FAILED"`, **When** `bot.on("message:text")` parses the envelope, **Then** it emits `console.warn` with `{ event: "hermes_turn", chatId, sessionId, domain_status, latencyMs }`, zero PII/secrets, and does NOT increment `cb:failures:hermes`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**:
  - Duplicate `update_id` values are absorbed by `idemp:tg:{update_id}` (`NX EX 900`), returning HTTP `200` without re-dispatching.
- **Dependency Unavailability**:
  - Redis unavailable at webhook ingress fails closed with HTTP `503`.
  - Unreachable `adminChatIds` during `registerBotCommands` logs `console.warn` and degrades gracefully without blocking `/health` or `registerWebhook`.
- **Malformed or Oversized Payload**:
  - Invalid `X-Telegram-Bot-Api-Secret-Token` returns HTTP `401`; inline `callback_data` is validated `<= 64` UTF-8 bytes; replies `> 4096` chars are chunked tag-safely.
  - Invalid `customer_email` format or blank/whitespace-only `customer_name` / `shipping_address` is rejected with a re-prompt and never advances `OrderDraft` to `awaiting_confirm`.
- **Concurrency & Race Conditions**:
  - `/reset_preferensi` and `> 24 h` idle auto-rotation increment `rkb:epoch:{chatId}` monotonically in Redis to isolate subsequent `X-Hermes-Session-Id` turns.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-010] Structured Hermes & Telegram Error Logging (`TECH-063`)
When `callHermesChat` fails or `replyHtml` throws during `bot.on("message:text")`, the `telegram-gateway` SHALL emit a structured `console.error` log containing `chatId`, `sessionId`, `errorName`, `errorMessage`, and `latencyMs` without secrets, and SHALL NOT swallow errors silently.

#### Scenario: Hermes failure emits structured error log without secrets
```gherkin
Scenario: Hermes failure emits structured error log without secrets
  Given chatId 7227123826 at session epoch 0 sends a free-text message
  When callHermesChat rejects with TimeoutError
  Then console.error is called with chatId 7227123826, sessionId "rkb:tg:7227123826:v0", errorName "TimeoutError", and numeric latencyMs
  And no BOT_TOKEN or API_SERVER_KEY appears in the log output
```

### Requirement: [REQ-011] Telegram HTML Error Isolation & Circuit-Breaker `300 s` TTL (`TECH-063`)
When `callHermesChat` succeeds (`HTTP 200`) and `replyHtml` throws a Telegram `400` error, the `telegram-gateway` SHALL NOT call `recordHermesOutcome(redis, "TRANSIENT_FAILURE", ...)`, and when `recordHermesOutcome` increments `cb:failures:hermes` on a non-probe `TRANSIENT_FAILURE`, it SHALL apply `EXPIRE cb:failures:hermes 300`.

#### Scenario: Telegram HTML 400 error does not increment cb:failures:hermes and transient failures expire in 300s
```gherkin
Scenario: Telegram HTML 400 error does not increment cb:failures:hermes and transient failures expire in 300s
  Given callHermesChat returns HTTP 200 with malformed HTML
  When replyHtml throws Telegram 400 Bad Request
  Then cb:failures:hermes is not incremented
  And when callHermesChat itself fails with TRANSIENT_FAILURE
  Then cb:failures:hermes is incremented and EXPIRE 300 is applied
```

### Requirement: [REQ-012] Non-Blocking Typing Indicator, Concurrent Callback Ack & 24h Idle Epoch Rotation (`TECH-063`)
Before invoking `callHermesChat`, the `telegram-gateway` SHALL auto-rotate `rkb:epoch:{chatId}` if `rkb:last_active:{chatId}` is older than `86400 s` and dispatch `ctx.replyWithChatAction("typing")` non-blockingly; in inline `callback_query` handlers, it SHALL fire `safeAnswerCallbackQuery(ctx)` concurrently without blocking `safeEditOrReply`.

#### Scenario: Idle session > 24h rotates epoch and typing indicator fires before Hermes call
```gherkin
Scenario: Idle session > 24h rotates epoch and typing indicator fires before Hermes call
  Given chatId 42 has rkb:epoch:42 = "1" and rkb:last_active:42 older than 86400 seconds
  When chatId 42 sends a free-text message
  Then rkb:epoch:42 increments to 2 before callHermesChat
  And sendChatAction("typing") is dispatched before callHermesChat resolves
  And callHermesChat sends X-Hermes-Session-Id "rkb:tg:42:v2"
```

### Requirement: [REQ-013] Instant Async `WF-07` Checkout Acknowledgment (`TECH-063`)
When `submitCheckout` receives `HTTP 200` (`res.ok`) from `WF-07`, the `telegram-gateway` SHALL clear `draft:{chatId}` via `clearOrderDraft` and update the checkout message via `safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")` without awaiting QRIS `sendPhoto`.

#### Scenario: WF-07 immediate HTTP 200 updates checkout message in-place
```gherkin
Scenario: WF-07 immediate HTTP 200 updates checkout message in-place
  Given OrderDraft for chatId 42 is complete and checkout:confirm is clicked
  When invokeWf07Checkout returns immediate HTTP 200
  Then clearOrderDraft(redis, 42) is invoked
  And safeEditOrReply sends "⏳ Reservasi stok berhasil, menyiapkan QRIS..."
```

### Requirement: [REQ-014] Resilient Hermes Wire Envelope Parsing (`TECH-065`)
`parseHermesWireEnvelope` SHALL strip leading Markdown code fences (closed or unclosed) before `JSON.parse`, and if `JSON.parse` still fails, SHALL extract the outermost `{...}` substring (first `{` to last `}`) and parse once more, while preserving the safe fallback `{ reply: rawContent, domain_status: "OK", rkb_ux: null, order_draft: null, handoff_admin: null }` for plain text and genuinely malformed JSON.

#### Scenario: Markdown-fenced or prose-wrapped Hermes JSON recovers clean HTML and rkb_ux
```gherkin
Scenario: Markdown-fenced or prose-wrapped Hermes JSON recovers clean HTML and rkb_ux
  Given Hermes returns an unclosed ```json fenced envelope containing reply HTML and rkb_ux microCta
  When parseHermesWireEnvelope parses the response
  Then reply contains only the clean HTML string without fences or JSON syntax
  And rkb_ux microCta buttons are preserved
```

### Requirement: [REQ-015] Wire Fallback Structured Warning Logging (`TECH-065`)
When `parseHermesWireEnvelope` falls back on input whose trimmed start begins with ```` ``` ```` or `{` during `bot.on("message:text")`, the `telegram-gateway` SHALL emit a structured `console.warn` containing `event: "hermes_wire_fallback"`, `chatId`, `sessionId`, and `rawLength`, with zero PII or raw user/reply text.

#### Scenario: JSON-like fallback emits hermes_wire_fallback warning without PII
```gherkin
Scenario: JSON-like fallback emits hermes_wire_fallback warning without PII
  Given Hermes returns malformed JSON starting with "```json" or "{"
  When bot.on("message:text") processes the response
  Then console.warn is called with event "hermes_wire_fallback", chatId, sessionId, and rawLength
  And no raw user text or secrets appear in the warning payload
```

### Requirement: [REQ-016] Hermes Timeout Budget Alignment (`TECH-065`)
`loadBotConfig` SHALL default `hermesTimeoutMs` to `60000` ms when `HERMES_TIMEOUT_MS` is unset, empty, non-finite, or `<= 0`.

#### Scenario: Default hermesTimeoutMs aligns to 60000 ms
```gherkin
Scenario: Default hermesTimeoutMs aligns to 60000 ms
  Given HERMES_TIMEOUT_MS is not set in the environment
  When loadBotConfig runs
  Then hermesTimeoutMs equals 60000
```

### Requirement: [REQ-017] Structured PII-Free `hermes_turn` Observability (`TECH-067`)
When `bot.on("message:text")` parses a Hermes `HTTP 200` response via `parseHermesWireEnvelope`, the `telegram-gateway` SHALL emit a structured PII-free log `{ event: "hermes_turn", chatId, sessionId, domain_status, latencyMs }` via `console.info` when `domain_status === "OK"` and via `console.warn` when `domain_status !== "OK"` (`ORIGIN_REJECTED` | `VALIDATION_FAILED`), without logging user message text, `rawReply`, buyer PII, or secrets.

#### Scenario: hermes_turn emits console.info for OK and console.warn for non-OK without PII
```gherkin
Scenario: hermes_turn emits console.info for OK and console.warn for non-OK without PII
  Given chatId 7227123826 sends a text message
  When Hermes returns HTTP 200 with domain_status "ORIGIN_REJECTED"
  Then console.warn is called with event "hermes_turn", chatId 7227123826, sessionId, domain_status "ORIGIN_REJECTED", and numeric latencyMs
  And no user message text, reply body, or secrets appear in the log output
```

## MODIFIED Requirements
None beyond `REQ-001`..`REQ-009` in `docs/specs/bot-telegram/spec.md` (`REQ-009` is superseded in `submitCheckout` by `REQ-013` for async `WF-07`).

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `IdempotencyLease` | `idemp:tg:{update_id}` | `unclaimed -> leased -> expired` | `SET ... NX EX 900`; fail-closed `503` if Redis unavailable |
| `OrderDraft` | `draft:{chatId}` | `awaiting_grind -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm -> delegated` | Ground coffee requires `brewing_method_confirmed === true` (`Whole Bean` does not); `awaiting_confirm -> delegated` requires non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address` |
| `SessionEpoch` | `rkb:epoch:{chatId}` | `v0 -> v1 -> v2 -> ...` | Incremented monotonically on `/reset_preferensi` or when `rkb:last_active:{chatId}` is `> 86400 s` stale |
| `HermesBreaker` | `cb:failures:hermes` | `0 -> 1 -> 2 -> OPEN (60s)` | `EXPIRE 300` on every non-probe `TRANSIENT_FAILURE` increment; never incremented by Telegram `400` errors or `HTTP 200` `ORIGIN_REJECTED` |
| `AdminCommandScope` | `chatId` (`adminChatIds`) | `pending -> registered \| skipped_warn` | Failure on one `chatId` SHALL NOT block `PUBLIC_COMMANDS` or other `adminChatIds` |

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Webhook Fast-ACK latency | `< 50 ms` | `bot/tests/` contract suite |
| `SC-002` | Admin command scope fault isolation | `0` startup crashes on `400 chat not found` | `(cd bot && bun test tests/routing.test.ts)` |
| `SC-003` | TypeScript & test suite pass rate | `0` `tsc` errors; `100%` tests pass | `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `SC-004` | Callback data UTF-8 budget | `<= 64` bytes per button | `bot/tests/` template assertions |
| `SC-005` | Buyer-info checkout gate & `WF-07` payload completeness | `100%` of `checkout:confirm` calls carry non-empty `customer_name`, valid `customer_email`, and `shipping_address` | `(cd bot && bun test tests/bot.test.ts tests/routing.test.ts)` |
| `SC-006` | Deterministic `/reset_preferensi` latency & Hermes isolation | `< 50 ms`, `0` Hermes calls, monotonic `rkb:epoch:{chatId}` | `(cd bot && bun test tests/bot.test.ts tests/routing.test.ts)` |
| `SC-007`..`SC-011` | Structured error logging, HTML 400 isolation, `300 s` breaker TTL, `typing` + concurrent callback ack, `24 h` epoch rotation, and async `WF-07` instant ack | `100%` assertions pass | `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `SC-012`..`SC-014` | Resilient fenced/`{...}` wire parsing, `hermes_wire_fallback` structured warning without PII, and `60000 ms` default `HERMES_TIMEOUT_MS` | `100%` assertions pass | `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `SC-015` | Structured PII-free `hermes_turn` `console.info` (`OK`) / `console.warn` (`ORIGIN_REJECTED` \| `VALIDATION_FAILED`) | `100%` assertions pass | `(cd bot && bun test tests/bot.test.ts && bunx tsc --noEmit -p tsconfig.json)` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-004-conversational-intake.md` through `dossiers/TECH-060-reset-preferensi-and-single-qris-checkout.md`
  - `dossiers/TECH-063-bot-observability-cb-and-typing.md` — Structured error logging, HTML-400 breaker isolation, `300 s` `cb:failures:hermes` TTL, `typing` action, concurrent `safeAnswerCallbackQuery`, `24 h` idle epoch rotation, and async `WF-07` instant ack
  - `dossiers/TECH-065-resilient-wire-parsing-and-timeout-alignment.md` — Resilient Markdown-fence/`{...}` wire envelope parsing, `hermes_wire_fallback` structured warning logging, and `60000 ms` `HERMES_TIMEOUT_MS` default alignment
  - `dossiers/TECH-067-hermes-turn-observability.md` — Structured PII-free `hermes_turn` `console.info` / `console.warn` observability for `HTTP 200` `domain_status` responses
- **Bounded Surfaces Modified**:
  - `bot/src/bot.ts`, `bot/tests/bot.test.ts` (disjoint from `hermes/**` and `workflows/**`).
- **Public-Seam Testing Decisions**:
  - Test `createRkbBot` via injected `tgFetch`, `downstreamFetch`, and in-memory `RedisStore` fakes.
  - **Prior Art**: `bot/tests/bot.test.ts`, `bot/tests/routing.test.ts`.
