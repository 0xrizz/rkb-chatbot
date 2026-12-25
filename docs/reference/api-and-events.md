# API & Event Contracts

Authoritative HTTP, webhook, and internal service contracts across `bot/`, `workflows/`, `hermes/`, and `workers/`.

---

## 1. Telegram Bot Gateway (`bot/`, `:3000`)

`services.bot` (`rkb-bot-preprod` / `rkb-bot-dev`) owns Telegram ingress, centralised HTML templates (`bot/src/templates.ts`), and interactive callback routing in front of `hermes` (`:8642`) and `n8n` (`:5678`).

| Mode / Endpoint | Method & Path | Auth / Gate | Behaviour |
| :--- | :--- | :--- | :--- |
| **Healthcheck** | `GET /health` | None | Returns `200 OK` with `{ ok: true, service: "rkb-bot", mode }`. |
| **`webhook` mode** | `POST /webhook/tg` | `X-Telegram-Bot-Api-Secret-Token` (`TELEGRAM_WEBHOOK_SECRET`, `401` on mismatch) | Acquires `idemp:tg:{update_id}` (`NX EX 900`, `503` if Redis is unavailable) and returns `200 OK` (`< 50 ms`) before async `bot.handleUpdate(update)`. |
| **`polling` mode** | Long polling (`BOT_MODE=polling`) | `TELEGRAM_BOT_TOKEN` | Calls `deleteWebhook` before `bot.start()`; leaves `n8n` `/webhook/*` routes active. |

If `BOT_MODE` is unset, `resolveBotMode` selects `webhook` when `TELEGRAM_WEBHOOK_URL` is non-empty and `polling` otherwise.

### Interactive Callbacks & `editInPlace` Flows

Every `callback_query` handler calls `answerCallbackQuery` first (`< 3,000 ms`) and treats `400 Bad Request: query is too old` as a non-fatal warning. Every `callback_data` string is validated `<= 64` UTF-8 bytes before sending.

| Callback Pattern | Behaviour |
| :--- | :--- |
| `detail:<SKU>` | Renders product details from `harga_100g_idr` and live Redis `stock:{sku}` via `editMessageText`. |
| `brew:<SKU>` | Renders the brewing guide with detail and order shortcuts. |
| `order:<SKU>:<tier>` | Seeds `draft:{chatId}` (`tier` as `0.1`, `0.2`, or `1`; `grind_size: null`) and renders `renderOrderSummary`. |
| `reorder:<orderId>` | Loads `order:{orderId}:meta` items; resets `grind_size` unless already `Whole Bean`. |
| `grind:<size>` | Sets `draft:{chatId}.grind_size` (`Whole Bean`, `Giling Kasar`, `Giling Sedang`, or `Giling Halus`) and resets `brewing_method_confirmed: false`. |
| `brew_confirm:true` | Sets `brewing_method_confirmed: true` and re-renders `renderOrderSummary`. |
| `checkout:confirm` | Validates `isCheckoutAllowed(draft)` and posts to `WF-07` (`POST /webhook/checkout` with `X-Internal-Secret`). |
| `checkout:edit` | Returns to customer detail editing while preserving `grind_size` and `brewing_method_confirmed`. |

`chunkTelegramHtml` splits replies exceeding `4096` chars while keeping nested HTML tags balanced.

---

## 2. n8n Webhook & Trigger Contracts (`workflows/`)

Public webhooks enter via `cloudflared` → `http://n8n:5678` (with `bot/` calling `n8n` over `rkb_internal`).

| Workflow | File | Webhook Path / Trigger | Auth Header / Mechanism |
| :--- | :--- | :--- | :--- |
| **WF-01** | `wf01-ingress.json` | `POST /webhook/tg` (legacy fallback) | `X-Telegram-Bot-Api-Secret-Token` (`TELEGRAM_WEBHOOK_SECRET`) |
| **WF-02** | `wf02-intake.json` | `executeWorkflowTrigger` | Internal n8n execution |
| **WF-03** | `wf03-refresh-catalog.json` | `POST /webhook/refresh_catalog` + 4-min `scheduleTrigger` | Internal / operator trigger |
| **WF-04** | `wf04-settlement.json` | `POST /webhook/settlement-matching` (`15` nodes) | `X-Settlement-Secret` (`SETTLEMENT_SECRET`) |
| **WF-05** | `wf05-delivery.json` | `POST /webhook/delivery` + `executeWorkflowTrigger` (`24` nodes) | `X-Internal-Secret` (`INTERNAL_WEBHOOK_SECRET` / `SETTLEMENT_SECRET`) |
| **WF-06** | `wf06-expiry-rollback.json` | `POST /webhook/cancel-order` + 60s `scheduleTrigger` + `executeWorkflowTrigger` | `X-Internal-Secret` (`INTERNAL_WEBHOOK_SECRET`) |
| **WF-07** | `wf07-checkout.json` | `POST /webhook/checkout` + `executeWorkflowTrigger` | `X-Internal-Secret` (`INTERNAL_WEBHOOK_SECRET`) |
| **WF-08** | `wf08-proactive-outreach.json` | 5-min `scheduleTrigger` | Internal |

### `WF-02` Deterministic Intake & `grind_size` Gate

- **State order:** `awaiting_grind` → `awaiting_name` → `awaiting_email` → `awaiting_address` → `awaiting_confirm`.
- **Per-order `grind_size` reset:** Starting a new order (`/order <SKU> <qty>` without an explicit grind arg, `order:<SKU>:<qty>`, `reorder:<orderId>` with missing/unconfirmed grind, or Hermes `order_draft` handoff) resets `grind_size` and `brewing_method_confirmed` in `session:{chatId}`. Triggering `checkout:edit` preserves both fields.
- **`/reset_preferensi`:** Increments `rkb:epoch:{chatId}` and runs `HDEL session:{chatId} grind_size brewing_method_confirmed` so subsequent Hermes turns start in a clean epoch. `bot/src/redis.ts` also tracks `rkb:last_active:{chatId}` (`604800 s` TTL) and rotates `rkb:epoch:{chatId}` automatically after `86400 s` idle.
- **Summary & guard:** `Konfirmasi Pesanan`, `Data Pemesan (1/3)`, and `renderOrderSummary` display `Grind Size: <b>${grindSize}</b>`. `checkout:confirm` and `awaiting_confirm` block checkout if `grind_size` is empty or if ground coffee (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) lacks `brewing_method_confirmed === true`.

### `POST /webhook/settlement-matching` (`WF-04`)

```json
{
  "settlement_ref_id": "sp-112177516730348905",
  "amount_paid": 1010,
  "sender_domain": "macrodroid.shopeepartner"
}
```

- `settlement_ref_id`: `1..128` chars (`sp-{trx_id}` for MacroDroid, `admin-{order_id}` for Admin `/settle`, or MIME message ref for `email-ingest`).
- `amount_paid`: Positive integer IDR (`subtotal + unique_code`).
- **Fast-ACK (`< 2,000 ms`):** `WF-04` (`15` nodes) validates `x-settlement-secret` via SHA-256 `crypto.timingSafeEqual` (`401 RKB_SETTLEMENT_UNAUTHORIZED` on mismatch) and runs atomic Redis Lua CAS. On `PAID`, it returns `200 OK` (`code === "RKB_SETTLEMENT_PAID"`) in parallel before running `Update Pesanan_B2B PAID` and `Execute WF-05 Delivery` (`POST /webhook/delivery` with `X-Internal-Secret`). Unmatched, duplicate, or `EXPIRED` settlements log an audit entry (`auto_refund: false`) and return `200 OK`.

### `WF-05` Delivery & `4xx` Fail-Fast

`WF-05` (`24` nodes) forwards `shipping_address` and optional non-empty `items[].grind_size` to `rkb-pdf-worker`. `Fetch Invoice PDF` (`maxTries: 1`, `waitBetweenTries: 0`) fails fast on non-retryable `4xx` (`!= 429`), releasing `idemp:fulfill:tg:{orderId}` and logging `retryable: false` without waiting for 3 retries.

---

## 3. Hermes Cognitive Co-Processor (`http://hermes:8642`)

Internal OpenAI-compatible Chat Completions endpoint on `rkb_internal` (`ADR-0003`).

- **Endpoint:** `POST /v1/chat/completions` (`HERMES_TIMEOUT_MS` defaults to `60000` in `bot/src/config.ts`, set to `90000` across `docker-compose.{dev,preprod,prod}.yml`; `20000 ms` in `WF-08`)
- **Runtime Budgets (`hermes/config.yaml`):** `request_timeout_seconds: 20`, `run_budget_seconds: 28`, `max_turns: 5` (container env `HERMES_API_TIMEOUT=15`)
- **Healthcheck:** `GET /health` → `200 OK`
- **Headers:**
  - `Authorization: Bearer <API_SERVER_KEY>`
  - `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` (isolates `(chat_id, epoch)` in `rkb_memory.db`; `WF-08` uses `rkb:outreach:<chat_id>:<order_id>`)
- **`HermesWireEnvelope` (`200` `choices[0].message.content`):**
  - `reply`: Pre-formatted Telegram HTML (rendered without double-escaping).
  - `domain_status`: `"OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED"`.
  - `rkb_ux`: `{ editInPlace: boolean, microCta: [{ label, callback_data }] }` (`<= 40` char labels, `<= 64` byte `callback_data`).
  - `order_draft`: `{ sku, tier ("100g" | "200g" | "1kg"), qty_kg, grind_size ("Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus" | null), brewing_method_confirmed (boolean), customer_name, customer_email, shipping_address, confirmed }`.
  - `handoff_admin`: `{ reason, summary }` (routed to `ADMIN_CHAT_ID`).
- **Plugin Guardrails:**
  - `rkb_terroir` blocks 14 `FORBIDDEN_ORIGINS` + `java preanger` before LLM invocation, enforces `ALLOWED_SKUS` (9 canonical SKUs), blocks `skill_manage` via `pre_tool_call` in customer sessions (`rkb:tg:*`, `rkb:outreach:*`, or empty `session_id` unless `HERMES_MAINTENANCE_MODE=1`), exposes eval-only `tools_called` for `rkb:tg:eval-*` sessions (`TECH-002`), and enforces fail-closed plain-text & `_INTERNAL_LEAK_RE` rejection (`validation_failed`, `TECH-004`; `bot/src/bot.ts` logs broadened `hermes_wire_fallback` warnings on any non-JSON fallback).
  - `rkb_memory` exposes `rkb_memory_append`, `rkb_memory_recall`, and `rkb_memory_update_profile` scoped to `X-Hermes-Session-Id`.
  - `rkb_wiki` exposes `rkb_search_wiki` over the read-only FTS5 vault, excluding meta files (`SCHEMA.md`, `index.md`) from `wiki_fts`.
  - `rkb_catalog` validates `rkb_ux` button contracts (`order` / `detail` / `brew` / `grind_size`).

---

## 4. Cloudflare Workers (`workers/`)

### `rkb-qris-worker` (`POST /qris/generate`)
- **Auth:** `X-Settlement-Secret: <SETTLEMENT_SECRET>` (`crypto.subtle.timingSafeEqual`)
- **Behaviour:** Mutates `STATIC_QRIS_PAYLOAD` into a dynamic EMVCo QRIS payload:
  - Tag `01`: `010212` (dynamic point-of-initiation)
  - Tag `54`: Exact `total_tagihan_idr` string
  - Tag `63`: Recomputed `CRC-16/CCITT-FALSE` (`0x1021`)
  - Returns `ttlSeconds: 1800` (30 minutes).

### `rkb-pdf-worker` (`POST /invoice/generate`)
- **Auth:** `Authorization: Bearer <INVOICE_API_SECRET>` (SHA-256 `timingSafeEqual`)
- **Payload:** Accepts `InvoiceGenerateRequest` (`64 KB` limit) including optional/nullable `shipping_address` and optional/nullable `items[].grind_size` (`1..32` chars). Rejects invalid auth or schema with RFC 9457 `application/problem+json` (`401 RKB_UNAUTHORIZED`, `400 RKB_INVALID_PAYLOAD`, `413 RKB_PAYLOAD_TOO_LARGE`).
- **Behaviour:** Compiles a stateless A4 PDF via `pdf-lib` using Standard 14 fonts (`Helvetica`, `Helvetica-Bold`, `useObjectStreams: false`), WinAnsi sanitisation (`workers/src/pdf/sanitize.ts`), `Giling: <grind_size>` muted `8 pt` item sub-lines, and a `45°` `LUNAS` watermark when `settled === true`.

### `rkb-email-ingest-worker` (`email()` handler)
- **Guard:** Rejects senders outside `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`) and enforces a `512 KB` (`524288` byte) MIME stream cap.
- **Behaviour:** Parses incoming settlement email via `postal-mime` and forwards normalised JSON to `SETTLEMENT_WEBHOOK_URL` (`WF-04`) with `X-Settlement-Secret`.
