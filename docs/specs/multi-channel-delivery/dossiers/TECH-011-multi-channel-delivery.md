---
id: TECH-011
title: "[One-Way Door] Multi-Channel Invoice Delivery Orchestrator (WF-05)"
category: technical-spec
status: accepted
domain: "multi-channel-delivery"
date: "2026-11-30"
decision_makers: ["architect", "human-reviewer"]
governing_tickets: ["BOT-11"]
supersedes: []
---

# TECH-011: [One-Way Door] Multi-Channel Invoice Delivery Orchestrator (WF-05)

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 4 (`DocumentFulfillment`), originating from `BOT-11` (`US-04`).
  - **One-Way Door Classification:** `[One-Way Door]` because implementation modifies `workflows/**` (`ONE_WAY_DOOR_GLOBS`, specifically `workflows/wf05-delivery.json` (`20` nodes `<= 25`, `active: false`)). Requires explicit human approval before Stage 4 execution. `workflows/wf04-settlement.json` remains unwired/untouched by design (`Q1`).
  - **State Ownership Invariant:** `Pesanan_B2B.status_pesanan` has strictly 5 canonical states (`DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`). `INVOICE_DELIVERED` is strictly an internal Domain Event and MUST NOT be added to `status_pesanan`. Once `PAID`, the order is final; PDF, Telegram, or Resend failures MUST NOT roll back `PAID`, restore `stock:{sku}`, or release `active_codes:{subtotal_idr}`.
- **Explicit Non-Goals (with Rationale):**
  - **PDF Binary Rendering:** Delegated to `TECH-010` (`POST /invoice/generate`); `WF-05` invokes `/invoice/generate` (`maxTries: 3`, `waitBetweenTries: 5000`, `onError: "continueErrorOutput"`) and holds raw PDF bytes in n8n binary memory with zero disk writes.
  - **Settlement Workflow (`WF-04`) Wiring:** Excluded from BC4 (`Q1`); `WF-05` exposes `executeWorkflowTrigger` (`inputSource: "workflowInputs"`).
  - **Google Sheets Writes:** Strictly excluded (`Zero-Write Sheets` invariant); delivery audit logs persist in Redis streams (`audit:delivery:telegram`, `audit:delivery:smtp`), not Sheets.

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        CALLER["executeWorkflowTrigger (workflowInputs, PAID Order)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        WF05["n8n WF-05 Fulfillment (20 nodes <= 25)"]
        WF06["n8n WF-06 Error Trigger (errctx:exec)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Compute"]
        PDF["Worker POST /invoice/generate (TECH-010)"]
    end

    subgraph TZ_PUBLIC["Trust Zone: External Delivery Channels"]
        TG["Telegram Bot API sendDocument (multipart/form-data)"]
        SMTP["Resend Transactional API (POST https://api.resend.com/emails)"]
    end

    CALLER -->|"order_status == PAID"| WF05
    WF05 -->|"SET errctx:exec:{id} EX 3600 + SET idemp:fulfill:tg NX EX 120"| REDIS
    WF05 -->|"POST /invoice/generate (Bearer, maxTries: 3)"| PDF
    PDF -->|"200 application/pdf (In-Memory Binary)"| WF05
    WF05 -->|"1. Mandatory multipart/form-data (HTML escaped, <=1024)"| TG
    WF05 -->|"SET fulfill:tg:msgid + EX 86400 + SET idemp:fulfill:smtp NX EX 86400"| REDIS
    WF05 -->|"2. Optional if valid customer_email (base64 JSON attachment)"| SMTP
    WF05 -.->|"onError: continueErrorOutput (main[1] Lua DEL + XADD)"| REDIS
    WF05 -.->|"Error Context Recovery"| WF06
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `PAID` finality: delivery errors MUST NOT mutate `Pesanan_B2B.status_pesanan`, `stock:{sku}`, or `active_codes:{subtotal_idr}`.
  2. Mandatory Telegram `sendDocument` with in-memory binary PDF (`<= 50 MB`, zero disk writes) and strict HTML escaping (`parse_mode: "HTML"`, wire `caption <= 1024` chars, UTF-16 surrogate safety).
  3. Optional transactional email via **Resend HTTPS API** (`POST https://api.resend.com/emails`) isolated in a non-blocking branch with bounded retries (`maxTries: 3`, `waitBetweenTries: 5000`), token-checked Redis claim release on failure, and `INVOICE_DELIVERED` emission (`emailStatus: "failed"` + `audit`).
  4. n8n workflow governance: `<= 25` nodes (`20` nodes, `active: false`), explicit `main[1]` error outputs on all fallible HTTP and Redis nodes, `errctx:exec:{$execution.id}` persisted in Redis (`EX 3600`), zero `$env`/`$vars`, zero `googleSheets`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | No automated invoice dispatch after `PAID` | Zero workflow edits | Customers never receive PDF invoices | **Rejected** — fails `US-04` |
| **Option 1: Sequential Mandatory Telegram + Non-Blocking Optional Resend HTTPS API (`WF-05`)** | `executeWorkflowTrigger`, Redis `NX EX 120 -> EX 86400` TG lock, `/invoice/generate` binary memory fetch, mandatory Telegram `sendDocument`, then optional Resend HTTPS API with `onError: "continueErrorOutput"` + Lua release + `audit:delivery:smtp` | Preserves `PAID` finality, prevents concurrent duplicate sends (`tg_in_flight`), enables partial SMTP retry, avoids raw TCP SMTP sockets | Requires `SMTP_API_KEY` secret and DNS SPF/DKIM/DMARC | **Accepted** — minimal blast radius, `20` nodes (`<= 25`) |
| **Option 2: Synchronous Dual-Channel Failure Rollback** | Roll back order if email or Telegram fails | Uniform error handling | Violates `PAID` finality and causes double-refund risk | **Rejected** — breaks state ownership invariant |

- **Decision Outcome & Consequences:**
  - *Positive:* Customer always receives the Telegram PDF receipt immediately; Resend outages degrade gracefully to `audit:delivery:smtp`, release `idemp:fulfill:smtp:{orderId}` for partial retry, and still emit `INVOICE_DELIVERED` (`emailStatus: "failed"`, `audit`) without blocking Telegram or mutating `PAID`.
  - *Negative / Debt:* Requires Resend HTTPS API key (`SMTP_API_KEY`) and verified sender DNS (`SPF`, `DKIM`, `DMARC p=quarantine|reject`). `watzon/tg-mock` rejects `multipart/form-data` bodies with `400`, so automated tests assert real multipart uploads via an in-process `Bun.serve` Telegram mock alongside a live `127.0.0.1:8081` JSON smoke check.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/**` (`workflows/wf05-delivery.json`); requires `approved_one_way_doors` on Stage 4 `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Import `workflows/wf05-delivery.json` (`20` nodes, `active: false`) into n8n, provision `INVOICE_API_SECRET`, `TELEGRAM_BOT_TOKEN`, and `SMTP_API_KEY` credentials, wire `WF-04` settlement trigger in a separate wiring slice, and validate against `workflows/tests/delivery.test.ts` and `n8n-mcp` `WorkflowValidator`.
- **Rollback Path:** Revert `workflows/wf05-delivery.json` via `git restore`, deactivate `WF-05` email branch, and retain Telegram-only delivery.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `When Called for Delivery` | Inbound | n8n `executeWorkflowTrigger` (`inputSource: "workflowInputs"`, `14` typed inputs) | `< 50 ms` guard check | `order_id` + `order_status === "PAID"` |
| `POST /invoice/generate` | Outbound (`WF-05 -> TECH-010`) | HTTPS + `Bearer <INVOICE_API_SECRET>` + `X-Trace-Id` | `10 s` (`maxTries: 3`, `5000 ms`) | Stateless per `invoiceNumber` |
| `Telegram sendDocument` | Outbound | HTTPS `multipart/form-data` + Bot Token | `10 s` (`maxTries: 3`, `5000 ms`) | `idemp:fulfill:tg:{orderId}` (`EX 120 -> EX 86400`) + `fulfill:tg:msgid:{orderId}` |
| `Resend Email API` | Outbound (Optional) | HTTPS `POST https://api.resend.com/emails` + `Bearer <SMTP_API_KEY>` + `X-Trace-Id` | `10 s` (`maxTries: 3`, `5000 ms`) | `idemp:fulfill:smtp:{orderId}` (`NX EX 86400`) |
| `Redis errctx, locks & audit` | Internal | RESP2/3 TCP (`rkb-redis:6379`, `rkb_internal`) | `1500 ms` (`maxTries: 3`, `1000 ms`) | `errctx:exec:{$execution.id}` |

- **Contract Stability:** Breaking changes to `workflowInputs`, `InvoiceDeliveredEvent`, or `DeliveryAuditRecord` MUST increment contract version or set `supersedes: [TECH-011]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace, Concurrency Locks & Lua Release Policy:**
  - `order:{orderId}:status` -> Pre-flight Redis `GET` check in `Init Context & Claim TG Lock`: if present and `!== "PAID"`, fail closed (`abortedNonPaid: true`, `RKB_ORDER_NOT_PAID`) before writing `errctx` or calling PDF/TG/Resend.
  - `errctx:exec:{$execution.id}` -> `SET ... '{"order_id":...,"chat_id":...,"invoice_number":...,"trace_id":...}' EX 3600` written before `WF-05` external HTTP calls for `WF-06` recovery.
  - `idemp:fulfill:tg:{orderId}` -> Claimed BEFORE `/invoice/generate` and `sendDocument` via `SET idemp:fulfill:tg:{orderId} "{execId}:{uuid}" NX EX 120` (short in-flight lease).
    - If `NX EX 120` fails, check `GET fulfill:tg:msgid:{orderId}`:
      - If integer `message_id >= 1`, Telegram already succeeded (`tgAlreadySent = true`); check `EXISTS idemp:fulfill:smtp:{orderId}` and either skip all (`{ skipped: true, orderStatus: "PAID" }`) or bypass `Send Telegram Document` to perform partial SMTP retry using stored `telegramMessageId`.
      - If `fulfill:tg:msgid:{orderId}` is absent or non-positive, treat as in-flight duplicate (`{ skipped: true, reason: "tg_in_flight", orderStatus: "PAID" }`) without calling PDF/TG/Resend, fabricating `telegramMessageId: 1`, or emitting `INVOICE_DELIVERED`.
    - Only after confirmed `sendDocument` returns integer `message_id >= 1` does `Record TG & Claim SMTP` write `SET fulfill:tg:msgid:{orderId} <message_id> EX 86400` and extend `SET idemp:fulfill:tg:{orderId} <tgClaimToken> EX 86400`.
  - `idemp:fulfill:smtp:{orderId}` -> Claimed via `SET ... "{execId}:{uuid}" NX EX 86400` only when `customer_email` passes strict validation.
  - **Token-Checked Lua Release on Failure:** Both `Release TG Claim & Log Error` (on PDF or TG error) and `Handle SMTP Failure & Audit` (on Resend error) execute `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end` so failed deliveries release only their own lock token for safe retry.
  - `audit:delivery:telegram` / `audit:delivery:smtp` -> Redis Stream entries (`XADD <stream> * payload <DeliveryAuditRecord JSON>`) recording failures without mutating `order:{orderId}:status`, `stock:{sku}`, or `active_codes:{subtotal_idr}`.
- **Telegram HTML Escaping, Surrogate Safety & Multipart Rules:**
  - Escape dynamic values (`customerName`, `orderId`, `invoiceNumber`, `settlementRefId`) in strict order: `&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;`.
  - Restrict formatting tags to `<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<pre>`, `<a href="...">`, `<blockquote>` with `parse_mode: "HTML"`.
  - Enforce wire length `<= 1024` (counting CRLF `\r\n`) via `truncateTelegramHtml` without splitting HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`), tags, or UTF-16 surrogate pairs, and close open tags cleanly.
  - Whitespace-only `telegram_handle_or_id` falls back to `String(chatId)` (sliced to `64` chars, trailing lone high surrogate removed); `capText(text, maxLen)` strips trailing UTF-16 high surrogates (`[\uD800-\uDBFF]$`) before appending `"..."` for `pdfPayload.customerName` and `emailHtml`.
  - Hold raw PDF bytes in n8n binary memory (`document`, `mimeType: "application/pdf"`, `fileName: "invoice-${orderId}.pdf"`) with `%PDF-` magic validation in `Prepare Binary PDF Attachment` (`main[1]` -> `Release TG Claim & Log Error`); base64-encode strictly at the Resend JSON `attachments` boundary (`{ filename, content }`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> InputGuarded: executeWorkflowTrigger
    InputGuarded --> NonPaidRejected: non-PAID input or Redis status != PAID
    InputGuarded --> InFlightOrDupSkipped: tg_in_flight or TG+SMTP already complete
    InputGuarded --> FetchingPdf: errctx EX 3600 + TG claim NX EX 120
    FetchingPdf --> TgFailedLogged: PDF HTTP/magic error (main[1] -> Lua DEL + XADD)
    FetchingPdf --> SendingTg: Valid %PDF- binary in memory
    SendingTg --> TgRecorded: sendDocument 200 (msg_id >= 1) or tgAlreadySent
    SendingTg --> TgFailedLogged: sendDocument error (main[1] -> Lua DEL + XADD)
    TgRecorded --> SmtpSkipped: customer_email null/invalid
    TgRecorded --> SendingResend: idemp:fulfill:smtp NX EX 86400 claimed
    TgRecorded --> SmtpClaimFailed: Redis failure on SMTP claim
    SendingResend --> EventEmitted: Resend 2xx (emailStatus sent)
    SendingResend --> SmtpFailedAudit: Resend error (main[1] -> Lua DEL + XADD)
    SmtpSkipped --> EventEmitted: emailStatus skipped_no_email
    SmtpFailedAudit --> EventEmitted: emailStatus failed + audit
    SmtpClaimFailed --> EventEmitted: emailStatus failed + audit (or skipped_no_email)
    NonPaidRejected --> [*]
    InFlightOrDupSkipped --> [*]
    TgFailedLogged --> [*]
    EventEmitted --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> InputGuarded` | `EXECUTE_WORKFLOW` | `order_status === "PAID"` + non-empty IDs + Redis `order:{id}:status` | `InputGuarded` | Else fail closed (`RKB_ORDER_NOT_PAID`); zero delivery calls |
| `InputGuarded -> InFlightOrDupSkipped` | `CHECK_TG_LOCK` | `!tgClaimed` and (`!msgid` -> `tg_in_flight` OR TG+SMTP done) | `InFlightOrDupSkipped` | Return `{ skipped: true, ... }`; zero Resend/event emission |
| `InputGuarded -> FetchingPdf` | `CLAIM_TG_INFLIGHT` | `SET idemp:fulfill:tg:{orderId} NX EX 120` succeeds | `FetchingPdf` | `SET errctx:exec:{id} EX 3600`; call `POST /invoice/generate` |
| `FetchingPdf -> TgFailedLogged` | `PDF_ERR` | HTTP `400`/`401`/`413`/`5xx` or missing/`%PDF-` failure (`main[1]`) | `TgFailedLogged` | Token-checked Lua `DEL` TG lock; `XADD audit:delivery:telegram`; no `INVOICE_DELIVERED` |
| `FetchingPdf -> SendingTg` | `PDF_READY` | `%PDF-` binary verified in memory | `SendingTg` | Skip `sendDocument` if `tgAlreadySent === true` (partial retry) |
| `SendingTg -> TgRecorded` | `TG_SEND_OK` | `sendDocument` `200` with integer `message_id >= 1` | `TgRecorded` | `SET fulfill:tg:msgid:{id} EX 86400` + `SET idemp:fulfill:tg:{id} EX 86400` |
| `SendingTg -> TgFailedLogged` | `TG_SEND_ERR` | `maxTries: 3` exhausted (`main[1]`) | `TgFailedLogged` | Token-checked Lua `DEL` TG lock; `XADD audit:delivery:telegram`; `PAID` unchanged |
| `TgRecorded -> SmtpSkipped` | `NO_VALID_EMAIL` | `customer_email` is `null`, empty, or invalid | `SmtpSkipped` | Set `emailStatus: "skipped_no_email"` |
| `TgRecorded -> SendingResend` | `CLAIM_SMTP` | `SET idemp:fulfill:smtp:{orderId} NX EX 86400` succeeds | `SendingResend` | POST `https://api.resend.com/emails` with base64 attachment |
| `SendingResend -> SmtpFailedAudit` | `SMTP_SEND_ERR` | `400`/`422`/`429`/`5xx`/timeout after `maxTries: 3` (`main[1]`) | `SmtpFailedAudit` | Token-checked Lua `DEL` SMTP lock; `XADD audit:delivery:smtp`; `PAID` unchanged |
| `SmtpSkipped \| SendingResend \| SmtpFailedAudit \| SmtpClaimFailed -> EventEmitted` | `FULFILL_COMPLETE` | Mandatory Telegram channel succeeded | `EventEmitted` | Emit `INVOICE_DELIVERED` (`sent`, `skipped_no_email`, or `failed` + `audit`) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-011-delivery-event.json",
  "title": "InvoiceDeliveredEvent",
  "$defs": {
    "DeliveryAuditRecord": {
      "type": "object",
      "properties": {
        "traceId": { "type": "string", "minLength": 1 },
        "orderId": { "type": "string", "minLength": 1 },
        "channel": { "type": "string", "enum": ["telegram", "smtp"] },
        "attemptCount": { "type": "integer", "minimum": 1, "maximum": 5 },
        "httpStatus": { "type": "integer", "minimum": 100, "maximum": 599 },
        "errorCode": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "retryable": { "type": "boolean" },
        "emailStatus": {
          "type": "string",
          "enum": ["sent", "skipped_no_email", "failed"]
        },
        "orderStatus": { "type": "string", "const": "PAID" }
      },
      "required": [
        "traceId",
        "orderId",
        "channel",
        "attemptCount",
        "retryable",
        "emailStatus",
        "orderStatus"
      ],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "eventType": { "type": "string", "const": "INVOICE_DELIVERED" },
    "traceId": { "type": "string", "minLength": 1 },
    "orderId": { "type": "string", "minLength": 1 },
    "invoiceNumber": { "type": "string", "minLength": 1 },
    "orderStatus": { "type": "string", "const": "PAID" },
    "telegramMessageId": { "type": "integer", "minimum": 1 },
    "emailStatus": {
      "type": "string",
      "enum": ["sent", "skipped_no_email", "failed"]
    },
    "deliveredAtIso": { "type": "string", "format": "date-time" },
    "audit": { "$ref": "#/$defs/DeliveryAuditRecord" }
  },
  "required": [
    "eventType",
    "traceId",
    "orderId",
    "invoiceNumber",
    "orderStatus",
    "telegramMessageId",
    "emailStatus",
    "deliveredAtIso"
  ],
  "unevaluatedProperties": false
}
```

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

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| PDF Compile / Binary Guard | `400`/`401`/`413`/`5xx` or non-`%PDF-` HTTP `200` | No invoice bytes available | `Fetch Invoice PDF` / `Prepare Binary PDF Attachment` `main[1]` | Lua `DEL` on `idemp:fulfill:tg:{orderId}`; `XADD audit:delivery:telegram`; suppress `INVOICE_DELIVERED` |
| Telegram `sendDocument` | `400` Bad Request (unescaped HTML or truncation) | Customer misses PDF | Telegram `400` / `validateTelegramHtml` | Strict `&`/`<`/`>` escaping + entity/tag/surrogate-safe `truncateTelegramHtml(..., 1024)` |
| Telegram `sendDocument` | `429` / `5xx` transient outage | Delayed delivery | HTTP `429`/`5xx` | `maxTries: 3`, `waitBetweenTries: 5000`; `main[1]` -> Lua `DEL` TG lock + `XADD audit:delivery:telegram`; `PAID` preserved |
| Concurrent Duplicate | Retry arrives while TG `EX 120` in-flight | Risk of duplicate send or fabricated `message_id` | `!tgClaimed` and missing/invalid `fulfill:tg:msgid` | Skip cleanly with `{ skipped: true, reason: "tg_in_flight" }` without calling Resend or emitting `INVOICE_DELIVERED` |
| Resend Email API | `400`/`422`/`429`/`5xx`/timeout | Email not sent | HTTP status / timeout (`main[1]`) | Lua `DEL` `idemp:fulfill:smtp:{orderId}` + `XADD audit:delivery:smtp`; emit `INVOICE_DELIVERED` (`emailStatus: "failed"`, `audit`); `PAID` preserved |
| `customer_email` | `null`, empty, or invalid format | SMTP rejected `400` | `isValidEmail` pre-dispatch guard | Bypass Resend cleanly with `emailStatus: "skipped_no_email"` |
| Redis Unavailable | Connection/timeout failure at Init, Audit, or SMTP Claim | Missing lock or audit stream | Redis Code node `main[1]` (`maxTries: 3`, `1000 ms`) | Route to dedicated fallback (`Emit Redis Init Audit Error`, `Emit TG Audit Fallback`, `Handle SMTP Claim Redis Failure`, `Emit SMTP Audit Fallback`); `PAID` preserved |

### 4.2 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ORDER_NOT_PAID` | `N/A` | No | Pre-lock guard; zero Redis/channel mutation | Dispatch `WF-05` only for `PAID` orders |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Fix `/invoice/generate` request payload |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Verify `INVOICE_API_SECRET` credential |
| `RKB_PAYLOAD_TOO_LARGE` | `413` | No (`4xx`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Keep `/invoice/generate` body `<= 64 KB` |
| `RKB_PDF_RENDER_ERROR` | `500` (or non-PDF `200`) | Yes (`5xx`/`200`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Retry `WF-05` after PDF Worker recovery |
| `RKB_TG_HTML_INVALID` | `400` | No (`4xx`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Fix HTML escaping before send |
| `RKB_TG_RATE_LIMITED` | `429` | Yes (`429`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Bounded retry (`maxTries: 3`, `5000 ms`) |
| `RKB_TG_DELIVERY_FAILED` | `5xx` / timeout | Yes (`5xx`) | Lua `DEL` `idemp:fulfill:tg:{orderId}` | Logged to `audit:delivery:telegram`; `PAID` unchanged |
| `RKB_SMTP_TRANSIENT` | `429` / `5xx` / timeout | Yes | Lua `DEL` `idemp:fulfill:smtp:{orderId}` | Logged to `audit:delivery:smtp`; emit `INVOICE_DELIVERED` (`failed`) |
| `RKB_SMTP_REJECTED` | `400` / `422` | No (`4xx`) | Lua `DEL` `idemp:fulfill:smtp:{orderId}` | Logged `emailStatus: "failed"`; keep `PAID` |
| `RKB_REDIS_UNAVAILABLE` | `N/A` | Yes | Fallback node emits `DeliveryAuditRecord` | Restore Redis; safe to re-run `WF-05` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_PUBLIC (TG)` | `WF-05` | `sendDocument` via Bot API token | Exposing internal Redis/Hermes URLs in captions |
| `TZ_INTERNAL -> TZ_PUBLIC (SMTP)` | `WF-05` | Authenticated HTTPS POST to `api.resend.com` with `SMTP_API_KEY` | Unauthenticated SMTP relay, missing SPF/DKIM/DMARC |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Phishing email sent as RKB domain | Enforce SPF, DKIM, and DMARC (`p=quarantine` or `p=reject`) | DNS + Resend domain check |
| **Tampering** | HTML injection in Telegram caption via `customerName` | Mandatory `&`, `<`, `>` escaping before `parse_mode: "HTML"` | `bun test workflows/tests/delivery.test.ts` |
| **Repudiation** | Unrecorded delivery failure or missing proof | Emit `INVOICE_DELIVERED` and `DeliveryAuditRecord` (`audit:delivery:*`) with `traceId` | `delivery.test.ts` stream + event assertion |
| **Info Disclosure** | `SMTP_API_KEY` or `TELEGRAM_BOT_TOKEN` logged on error | Store in n8n credentials (zero `$env`/`$vars`); redact secrets in logs | Static governance test + `edge/cli.ts check` |
| **Denial of Service** | Resend timeout stalls `WF-05` or blocks Telegram delivery | Run Telegram first; isolate Resend with `continueErrorOutput` and `10 s` timeout | `delivery.test.ts` Resend `503` test |
| **Elevation of Privilege** | Delivery failure rolls back `PAID` or releases `stock:{sku}` | `WF-05` holds zero write permissions to `order:{id}:status` or `stock:{sku}` | `delivery.test.ts` Redis state assertions |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit single-line audit payloads containing `traceId`, `orderId`, `invoiceNumber`, `channel`, `emailStatus`, `orderStatus: "PAID"`, and `attemptCount`.
  - Never expose `INVOICE_API_SECRET`, `SMTP_API_KEY`, `TELEGRAM_BOT_TOKEN`, `$env`, or `$vars`.
- **Rollback Triggers:**
  - Revert `workflows/wf05-delivery.json` if `delivery.test.ts` or `n8n-mcp` `WorkflowValidator` fails, `WF-05` exceeds `25` nodes, or any failure alters `Pesanan_B2B.status_pesanan` or `stock:{sku}`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-DLV-01** | `WF-05` MUST dispatch Telegram `sendDocument` with in-memory PDF bytes (`invoice-${orderId}.pdf`), `parse_mode: "HTML"`, escaped dynamic text, and wire `caption <= 1024` without splitting entities or surrogates. | `L2` `workflows/tests/delivery.test.ts` (`multipart` mock + `127.0.0.1:8081` smoke) | `BOT-11` / `RKB-12` |
| **INV-DLV-02** | `WF-05` MUST execute optional Resend HTTPS dispatch (`POST https://api.resend.com/emails`) ONLY when `customer_email` is present and valid, bypassing cleanly as `skipped_no_email` otherwise. | `L1`/`L2` `workflows/tests/delivery.test.ts` | `BOT-11` / `RKB-12` |
| **INV-DLV-03** | Concurrency locks MUST use `idemp:fulfill:tg:{orderId}` (`NX EX 120` in-flight -> `EX 86400` + `fulfill:tg:msgid:{orderId}` only on confirmed `message_id >= 1`, skipping `tg_in_flight` without fabricating IDs) and token-checked Lua `DEL` on failure, keeping `PAID`, `stock:{sku}`, and `active_codes` immutable. | `L2` `delivery.test.ts` + ephemeral Redis `7.2` | `BOT-11` / `RKB-12` |
| **INV-DLV-04** | `INVOICE_DELIVERED` MUST be emitted solely as a Domain Event (including with `emailStatus: "failed"` + `audit` when Telegram succeeds and Resend fails), NEVER emitted on PDF/Telegram failure, and SHALL NOT be added to `Pesanan_B2B.status_pesanan`. | `L0`/`L2` schema & contract check (`15 pass, 0 fail`) | `BOT-11` / `RKB-12` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature multi-channel-delivery --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun test workflows/tests/delivery.test.ts
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `InvoiceDeliveredEvent` schema, `n8n-mcp` `WorkflowValidator` (`runtime`/`strict`), HTML & surrogate guards | In-memory (`< 400 ms`) | `bun test workflows/tests/delivery.test.ts` |
| `L1` | `WF-05` graph execution, PDF binary check, Resend skip/error branches & Lua release | `Bun.serve` mocks + ephemeral Redis | `bun test workflows/tests/delivery.test.ts` |
| `L2` | Real `RKB-11` PDF + Telegram `multipart/form-data` mock + live `127.0.0.1:8081` smoke (`15 pass, 0 fail`) | Ephemeral Redis + `127.0.0.1:8081` | `tdd/cli.ts verify --layer L2` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `architect` / `planner` only | `evaluateTestsE2eLock` |
