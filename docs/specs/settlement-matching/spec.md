---
title: Settlement Matching & Email Ingest Draft Specification
feature_slug: settlement-matching
target: rkb-chatbot
tier: subfeature
bounded_context: settlement-reconciliation
prd_ref: "PRD.md#us-02-settlement-reconciliation"
approved_dossiers: []
status: living
author: Architect Subagent
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.0
verified_commit: 7de098303a41a107a909536cc8cef85851c06f50
last_updated: 2026-12-01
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
Ingest merchant QRIS settlement notification emails via Cloudflare Email Routing, parse payment amounts and reference IDs safely, and reconcile exact-nominal `PENDING_PAYMENT` orders to `PAID` in Redis and Google Sheets without manual verification or automated refunds.

### Problem Statement
- **Trigger**: A buyer pays a dynamic QRIS invoice and the merchant acquires a settlement notification email (e.g., ShopeePay/Airpay).
- **Current Behavior**: Manual reconciliation delays order fulfillment, while naive email handlers risk spoofing via MIME headers, OOM crashes on oversized emails, retry storms on unmatched amounts, or unauthorized refunds on expired orders.
- **Impact**: Legitimate buyers wait for invoices, or forged/expired emails corrupt order state.

### Proposed Solution
Use a Cloudflare Email Worker (`postal-mime`, `<= 512 KB`, envelope `message.from` allowlist) forwarding parsed `{ amount_paid, settlement_ref_id }` with `X-Settlement-Secret` to an n8n `settlement-matching` webhook. n8n deduplicates `settlement_ref_id`, resolves `pending_nominal:{amount_paid}` in O(1), atomically transitions `PENDING_PAYMENT -> PAID` via Redis Lua CAS (`< 3,000 ms` SLA), releases the unique code via score-guarded `ZREM`, updates `Pesanan_B2B`, and returns `HTTP 200` silent drop plus structured audit log on unmatched or `EXPIRED` orders without auto-refund.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Verified Email Ingest & `PENDING_PAYMENT -> PAID` Reconciliation
- **Actor**: `Cloudflare Email Worker & n8n Settlement Matcher`
- **Why this priority**: Automating `PENDING_PAYMENT -> PAID` transitions on exact-nominal settlements is the core revenue-confirmation loop of `US-02`.
- **Independent Test**: Invoke `handleSettlementEmail` in `bun test` with a valid `.eml` fixture and `fetch` spy, then trigger n8n `settlement-matching` against L3 Redis (`16379`) with an active `PENDING_PAYMENT` order.
- **Acceptance Scenarios**:
  1. **Given** an email from an allowed SMTP envelope domain `<= 512 KB` containing `amount_paid = 150010` and `settlement_ref_id = "REF-001"`, **When** the Email Worker parses it, **Then** it POSTs the payload with `X-Settlement-Secret` to n8n via `ctx.waitUntil`.
  2. **Given** `pending_nominal:150010` maps to `ORD-100` in `PENDING_PAYMENT` with `now <= expires_at`, **When** n8n `settlement-matching` receives the verified webhook, **Then** Redis transitions `order:ORD-100:status` atomically to `PAID`, releases code `10`, updates `Pesanan_B2B`, triggers fulfillment, and returns `HTTP 200`.

### Story 2 (P2): Silent Drop & Audit Logging for Unmatched, Duplicate, or `EXPIRED` Settlements
- **Actor**: `n8n Settlement Matcher`
- **Why this priority**: Prevents Cloudflare retry storms and enforces the strict no-auto-refund policy on late or unmatched transfers.
- **Independent Test**: Send duplicate `settlement_ref_id`, unknown `amount_paid`, and `EXPIRED` order payloads to `settlement-matching` and verify `HTTP 200`, zero order mutations, zero auto-refunds, and structured audit log emission.
- **Acceptance Scenarios**:
  1. **Given** `idemp:settle:REF-001` already exists, **When** `settlement-matching` receives `"REF-001"` again, **Then** it logs an idempotent skip and returns `HTTP 200` without mutating state.
  2. **Given** `amount_paid` has no active `pending_nominal` or the order is `EXPIRED` (`now > expires_at`), **When** `settlement-matching` runs, **Then** it emits an immutable audit log entry, triggers zero refunds or customer messages, and returns `HTTP 200`.

### Story 3 (P3): Spoofed Sender & Oversized/Malformed MIME Protection
- **Actor**: `Untrusted Email Sender`
- **Why this priority**: Protects the Worker isolate from backscatter bounces, MIME header spoofing, and memory exhaustion.
- **Independent Test**: Pass spoofed `message.from`, `rawSize > 512 * 1024`, or deeply nested MIME fixtures to `handleSettlementEmail` in `bun test` and verify silent drop (`return` without `setReject` or webhook `fetch`).
- **Acceptance Scenarios**:
  1. **Given** an email whose SMTP envelope `message.from` is not in `ALLOWED_SENDER_DOMAINS`, **When** `email()` runs, **Then** it silent-drops without `message.setReject(...)` and without calling `fetch`.
  2. **Given** `message.rawSize > 512 * 1024` or `postal-mime` throws `EMAXNESTINGDEPTH`, **When** `email()` runs, **Then** it logs a structured JSON error and silent-drops.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: `SET idemp:settle:{settlement_ref_id} 1 NX EX 86400` absorbs webhook or email retries.
- **Auth Failure**: Invalid `X-Settlement-Secret` at n8n ingress returns `HTTP 401` immediately.
- **Dependency Unavailability**: Fallible n8n HTTP/Redis nodes use `onError: "continueErrorOutput"` wired to `main[1]` with `maxTries <= 5`, `waitBetweenTries <= 5000`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Bounded Email Ingest & Envelope Allowlist
When Cloudflare Email Routing delivers an email, the Email Ingest Worker SHALL validate SMTP envelope `message.from`, enforce `0 < rawSize <= 524288`, parse once with bounded `PostalMime.parse`, and POST `{ amount_paid, settlement_ref_id }` with `X-Settlement-Secret` via `ctx.waitUntil`.

#### Scenario: Trusted settlement email is parsed and forwarded
```gherkin
Background:
  Given the Email Ingest Worker is configured with ALLOWED_SENDER_DOMAINS and SETTLEMENT_SECRET

Scenario: Trusted settlement email is parsed and forwarded
  Given an email with envelope sender in ALLOWED_SENDER_DOMAINS and rawSize 4096 bytes
  When the Email Worker processes the message
  Then PostalMime parses the single-use stream within depth and part limits
  And ctx.waitUntil dispatches a POST with X-Settlement-Secret containing amount_paid and settlement_ref_id
```

### Requirement: [REQ-002] Atomic `PENDING_PAYMENT -> PAID` Reconciliation
When `settlement-matching` receives an authenticated settlement with a new `settlement_ref_id` matching an active `PENDING_PAYMENT` order (`now <= expires_at`), it SHALL transition `order:{order_id}:status` to `PAID` via Lua CAS, release code `k`, update `Pesanan_B2B`, and trigger fulfillment within `3000 ms`.

#### Scenario: Exact nominal match transitions order to PAID
```gherkin
Scenario: Exact nominal match transitions order to PAID
  Given order "ORD-100" has status "PENDING_PAYMENT" and pending_nominal:150010 expires in the future
  When settlement-matching receives settlement_ref_id "REF-100" for amount_paid 150010 with valid secret
  Then order:ORD-100:status transitions atomically to "PAID"
  And unique code 10 is released from active_codes:150000
  And Pesanan_B2B is updated and invoice fulfillment is triggered
  And the webhook returns HTTP 200
```

### Requirement: [REQ-003] Silent Drop on Unmatched, Duplicate, or `EXPIRED` Settlements
If `settlement_ref_id` is already recorded, no active `PENDING_PAYMENT` order matches `amount_paid`, or the matched order is `EXPIRED` or `CANCELLED`, then `settlement-matching` SHALL write an audit log entry, perform zero auto-refunds or state mutations, and return `HTTP 200`.

#### Scenario: Unmatched or expired settlement triggers silent drop and audit log
```gherkin
Scenario Outline: Unmatched or expired settlement triggers silent drop and audit log
  Given a settlement webhook with "<condition>" and valid X-Settlement-Secret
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

## MODIFIED Requirements
None.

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
- **Monotonic Transitions**: `EXPIRED` and `CANCELLED` SHALL NOT transition to `PAID`; `PAID` SHALL NOT roll back on downstream delivery errors.
- **No Auto-Refund**: Unmatched or late `EXPIRED` payments are logged for manual operator review only.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Reconciliation latency (`T-06`) | `< 3,000 ms` SLA (`< 5,000 ms` deadline) | `L2` / `L3` integration test |
| `SC-002` | Duplicate `settlement_ref_id` suppression | `100%` (0 double-fulfillments) | `L3` Redis CAS test |
| `SC-003` | Email Worker MIME & size safety | `0` uncaught `postal-mime` / `> 512 KB` crashes | `bun test` Email Worker suite |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-009-settlement-matching.md` — Email Ingest Worker (`postal-mime`) + n8n `settlement-matching` (`[One-Way Door]`, `proposed` pending human sign-off).
- **Bounded Surfaces Modified**:
  - `workers/`: Email Ingest Worker (`email()` handler + `postal-mime` parser).
  - `scripts/lua/`: Atomic `PENDING_PAYMENT -> PAID` Lua CAS + code release.
  - `workflows/`: n8n `settlement-matching` workflow (`WF-04`).
- **Public-Seam Testing Decisions**:
  - Unit-test `handleSettlementEmail(mockMessage, env, ctx)` in `bun test` with `ReadableStream` `.eml` fixtures and `fetch` spy; test Lua CAS on L3 Redis (`16379`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `pending_nominal:{total_tagihan_idr}` is written atomically at checkout by `TECH-007`.
- `workflows/` error handling follows `onError: "continueErrorOutput"` -> `main[1]`.

### Open Clarifications (Strictly <= 3 Markers)
1. `[NEEDS CLARIFICATION: Provide verified ShopeePay/Airpay .eml fixtures and the exact ALLOWED_SENDER_DOMAINS list before Phase 2 regex/parser implementation.]`

### Out of Scope
- Unique code allocation (`TECH-007`) and dynamic QRIS generation (`TECH-008`).
- PDF compilation and Telegram/SMTP invoice delivery (`TECH-010`, `TECH-011`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Validate SMTP envelope `message.from` and buffer `message.raw` once. | Trust MIME `parsed.from` or call `message.setReject(...)`. |
| Return `HTTP 200` + audit log on unmatched/`EXPIRED` settlements. | Return `5xx` (causes retry storm) or trigger auto-refunds. |
| Enforce `maxNestingDepth: 16`, `maxHeadersSize: 65536`, `maxPartCount: 32`. | Parse unbounded emails (`> 512 KB`). |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters without raw file paths.
- [x] User scenarios ordered `P1` -> `P2` -> `P3` with Edge Cases.
- [x] Every requirement uses EARS + RFC 2119 (`<= 500` chars) and matches `#### Scenario:` verbatim.
- [x] `[NEEDS CLARIFICATION: ...]` count is `<= 3`.
- [ ] `approved_dossiers` populated and `status: resolved` on Phase 1/2 tickets before graduation.
