# API & Event Contracts

Authoritative HTTP, webhook, and internal service contracts across `workflows/`, `hermes/`, and `workers/`.

---

## 1. n8n Webhook & Trigger Contracts (`workflows/`)

All public webhooks enter via `cloudflared` → `http://n8n:5678`.

| Workflow | File | Webhook Path / Trigger | Auth Header |
| :--- | :--- | :--- | :--- |
| **WF-01** | `wf01-ingress.json` | `POST /webhook/tg` | `X-Telegram-Bot-Api-Secret-Token` (`TELEGRAM_WEBHOOK_SECRET`) |
| **WF-02** | `wf02-intake.json` | `executeWorkflowTrigger` (from `WF-01`) | Internal n8n execution |
| **WF-03** | `wf03-refresh-catalog.json` | `POST /webhook/refresh_catalog` + 4-min `scheduleTrigger` | Internal / operator trigger |
| **WF-04** | `wf04-settlement.json` | `POST /webhook/settlement-matching` | `X-Settlement-Secret` (`SETTLEMENT_SECRET`) |
| **WF-05** | `wf05-delivery.json` | `POST /webhook/delivery` + `executeWorkflowTrigger` | Internal |
| **WF-06** | `wf06-expiry-rollback.json` | `POST /webhook/cancel-order` + 60s `scheduleTrigger` + `executeWorkflowTrigger` | `INTERNAL_WEBHOOK_SECRET` |
| **WF-07** | `wf07-checkout.json` | `POST /webhook/checkout` + `executeWorkflowTrigger` | `INTERNAL_WEBHOOK_SECRET` |
| **WF-08** | `wf08-proactive-outreach.json` | 5-min `scheduleTrigger` | Internal |

### `POST /webhook/settlement-matching` (`WF-04`)

```json
{
  "settlement_ref_id": "sp-112177516730348905",
  "amount_paid": 1010,
  "sender_domain": "macrodroid.shopeepartner"
}
```
- `settlement_ref_id`: `1..128` chars (`sp-{trx_id}` for MacroDroid; MIME message ref for `email-ingest`).
- `amount_paid`: Positive integer IDR (`subtotal + unique_code`).
- Response: Always `HTTP 200 OK` (unmatched or already-terminal orders are logged and silently dropped).

---

## 2. Hermes Cognitive Co-Processor (`http://hermes:8642`)

Internal OpenAI-compatible Chat Completions endpoint on `rkb_internal` (`ADR-0003`).

- **Endpoint:** `POST /v1/chat/completions`
- **Healthcheck:** `GET /health` → `200 OK`
- **Headers:**
  - `Authorization: Bearer <HERMES_API_SERVER_KEY>`
  - `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` (used by `rkb_memory` to isolate `(chat_id, epoch)` in `rkb_memory.db`)
- **Plugin Guardrails:**
  - `rkb_terroir` blocks 14 `FORBIDDEN_ORIGINS` + `java preanger` before LLM invocation and enforces `ALLOWED_SKUS` (9 canonical SKUs).
  - `rkb_catalog` validates `rkb_ux` button contracts (`order` / `detail` / `brew`, max 40 chars label, max 64 bytes `callback_data`).

---

## 3. Cloudflare Workers (`workers/`)

### `rkb-qris-worker` (`POST /qris/generate`)
- **Auth:** `X-Settlement-Secret: <SETTLEMENT_SECRET>` (`crypto.subtle.timingSafeEqual`)
- **Behavior:** Mutates `STATIC_QRIS_PAYLOAD` into a dynamic EMVCo QRIS payload:
  - Tag `01`: `010212` (dynamic point-of-initiation)
  - Tag `54`: Exact `total_tagihan_idr` string
  - Tag `63`: Recomputed `CRC-16/CCITT-FALSE` (`0x1021`)
  - Returns `ttlSeconds: 1800` (30 minutes).

### `rkb-pdf-worker` (`POST /invoice/generate`)
- **Auth:** `Authorization: Bearer <INVOICE_API_SECRET>`
- **Behavior:** Stateless A4 PDF invoice compiled via `pdf-lib` using Standard 14 fonts (`Helvetica`, `Helvetica-Bold`), WinAnsi sanitization (`workers/src/pdf/sanitize.ts`), itemized order lines, and `LUNAS` watermark.

### `rkb-email-ingest-worker` (`email()` handler — Deferred EOD)
- **Guard:** Rejects senders outside `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`) and enforces a `512 KB` MIME stream cap.
- **Behavior:** Parses incoming settlement email via `postal-mime` and forwards normalized JSON to `SETTLEMENT_WEBHOOK_URL` (`WF-04`) with `X-Settlement-Secret`.
