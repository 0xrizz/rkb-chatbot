---
title: "Multi-Channel Invoice Delivery Living Specification"
feature_slug: multi-channel-delivery
target: rkb-chatbot
tier: subfeature
bounded_context: DocumentFulfillment
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-011-multi-channel-delivery.md
  - TECH-018-wf05-mandatory-resend-delivery.md
  - TECH-019-delivery-preprod-wiring.md
  - TECH-033-shipping-address-delivery-forwarding.md
status: living
author: architect
created_date: 2026-12-02
version: 1.0.4
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Multi-Channel Invoice Delivery

---

## 1. Purpose & Problem Framing

### Capability Purpose
Deliver compiled A4 PDF invoices to settled B2B customers over Telegram as the mandatory primary channel and over Resend transactional email as an optional secondary channel (mandatory when a valid email or `PREPROD_FALLBACK_EMAIL` is configured), forwarding `customer_email`, `shipping_address`, and optional `grind_size` from `order:${orderId}:meta` across `WF-04` -> `WF-05` -> `PDF Worker` while keeping channel failures strictly isolated so settled `PAID` order state stays final.

### Problem Statement
- **Trigger**: A settled `PAID` order invokes `WF-05` (`workflows/wf05-delivery.json`) via authenticated internal webhook (`POST /webhook/delivery`) or sub-workflow trigger to compile and deliver its PDF invoice.
- **Historical Gap**: Prior `WF-05` revisions hardcoded local endpoints/secrets, omitted `shipping_address` forwarding from `order:${orderId}:meta` into `InvoiceGenerateRequest` and Resend HTML emails, and lacked `filesystem-v2` binary buffer compatibility and pre-production Resend delivery wiring.
- **Impact**: Paid B2B invoices and confirmation emails must consistently authenticate over HTTPS, propagate `customer_email`, `shipping_address`, and optional `grind_size`, isolate Resend failures from Telegram/PAID finality, and avoid stale retry loops on non-retryable `4xx` responses.

### Proposed Solution
Orchestrate `WF-05` (`24` nodes `<= 25`, `active: false`, `executionTimeout: 45`) resolving `$env.PDF_WORKER_URL`, `$env.INVOICE_API_SECRET`, `$env.TELEGRAM_API_BASE`, `$env.TELEGRAM_BOT_TOKEN`, `$env.SMTP_API_KEY`, `$env.SMTP_API_URL`, `$env.SMTP_FROM`, `$env.PREPROD_FALLBACK_EMAIL`, `$env.REDIS_HOST`, and `$env.REDIS_PORT` with local dev fallbacks. Persist `errctx:exec:{$execution.id}` (`EX 3600`), claim `idemp:fulfill:tg:{orderId}` (`NX EX 120` -> `EX 86400`), forward `shipping_address` and optional `grind_size` into `InvoiceGenerateRequest` and Resend HTML email, fetch raw PDF bytes in memory (`filesystem-v2` compatible), dispatch Telegram `sendDocument` (`multipart/form-data`, `parse_mode: "HTML"`), optionally/mandatorily dispatch Resend HTTPS email, release channel claims via token-checked Lua `DEL` on failure, and emit `INVOICE_DELIVERED` solely as a Domain Event.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Mandatory Telegram PDF Delivery & Pre-Production Endpoint Wiring
- **Actor**: `WF-05 Fulfillment Orchestrator`
- **Why this priority**: Telegram is the primary conversational channel for every B2B buyer; PDF fetch and Telegram dispatch must authenticate and route over HTTPS in `env.preprod` while preserving local mock parity.
- **Independent Test**: Execute `WF-05` against `/invoice/generate`, the in-process `Bun.serve` Telegram `multipart/form-data` mock, and live `tg-mock` (`127.0.0.1:8081`) with `$env.*` parameters and special-character customer names (`&`, `<`, `>`).
- **Acceptance Scenarios**:
  1. **Given** a `PAID` order (`order_status === "PAID"`), **When** `WF-05` fetches `$env.PDF_WORKER_URL` with `Bearer $env.INVOICE_API_SECRET` and dispatches `$env.TELEGRAM_API_BASE/bot$env.TELEGRAM_BOT_TOKEN/sendDocument`, **Then** Telegram receives `multipart/form-data` with `invoice-{orderId}.pdf`, `parse_mode: "HTML"`, and escaped caption (`<= 1024` chars).
  2. **Given** `customer_email` is `null` or malformed (and `PREPROD_FALLBACK_EMAIL` is unset), **When** Telegram `sendDocument` succeeds, **Then** Resend is bypassed cleanly with `emailStatus: "skipped_no_email"` and `INVOICE_DELIVERED` is emitted.

### Story 2 (P1): End-to-End `shipping_address` Forwarding & Rendering (`TECH-033`)
- **Actor**: `WF-04 Settlement` / `WF-05 Delivery` / `PDF Worker`
- **Why this priority**: Fulfills `[REQ-027-07]` B2B invoice completeness without breaking legacy orders that lack `shipping_address`.
- **Independent Test**: `(cd workers && bun test)` and `(cd workflows && bun test tests/delivery.test.ts)`.
- **Acceptance Scenarios**:
  1. **Given** `order:${orderId}:meta` contains `shipping_address: "Jl. Argopuro No. 12, Jember"`, **When** `WF-04` settles and invokes `WF-05`, **Then** `WF-05` forwards `shipping_address` to `InvoiceGenerateRequest` and renders it in both the PDF invoice and Resend email HTML.
  2. **Given** `shipping_address` is absent or empty in a legacy payload, **When** `PDF Worker` generates the invoice, **Then** it remains backward-compatible and renders cleanly without throwing.

### Story 3 (P2): Optional Resend Email & Non-Blocking SMTP Failure
- **Actor**: `B2B Customer with Email`
- **Why this priority**: B2B buyers with accounting emails expect a copy, but Resend outages (`429`/`5xx`) or auth errors must never block Telegram or roll back `PAID`.
- **Independent Test**: Run `bun test workflows/tests/delivery.test.ts` with Telegram healthy and the local `Bun.serve` Resend mock returning `503`; verify Telegram succeeds, `PAID` remains unchanged, `idemp:fulfill:smtp:{orderId}` releases via Lua CAS for partial retry, and `INVOICE_DELIVERED` emits with `emailStatus: "failed"` + `audit`.
- **Acceptance Scenarios**:
  1. **Given** a valid `customer_email`, **When** Resend (`$env.SMTP_API_URL || 'https://api.resend.com/emails'`) returns `2xx` with `Bearer $env.SMTP_API_KEY`, **Then** the PDF is attached as base64 in JSON and `INVOICE_DELIVERED` records `emailStatus: "sent"`.
  2. **Given** a valid `customer_email` and a Resend `503` outage, **When** bounded retries (`maxTries: 3`) exhaust, **Then** `main[1]` releases `idemp:fulfill:smtp:{orderId}`, writes `audit:delivery:smtp`, preserves `PAID`, and emits `INVOICE_DELIVERED` with `emailStatus: "failed"` + `audit`.

### Story 4 (P3): Domain Event, Concurrency Locks & Error Context Observability
- **Actor**: `Platform Operator`
- **Why this priority**: Enables `WF-06` error recovery, prevents concurrent duplicate sends (`tg_in_flight`), and guarantees `INVOICE_DELIVERED` never leaks into `Pesanan_B2B.status_pesanan`.
- **Independent Test**: Assert `errctx:exec:{id}`, `idemp:fulfill:tg:{orderId}` (`EX 120` in-flight -> `EX 86400` confirmed), `fulfill:tg:msgid:{orderId}`, and `InvoiceDeliveredEvent` schema in Redis + `delivery.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** a completed Telegram delivery (with email `sent`, `skipped_no_email`, or `failed`), **When** `INVOICE_DELIVERED` is emitted, **Then** `orderStatus` remains `"PAID"` and `INVOICE_DELIVERED` appears only as `eventType`.
  2. **Given** an in-flight execution holding `idemp:fulfill:tg:{orderId}` without `fulfill:tg:msgid:{orderId}`, **When** a concurrent retry triggers `WF-05`, **Then** it skips cleanly with `reason: "tg_in_flight"` without calling Resend or emitting `INVOICE_DELIVERED`.

### Edge Cases & Unwanted Behavior
- **HTML Injection, UTF-16 Surrogates & Whitespace Handles**: Customer names containing `&`, `<`, `>` are escaped in strict order and `truncateTelegramHtml` enforces wire length `<= 1024` without splitting HTML entities, tags, or surrogate pairs; `capText` strips trailing lone high surrogates before `'...'`; whitespace-only `telegram_handle_or_id` falls back to `String(chatId)`.
- **Concurrency-Safe Idempotency & Partial Retry**: `idemp:fulfill:tg:{orderId}` uses `NX EX 120` in-flight and extends to `EX 86400` alongside `fulfill:tg:msgid:{orderId}` only after confirmed `message_id >= 1`; token-checked Lua `DEL` releases claims on PDF/TG/SMTP failures so partial retries skip Telegram and retry only failed Resend.
- **PDF & Telegram Failure Suppression**: If `/invoice/generate` fails (`400`/`401`/`413`/`5xx` or invalid non-PDF body in `Prepare Binary PDF Attachment`), mandatory `sendDocument` fails, or Redis `order:{orderId}:status !== "PAID"`, `WF-05` releases `idemp:fulfill:tg:{orderId}`, logs `audit:delivery:telegram` (except pre-lock non-`PAID` abort), preserves `PAID`/stock, and suppresses `INVOICE_DELIVERED`.
- **Zero-Write Sheets Compliance**: Zero `googleSheets` nodes exist in `WF-05`, and no delivery status or audit record is ever written to Google Sheets.

---

## 3. Requirements & Gherkin Verification

## ADDED Requirements

### Requirement: [REQ-001] Forward & Render `shipping_address` Across `WF-04` -> `WF-05` -> `PDF Worker` (`TECH-033`)
`WF-04` SHALL forward `shipping_address` from `order:${orderId}:meta` to `WF-05`; `WF-05` SHALL include `shipping_address` in `InvoiceGenerateRequest` and the Resend email body; and `workers/src/pdf/` SHALL sanitize and render `shipping_address` when provided.

#### Scenario: Settled order forwards shipping_address into PDF invoice and email
```gherkin
Scenario: Settled order forwards shipping_address into PDF invoice and email
  Given order:ORD-200:meta contains shipping_address "Jl. Argopuro No. 12, Jember"
  When WF-04 settles ORD-200 and dispatches WF-05
  Then WF-05 sends shipping_address in InvoiceGenerateRequest
  And the generated PDF and Resend email include "Jl. Argopuro No. 12, Jember"
```

### Requirement: [REQ-011-01] Mandatory Telegram In-Memory PDF Dispatch
When a `PAID` order triggers `WF-05`, `WF-05` SHALL fetch raw PDF bytes from `POST /invoice/generate` in binary memory and dispatch Telegram `sendDocument` via `multipart/form-data` (`invoice-{orderId}.pdf`, `parse_mode: "HTML"`, escaped text, wire `caption <= 1024`).

#### Scenario: Send in-memory PDF document with HTML-escaped caption to tg-mock
```gherkin
Background:
  Given the RKB-11 PDF Worker and Telegram mock endpoints are reachable
  And Redis is reachable for idempotency and error context

Scenario: Send in-memory PDF document with HTML-escaped caption to tg-mock
  Given a PAID order "ORD-1001" for customer "PT Kopi & <Roast>" with in-memory PDF bytes
  When WF-05 dispatches Telegram sendDocument
  Then the Telegram mock receives a multipart upload named "invoice-ORD-1001.pdf"
  And the caption uses parse_mode "HTML" with "&amp;" and "&lt;Roast&gt;" escaped
  And the caption length is at most 1024 characters
```

### Requirement: [REQ-011-02] Optional Transactional Email Dispatch
Where `customer_email` is present and valid on a `PAID` order, `WF-05` SHALL dispatch the PDF invoice via Resend HTTPS API (`POST https://api.resend.com/emails`, base64 attachment), and otherwise SHALL bypass email with `emailStatus: "skipped_no_email"`.

#### Scenario: Bypass SMTP cleanly when customer_email is absent
```gherkin
Scenario: Bypass SMTP cleanly when customer_email is absent
  Given a PAID order "ORD-1002" with customer_email null
  When WF-05 completes Telegram sendDocument
  Then no SMTP API request is sent
  And the emitted INVOICE_DELIVERED event has emailStatus "skipped_no_email"
```

### Requirement: [REQ-011-03] Non-Blocking SMTP Failure Isolation & PAID Finality
If Resend dispatch fails after bounded retries (`maxTries: 3`, `waitBetweenTries: 5000`), then `WF-05` SHALL route via `main[1]` to release `idemp:fulfill:smtp:{orderId}`, write `audit:delivery:smtp`, emit `INVOICE_DELIVERED` with `emailStatus: "failed"` + `audit`, and keep `PAID` and stock final.

#### Scenario: Preserve PAID finality when SMTP fails
```gherkin
Scenario: Preserve PAID finality when SMTP fails
  Given a PAID order "ORD-1003" with customer_email "buyer@example.com"
  And the SMTP API returns HTTP 503 on all retry attempts
  When WF-05 executes multi-channel delivery
  Then Telegram sendDocument still succeeds
  And Pesanan_B2B orderStatus remains "PAID"
  And stock reservations are not restored
  And a non-blocking DeliveryAuditRecord is written with emailStatus "failed"
```

### Requirement: [REQ-011-04] Domain Event Boundary for INVOICE_DELIVERED
The `DocumentFulfillment` context SHALL emit `INVOICE_DELIVERED` strictly as an asynchronous Domain Event after mandatory Telegram delivery succeeds and SHALL NOT add `INVOICE_DELIVERED` to `Pesanan_B2B.status_pesanan` or emit it when PDF or Telegram fails.

#### Scenario: Emit INVOICE_DELIVERED as Domain Event without mutating status_pesanan
```gherkin
Scenario: Emit INVOICE_DELIVERED as Domain Event without mutating status_pesanan
  Given a PAID order "ORD-1004" has completed Telegram delivery
  When the fulfillment completion event is emitted
  Then eventType equals "INVOICE_DELIVERED"
  And orderStatus remains "PAID"
```

### Requirement: [REQ-019-01] Pre-Production `$env.*` Parameterization for WF-05 Endpoints and Secrets
`WF-05` SHALL resolve `PDF_WORKER_URL`, `INVOICE_API_SECRET`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `SMTP_API_KEY`, `SMTP_API_URL`, `REDIS_HOST`, and `REDIS_PORT` via `$env.*` expressions while preserving `<= 25` nodes (`24` nodes in `HEAD`), `active: false`, and zero literal secrets in git.

#### Scenario: WF-05 authenticates to preprod PDF Worker and releases TG lock on 401
```gherkin
Scenario: WF-05 authenticates to preprod PDF Worker and releases TG lock on 401
  Given WF-05 resolves PDF_WORKER_URL and INVOICE_API_SECRET from $env
  When the PDF Worker returns HTTP 401 due to secret mismatch
  Then WF-05 releases idemp:fulfill:tg:{orderId} via token-checked Lua DEL
  And suppresses INVOICE_DELIVERED without mutating PAID order state
```

### Requirement: [REQ-027-07] `order:${orderId}:meta` `customer_email` & `shipping_address` Consumption
`WF-05` SHALL consume `customer_email` and `shipping_address` persisted in `order:${orderId}:meta` by `WF-07` (with safe E2E fallback defaults on direct internal `POST /webhook/checkout` calls) for invoice PDF and Resend email delivery.

#### Scenario: WF-05 delivers invoice email using persisted order metadata
```gherkin
Scenario: WF-05 delivers invoice email using persisted order metadata
  Given order:ORD-2001:meta holds customer_email "budi@example.com" and shipping_address "Jl. Argopuro 12, Jember"
  When WF-05 executes after WF-04 settlement
  Then WF-05 dispatches Telegram sendDocument and Resend email to "budi@example.com"
```

### Requirement: [REQ-028-02] `WF-05` `Emit INVOICE_DELIVERED Event` Telemetry Guard
`WF-05` `Emit INVOICE_DELIVERED Event` SHALL resolve `traceId`, `orderId`, `invoiceNumber`, and `telegramMessageId` across ordered upstream node lookups (`Record TG & Claim SMTP` -> `Prepare Binary PDF Attachment` -> `Init Context & Claim TG Lock` -> trigger) so `"undefined"` or `NaN` values are never emitted.

#### Scenario: WF-05 emits valid telemetry fields after Resend execution
```gherkin
Scenario: WF-05 emits valid telemetry fields after Resend execution
  Given Send Email via Resend returns an email id without preserving .isExecuted context
  When Emit INVOICE_DELIVERED Event builds the domain event
  Then traceId, orderId, invoiceNumber, and telegramMessageId are non-empty valid values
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
| `Pesanan_B2B` | `orderId` | `DRAFT \| PENDING_PAYMENT \| PAID \| CANCELLED \| EXPIRED` | `PAID` is terminal; `INVOICE_DELIVERED` is never a state |
| `TgFulfillmentLock` | `idemp:fulfill:tg:{orderId}` | `absent -> in_flight (EX 120) -> confirmed (EX 86400) \| released` | Concurrent duplicates skip via `tg_in_flight`; `fulfill:tg:msgid:{orderId}` (`EX 86400`) records integer `message_id >= 1` |
| `SmtpFulfillmentLock` | `idemp:fulfill:smtp:{orderId}` | `absent -> claimed (NX EX 86400) -> sent \| released` | Token-checked Lua `DEL` releases on failure to allow partial SMTP retry |
| `InvoiceDeliveredEvent` | `orderId` + `traceId` | `emitted` | Emitted only after mandatory Telegram `sendDocument` succeeds (including `emailStatus: "failed"` + `audit` on SMTP error) |
| `Wf05PreprodEnvContract` | `PDF_WORKER_URL` + `INVOICE_API_SECRET` | `configured -> active` | `N8N_BLOCK_ENV_ACCESS_IN_NODE="false"`; zero literal secret placeholders in workflow JSON |

### State Transition Guardrails
- **PAID Finality**: Delivery failures in PDF, Telegram, or SMTP SHALL NOT revert `PAID`, increment `stock:{sku}`, or release `active_codes:{subtotal_idr}`.
- **Channel Isolation**: Telegram `sendDocument` MUST execute before optional Resend dispatch; Resend errors emit `INVOICE_DELIVERED` (`emailStatus: "failed"`, `audit`) instead of blocking fulfillment.
- **In-Memory PDF Discipline**: Raw PDF bytes from `POST /invoice/generate` MUST remain in n8n binary memory (`document`) with zero disk writes; base64 attachment encoding occurs strictly at the Resend JSON payload boundary.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Telegram `sendDocument` contract parity | `100%` pass (`multipart/form-data` + `127.0.0.1:8081` smoke) | `bun test workflows/tests/delivery.test.ts` |
| `SC-002` | HTML escaping, truncation & surrogate safety | `0` unescaped `<`, `>`, `&`, split entities, or lone surrogates | `bun test workflows/tests/delivery.test.ts` |
| `SC-003` | `PAID` finality & concurrency lock isolation | `100%` orders remain `PAID`; `0` duplicate sends | `bun test workflows/tests/delivery.test.ts` |
| `SC-004` | `WF-05` n8n governance & preprod env hygiene | `24` nodes (`<= 25`), `active: false`, `executionTimeout: 45`, `0` literal secrets | `mise run test:contracts` + `lint:security` |

---

## 6. Architectural & Seam Decisions

- **Owned Dossiers (`dossiers/`)**:
  - [TECH-011-multi-channel-delivery.md](dossiers/TECH-011-multi-channel-delivery.md) — `WF-05` orchestration (`workflows/wf05-delivery.json`) for mandatory Telegram `sendDocument`, optional Resend HTTPS email, token-checked Redis locks, non-blocking audit logs, and `INVOICE_DELIVERED` Domain Event.
  - [TECH-018-wf05-mandatory-resend-delivery.md](dossiers/TECH-018-wf05-mandatory-resend-delivery.md) — Mandatory pre-production Resend delivery (`$env.SMTP_FROM`, `$env.PREPROD_FALLBACK_EMAIL`), authenticated `WF-04 -> WF-05` webhook handoff, and `filesystem-v2` binary PDF handling.
  - [TECH-019-delivery-preprod-wiring.md](dossiers/TECH-019-delivery-preprod-wiring.md) — `[One-Way Door]` Parameterizes `PDF_WORKER_URL`, `INVOICE_API_SECRET`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `SMTP_API_KEY`, `SMTP_API_URL`, `REDIS_HOST`, and `REDIS_PORT` via `$env.*` and aligns `.env.preprod.example`.
  - [TECH-033-shipping-address-delivery-forwarding.md](dossiers/TECH-033-shipping-address-delivery-forwarding.md) — End-to-end `shipping_address` forwarding from `order:${orderId}:meta` across `WF-04` -> `WF-05` -> `PDF Worker` and Resend email.
- **Cross-Spec Dossier References**:
  - `../bot-telegram/dossiers/TECH-027-live-qa-fixes.md` — `order:${orderId}:meta` persistence of `customer_email` and `shipping_address` for downstream `WF-04`/`WF-05` delivery.
  - `../bot-telegram/dossiers/TECH-028-live-qa-round2-fixes.md` — `WF-05` `Emit INVOICE_DELIVERED Event` ordered upstream lookup guard against `"undefined"`/`NaN` telemetry fields.
  - `../pdf-compilation/dossiers/TECH-043-pdf-staging-deploy-parity-and-wf05-failfast.md` — `WF-05` `Fetch Invoice PDF` non-retryable `4xx` fail-fast (`1` attempt, `retryable: false`).
  - `../pdf-compilation/dossiers/TECH-047-grind-size-pdf-invoice-and-wf05-propagation.md` — Optional `grind_size` forwarding into `pdfPayload`, `tgCaption`, and `emailHtml`.
- **Bounded Surfaces Modified**:
  - `DocumentFulfillment` Workflow (`workflows/wf05-delivery.json`, `workflows/tests/delivery.test.ts`): `WF-05` fulfillment workflow (`24` nodes, `active: false`, `executionTimeout: 45`).
- **Cross-Boundary Interactions**:
  - `WF-04` -> `WF-05`: Authenticated internal HTTP `POST /webhook/delivery` carrying `X-Internal-Secret` (`$env.INTERNAL_WEBHOOK_SECRET`).
  - `WF-05` -> `TECH-010` (`$env.PDF_WORKER_URL`): Fetches raw PDF bytes in n8n binary memory with `Bearer $env.INVOICE_API_SECRET`.
  - `WF-05` -> Telegram Bot API (`$env.TELEGRAM_API_BASE`): Sends `invoice-{orderId}.pdf` with `parse_mode: "HTML"`.
  - `WF-05` -> Resend HTTPS API (`$env.SMTP_API_URL || 'https://api.resend.com/emails'`): Optional authenticated JSON email with base64 PDF attachment.
- **Public-Seam Testing Decisions**:
  - `workflows/tests/delivery.test.ts` pairs real `RKB-11` compiled PDFs (`handleInvoiceRequest`) into `WF-05` against ephemeral Redis 7.2, an in-process `Bun.serve` Telegram `multipart/form-data` mock, a local `Bun.serve` Resend mock, `n8n-mcp` `WorkflowValidator`, and `mise run test:contracts`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `WF-05` retains real Telegram `multipart/form-data` (`INV-DLV-01`) verified via in-process `Bun.serve` Telegram mock, while `127.0.0.1:8081` `tg-mock` validates JSON `sendDocument` caption parity when reachable.
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is configured in `docker-compose.preprod.yml` and `PDF_WORKER_URL` is added to `.env.preprod.example`.
- Sender domain DNS records (SPF, DKIM, DMARC) are provisioned before production Resend email cutover.

### Open Clarifications (Strictly <= 3 Markers)
None; all clarifications resolved in `TECH-011-multi-channel-delivery.md`, `TECH-018-wf05-mandatory-resend-delivery.md`, `TECH-019-delivery-preprod-wiring.md`, and `TECH-033-shipping-address-delivery-forwarding.md`.

### Out of Scope
- PDF compilation internals (owned by `pdf-compilation` / `TECH-010`).
- QRIS payment settlement reconciliation (`SettlementReconciliation` context).
- Any Google Sheets write operations (`Zero-Write Sheets` invariant).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Resolve all endpoints and secrets via `$env.*` with local dev fallbacks. | Hardcode `RKB_INVOICE_API_SECRET`, `RKB_SMTP_API_KEY`, or `tg-mock` in workflow JSON. |
| Keep `WF-05` at `<= 25` nodes (`24` nodes in `HEAD`) and `active: false` in git. | Switch `wf05-send-resend` to raw TCP SMTP or exceed node budget. |
| Use `bun run .agents/scripts/sdd/cli.ts ...` for SDD lifecycle commands. | Reference retired legacy CLIs or commit session research notes into the repo. |

---

## 9. Pre-Production Integration Addendum (`TECH-018`)

- **Mandatory Pre-Production Resend Delivery:** `WF-05` uses `$env.SMTP_FROM || 'invoice@rkb-chatbot-hobby.my.id'` (preprod domain `invoice@rkb-chatbot-hobby.my.id`, replacing `invoice@rkb.local`) and falls back to `$env.PREPROD_FALLBACK_EMAIL` when `customer_email` is absent so both Telegram `sendDocument` and Resend email execute in pre-production.
- **Internal Webhook Handoff (`WF-04 -> WF-05`, `84a4e36`):** `WF-04` invokes `WF-05` via authenticated internal HTTP `POST /webhook/delivery` carrying `X-Internal-Secret` (`$env.INTERNAL_WEBHOOK_SECRET`), replacing inline `executeWorkflow` subworkflow coupling.
- **`filesystem-v2` Binary PDF Handling (`353f96e`):** `WF-05` reads the compiled PDF binary buffer using `await this.helpers.getBinaryDataBuffer(0, 'data')` and re-attaches it for Resend/Telegram using `this.helpers.prepareBinaryData(...)` to remain compatible with `N8N_DEFAULT_BINARY_DATA_MODE=filesystem-v2`.
