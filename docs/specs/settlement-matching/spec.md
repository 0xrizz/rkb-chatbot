---
title: Settlement Matching & Email Ingest Draft Specification
feature_slug: settlement-matching
target: rkb-chatbot
tier: subfeature
bounded_context: settlement-reconciliation
prd_ref: "PRD.md#us-02-settlement-reconciliation"
approved_dossiers:
  - TECH-016
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-02
version: 1.0.1
verified_commit: 353f96edc5db2fd7be4de246886b91068f1d30a9
last_updated: 2026-12-03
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
Reconcile exact-nominal `PENDING_PAYMENT` QRIS orders to `PAID` in Redis and Google Sheets within 3 seconds using real-time MacroDroid push notifications from the merchant Android POS or an authenticated Telegram Admin manual fallback, while decoupling once-daily Airpay settlement emails into end-of-day audit records.

### Problem Statement
- **Trigger**: A buyer pays a dynamic QRIS invoice on the merchant Android POS, or an operator triggers manual settlement if the POS is offline.
- **Current Behavior**: Airpay Shopee Partner sends only a single End-of-Day (EOD) summary email per day, causing active orders to hit the 30-minute auto-expiry before email settlement arrives. Additionally, the n8n settlement workflow hardcodes dev secrets, Redis hostnames, and uncredentialed Google Sheets IDs without a pre-production invoice handoff.
- **Impact**: Buyers fail to receive timely A4 PDF invoices, orders expire prematurely, and pre-production deployment cannot authenticate or update Staging `Pesanan_B2B`.

### Proposed Solution
Configure MacroDroid on the Android POS to extract integer `amount_paid` and `sp-{trx_id}` from Shopee Partner push notifications and POST to the parameterized `WF-04` webhook with `x-settlement-secret`. Parameterize `WF-04` with `$env.RKB_SETTLEMENT_SECRET`, `$env.REDIS_HOST || 'rkb-redis'`, `$env.PESANAN_B2B_DOC_ID`, Google Sheets SA credentials, and an `executeWorkflow` handoff to `WF-05` on `PAID`. Decouple the Cloudflare Email Worker from real-time `WF-04` invoicing (retaining `eod_audit` parsing and `ALLOWED_SENDER_DOMAINS` parity while deferring `env.preprod` deploy per `ADR-0002`), and support an `ADMIN_CHAT_ID` `/settle` manual fallback (`admin-{order_id}`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Real-Time MacroDroid Settlement & Parameterized `WF-04` Reconciliation
- **Actor**: `Android POS (MacroDroid) & n8n Settlement Matcher (WF-04)`
- **Why this priority**: Meets the `< 3 s` `US-02` real-time settlement SLA before the 30-minute `WF-06` expiry and enables pre-production execution via `$env.*` parameterization.
- **Independent Test**: Trigger `POST /webhook/settlement-matching` with MacroDroid payload (`sp-{trx_id}`, integer `amount_paid`, `sender_domain: "macrodroid.shopeepartner"`) and valid `x-settlement-secret` against L3 Redis (`16379`).
- **Acceptance Scenarios**:
  1. **Given** `pending_nominal:150010` maps to `ORD-100` in `PENDING_PAYMENT` with `now <= expires_at`, **When** MacroDroid POSTs `settlement_ref_id: "sp-159380436468094081"` and `amount_paid: 150010` with `$env.RKB_SETTLEMENT_SECRET`, **Then** Redis transitions `order:ORD-100:status` atomically to `PAID`, releases code `10`, updates `Pesanan_B2B`, triggers `WF-05`, and returns `HTTP 200`.
  2. **Given** an invalid `x-settlement-secret` header, **When** `WF-04` processes the request, **Then** it rejects with `HTTP 401` (`RKB_SETTLEMENT_UNAUTHORIZED`) without logging secret values or mutating state.

### Story 2 (P2): Silent Drop & Audit Logging for Unmatched, Duplicate, or `EXPIRED` Settlements
- **Actor**: `n8n Settlement Matcher (WF-04)`
- **Why this priority**: Prevents retry storms and enforces zero auto-refunds on late, duplicate, or unmatched transfers, including delayed MacroDroid retries after an Admin manual settlement.
- **Independent Test**: Send duplicate `settlement_ref_id`, unknown `amount_paid`, and `EXPIRED` order payloads to `WF-04` and verify `HTTP 200`, zero order mutations, zero auto-refunds, and structured audit log emission.
- **Acceptance Scenarios**:
  1. **Given** `idemp:settle:sp-100` already exists or `admin-ORD-100` already settled `ORD-100`, **When** `WF-04` receives a duplicate or delayed MacroDroid retry, **Then** it logs an audit entry (`auto_refund: false`) and returns `HTTP 200` without double-invoicing.
  2. **Given** `amount_paid` has no active `pending_nominal` or the order is `EXPIRED` (`now > expires_at`), **When** `WF-04` runs, **Then** it emits an immutable audit log entry, triggers zero refunds, and returns `HTTP 200`.

### Story 3 (P3): Email-Ingest EOD Audit Decoupling & Spoofed/Oversized Protection
- **Actor**: `Cloudflare Email Worker & Untrusted Email Sender`
- **Why this priority**: Prevents once-daily Airpay EOD summary emails from triggering delayed real-time `WF-04` invoicing while preserving MIME safety and `ALLOWED_SENDER_DOMAINS` parity.
- **Independent Test**: Pass valid `.eml`, spoofed `message.from`, and `rawSize > 512 * 1024` fixtures to `handleSettlementEmail` in `bun test` and verify `eod_audit` record emission with zero real-time `WF-04` webhook calls.
- **Acceptance Scenarios**:
  1. **Given** an email from `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`) `<= 512 KB`, **When** `email()` runs, **Then** it parses the settlement into an `eod_audit` record without invoking real-time `WF-04` invoicing.
  2. **Given** an untrusted SMTP envelope `message.from` or `rawSize > 524288`, **When** `email()` runs, **Then** it silent-drops without `message.setReject(...)` and without calling `fetch`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: `SET idemp:settle:{settlement_ref_id} 1 NX EX 86400` absorbs webhook retries; `admin-{order_id}` and `sp-{trx_id}` contend safely on `pending_nominal:{amount_paid}`.
- **Auth Failure**: Invalid `x-settlement-secret` at `WF-04` returns `HTTP 401` immediately without logging secrets.
- **Dependency Unavailability**: Fallible n8n HTTP/Redis nodes use `onError: "continueErrorOutput"` wired to `main[1]` with `maxTries <= 5`, `waitBetweenTries <= 5000`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-002] Atomic `PENDING_PAYMENT -> PAID` Reconciliation
When `settlement-matching` receives an authenticated settlement with a new `settlement_ref_id` matching an active `PENDING_PAYMENT` order (`now <= expires_at`), it SHALL transition `order:{order_id}:status` to `PAID` via Lua CAS, release code `k`, update `Pesanan_B2B` via `$env.PESANAN_B2B_DOC_ID`, and trigger `WF-05` within `3000 ms`.

#### Scenario: Exact nominal match transitions order to PAID
```gherkin
Background:
  Given Redis is reachable via REDIS_HOST with noeviction enabled
  And RKB_SETTLEMENT_SECRET and PESANAN_B2B_DOC_ID are configured

Scenario: Exact nominal match transitions order to PAID
  Given order "ORD-100" has status "PENDING_PAYMENT" and pending_nominal:150010 expires in the future
  When settlement-matching receives settlement_ref_id "sp-100" for amount_paid 150010 with valid secret
  Then order:ORD-100:status transitions atomically to "PAID"
  And unique code 10 is released from active_codes:150000
  And Pesanan_B2B is updated and WF-05 invoice fulfillment is triggered
  And the webhook returns HTTP 200
```

### Requirement: [REQ-003] Silent Drop on Unmatched, Duplicate, or `EXPIRED` Settlements
If `settlement_ref_id` is already recorded, no active `PENDING_PAYMENT` order matches `amount_paid`, or the matched order is `EXPIRED` or `CANCELLED`, then `settlement-matching` SHALL write an audit log entry, perform zero auto-refunds or state mutations, and return `HTTP 200`.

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

### Requirement: [REQ-004] MacroDroid Real-Time POS Payload & `WF-04` Pre-Prod Parameterization
When MacroDroid posts a Shopee Partner notification (`sp-{trx_id}`, normalized positive integer `amount_paid`, `sender_domain: "macrodroid.shopeepartner"`), `WF-04` SHALL authenticate via `$env.RKB_SETTLEMENT_SECRET` (`crypto.timingSafeEqual`), log `sender_domain` without an allowlist block, and connect to `$env.REDIS_HOST || 'rkb-redis'`.

#### Scenario: MacroDroid payload settles order using parameterized WF-04
```gherkin
Scenario: MacroDroid payload settles order using parameterized WF-04
  Given WF-04 is configured with $env.RKB_SETTLEMENT_SECRET and $env.REDIS_HOST
  When MacroDroid sends settlement_ref_id "sp-159380436468094081" and amount_paid 15250 with sender_domain "macrodroid.shopeepartner"
  Then WF-04 verifies the secret using timingSafeEqual without logging it
  And WF-04 executes Lua CAS against the parameterized Redis host
  And WF-04 logs sender_domain "macrodroid.shopeepartner" as-is
```

### Requirement: [REQ-005] Telegram `ADMIN_CHAT_ID` Manual Fallback Settlement
When an authorized `ADMIN_CHAT_ID` operator submits `/settle <order_id>` before `WF-06` expiry, `WF-04` SHALL accept `settlement_ref_id: "admin-{order_id}"` with `sender_domain: "admin.manual"`, and any subsequent delayed `sp-{trx_id}` retry SHALL silent-drop without double-invoicing.

#### Scenario: Admin manual settlement prevents delayed MacroDroid double-invoice
```gherkin
Scenario: Admin manual settlement prevents delayed MacroDroid double-invoice
  Given order "ORD-200" is in PENDING_PAYMENT for amount_paid 200015
  When WF-04 processes admin manual settlement "admin-ORD-200" for 200015
  Then order "ORD-200" transitions to PAID and pending_nominal:200015 is deleted
  When a delayed MacroDroid webhook arrives with "sp-999" for amount_paid 200015
  Then WF-04 returns HTTP 200 with outcome "unmatched_nominal" and triggers zero duplicate invoices
```

## MODIFIED Requirements

### Requirement: [REQ-001] Bounded Email Ingest EOD Decoupling & Allowlist Parity
When Cloudflare Email Routing delivers an email, the Email Ingest Worker SHALL validate SMTP envelope `message.from` against `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`), enforce `0 < rawSize <= 524288`, parse once with bounded `PostalMime.parse`, and emit an `eod_audit` record without triggering real-time `WF-04` invoicing.

#### Scenario: Trusted settlement email emits EOD audit record without live WF-04 call
```gherkin
Scenario: Trusted settlement email emits EOD audit record without live WF-04 call
  Given an email with envelope sender in "shopee.co.id,shopeepay.co.id,airpay.co.id" and rawSize 4096 bytes
  When the Email Worker processes the message
  Then PostalMime parses the single-use stream within depth and part limits
  And an eod_audit record is produced without invoking real-time WF-04 invoicing
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `SettlementIdempotency` | `idemp:settle:{settlement_ref_id}` | `absent -> recorded (EX 86400)` | Each `settlement_ref_id` (`sp-{trx_id}` or `admin-{order_id}`) reconciles at most one order |
| `OrderPaymentState` | `order:{order_id}:status` | `PENDING_PAYMENT -> PAID \| CANCELLED \| EXPIRED` | `PAID` is terminal; `EXPIRED` never transitions to `PAID` |
| `EmailIngestEodAudit` | `eod_audit:{settlement_ref_id}` | `parsed -> audited` | Decoupled from real-time `WF-04` invoicing; `env.preprod` deploy deferred |

### State Transition Guardrails
- **Monotonic Transitions**: `EXPIRED` and `CANCELLED` SHALL NOT transition to `PAID`; `PAID` SHALL NOT roll back on downstream delivery errors.
- **No Auto-Refund**: Unmatched or late `EXPIRED` payments are logged for manual operator review only (`auto_refund: false`).

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Real-time MacroDroid reconciliation latency (`T-06`) | `< 3,000 ms` SLA (`< 5,000 ms` deadline) | `L2` / `L3` integration test |
| `SC-002` | Duplicate `settlement_ref_id` & `admin`/`sp` race suppression | `100%` (0 double-fulfillments) | `L3` Redis Lua CAS test |
| `SC-003` | Email Worker MIME, size safety & EOD decoupling | `0` real-time `WF-04` calls & `0` OOM crashes | `bun test` Email Worker suite |
| `SC-004` | `WF-04` `$env.*` parameterization & node budget | `<= 25` nodes, `active: false`, 0 literal secrets | `mise run validate:workflows:deep` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-016-settlement-preprod-and-macrodroid.md` — Real-time MacroDroid settlement, `email-ingest` EOD decoupling, `ADMIN_CHAT_ID` fallback, and `WF-04` `$env.*` parameterization (`[One-Way Door]`, `accepted`).
- **Bounded Surfaces Modified**:
  - `workflows/`: `WF-04` settlement parameterization, `WF-05` `executeWorkflow` handoff, and contract tests.
  - `workers/`: Email Ingest Worker EOD audit decoupling and `ALLOWED_SENDER_DOMAINS` parity.
- **Cross-Boundary Interactions**:
  - Android POS / `WF-02` -> `WF-04`: `POST /webhook/settlement-matching` with `x-settlement-secret` (`crypto.timingSafeEqual`).
  - `WF-04` -> Redis (`rkb_internal`): `$env.REDIS_HOST || 'rkb-redis'` atomic Lua CAS.
  - `WF-04` -> Sheets & `WF-05`: `$env.PESANAN_B2B_DOC_ID` + Google Sheets SA credential + `$env.WF05_DELIVERY_WORKFLOW_ID`.
- **Public-Seam Testing Decisions**:
  - Test `handleSettlementEmail(mockMessage, env, ctx)` in `bun test` with `ReadableStream` `.eml` fixtures and `fetch` spy; test `WF-04` contract and Lua CAS on L3 Redis (`16379`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `pending_nominal:{total_tagihan_idr}` is written atomically at checkout by `TECH-007`.
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is set in pre-production n8n container configuration.

### Open Clarifications (Strictly <= 3 Markers)
None; all domain contracts are resolved in `TECH-016` and `ADR-0002`.

### Out of Scope
- Deploying `workers/src/email-ingest` to `env.preprod` (deferred per `ADR-0002`).
- Modifying Redis Lua CAS scripts (`scripts/lua/**`) or `WF-06` 30-minute expiry TTL.

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Parameterize `WF-04` via `$env.*` and preserve `active: false`. | Commit literal secrets or hardcode `rkb-redis` without fallback. |
| Return `HTTP 200` + audit log on unmatched/`EXPIRED` settlements. | Return `5xx` (causes retry storm) or trigger auto-refunds. |
| Decouple `email-ingest` into `eod_audit` mode. | Trigger real-time `WF-04` invoicing from 1x/day EOD emails. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`, and `approved_dossiers: ["TECH-016"]`.
- [x] `Capability Purpose` is `>= 50` characters without raw file paths.
- [x] User scenarios ordered `P1` -> `P2` -> `P3` with Edge Cases.
- [x] Every requirement uses EARS + RFC 2119 (`<= 500` chars) and matches `#### Scenario:` verbatim.
- [x] `[NEEDS CLARIFICATION: ...]` count is `0`.
- [x] `bun run .agents/scripts/sdd/cli.ts validate --feature settlement-matching --json` ready.

---

## Pre-Production Integration Addendum (`TECH-017`)

- **`Pesanan_B2B` Dual-Column Alignment:** Live `Pesanan_B2B!1:1` contains both `status` and `status_pesanan`; `WF-04` (`Update Pesanan_B2B PAID`) updates both columns to `PAID` before invoking `WF-05`.


## Staging Remediation Addendum (`TECH-026`)

- **`email-ingest` Settlement Dispatch (`TECH-026`):** `handleSettlementEmail` (`workers/src/email-ingest/handler.ts`) invokes `dispatchSettlementWebhook(env, payload, traceId)` after `parseSettlementEmail` succeeds, covered by unit tests and `env.preprod` in `wrangler.jsonc` (live Cloudflare Email Routing deploy remains optional in preprod).
- **MacroDroid Device Macro Artifact:** The Android POS MacroDroid automation profile is versioned at `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`, configured to extract Shopee Partner push notification amounts and `sp-{trx_id}` references and POST to `WF-04` with `x-settlement-secret`.
