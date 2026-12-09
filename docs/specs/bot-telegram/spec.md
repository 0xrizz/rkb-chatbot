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
status: living
author: architect
created_date: 2026-12-06
updated_date: 2026-12-09
version: 1.0.3
verified_commit: 487befd2086171610ce198a06a3ef51185ab9d67
last_updated: 2026-12-09
---
# Living Spec: Telegram Bot Gateway, Conversational Intake & UI Templates

> **Lifecycle Status: DRAFT (Re-opened for Buyer Info Checkout Gate)**
> Staged at `.scratch/bot-telegram/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/bot-telegram/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature bot-telegram --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
`services.bot` (`bot/`) owns Telegram ingress (`BOT_MODE=polling|webhook`, `/webhook/tg`, and `GET /health` on `:3000` with `{ ok: true, service: "rkb-bot", mode }`), centralized HTML UI presentation, interactive callback routing in front of `n8n` (`WF-02`, `WF-04`, `WF-06`, `WF-07`) and `hermes` (`:8642`), and resilient startup command-scope registration for both public users and `ADMIN_CHAT_ID` operators.

### Problem Statement
- **Trigger**: In production (`BOT_MODE=webhook`), `POST /webhook/tg` routes directly to `bot:3000` (`bot/src/server.ts`), bypassing `workflows/wf02-intake.json`. A customer completes `grind_size` (and `brewing_method_confirmed` for ground coffee) via `/order`, `order:<SKU>:<tier>`, `reorder:<orderId>`, or Hermes `order_draft` and clicks `checkout:confirm`.
- **Current Behavior**:
  - `OrderDraft` and `Wf07CheckoutPayload` (`bot/src/clients.ts`) treat `customer_name`, `customer_email`, and `shipping_address` as optional/omitted.
  - `isCheckoutAllowed` and `renderOrderSummary` (`bot/src/templates.ts`) only gate on `grind_size` and `brewing_method_confirmed`, allowing `checkout:confirm` with zero buyer info.
  - `submitCheckout`, `/order <SKU> <qty> whole`, `reorder:<orderId>`, `checkout:confirm`, and `bot.on("message:text")` (`bot/src/bot.ts`) never transition through `awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm`.
- **Impact**: `WF-07` receives no `customer_name`, `customer_email`, or `shipping_address` (silently falling back to `'Pelanggan RKB'` and `''`), causing downstream `WF-05` (`workflows/wf05-delivery.json`) to skip customer email delivery (`skipped_no_email`) and omit `shipping_address` from the PDF invoice.

### Proposed Solution
Preserve all existing `bot-telegram` gateway, `WF-02` conversational intake, Hermes `:8642` wire contract, HTML template/chunking, `registerBotCommands` fault isolation, and `grind_size` checkout enforcement behaviors, while enforcing the full `OrderDraft` buyer-info state machine (`awaiting_grind -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm -> delegated`) in `bot/` and propagating `customer_name`, `customer_email`, and `shipping_address` in `Wf07CheckoutPayload` before `checkout:confirm` is allowed.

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

### Story 3 (P2): Hermes `:8642` Wire Parity & End-to-End `grind_size` Gate
- **Actor**: `WA/Telegram End User`
- **Why this priority**: Conversational intake, `order_draft` handoff, and per-order `grind_size` reset/confirmation ensure accurate coffee order fulfillment through `WF-07`.
- **Independent Test**: Verify Hermes wire headers, `renderOrderSummary`, and `checkout:confirm` guards with mocked `:8642` and `WF-07` endpoints.
- **Acceptance Scenarios**:
  1. **Given** a customer message, **When** `bot/` calls `:8642`, **Then** it sends `Bearer API_SERVER_KEY` and `X-Hermes-Session-Id: rkb:tg:{chatId}:v{epoch}`, renders `reply` HTML without `&lt;b&gt;` double-escaping, and splits `> 4096`-char nested HTML cleanly via `chunkTelegramHtml`.
  2. **Given** a clean session or a new order via `order:<SKU>:<tier>`, `/order <SKU> <qty>` (without explicit grind), or Hermes `order_draft`, **When** intake runs in `bot/` or `WF-02`, **Then** `grind_size` resets and routes to `awaiting_grind` (`grind:<size>` → `brew_confirm:true`), `Konfirmasi Pesanan` displays `Grind Size: <b>...</b>`, and `checkout:confirm` delegates `items[0].grind_size` to `WF-07` (preserving `grind_size` on `checkout:edit`).

### Story 4 (P3): Interactive HTML Templates, Stale Callbacks & Graceful Degradation
- **Actor**: `Telegram End User / Operator`
- **Why this priority**: Prevents `BUTTON_DATA_INVALID` (`> 64` bytes), stale `answerCallbackQuery` crashes, and Hermes timeout stalls.
- **Independent Test**: Verify `callback_query` handlers, `cb:state:hermes` circuit breaker, and `chunkTelegramHtml` via unit tests.
- **Acceptance Scenarios**:
  1. **Given** a `callback_query` (`detail:<SKU>`), **When** `answerCallbackQuery` returns `400 query is too old`, **Then** the gateway logs a warning and continues `editMessageText` without crashing.
  2. **Given** Hermes `:8642` exceeds `45000 ms` (`HERMES_TIMEOUT_MS`) repeatedly, **When** `cb:state:hermes` trips, **Then** the gateway offers a `/menu` fallback without blocking webhook acknowledgment.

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
  - `/reset_preferensi` increments `session_epoch:{chat_id}` in Redis to isolate subsequent `X-Hermes-Session-Id` turns.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Admin Command Scope Registration Resilience
When `registerBotCommands` registers scoped admin commands for `adminChatIds`, the `telegram-gateway` SHALL wrap each per-`chatId` `setMyCommands` call in `try/catch`, emit `console.warn` with `chatId` and error details on failure, and continue processing remaining chat IDs without failing startup.

#### Scenario: Unreachable admin chat ID logs warning and does not abort startup
```gherkin
Background:
  Given the Telegram gateway is configured with PUBLIC_COMMANDS and adminChatIds [999001, 999002]

Scenario: Unreachable admin chat ID logs warning and does not abort startup
  Given Telegram API accepts PUBLIC_COMMANDS and admin chat 999002
  And Telegram API rejects admin chat 999001 with "400 Bad Request: chat not found"
  When registerBotCommands runs during startup
  Then PUBLIC_COMMANDS is registered once
  And console.warn is called for chatId 999001
  And admin chat 999002 still receives scoped admin commands
  And registerBotCommands resolves without throwing
```

### Requirement: [REQ-002] Public Command Registration Fail-Fast Matrix
If `setMyCommands(PUBLIC_COMMANDS)` rejects or if `registerBotCommands` encounters partial admin failures, then the `telegram-gateway` SHALL fail fast on public command errors while isolating per-admin-chat errors.

#### Scenario: Parameterized command registration outcome matrix
```gherkin
Scenario Outline: Parameterized command registration outcome matrix
  Given setMyCommands outcome is "<public_outcome>" for public and "<admin_outcome>" for admin chat
  When registerBotCommands executes
  Then the startup result is "<startup_result>"

  Examples:
    | public_outcome | admin_outcome       | startup_result |
    | ok             | ok                  | resolved       |
    | ok             | 400_chat_not_found  | resolved_warn  |
    | 401_unauth     | ok                  | rejected       |
```

### Requirement: [REQ-003] Fast Webhook Ingress and Stale Callback Safety
When `POST /webhook/tg` receives a valid `X-Telegram-Bot-Api-Secret-Token` update, the `telegram-gateway` SHALL acquire `idemp:tg:{update_id}` (`NX EX 900`) and return HTTP `200` within `< 50 ms`, and SHALL treat stale `answerCallbackQuery` `400` responses as non-fatal warnings.

#### Scenario: Fast webhook ack and stale callback safety
```gherkin
Scenario: Fast webhook ack and stale callback safety
  Given a valid X-Telegram-Bot-Api-Secret-Token update
  When POST /webhook/tg runs
  Then idemp:tg:{update_id} is acquired with NX EX 900 and HTTP 200 is returned in < 50 ms
  And duplicate update_id returns HTTP 200 duplicate without re-dispatch
```

### Requirement: [REQ-004] Hermes Wire Parity and Tag-Safe HTML Chunking
When forwarding customer free-text to Hermes `:8642`, the `telegram-gateway` SHALL send `Authorization: Bearer ${API_SERVER_KEY}` and `X-Hermes-Session-Id: rkb:tg:{chatId}:v{epoch}` within `45000 ms`, render `reply` HTML without double-escaping, and chunk replies `> 4096` chars tag-safely.

#### Scenario: Hermes wire contract and tag-safe chunking
```gherkin
Scenario: Hermes wire contract and tag-safe chunking
  Given a customer message for chatId 101 at session epoch 1
  When bot/ calls Hermes :8642
  Then it sends Bearer API_SERVER_KEY and X-Hermes-Session-Id "rkb:tg:101:v1"
  And replies > 4096 chars split cleanly via chunkTelegramHtml without breaking HTML tags
```

### Requirement: [REQ-005] End-to-End grind_size Gate and Per-Order Reset
When a new order starts via `order:<SKU>:<tier>`, `/order <SKU> <qty>` without explicit grind, or Hermes `order_draft`, the `telegram-gateway` and `WF-02` SHALL reset `grind_size` and `brewing_method_confirmed`, require `brew_confirm:true` for ground coffee, and delegate `items[0].grind_size` to `WF-07`.

#### Scenario: Per-order grind_size reset and checkout delegation
```gherkin
Scenario: Per-order grind_size reset and checkout delegation
  Given a clean session or new order via order:<SKU>:<tier>
  When intake runs in bot/ or WF-02
  Then grind_size resets and routes to awaiting_grind
  And Konfirmasi Pesanan displays "Grind Size: <b>...</b>"
  And checkout:confirm delegates items[0].grind_size to WF-07 while checkout:edit preserves grind_size
```

### Requirement: [REQ-007] Mandatory Buyer Info Collection & Checkout Gate
The `telegram-gateway` SHALL enforce `awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm` on `OrderDraft` across all checkout paths (`order:<SKU>:<tier>`, `/order <SKU> <qty> [whole]`, `reorder:<orderId>`, Hermes `order_draft`, and `checkout:confirm`), block `isCheckoutAllowed(draft)` and omit `checkout:confirm` in `renderOrderSummary(draft)` until `customer_name`, valid `customer_email`, and `shipping_address` are present, and forward all three fields in `Wf07CheckoutPayload` on `checkout:confirm`.

#### Scenario: Checkout blocked until customer_name, customer_email, and shipping_address are collected
```gherkin
Scenario: Checkout blocked until customer_name, customer_email, and shipping_address are collected
  Given a user starts an order via "/order RKB-ARG-CIKAS 0.5 whole" without prior buyer info
  When bot/ processes the command
  Then isCheckoutAllowed(draft) returns false
  And submitCheckout is NOT invoked immediately
  And bot/ prompts the user for customer_name (awaiting_name)
  When the user submits valid customer_name, customer_email, and shipping_address in sequence
  Then renderOrderSummary displays customer_name, customer_email, shipping_address, and the checkout:confirm button
  And clicking checkout:confirm invokes WF-07 with customer_name, customer_email, and shipping_address in Wf07CheckoutPayload
```

### Requirement: [REQ-008] Deterministic `/reset_preferensi` Epoch Rotation (`TECH-060`)
When `/reset_preferensi` is received, the `telegram-gateway` SHALL handle it via `bot.command("reset_preferensi", ...)` (registered before `bot.on("message:text", ...)` and listed in `PUBLIC_COMMANDS`), atomically `INCR rkb:epoch:{chatId}`, clear `draft:{chatId}` via `clearOrderDraft` and `rkb:pref:{chatId}` via `redis.del`, and reply deterministically in `< 50 ms` without calling Hermes `:8642`.

#### Scenario: /reset_preferensi rotates epoch and clears draft without calling Hermes
```gherkin
Scenario: /reset_preferensi rotates epoch and clears draft without calling Hermes
  Given chatId 42 has rkb:epoch:42 = "1", an active draft:42, and rkb:pref:42
  When the user sends "/reset_preferensi"
  Then rkb:epoch:42 increments atomically to 2
  And draft:42 and rkb:pref:42 are deleted
  And bot/ replies deterministically in < 50 ms without calling Hermes :8642
  And the next free-text turn sends X-Hermes-Session-Id "rkb:tg:42:v2"
```

### Requirement: [REQ-009] Single-Message QRIS Checkout Confirmation (`TECH-060`)
When `submitCheckout` receives HTTP `200` (`res.ok`) from `WF-07`, the `telegram-gateway` SHALL clear `draft:{chatId}` via `clearOrderDraft(redis, chatId)` and SHALL NOT send a trailing `"Pesanan diterima!"` text message after `WF-07` has already delivered the QRIS photo.

#### Scenario: Successful WF-07 checkout sends zero trailing text messages
```gherkin
Scenario: Successful WF-07 checkout sends zero trailing text messages
  Given OrderDraft for chatId 42 is complete and checkout:confirm is clicked
  When invokeWf07Checkout returns HTTP 200
  Then clearOrderDraft(redis, 42) is invoked
  And bot/ sends zero trailing "Pesanan diterima!" replyHtml messages
```

## MODIFIED Requirements

### Requirement: [REQ-006] Startup Admin Command Scope Fault Isolation
While initializing bot command menus in `registerBotCommands`, the `telegram-gateway` SHALL isolate per-`chatId` `setMyCommands` errors for `adminChatIds` via `try/catch` + `console.warn` instead of aborting `main()` with an unhandled rejection.

#### Scenario: Unstarted admin chat does not block webhook registration
```gherkin
Scenario: Unstarted admin chat does not block webhook registration
  Given rkb-bot-prod starts in BOT_MODE=webhook with an unstarted ADMIN_CHAT_ID
  When main() invokes registerBotCommands before Bun.serve and registerWebhook
  Then registerBotCommands logs a warning for the unstarted chatId and resolves
  And Bun.serve and registerWebhook proceed normally
```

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
| `SessionEpoch` | `session_epoch:{chat_id}` | `v1 -> v2 -> ...` | Incremented monotonically on `/reset_preferensi` |
| `AdminCommandScope` | `chatId` (`adminChatIds`) | `pending -> registered \| skipped_warn` | Failure on one `chatId` SHALL NOT block `PUBLIC_COMMANDS` or other `adminChatIds` |

### State Transition Guardrails
- **Monotonic Transitions**: `session_epoch:{chat_id}` increments monotonically; `checkout:confirm` is blocked unless `isCheckoutAllowed(draft)` holds (`grind_size`, `brewing_method_confirmed` if ground, `customer_name`, valid `customer_email`, and `shipping_address`).
- **Ownership & Leases**: `idemp:tg:{update_id}` MUST carry `EX 900`.
- **Auditability**: Skipped admin command scopes MUST emit `console.warn` with `chatId` and sanitized `error` message (never `BOT_TOKEN`).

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
| `SC-007` | Single-message QRIS checkout | `0` trailing `"Pesanan diterima!"` messages after `WF-07` `200` | `(cd bot && bun test tests/bot.test.ts tests/routing.test.ts)` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-004-conversational-intake.md` — Conversational intake state machine
  - `dossiers/TECH-012-preprod-intake-egress.md` — Preprod intake egress
  - `dossiers/TECH-017-intake-preprod-wiring.md` — Intake preprod wiring
  - `dossiers/TECH-022-hermes-tunnel-hardening.md` — Hermes tunnel hardening
  - `dossiers/TECH-027-live-qa-fixes.md` — Live QA fixes
  - `dossiers/TECH-028-live-qa-round2-fixes.md` — Live QA round 2 fixes
  - `dossiers/TECH-029-live-qa-r3-checkout-cancel.md` — Live QA round 3 checkout cancel
  - `dossiers/TECH-039-bot-telegram-ui-templates.md` — Centralized HTML UI templates
  - `dossiers/TECH-042-bot-telegram-ingress-routing.md` — Dual-mode ingress routing (`polling|webhook`)
  - `dossiers/TECH-046-grind-size-checkout-e2e-enforcement.md` — `grind_size` checkout E2E enforcement
  - `dossiers/TECH-051-prod-admin-command-scope-resilience.md` — Per-`chatId` `registerBotCommands` resilience (`try/catch` + `console.warn`)
  - `dossiers/TECH-060-reset-preferensi-and-single-qris-checkout.md` — Deterministic `/reset_preferensi` epoch rotation & single-message QRIS checkout
- **Bounded Surfaces Modified**:
  - `telegram-gateway` (`bot/`): `OrderDraft` & `Wf07CheckoutPayload` (`bot/src/clients.ts`), `isCheckoutAllowed` & `renderOrderSummary` (`bot/src/templates.ts`), intake FSM & checkout handlers (`bot/src/bot.ts`), and unit/routing tests (`bot/tests/`).
- **Cross-Boundary Interactions**:
  - Gateway -> Telegram Bot API: `setMyCommands`, `setWebhook`, `answerCallbackQuery`, `editMessageText`.
  - Gateway -> Redis: `idemp:tg:{update_id}`, `cb:state:hermes`, `draft:{chatId}`, `session_epoch:{chat_id}`.
  - Gateway -> Hermes (`:8642`) & n8n (`WF-02`, `WF-07`) over `rkb_internal`.
- **Public-Seam Testing Decisions**:
  - Test `registerBotCommands`, `createRkbBot`, `isCheckoutAllowed`, `renderOrderSummary`, and `registerWebhook` via injected `tgFetch` and in-memory Redis fakes.
  - **Prior Art**: `bot/tests/routing.test.ts`, `bot/tests/bot.test.ts`, and `workflows/tests/intake.test.ts`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `PUBLIC_COMMANDS` failure during startup remains fatal (`main()` exits `1`) because it indicates invalid `BOT_TOKEN` or Telegram API outage.
- `/settle` command authorization enforces `config.adminChatIds` at runtime regardless of whether `setMyCommands` succeeded for that `chatId`.

### Open Clarifications (Strictly <= 3 Markers)
- None.
