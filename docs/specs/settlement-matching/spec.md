---
title: Settlement Matching & Email Ingest Specification
feature_slug: settlement-matching
target: rkb-chatbot
tier: subfeature
bounded_context: settlement-reconciliation
prd_ref: "PRD.md#us-02-settlement-reconciliation"
approved_dossiers:
  - TECH-009-settlement-matching.md
  - TECH-016-settlement-preprod-and-macrodroid.md
  - TECH-017-pesanan-b2b-schema-settlement-handoff.md
  - TECH-026-email-ingest-dispatch.md
  - TECH-041-settlement-webhook-fast-ack-and-e2e-sla.md
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-07
version: 1.0.4
verified_commit: bd59ef81dc60c7a027ee89e51b8eace717f1b864
last_updated: "2026-12-07"
---
# Living Spec: Settlement Matching & Email Ingest

## 1. Purpose & Architecture Overview

Reconcile exact-nominal `PENDING_PAYMENT` QRIS orders to `PAID` in Redis and Google Sheets within 3 seconds using real-time MacroDroid push notifications (`sp-{trx_id}`), Cloudflare Email Ingest (`workers/src/email-ingest/handler.ts`), or an authenticated Telegram Admin `/settle` fallback (`admin-{order_id}`).

- **`WF-04` (`workflows/wf04-settlement.json`)**: `15` nodes (`<= 25`), `active: false`, `settings.executionTimeout: 45`. `Verify Secret & Body` validates `x-settlement-secret` via SHA-256 `crypto.timingSafeEqual` against `$env.SETTLEMENT_SECRET`, parses integer `amount_paid > 0`, `settlement_ref_id`, and optional `sender_domain` (default `'unknown'`, no allowlist block so `macrodroid.shopeepartner` and `admin.manual` pass).
- **Atomic Settlement Lua CAS, Fast-ACK & Silent Drop**: `Execute Settlement Lua CAS` connects to `$env.REDIS_HOST || 'rkb-redis'` / `$env.REDIS_PORT || 6379` and runs inline `settleLua` (`idemp:settle:{refId}`, `pending_nominal:{amountPaid}`, `order:{id}:status`, `active_codes:{subtotal}`). On `PAID`, `Is Paid Outcome?` (`true`) fans out in parallel to `Respond 200 Settlement` (`< 2,000 ms` Fast-ACK) and asynchronous `Update Pesanan_B2B PAID` -> `Execute WF-05 Delivery`. Unmatched, duplicate, or `EXPIRED` settlements route to `Record Silent Drop Audit` (`auto_refund: false`) and return `HTTP 200`.
- **`Pesanan_B2B`, `WF-05` Handoff & Runner Stability**: `Update Pesanan_B2B PAID` (`onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 3`) uses `$env.PESANAN_B2B_DOC_ID` (`googleApi` SA) and updates both `status: "PAID"` and `status_pesanan: "PAID"`. `Execute WF-05 Delivery` calls `POST ($env.N8N_BASE_URL || 'http://127.0.0.1:5678') + '/webhook/delivery'` with `X-Internal-Secret: $env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`. `docker-compose.preprod.yml` configures `N8N_RUNNERS_ENABLED=true`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, and `N8N_RUNNERS_MAX_CONCURRENCY=5` to prevent Task Runner `Offer expired` drops.
- **Email Ingest (`workers/src/email-ingest/handler.ts`, `workers/src/email-ingest/wrangler.jsonc`)**: Enforces `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`) and `0 < rawSize <= 524288`, parses with `PostalMime`, and calls `dispatchSettlementWebhook(env, payload, traceId, options)` after `parseSettlementEmail`. Defines `env.preprod` (`rkb-email-ingest-worker-preprod`, `workers_dev: true`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Real-Time MacroDroid & Admin `/settle` Reconciliation
- **Actor**: `Android POS (MacroDroid) / Admin / WF-04`
- **Acceptance Scenarios**:
  1. **Given** `pending_nominal:150010` maps to `ORD-100` in `PENDING_PAYMENT` with `now <= expires_at`, **When** MacroDroid POSTs `settlement_ref_id: "sp-159380436468094081"` and `amount_paid: 150010` with valid `$env.SETTLEMENT_SECRET`, **Then** Redis transitions `order:ORD-100:status` atomically to `PAID`, releases code `10`, updates `Pesanan_B2B` (`status` and `status_pesanan`), calls `POST /webhook/delivery` on `WF-05`, and returns `HTTP 200`.
  2. **Given** an invalid `x-settlement-secret` header, **When** `WF-04` processes the request, **Then** it rejects with `HTTP 401` (`RKB_SETTLEMENT_UNAUTHORIZED`) without logging secret values.

### Story 2 (P2): Silent Drop & Audit Logging for Unmatched, Duplicate, or `EXPIRED` Settlements
- **Actor**: `WF-04`
- **Acceptance Scenarios**:
  1. **Given** `idemp:settle:sp-100` already exists or `admin-ORD-100` already settled `ORD-100`, **When** `WF-04` receives a duplicate or delayed retry, **Then** it logs an audit entry (`auto_refund: false`) and returns `HTTP 200` without double-invoicing.
  2. **Given** `amount_paid` has no active `pending_nominal` or the order is `EXPIRED`, **When** `WF-04` runs, **Then** it emits an audit log entry, triggers zero refunds, and returns `HTTP 200`.

### Story 3 (P3): Bounded Email Ingest Dispatch & Spoofed/Oversized Protection
- **Actor**: `Cloudflare Email Worker`
- **Acceptance Scenarios**:
  1. **Given** an email from `ALLOWED_SENDER_DOMAINS` `<= 512 KB`, **When** `handleSettlementEmail` runs, **Then** `PostalMime` parses the settlement and calls `dispatchSettlementWebhook`.
  2. **Given** an untrusted SMTP envelope `message.from` or `rawSize > 524288`, **When** `handleSettlementEmail` runs, **Then** it silent-drops without `message.setReject(...)`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Atomic `PENDING_PAYMENT -> PAID` Reconciliation & `WF-05` Webhook Handoff
`WF-04` SHALL authenticate `x-settlement-secret` via `$env.SETTLEMENT_SECRET` (`timingSafeEqual`), transition `order:{order_id}:status` to `PAID` via Lua CAS, update both `status` and `status_pesanan` in `Pesanan_B2B`, and invoke `WF-05` via `POST /webhook/delivery` with `X-Internal-Secret`.

```gherkin
Scenario: Exact nominal match transitions order to PAID
  Given order "ORD-100" has status "PENDING_PAYMENT" and pending_nominal:150010 expires in the future
  When settlement-matching receives settlement_ref_id "sp-100" for amount_paid 150010 with valid secret
  Then order:ORD-100:status transitions atomically to "PAID"
  And unique code 10 is released from active_codes:150000
  And Pesanan_B2B status and status_pesanan are updated to "PAID"
  And WF-05 is invoked via POST /webhook/delivery
  And the webhook returns HTTP 200
```

### Requirement: [REQ-002] Silent Drop on Unmatched, Duplicate, or `EXPIRED` Settlements
If `settlement_ref_id` is already recorded, no active `PENDING_PAYMENT` order matches `amount_paid`, or the matched order is `EXPIRED` or `CANCELLED`, `WF-04` SHALL record an audit entry (`auto_refund: false`) and return `HTTP 200`.

```gherkin
Scenario Outline: Unmatched or expired settlement triggers silent drop and audit log
  Given a settlement webhook with "<condition>" and valid x-settlement-secret
  When settlement-matching processes the webhook
  Then the response status is 200
  And an immutable structured audit log entry is recorded
  And no order transitions to PAID and no auto-refund is initiated

  Examples:
    | condition                   |
    | duplicate_settlement_ref_id |
    | unmatched_amount_paid       |
    | expired_order_status        |
```

### Requirement: [REQ-003] Bounded Email Ingest Dispatch
`workers/src/email-ingest/handler.ts` SHALL validate `message.from` against `ALLOWED_SENDER_DOMAINS`, enforce `0 < rawSize <= 524288`, parse with `PostalMime`, and dispatch to `WF-04` via `dispatchSettlementWebhook`.

```gherkin
Scenario: Trusted settlement email parses and dispatches to WF-04
  Given an email with envelope sender in "shopee.co.id,shopeepay.co.id,airpay.co.id" and rawSize 4096 bytes
  When handleSettlementEmail processes the message
  Then PostalMime parses the stream within depth and part limits
  And dispatchSettlementWebhook is invoked with the parsed settlement payload
```

### Requirement: [REQ-004] Fast-ACK Settlement Webhook, n8n Task Runner Stability & Preprod E2E Timeouts
`WF-04` (`workflows/wf04-settlement.json`) SHALL invoke `Respond 200 Settlement` immediately after `Is Paid Outcome?` (`true`) before asynchronous `Update Pesanan_B2B PAID` and `Execute WF-05 Delivery` execution (`< 2,000 ms` webhook ACK), `docker-compose.preprod.yml` SHALL configure `N8N_RUNNERS_*` stability parameters to prevent Task Runner `Offer expired` drops, and `tests/e2e/rkb-preprod-e2e.test.ts` SHALL enforce explicit `>= 30000 ms` per-test timeouts (`90000 ms` on Group 1, `30000 ms` on Groups 2–6).

```gherkin
Scenario: Settlement webhook fast-acks before slow WF-05 delivery and E2E enforces >= 30000ms timeouts
  Given WF-04 processes a valid settlement that transitions an order to PAID in Redis
  And docker-compose.preprod.yml configures N8N_RUNNERS_* stability env vars
  When POST /webhook/settlement-matching executes
  Then Respond 200 Settlement returns HTTP 200 in under 2000 ms before WF-05 completes
  And Update Pesanan_B2B PAID and Execute WF-05 Delivery execute asynchronously
  And tests/e2e/rkb-preprod-e2e.test.ts runs preprod test cases with explicit >= 30000 ms timeouts
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `SettlementIdempotency` | `idemp:settle:{settlement_ref_id}` | `absent -> recorded (EX 86400)` | Each `settlement_ref_id` reconciles at most one order |
| `OrderPaymentState` | `order:{order_id}:status` | `PENDING_PAYMENT -> PAID \| CANCELLED \| EXPIRED` | `PAID` is terminal; `EXPIRED` never transitions to `PAID` |

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | MacroDroid / Admin reconciliation & `WF-05` handoff | `< 3,000 ms`, `0` double-fulfillments | `bun test workflows/tests/settlement.test.ts` |
| `SC-002` | Email Worker MIME, size safety & dispatch | `0` OOM crashes, `100%` allowlist enforcement | `bun test workers/tests/email-ingest.test.ts` |
| `SC-003` | `WF-04` node budget & secret hygiene | `15 <= 25` nodes, `active: false`, `0` literal secrets | `mise run validate:workflows:deep` |
| `SC-004` | Fast-ACK settlement response & E2E SLA | `< 2,000 ms` webhook ACK; `>= 30000 ms` E2E test timeouts (`90000 ms` Group 1, `30000 ms` Groups 2–6) | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |

- **Owned Dossiers**:
  - [TECH-009-settlement-matching.md](dossiers/TECH-009-settlement-matching.md)
  - [TECH-016-settlement-preprod-and-macrodroid.md](dossiers/TECH-016-settlement-preprod-and-macrodroid.md)
  - [TECH-017-pesanan-b2b-schema-settlement-handoff.md](dossiers/TECH-017-pesanan-b2b-schema-settlement-handoff.md)
  - [TECH-026-email-ingest-dispatch.md](dossiers/TECH-026-email-ingest-dispatch.md)
  - [TECH-041-settlement-webhook-fast-ack-and-e2e-sla.md](dossiers/TECH-041-settlement-webhook-fast-ack-and-e2e-sla.md)
- **Artifacts**: [rkb-qris-settlement.macro](artifacts/rkb-qris-settlement.macro).
