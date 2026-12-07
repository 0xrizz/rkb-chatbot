---
title: Telegram Bot Gateway, Conversational Intake & UI Templates Specification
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
status: living
author: architect
created_date: "2026-12-06"
updated_date: "2026-12-07"
version: 1.0.0
verified_commit: bd59ef81dc60c7a027ee89e51b8eace717f1b864
last_updated: "2026-12-07"
---

# Living Spec: Telegram Bot Gateway, Conversational Intake & UI Templates

## 1. Gateway `bot/` & `WF-02` Intake State Machine

`services.bot` (`bot/`) owns Telegram ingress (`BOT_MODE=polling|webhook`, `/webhook/tg`, and `GET /health` on `:3000` with `{ ok: true, service: "rkb-bot", mode }`), centralized HTML UI presentation, and interactive callback routing in front of `n8n` (`WF-02`, `WF-04`, `WF-06`, `WF-07`) and `hermes` (`:8642`).

- **Ingress & Idempotency**:
  - In `webhook` mode, `POST /webhook/tg` validates `X-Telegram-Bot-Api-Secret-Token` (HTTP `401` on mismatch), acquires `idemp:tg:{update_id}` (`NX EX 900`, fail-closed HTTP `503` if Redis is unavailable), and returns HTTP `200` within `< 50 ms`.
  - In `polling` mode, `bot/src/index.ts` calls `deleteWebhook` before `bot.start()` while keeping `n8n` `/webhook/checkout`, `/webhook/settlement-matching`, and `/webhook/cancel-order` routes active.
- **`WF-02` Intake State Machine (`workflows/wf02-intake.json`)**:
  - Deterministic intake state order: `awaiting_grind` → `awaiting_name` → `awaiting_email` → `awaiting_address` → `awaiting_confirm`.
  - Supports inline keyboard callbacks (`grind:<size>`, `brew_confirm:true`, `checkout:confirm`, `checkout:edit`) with `reply_markup` forwarded through `Send Telegram Message`, plus free-text fallback.
  - **Per-Order `grind_size` Reset**: Starting a new order (`/order <SKU> <qty>` without an explicit grind arg, `order:<SKU>:<qty>` callback, `reorder:<orderId>` with missing/unconfirmed grind, or Hermes `order_draft` handoff) resets `grind_size` and `brewing_method_confirmed` in `session:{chat_id}` / `draft:{chatId}`. Triggering `checkout:edit` (`Ubah Data`) preserves `grind_size` and `brewing_method_confirmed`.
  - **`/reset_preferensi`**: Increments `session_epoch:{chat_id}` in Redis (isolating subsequent `X-Hermes-Session-Id` turns to a fresh epoch) and clears transient session preferences.
  - **Summary Label & Checkout Guard**: `Konfirmasi Pesanan` (`awaiting_confirm`), `Data Pemesan (1/3)` (`awaiting_name`), and `renderOrderSummary` display `Grind Size: <b>${grindSize}</b>` (never `"Gilingan"`). `checkout:confirm` and `awaiting_confirm` reject checkout delegation when `grind_size` is empty or when ground coffee (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) lacks `brewing_method_confirmed === true`.
  - **`WF-07` Persistence**: `invokeWf07Checkout` and `WF-07` persist optional/nullable `grind_size` per line item in `order:{orderId}:meta` and `Pesanan_B2B` `items_summary` while remaining backward-compatible with legacy `order:{orderId}:meta` records lacking `grind_size`.

---

## 2. `:8642` Hermes Wire Contract & `order_draft` Schema

When forwarding customer free-text to Hermes (`POST http://hermes:8642/v1/chat/completions`), `bot/` and `WF-02` adhere to the authenticated OpenAI-compatible wire contract:

- **Outbound Request**:
  - Headers: `Authorization: Bearer ${API_SERVER_KEY}` and `X-Hermes-Session-Id: rkb:tg:${chatId}:v${sessionVersion}`.
  - Timeout: `45000 ms` (`HERMES_TIMEOUT_MS`), protected by a Redis circuit breaker (`cb:state:hermes`) that trips on repeated `5xx`/timeouts and offers a `/menu` fallback without blocking webhook ack.
- **Inbound `HermesWireEnvelope` (`200` `choices[0].message.content`)**:
  - Parsed JSON fields: `reply` (Telegram HTML, rendered without double-escaping), `domain_status`, `rkb_ux` (`editInPlace`, `microCta`), `order_draft`, and `handoff_admin` (`{ reason, summary }`, routed to `ADMIN_CHAT_ID`).
- **`order_draft` Schema**:
  - `{ sku, tier ("100g" | "200g" | "1kg"), grind_size ("Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus" | null), brewing_method_confirmed (boolean), customer_name, customer_email, shipping_address, confirmed }`.
  - Any change to `grind_size` resets `brewing_method_confirmed` to `false`. `Whole Bean` does not require `brewing_method_confirmed: true` to proceed to checkout.

---

## 3. Centralized HTML Templates & Interactive Callbacks

All Telegram HTML rendering, tag-safe chunking, and inline keyboards live in `bot/src/templates.ts` and `bot/src/bot.ts`:

- **Pre-Work Callback Ack**: Every `callback_query` handler calls `answerCallbackQuery` first (`< 3,000 ms` pre-I/O) and treats `400 Bad Request: query is too old` as a non-fatal warning.
- **Callback Budget**: Every inline button `callback_data` is validated `<= 64` UTF-8 bytes before sending (`BUTTON_DATA_INVALID` prevention).
- **Interactive Flows (`editInPlace` via `editMessageText`)**:
  - `detail:<SKU>`: Renders product details using `harga_100g_idr` and live Redis `stock:{sku}`.
  - `brew:<SKU>`: Renders brewing guide with detail/order shortcuts.
  - `order:<SKU>:<tier>` (`0.1` | `0.2` | `1`) & `reorder:<orderId>`: Seeds `draft:{chatId}` (`grind_size: null` unless already `Whole Bean`) and renders `renderOrderSummary`.
  - `grind:<size>`: Updates `draft:{chatId}.grind_size` and resets `brewing_method_confirmed: false`.
  - `brew_confirm:true`: Sets `brewing_method_confirmed: true` and re-renders `renderOrderSummary`.
  - `checkout:confirm`: Validates `isCheckoutAllowed(draft)` and delegates to `WF-07` (`POST /webhook/checkout` with `X-Internal-Secret`).
  - `checkout:edit`: Returns to customer data editing while preserving `grind_size` and `brewing_method_confirmed`.
- **Chunking & Error Boundary**: `chunkTelegramHtml` splits replies `> 4096` chars while preserving open/close HTML tags; uncaught middleware errors route through `bot.catch(...)`.

---

## 4. Core Acceptance Scenarios

1. **Fast Webhook & Stale Callback Safety**:
   - **Given** a valid `X-Telegram-Bot-Api-Secret-Token` update, **When** `POST /webhook/tg` runs, **Then** `idemp:tg:{update_id}` (`NX EX 900`) is acquired and HTTP `200` is returned in `< 50 ms`; duplicate `update_id` returns `200 duplicate` and invalid secret returns `401`.
   - **Given** a `callback_query` (`detail:<SKU>`), **When** `answerCallbackQuery` returns `400 query is too old`, **Then** the gateway logs a warning and continues `editMessageText` without crashing.
2. **Hermes Wire Parity & Tag-Safe Chunking**:
   - **Given** a customer message, **When** `bot/` calls `:8642`, **Then** it sends `Bearer API_SERVER_KEY` and `X-Hermes-Session-Id: rkb:tg:{chatId}:v{epoch}`, renders `reply` HTML without `&lt;b&gt;` double-escaping, and splits `> 4096`-char nested HTML cleanly via `chunkTelegramHtml`.
3. **End-to-End `grind_size` Gate & Per-Order Reset**:
   - **Given** a clean session or a new order via `order:<SKU>:<tier>`, `/order <SKU> <qty>` (without explicit grind), or Hermes `order_draft`, **When** intake runs in `bot/` or `WF-02`, **Then** `grind_size` resets and routes to `awaiting_grind` (`grind:<size>` → `brew_confirm:true`), `Konfirmasi Pesanan` displays `Grind Size: <b>...</b>`, and `checkout:confirm` delegates `items[0].grind_size` to `WF-07` (preserving `grind_size` on `checkout:edit`).
4. **Dossier & Cross-Spec References**:
   - **Owned Dossiers** (`docs/specs/bot-telegram/dossiers/`): `TECH-004`, `TECH-012`, `TECH-017`, `TECH-022`, `TECH-027`, `TECH-028`, `TECH-029`, `TECH-039`, `TECH-042`, `TECH-046` (superseded `TECH-021` → `TECH-042`, `TECH-031` → `TECH-046` removed).
   - **Verification**: `tsc --noEmit -p bot/tsconfig.json` (`0` errors), `(cd bot && bun test)`, `bun test workflows/tests/intake.test.ts`.
