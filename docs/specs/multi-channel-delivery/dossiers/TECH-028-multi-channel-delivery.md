---
id: TECH-028
title: "Multi-Channel Invoice Delivery Orchestrator (WF-05)"
category: technical-spec
status: accepted
feature_slug: multi-channel-delivery
domain: "multi-channel-delivery"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect", "human-reviewer"]
governing_tickets: ["BOT-11", "RKB-107", "BOT-19", "RKB-122", "RKB-008", "RKB-012"]
supersedes: ["TECH-011", "TECH-018", "TECH-019", "TECH-033"]
---

# TECH-028: Multi-Channel Invoice Delivery Orchestrator (`WF-05`)

> **[One-Way Door]** Governs `workflows/wf05-delivery.json` (`workflows/**` in `ONE_WAY_DOOR_GLOBS`). Requires `approved_one_way_doors: ["workflows/**"]` before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 4 (`DocumentFulfillment`, `US-04`).
  - Live `workflows/wf05-delivery.json` has **`24 <= 25` nodes** (only **1 node headroom** under the 25-node cap!), `active: false` in git, `executionTimeout: 45`.
  - **Absorbs `WF-05` sections** from `pdf-compilation` (`TECH-043` `4xx != 429` fail-fast and `TECH-047` `grind_size` forwarding & caption/email formatting).
  - **Resolves all prior contradictions & drift:**
    - **Cross-slug `TECH-018` collision resolved** (formerly shared with `catalog-discovery`).
    - **`$env.*` policy reconciled:** `$env.*` parameterization with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` **explicitly replaces** old `TECH-011`'s `zero $env/$vars` draft.
    - **Redis lock keys reconciled:** Live keys are **`idemp:fulfill:tg:{orderId}`** (`NX EX 120` -> `EX 86400`), **`fulfill:tg:msgid:{orderId}`** (`EX 86400`), and **`idemp:fulfill:smtp:{orderId}`** (`NX EX 86400`), superseding old `TECH-019`'s `delivery:tg:*`/`delivery:smtp:*`.
    - **Triggers & node count reconciled:** Live `WF-05` has **`24` nodes** (superseding `20` and `22`) and exposes **both** `executeWorkflowTrigger` and internal **`POST /webhook/delivery`** (`X-Internal-Secret`).
    - **Resend email optionality reconciled:** Optional in default runtime (`skipped_no_email` when `customer_email` is absent); mandatory in preprod when `$env.PREPROD_FALLBACK_EMAIL` is set. Sender uses `$env.SMTP_FROM || 'onboarding@resend.dev'` (or verified domain sender `invoice@rkb-chatbot-hobby.my.id`, replacing `'invoice@rkb.local'`).
- **Explicit Non-Goals:**
  - **PDF Rendering:** Owned by `pdf-compilation/TECH-024` (deploy topology `TECH-025`).
  - **Google Sheets Writes:** Strictly excluded (`Zero-Write Sheets` invariant); audit logs persist in Redis streams (`audit:delivery:telegram`, `audit:delivery:smtp`).
  - **Raw TCP SMTP:** Excluded — uses Resend HTTPS API (`POST https://api.resend.com/emails`).

```mermaid
flowchart TD
    WF04["WF-04 Settlement (POST /webhook/delivery, X-Internal-Secret)"] --> WF05["n8n WF-05 Fulfillment (24/25 nodes, active: false)"]
    CALLER["executeWorkflowTrigger (workflowInputs, PAID)"] --> WF05
    REDIS[("Redis 7.2 (idemp:fulfill:*, fulfill:tg:msgid:*, audit:delivery:*)")]
    PDF["CF Worker POST /invoice/generate (TECH-024 / TECH-025)"]
    TG["Telegram sendDocument (multipart/form-data, parse_mode HTML)"]
    SMTP["Resend HTTPS API (POST https://api.resend.com/emails)"]

    WF05 <-->|"errctx EX 3600 + idemp:fulfill:tg NX EX 120"| REDIS
    WF05 -->|"POST Bearer $env.INVOICE_API_SECRET (4xx != 429 fail-fast)"| PDF
    WF05 -->|"1. Mandatory sendDocument (<= 1024 HTML, %PDF-)"| TG
    WF05 <-->|"SET fulfill:tg:msgid + EX 86400 + idemp:fulfill:smtp NX EX 86400"| REDIS
    WF05 -->|"2. Optional/PREPROD_FALLBACK_EMAIL (base64 PDF)"| SMTP
```

## 2. State Ownership & Channel Isolation

- **`PAID` Finality:** `Pesanan_B2B.status_pesanan` has strictly 5 states (`DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`). **`INVOICE_DELIVERED` is strictly a Domain Event**, never a `status_pesanan` state.
- **No Rollback on Delivery Failure:** PDF, Telegram, or Resend failures MUST NOT revert `PAID`, increment `stock:{sku}`, or release `active_codes:{subtotal_idr}`.
- **Deploy-Order Gate (`TECH-025`):** Deploy `workers/src/pdf/` *before* deploying `WF-05` changes that send new keys (`shipping_address`, `grind_size`).

## 3. Interface, Lock, Env & Payload Contracts

### 3.1 Reconciled `$env.*` Contract (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`)

- `PDF_WORKER_URL` (prod: `https://pdf.rkb-chatbot-hobby.my.id/invoice/generate`; dev fallback: `http://rkb-pdf-worker:8787/invoice/generate`)
- `INVOICE_API_SECRET` (Bearer token for PDF Worker)
- `INTERNAL_WEBHOOK_SECRET` (guards inbound `POST /webhook/delivery` via `X-Internal-Secret`)
- `TELEGRAM_API_BASE` (dev fallback: `http://tg-mock:8081`), `TELEGRAM_BOT_TOKEN`
- `SMTP_API_KEY`, `SMTP_API_URL` (default `https://api.resend.com/emails`), `SMTP_FROM` (default `'onboarding@resend.dev'` / verified domain sender, replacing `'invoice@rkb.local'`)
- `PREPROD_FALLBACK_EMAIL` (optional; when set, forces Resend email in preprod if `customer_email` is absent)
- `REDIS_HOST` (default `rkb-redis`), `REDIS_PORT` (default `6379`)

### 3.2 Redis Concurrency, Idempotency & Audit Keys

- `order:{orderId}:status` — Pre-flight `GET` check; if present and `!== "PAID"`, fail closed (`RKB_ORDER_NOT_PAID`) before writing `errctx` or calling PDF/TG/Resend.
- `errctx:exec:{$execution.id}` — `EX 3600` context snapshot for `WF-06` error recovery.
- `idemp:fulfill:tg:{orderId}` — `SET ... "{execId}:{uuid}" NX EX 120` in-flight claim.
  - On contention: check `GET fulfill:tg:msgid:{orderId}`. If integer `>= 1`, set `tgAlreadySent = true` and perform partial SMTP retry if needed. Otherwise return `{ skipped: true, reason: "tg_in_flight", orderStatus: "PAID" }` without fabricating `message_id` or emitting `INVOICE_DELIVERED`.
  - After confirmed `sendDocument` (`message_id >= 1`): `SET fulfill:tg:msgid:{orderId} <message_id> EX 86400` + `SET idemp:fulfill:tg:{orderId} <tgClaimToken> EX 86400`.
- `idemp:fulfill:smtp:{orderId}` — `SET ... "{execId}:{uuid}" NX EX 86400` only when `customer_email` (or `$env.PREPROD_FALLBACK_EMAIL`) is valid.
- **Token-Checked Lua `DEL` on Failure:** Both `Release TG Claim & Log Error` and `Handle SMTP Failure & Audit` execute `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`.
- **Audit Streams:** `audit:delivery:telegram` and `audit:delivery:smtp` (`XADD <stream> * payload <DeliveryAuditRecord JSON>`).

### 3.3 `Fetch Invoice PDF` Fail-Fast vs Retry Policy

- **Non-retryable `4xx` (`400 <= status < 500 && status !== 429`):** Fail fast in **`attemptCount: 1`**, `retryable: false`, release `idemp:fulfill:tg:{orderId}`, write `audit:delivery:telegram`, suppress `INVOICE_DELIVERED`.
- **Transient `429` / `5xx`:** Retry up to **`3` attempts** (`waitBetweenTries: 5000`, `retryable: true`).
- **`filesystem-v2` Binary PDF Discipline:** Read bytes via `await this.helpers.getBinaryDataBuffer(0, 'data')`, verify `%PDF-` magic header, re-attach via `this.helpers.prepareBinaryData(...)` for Telegram `multipart/form-data`, and base64-encode strictly at the Resend JSON `attachments` boundary.

### 3.4 HTML Escaping, Truncation, `shipping_address` & `grind_size` Forwarding

- Escape dynamic values in strict order: `&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;`.
- Restrict formatting tags to `<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<pre>`, `<a href="...">`, `<blockquote>` (`parse_mode: "HTML"`).
- `truncateTelegramHtml(..., 1024)` enforces wire length `<= 1024` (counting CRLF) without splitting HTML entities, tags, or UTF-16 surrogate pairs.
- `capText(text, maxLen)` strips trailing lone high surrogates (`[\uD800-\uDBFF]$`) before `"..."`; whitespace-only `telegram_handle_or_id` falls back to `String(chatId)`.
- **`shipping_address` (`TECH-033`):** `WF-04` forwards `shipping_address` from `order:${orderId}:meta` to `WF-05`; `WF-05` forwards it to `InvoiceGenerateRequest` and HTML-escapes it in the Resend email body.
- **`grind_size` (`TECH-047`):** `Init Context & Claim TG Lock` maps `input.items`, attaching `grind_size: rawGrind.slice(0, 32)` **only** when non-empty (omitted for legacy orders). Builds `itemSummary` (e.g., `${it.description} [${it.grind_size}]`) for `tgCaption` and `emailHtml` (HTML-escaped).
- **Telemetry Guard (`REQ-028-02`):** `Emit INVOICE_DELIVERED Event` resolves `traceId`, `orderId`, `invoiceNumber`, and `telegramMessageId` across ordered upstream lookups (`Record TG & Claim SMTP` -> `Prepare Binary PDF Attachment` -> `Init Context & Claim TG Lock` -> trigger) so `"undefined"`/`NaN` are never emitted.

```typescript
export type EmailDeliveryStatus = "sent" | "skipped_no_email" | "failed";

export interface DeliveryAuditRecord {
  readonly traceId: string;
  readonly orderId: string;
  readonly channel: "telegram" | "smtp";
  readonly attemptCount: number;
  readonly httpStatus?: number;
  readonly errorCode?: `RKB_${string}`;
  readonly retryable: boolean;
  readonly emailStatus: EmailDeliveryStatus;
  readonly orderStatus: "PAID";
}

export interface InvoiceDeliveredEvent {
  readonly eventType: "INVOICE_DELIVERED";
  readonly traceId: string;
  readonly orderId: string;
  readonly invoiceNumber: string;
  readonly orderStatus: "PAID";
  readonly telegramMessageId: number;
  readonly emailStatus: EmailDeliveryStatus;
  readonly deliveredAtIso: string;
  readonly audit?: DeliveryAuditRecord;
}
```

## 4. Failure Modes & Error Matrix

| Code | HTTP | Retryable? | Action |
| :--- | :--- | :--- | :--- |
| `RKB_ORDER_NOT_PAID` | `N/A` | No | Pre-lock abort; zero Redis/channel mutation |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Fail-fast (`attemptCount: 1`); Lua `DEL` TG lock |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Fail-fast (`attemptCount: 1`); Lua `DEL` TG lock; check `INVOICE_API_SECRET` |
| `RKB_PAYLOAD_TOO_LARGE` | `413` | No (`4xx`) | Fail-fast (`attemptCount: 1`); Lua `DEL` TG lock |
| `RKB_PDF_RENDER_ERROR` | `429`/`5xx` (or non-`%PDF-`) | Yes | Retry up to `3` times; then Lua `DEL` TG lock + `XADD audit:delivery:telegram` |
| `RKB_TG_DELIVERY_FAILED` | `429`/`5xx` | Yes | Retry up to `3` times; Lua `DEL` TG lock; `PAID` unchanged |
| `RKB_SMTP_REJECTED` / `RKB_SMTP_TRANSIENT` | `4xx`/`5xx` | No/Yes | Lua `DEL` SMTP lock; `XADD audit:delivery:smtp`; emit `INVOICE_DELIVERED` (`emailStatus: "failed"`) |

## 5. Security Threat Model

- **Spoofing:** Inbound `POST /webhook/delivery` enforces `X-Internal-Secret`; Resend enforces verified `SMTP_FROM` + SPF/DKIM/DMARC.
- **Tampering:** Strict `&`/`<`/`>` HTML escaping before `parse_mode: "HTML"`; `isValidEmail()` rejects header injection.
- **Info Disclosure:** Zero literal secrets in workflow JSON (all via `$env.*`); never log `INVOICE_API_SECRET`, `SMTP_API_KEY`, `TELEGRAM_BOT_TOKEN`, or PDF buffers.
- **Privilege / Finality:** `WF-05` never writes `order:{id}:status`, `stock:{sku}`, or Google Sheets.

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-DLV-01** | `WF-05` (`24 <= 25` nodes, `active: false`, `executionTimeout: 45`) MUST expose `executeWorkflowTrigger` and internal `/webhook/delivery` (`X-Internal-Secret`), resolve all endpoints/secrets via `$env.*` (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`), and contain zero literal secrets or `googleSheets` nodes. | `bun test workflows/tests/delivery.test.ts`, `mise run lint:security` (`L0`/`L1`) | `BOT-19`, `RKB-107` |
| **INV-DLV-02** | `WF-05` MUST validate `order:{orderId}:status === "PAID"`, enforce `idemp:fulfill:tg:{orderId}` (`NX EX 120` -> `EX 86400` + `fulfill:tg:msgid:{orderId}` only on `message_id >= 1`, `tg_in_flight` skip), `idemp:fulfill:smtp:{orderId}` (`NX EX 86400`), and token-checked Lua `DEL` on failure without mutating `PAID`, `stock:{sku}`, or `active_codes`. | `bun test workflows/tests/delivery.test.ts` (`L2`) | `BOT-11`, `RKB-12` |
| **INV-DLV-03** | `Fetch Invoice PDF` MUST fail fast (`attemptCount: 1`, `retryable: false`) on `4xx != 429` and retry `429`/`5xx` up to `3` attempts; `WF-05` MUST verify `%PDF-` magic, stay `filesystem-v2`-compatible, escape/truncate HTML (`<= 1024`), cap surrogates (`capText`), and forward `shipping_address` + optional `grind_size`. | `bun test workflows/tests/delivery.test.ts` (`L1`/`L2`) | `RKB-122`, `RKB-008`, `RKB-012` |
| **INV-DLV-04** | `INVOICE_DELIVERED` MUST be emitted strictly as a Domain Event after mandatory Telegram delivery succeeds (incl. `emailStatus: "failed"` + `audit` on Resend error, or `skipped_no_email` when no email/fallback) and MUST NEVER be added to `Pesanan_B2B.status_pesanan`. | `bun test workflows/tests/delivery.test.ts` (`L0`/`L2`) | `BOT-11`, `RKB-107` |
