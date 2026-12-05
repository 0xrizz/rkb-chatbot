---
id: TECH-018
title: "WF-05 Mandatory Resend Email Delivery & Env Contract Alignment"
category: technical-spec
status: accepted
domain: "multi-channel-delivery"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-107"]
supersedes: []
---

# TECH-018: WF-05 Mandatory Resend Email Delivery & Env Contract Alignment

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 8 (`MultiChannelDelivery`), governing issue `RKB-107` extending `TECH-011` (`WF-05`).
  - **Env Contract Audit Finding:** `.env.preprod` and `docker-compose.preprod.yml` currently define `SMTP_HOST`, `SMTP_PORT`, and `SMTP_API_KEY` (no `RESEND_*` or `SMTP_FROM` keys). Meanwhile, `workflows/wf05-delivery.json` (`Send Email via Resend`) posts to `$env.SMTP_API_URL || 'https://api.resend.com/emails'` with `Authorization: 'Bearer ' + $env.SMTP_API_KEY`, and `Record TG & Claim SMTP` hardcodes `from: 'invoice@rkb.local'` and skips email (`skipped_no_email`) whenever `input.customer_email` is empty.
  - `[One-Way Door]` classification: Modifies `workflows/wf05-delivery.json` (and optionally `docker-compose.preprod.yml` env pass-through for `SMTP_FROM` / `PREPROD_FALLBACK_EMAIL`) so Resend email delivery is **mandatory** alongside Telegram `sendDocument` PDF A4 during pre-production review.
- **Explicit Non-Goals (with Rationale):**
  - **Replacing Resend HTTP API with Raw TCP SMTP:** Excluded — *Rationale:* `WF-05` already uses Resend's HTTPS `/emails` JSON API (`$env.SMTP_API_KEY`) with `attachments: [{ filename, content: pdfBase64 }]`, which avoids n8n SMTP credential coupling.
  - **Making Email Failure Block Telegram Delivery:** Excluded — *Rationale:* `TECH-011` invariant requires Telegram `sendDocument` to succeed independently and `Handle SMTP Failure & Audit` to record `audit:delivery:smtp` if Resend rejects.

```mermaid
flowchart LR
    WF05["WF-05 Delivery (20 nodes)"] --> PDF["POST PDF_WORKER_URL/invoice/generate"]
    PDF --> TG["Telegram sendDocument (PDF A4)"]
    TG --> CLAIM["Record TG & Claim SMTP (idemp:fulfill:smtp:{orderId})"]
    CLAIM -->|"Valid customer_email or PREPROD_FALLBACK_EMAIL"| RESEND["POST https://api.resend.com/emails (Bearer SMTP_API_KEY)"]
    RESEND -->|"200 OK"| EMIT["Emit INVOICE_DELIVERED (emailStatus: sent)"]
    RESEND -->|"4xx/5xx"| AUDIT["Handle SMTP Failure & Audit (emailStatus: failed)"]
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Ensure Resend email delivery actually executes during pre-production review even when Telegram `/order` does not supply `customer_email`, by falling back to `$env.PREPROD_FALLBACK_EMAIL` (or `SMTP_FROM` / verified Resend sender).
  2. Replace hardcoded `from: 'invoice@rkb.local'` (which Resend rejects for unverified `.local` domains) with `$env.SMTP_FROM || 'onboarding@resend.dev'` (or verified preprod sender).
  3. Keep `WF-05` within 25 nodes (currently 20 nodes) and preserve `idemp:fulfill:smtp:{orderId}` idempotency.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Keep `invoice@rkb.local` & Skip Empty `customer_email`** | Leave `WF-05` as-is | Zero edits | Resend skips or rejects `.local` sender | **Rejected** — fails mandatory Resend delivery |
| **Option 1: Env-Driven `SMTP_FROM` + `PREPROD_FALLBACK_EMAIL` in `WF-05`** | Use `$env.SMTP_FROM || 'onboarding@resend.dev'` for `from` and `input.customer_email || $env.PREPROD_FALLBACK_EMAIL` for `to` | Zero new nodes (`20` nodes preserved); works for both real customer email and preprod Telegram-only `/order` | Requires `SMTP_FROM` / `PREPROD_FALLBACK_EMAIL` in `docker-compose.preprod.yml` | **Accepted** — minimal, deterministic, Resend-compliant |
| **Option 2: Prompt User for Email in Telegram `/order`** | Add conversational email intake step | Real user email | Expands `WF-02` / `WF-07` scope & node count | **Rejected** — out of Batch 2 scope |

- **Decision Outcome & Consequences:**
  - *Positive:* Every `WF-05` execution in preprod sends both Telegram `sendDocument` (PDF A4) and Resend email with the PDF attachment (`emailStatus: "sent"`), audited via `INVOICE_DELIVERED`.
  - *Negative / Debt:* `docker-compose.preprod.yml` and `.env.preprod` must expose `SMTP_FROM` and `PREPROD_FALLBACK_EMAIL` (and `SMTP_API_URL` if overridden) to `n8n`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf05-delivery.json` and `docker-compose.preprod.yml`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `Init Context & Claim TG Lock` and `Record TG & Claim SMTP` in `workflows/wf05-delivery.json` to resolve `SMTP_FROM` and `PREPROD_FALLBACK_EMAIL`; pass both env vars in `docker-compose.preprod.yml`.
- **Rollback Path:** `git restore workflows/wf05-delivery.json docker-compose.preprod.yml`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /invoice/generate` | Outbound (`WF-05 -> PDF Worker`) | HTTP + `Bearer $env.INVOICE_API_SECRET` | `< 10,000 ms` | `order_id` |
| `POST /bot{token}/sendDocument` | Outbound (`WF-05 -> Telegram`) | `multipart/form-data` (`document` PDF A4) | `< 10,000 ms` | `idemp:fulfill:tg:{orderId}` |
| `POST https://api.resend.com/emails` | Outbound (`WF-05 -> Resend`) | HTTPS JSON + `Bearer $env.SMTP_API_KEY` | `< 10,000 ms` | `idemp:fulfill:smtp:{orderId}` |

### 3.2 Persistence, Cache & Lock Contracts

- **Env Contract (`docker-compose.preprod.yml` -> `n8n`):**
  - `SMTP_API_KEY` (already present in `.env.preprod` & `docker-compose.preprod.yml`)
  - `SMTP_API_URL` (optional; defaults to `https://api.resend.com/emails` in `WF-05`)
  - `SMTP_FROM` (e.g., `onboarding@resend.dev` or verified domain sender)
  - `PREPROD_FALLBACK_EMAIL` (preprod test recipient when `input.customer_email` is empty)
- **Redis Idempotency Keys:**
  - `idemp:fulfill:tg:{orderId}` (`EX 120` claim, `EX 86400` on success)
  - `idemp:fulfill:smtp:{orderId}` (`NX EX 86400` claim; released on Resend failure)

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> PdfCompiled: POST /invoice/generate 200
    PdfCompiled --> TgDelivered: sendDocument 200 (or already sent)
    TgDelivered --> SmtpClaimed: SET idemp:fulfill:smtp:{id} NX
    SmtpClaimed --> EmailSent: Resend 200 OK
    SmtpClaimed --> EmailFailed: Resend 4xx/5xx -> Release Claim & XADD Audit
    EmailSent --> [*]: Emit INVOICE_DELIVERED (sent)
    EmailFailed --> [*]: Emit INVOICE_DELIVERED (failed)
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `TgDelivered -> SmtpClaimed` | `CLAIM_SMTP` | `isValidEmail(customer_email \|\| PREPROD_FALLBACK_EMAIL)` | `SmtpClaimed` | `SET idemp:fulfill:smtp:{orderId} NX EX 86400` |
| `SmtpClaimed -> EmailSent` | `RESEND_200` | Resend API returns `2xx` | `EmailSent` | Emit `INVOICE_DELIVERED` (`emailStatus: "sent"`) |
| `SmtpClaimed -> EmailFailed` | `RESEND_ERR` | Resend API `>= 400` or timeout | `EmailFailed` | Release `idemp:fulfill:smtp:{orderId}`, `XADD audit:delivery:smtp` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-018-resend-email-payload.json",
  "title": "ResendEmailPayload",
  "type": "object",
  "properties": {
    "from": { "type": "string", "minLength": 3 },
    "to": { "type": "array", "items": { "type": "string", "format": "email" }, "minItems": 1, "maxItems": 1 },
    "subject": { "type": "string", "minLength": 1 },
    "html": { "type": "string", "minLength": 1 },
    "attachments": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "filename": { "type": "string", "pattern": "\\.pdf$" },
          "content": { "type": "string", "minLength": 1 }
        },
        "required": ["filename", "content"],
        "unevaluatedProperties": false
      },
      "minItems": 1
    }
  },
  "required": ["from", "to", "subject", "html", "attachments"],
  "unevaluatedProperties": false
}
```

```typescript
export interface ResendAttachment {
  readonly filename: string;
  readonly content: string;
}

export interface ResendEmailPayload {
  readonly from: string;
  readonly to: readonly [string];
  readonly subject: string;
  readonly html: string;
  readonly attachments: readonly ResendAttachment[];
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Resend API | `400`/`422` (`invoice@rkb.local` unverified) | Email rejected | HTTP `400`/`422` | Use `$env.SMTP_FROM \|\| 'onboarding@resend.dev'` |
| Resend API | `429`/`5xx`/timeout | Transient email failure | `Handle SMTP Failure & Audit` | Release `idemp:fulfill:smtp:{orderId}` & `XADD audit:delivery:smtp` |
| Fallback Email | Both `customer_email` & `PREPROD_FALLBACK_EMAIL` empty | Email skipped | `emailStatus = skipped_no_email` | Configure `PREPROD_FALLBACK_EMAIL` in `.env.preprod` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_SMTP_REJECTED` | `422` | No (`4xx`) | Claim released; TG delivery preserved | Fix `SMTP_FROM` or recipient email |
| `RKB_SMTP_TRANSIENT` | `502` | Yes (`5xx`) | Claim released; safe to retry `WF-05` | Retry delivery without duplicating TG message |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `WF-05 -> Resend` | `SMTP_API_KEY` | `POST /emails` with PDF attachment | Logging `SMTP_API_KEY` or `INVOICE_API_SECRET` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unverified `from` domain rejected/spoofed | Configurable `SMTP_FROM` pinned to verified domain or `onboarding@resend.dev` | `L1`/`L2` |
| **Tampering** | Header injection in `customer_email` | `isValidEmail()` rejects whitespace/control chars | `L1` (`workflows/tests/`) |
| **Repudiation** | Silent email failure | `audit:delivery:smtp` + `INVOICE_DELIVERED` event emitted | `L1` |
| **Info Disclosure** | `SMTP_API_KEY` leaked in logs | Never include Authorization header in audit records | `L1` |
| **Denial of Service** | Duplicate email sends on retry | `idemp:fulfill:smtp:{orderId}` `NX EX 86400` lock | `L1`/`L3` |
| **Elevation of Privilege** | Delivery of non-`PAID` order | `Init Context & Claim TG Lock` checks `order:{id}:status == PAID` | `L1` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit `traceId`, `orderId`, `invoiceNumber`, `telegramMessageId`, and `emailStatus`; redact `SMTP_API_KEY` and recipient PII where appropriate.
- **Rollback Triggers:**
  - Revert if `WF-05` exceeds 25 nodes or Telegram `sendDocument` delivery regresses.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-05` MUST send Resend email (`SMTP_API_KEY`) using `$env.SMTP_FROM \|\| 'onboarding@resend.dev'` and `customer_email \|\| $env.PREPROD_FALLBACK_EMAIL` alongside Telegram `sendDocument` PDF A4. | `L1`/`L2` (`bun test`, Resend / mock) | `RKB-107` |
| **INV-02** | `WF-05` MUST preserve `idemp:fulfill:smtp:{orderId}` and non-blocking `Handle SMTP Failure & Audit` behavior. | `L1` (`bun test workflows/tests/`) | `RKB-107` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `WF-05` node count `<= 25` & compose lint | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | `SMTP_FROM` / `PREPROD_FALLBACK_EMAIL` & Resend payload | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-05 -> PDF Worker -> tg-mock + Resend` | Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | `idemp:fulfill:tg:*` & `idemp:fulfill:smtp:*` Redis locks | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end `/settle` -> TG PDF + Resend email | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
