---
title: Settlement Matching & Email Ingest Draft Specification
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
  - TECH-055-settlement-prod-cutover.md
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-08
version: 1.0.5
verified_commit: 534e7f65df4e594291f6842a732088b8f503d694
last_updated: 2026-12-08
---
# Living Spec: Settlement Matching & Email Ingest

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/settlement-matching/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/settlement-matching/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature settlement-matching --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Reconcile exact-nominal `PENDING_PAYMENT` QRIS orders to `PAID` in Redis and Google Sheets within 3 seconds using real-time MacroDroid push notifications (`sp-{trx_id}`), Cloudflare Email Ingest (`rkb-email-ingest-worker` receiving `settlement@rkb-chatbot-hobby.my.id`), or an authenticated Telegram Admin `/settle` fallback (`admin-{order_id}`), across both pre-production and production (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`) environments.

### Problem Statement
- **Trigger**: Production cutover of `settlement-matching` from staging (`staging.rkb-chatbot-hobby.my.id` / `docker-compose.preprod.yml`) to production (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` / `docker-compose.prod.yml` / `rkb-email-ingest-worker`).
- **Current Behavior**: The living spec documents `docker-compose.preprod.yml` and `env.preprod`, while the MacroDroid artifact still hardcodes `https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching` and references `.env.preprod`. Meanwhile, `workers/src/email-ingest/wrangler.jsonc`, `workflows/wf04-settlement.json`, and `docker-compose.prod.yml` already carry production configuration.
- **Impact**: Android POS (MacroDroid) settlements would hit the staging host instead of production `WF-04`, and production Email Ingest / `docker-compose.prod.yml` parity is unverified in the living spec.

### Proposed Solution
Retain all existing preprod reconciliation behavior (`WF-04`, `WF-05` handoff, Lua CAS, Email Ingest allowlist/size bounds, Fast-ACK `< 2,000 ms`) while migrating the MacroDroid artifact and spec contracts to the production ingress (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`), `rkb-email-ingest-worker` (`workers_dev: false`, `settlement@rkb-chatbot-hobby.my.id`), and `docker-compose.prod.yml` (`N8N_RUNNERS_*` and `$env.*` parity).

- **`WF-04` (`workflows/wf04-settlement.json`)**: `15` nodes (`<= 25`), `active: false`, `settings.executionTimeout: 45`. `Verify Secret & Body` validates `x-settlement-secret` via SHA-256 `crypto.timingSafeEqual` against `$env.SETTLEMENT_SECRET`, parses integer `amount_paid > 0`, `settlement_ref_id`, and optional `sender_domain` (default `'unknown'`, no allowlist block so `macrodroid.shopeepartner` and `admin.manual` pass).
- **Atomic Settlement Lua CAS, Fast-ACK & Silent Drop**: `Execute Settlement Lua CAS` connects to `$env.REDIS_HOST || 'rkb-redis'` / `$env.REDIS_PORT || 6379` and runs inline `settleLua` (`idemp:settle:{refId}`, `pending_nominal:{amountPaid}`, `order:{id}:status`, `active_codes:{subtotal}`). On `PAID`, `Is Paid Outcome?` (`true`) fans out in parallel to `Respond 200 Settlement` (`< 2,000 ms` Fast-ACK) and asynchronous `Update Pesanan_B2B PAID` -> `Execute WF-05 Delivery`. Unmatched, duplicate, or `EXPIRED` settlements route to `Record Silent Drop Audit` (`auto_refund: false`) and return `HTTP 200`.
- **`Pesanan_B2B`, `WF-05` Handoff & Runner Stability**: `Update Pesanan_B2B PAID` (`onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 3`) uses `$env.PESANAN_B2B_DOC_ID` (`googleApi` SA) and updates both `status: "PAID"` and `status_pesanan: "PAID"`. `Execute WF-05 Delivery` calls `POST ($env.N8N_BASE_URL || 'http://127.0.0.1:5678') + '/webhook/delivery'` with `X-Internal-Secret: $env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`. Both `docker-compose.preprod.yml` and `docker-compose.prod.yml` configure `N8N_RUNNERS_ENABLED=true`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, and `N8N_RUNNERS_MAX_CONCURRENCY=5` to prevent Task Runner `Offer expired` drops.
- **Email Ingest (`workers/src/email-ingest/handler.ts`, `workers/src/email-ingest/wrangler.jsonc`)**: Enforces `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`) and `0 < rawSize <= 524288`, parses with `PostalMime`, and calls `dispatchSettlementWebhook(env, payload, traceId, options)` after `parseSettlementEmail`. Top-level production deploys as `rkb-email-ingest-worker` (`workers_dev: false`, `observability.enabled: true`) bound to `settlement@rkb-chatbot-hobby.my.id`, while preserving `env.preprod` (`rkb-email-ingest-worker-preprod`, `workers_dev: true`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Real-Time MacroDroid & Admin `/settle` Reconciliation
- **Actor**: `Android POS (MacroDroid) / Admin / WF-04`
- **Why this priority**: Core revenue reconciliation path; MacroDroid must target production `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` with rotated `SETTLEMENT_SECRET` so live QRIS payments settle within 3 seconds.
- **Independent Test**: `bun test workflows/tests/settlement.test.ts` and MacroDroid artifact JSON contract assertions.
- **Acceptance Scenarios**:
  1. **Given** `pending_nominal:150010` maps to `ORD-100` in `PENDING_PAYMENT` with `now <= expires_at`, **When** MacroDroid POSTs `settlement_ref_id: "sp-159380436468094081"` and `amount_paid: 150010` to `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` with valid `$env.SETTLEMENT_SECRET`, **Then** Redis transitions `order:ORD-100:status` atomically to `PAID`, releases code `10`, updates `Pesanan_B2B` (`status` and `status_pesanan`), calls `POST /webhook/delivery` on `WF-05`, and returns `HTTP 200`.
  2. **Given** an invalid `x-settlement-secret` header, **When** `WF-04` processes the request, **Then** it rejects with `HTTP 401` (`RKB_SETTLEMENT_UNAUTHORIZED`) without logging secret values.

### Story 2 (P2): Silent Drop & Audit Logging for Unmatched, Duplicate, or `EXPIRED` Settlements
- **Actor**: `WF-04`
- **Why this priority**: Prevents double-invoicing and unintended refunds on duplicate webhooks, manual `/settle` races, or expired orders.
- **Independent Test**: `bun test workflows/tests/settlement.test.ts` covering duplicate, unmatched, and expired inputs.
- **Acceptance Scenarios**:
  1. **Given** `idemp:settle:sp-100` already exists or `admin-ORD-100` already settled `ORD-100`, **When** `WF-04` receives a duplicate or delayed retry, **Then** it logs an audit entry (`auto_refund: false`) and returns `HTTP 200` without double-invoicing.
  2. **Given** `amount_paid` has no active `pending_nominal` or the order is `EXPIRED`, **When** `WF-04` runs, **Then** it emits an audit log entry, triggers zero refunds, and returns `HTTP 200`.

### Story 3 (P3): Bounded Production Email Ingest Dispatch & Spoofed/Oversized Protection
- **Actor**: `Cloudflare Email Worker (rkb-email-ingest-worker)`
- **Why this priority**: Secondary email settlement channel for `settlement@rkb-chatbot-hobby.my.id` with strict MIME/size safety and production `workers_dev: false` posture.
- **Independent Test**: `bun test workers/tests/email-ingest.test.ts` and `bun test workers/tests/prod-wrangler-config.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** an email to `settlement@rkb-chatbot-hobby.my.id` from `ALLOWED_SENDER_DOMAINS` `<= 512 KB`, **When** `handleSettlementEmail` runs in `rkb-email-ingest-worker`, **Then** `PostalMime` parses the settlement and calls `dispatchSettlementWebhook` targeting `SETTLEMENT_WEBHOOK_URL` (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`).
  2. **Given** an untrusted SMTP envelope `message.from` or `rawSize > 524288`, **When** `handleSettlementEmail` runs, **Then** it silent-drops without `message.setReject(...)`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: Concurrent MacroDroid + Email Ingest + Admin `/settle` deliveries for the same order are serialized by `idemp:settle:{refId}` and `order:{order_id}:status` Lua CAS (`PAID` is terminal).
- **Dependency Unavailability**: If `Pesanan_B2B` or `WF-05` is transiently slow or failing, `WF-04` still returns Fast-ACK `HTTP 200` within `< 2,000 ms` and retries `Update Pesanan_B2B PAID` (`maxTries: 3`).
- **Malformed or Invalid Secret**: Missing or mismatched `x-settlement-secret` fails closed with `HTTP 401` (`RKB_SETTLEMENT_UNAUTHORIZED`) and zero Redis state mutation.
- **Staging URL Leakage**: Production MacroDroid artifact (`docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`) MUST NOT reference `staging.rkb-chatbot-hobby.my.id` or `.env.preprod`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Atomic `PENDING_PAYMENT -> PAID` Reconciliation & `WF-05` Webhook Handoff
`WF-04` SHALL authenticate `x-settlement-secret` via `$env.SETTLEMENT_SECRET` (`timingSafeEqual`), transition `order:{order_id}:status` to `PAID` via Lua CAS, update both `status` and `status_pesanan` in `Pesanan_B2B`, and invoke `WF-05` via `POST /webhook/delivery` with `X-Internal-Secret`.

#### Scenario: Exact nominal match transitions order to PAID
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

#### Scenario: Unmatched or expired settlement triggers silent drop and audit log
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

### Requirement: [REQ-003] Bounded Production Email Ingest Dispatch (`rkb-email-ingest-worker`)
`workers/src/email-ingest/handler.ts` SHALL validate `message.from` against `ALLOWED_SENDER_DOMAINS`, enforce `0 < rawSize <= 524288`, parse with `PostalMime`, and dispatch to production `WF-04` (`SETTLEMENT_WEBHOOK_URL`) via `dispatchSettlementWebhook`, deployed as `rkb-email-ingest-worker` (`workers_dev: false`) bound to `settlement@rkb-chatbot-hobby.my.id`.

#### Scenario: Trusted settlement email parses and dispatches to WF-04
```gherkin
Scenario: Trusted settlement email parses and dispatches to WF-04
  Given an email to "settlement@rkb-chatbot-hobby.my.id" with envelope sender in "shopee.co.id,shopeepay.co.id,airpay.co.id" and rawSize 4096 bytes
  When handleSettlementEmail processes the message
  Then PostalMime parses the stream within depth and part limits
  And dispatchSettlementWebhook is invoked with the parsed settlement payload
```

## MODIFIED Requirements

### Requirement: [REQ-004] Fast-ACK Settlement Webhook, Production Runner Stability & MacroDroid Production Cutover
`WF-04` (`workflows/wf04-settlement.json`) SHALL invoke `Respond 200 Settlement` immediately after `Is Paid Outcome?` (`true`) before asynchronous `Update Pesanan_B2B PAID` and `Execute WF-05 Delivery` (`< 2,000 ms` ACK); `docker-compose.prod.yml` and `docker-compose.preprod.yml` SHALL configure `N8N_RUNNERS_*` stability parameters; and `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` SHALL target `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` instead of `https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching`.

#### Scenario: Production MacroDroid artifact and docker-compose.prod.yml target production settlement ingress
```gherkin
Scenario: Production MacroDroid artifact and docker-compose.prod.yml target production settlement ingress
  Given WF-04 processes a valid settlement that transitions an order to PAID in Redis
  And docker-compose.prod.yml configures N8N_RUNNERS_* stability env vars
  And rkb-qris-settlement.macro targets "https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching"
  When POST /webhook/settlement-matching executes
  Then Respond 200 Settlement returns HTTP 200 in under 2000 ms before WF-05 completes
  And Update Pesanan_B2B PAID and Execute WF-05 Delivery execute asynchronously
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `SettlementIdempotency` | `idemp:settle:{settlement_ref_id}` | `absent -> recorded (EX 86400)` | Each `settlement_ref_id` reconciles at most one order |
| `OrderPaymentState` | `order:{order_id}:status` | `PENDING_PAYMENT -> PAID \| CANCELLED \| EXPIRED` | `PAID` is terminal; `EXPIRED` never transitions to `PAID` |

### State Transition Guardrails
- **Monotonic Transitions**: `PAID`, `CANCELLED`, and `EXPIRED` are terminal; `EXPIRED` orders SHALL NOT transition back to `PAID`.
- **Ownership & Leases**: `idemp:settle:{settlement_ref_id}` MUST carry an explicit `EX 86400` TTL.
- **Auditability**: Every unmatched, duplicate, or expired settlement MUST emit a structured audit log (`auto_refund: false`).

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | MacroDroid / Admin reconciliation & `WF-05` handoff | `< 3,000 ms`, `0` double-fulfillments | `bun test workflows/tests/settlement.test.ts` |
| `SC-002` | Email Worker MIME, size safety & prod Wrangler config | `0` OOM crashes, `workers_dev: false`, `100%` allowlist enforcement | `bun test workers/tests/email-ingest.test.ts` & `workers/tests/prod-wrangler-config.test.ts` |
| `SC-003` | `WF-04` node budget & secret hygiene | `15 <= 25` nodes, `active: false`, `0` literal secrets | `mise run validate:workflows:deep` |
| `SC-004` | Fast-ACK settlement response & MacroDroid prod URL parity | `< 2,000 ms` webhook ACK; `0` `staging.rkb-chatbot-hobby.my.id` URLs in `rkb-qris-settlement.macro` | `bun test workers/tests/email-ingest.test.ts` & `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-009-settlement-matching.md` — Core atomic settlement Lua CAS and silent-drop contract
  - `dossiers/TECH-016-settlement-preprod-and-macrodroid.md` — Preprod parameterization, Admin `/settle`, and initial MacroDroid spec
  - `dossiers/TECH-017-pesanan-b2b-schema-settlement-handoff.md` — `Pesanan_B2B` dual-column `PAID` update and `WF-05` handoff
  - `dossiers/TECH-026-email-ingest-dispatch.md` — Email Ingest MIME parsing and `dispatchSettlementWebhook` wiring
  - `dossiers/TECH-041-settlement-webhook-fast-ack-and-e2e-sla.md` — `WF-04` Fast-ACK `< 2,000 ms` and `N8N_RUNNERS_*` stability
  - `dossiers/TECH-055-settlement-prod-cutover.md` — Production cutover (`rkb-email-ingest-worker`, `settlement@rkb-chatbot-hobby.my.id`, `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`, `docker-compose.prod.yml`, MacroDroid prod artifact)
- **Bounded Surfaces Modified**:
  - `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`: Production webhook URL (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`) and `.env.prod` secret guidance
  - `workers/tests/email-ingest.test.ts`: Production `rkb-email-ingest-worker` Wrangler and MacroDroid/prod contract parity assertions
- **Cross-Boundary Interactions**:
  - MacroDroid / Cloudflare Email Routing (`settlement@rkb-chatbot-hobby.my.id`) -> Cloudflare Tunnel -> `WF-04` (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`)
  - `WF-04` -> `rkb-redis` (`rkb_internal`, Lua CAS) -> `Pesanan_B2B` (`googleApi`) & `WF-05` (`/webhook/delivery`)
- **Public-Seam Testing Decisions**:
  - Verify `rkb-email-ingest-worker` production config (`workers_dev: false`) and Email Routing dispatch via `workers/tests/email-ingest.test.ts` and `workers/tests/prod-wrangler-config.test.ts`.
  - Verify `WF-04` webhook contract via `workflows/tests/settlement.test.ts` and `mise run validate:workflows:deep`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `workflows/wf04-settlement.json`, `workers/src/email-ingest/wrangler.jsonc`, `workers/src/email-ingest/handler.ts`, and `docker-compose.prod.yml` already implement production parameterization via `$env.*` and top-level `workers_dev: false` and require zero code changes.
- Cloudflare Tunnel (`n8n.rkb-chatbot-hobby.my.id -> http://n8n:5678`) and Email Routing (`settlement@rkb-chatbot-hobby.my.id -> rkb-email-ingest-worker`) are provisioned per `prod-runtime` (`TECH-049`).

### Open Clarifications (Strictly <= 3 Markers)
None. All production cutover questions are resolved in `TECH-055-settlement-prod-cutover.md`.

### Out of Scope
- `docs/guide/` documentation updates (explicitly deferred per Q1).
- Modifying `workflows/wf04-settlement.json`, `workers/src/email-ingest/handler.ts`, `workers/src/email-ingest/wrangler.jsonc`, or `docker-compose.prod.yml` (already production-ready).
- Auto-refunds on unmatched/expired settlements (`auto_refund: false`).
