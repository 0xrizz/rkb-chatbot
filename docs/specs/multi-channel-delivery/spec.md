---
title: Multi-Channel Invoice Delivery Living Specification
feature_slug: multi-channel-delivery
target: rkb-chatbot
tier: subfeature
bounded_context: DocumentFulfillment
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-011-multi-channel-delivery.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-01
version: 1.0.0
verified_commit: ee3443f370885d88722a80bbb0494656340e477d
last_updated: 2026-12-01
---
# Living Spec: Multi-Channel Invoice Delivery

> **Lifecycle Status: LIVING**
> Authoritative specification at `docs/specs/multi-channel-delivery/spec.md` (graduated from `.scratch/multi-channel-delivery/spec.draft.md`).
> Behavioral changes MUST enter through `.scratch/multi-channel-delivery/spec.draft.md` and graduate via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature multi-channel-delivery --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Deliver compiled A4 PDF invoices to settled B2B customers over Telegram as the mandatory primary channel and over Resend transactional email (`POST https://api.resend.com/emails`) as an optional secondary channel when a valid email address is provided. Channel failures remain strictly isolated so settled `PAID` order state and stock reservations stay final.

### Problem Statement
- **Trigger**: A settled `PAID` order invokes `WF-05` via `executeWorkflowTrigger` (`workflowInputs`) to compile and deliver its PDF invoice (`workflows/wf04-settlement.json` remains unwired/untouched by design in BC4).
- **Current Behavior**: No automated `WF-05` delivery pipeline invokes `/invoice/generate`, dispatches `sendDocument`, or sends optional Resend receipts with concurrency-safe locks and non-blocking error isolation.
- **Impact**: Customers do not receive receipts after QRIS payment, unescaped HTML captions or lone UTF-16 surrogates can cause Telegram `400` rejections, concurrent retries could duplicate sends, and naive synchronous email failures could block Telegram or corrupt `PAID` state.

### Proposed Solution
Orchestrate `WF-05` (`20` nodes `<= 25`, `active: false`) via `executeWorkflowTrigger`, persisting `errctx:exec:{$execution.id}` (`EX 3600`), claiming `idemp:fulfill:tg:{orderId}` with an in-flight `NX EX 120` lock, fetching raw PDF bytes in binary memory from `POST /invoice/generate` (`maxTries: 3`, `waitBetweenTries: 5000`, `continueErrorOutput`), dispatching Telegram `sendDocument` (`multipart/form-data`, `parse_mode: "HTML"`, `&`/`<`/`>` escaped, wire `caption <= 1024`), extending `idemp:fulfill:tg:{orderId}` and `fulfill:tg:msgid:{orderId}` to `EX 86400` upon confirmed integer `message_id >= 1`, optionally dispatching Resend HTTPS email (`POST https://api.resend.com/emails`, base64 attachment strictly at the JSON email boundary) when `customer_email` is valid, releasing channel claims via token-checked Lua `DEL` on failure, and emitting `INVOICE_DELIVERED` solely as a Domain Event (including with `emailStatus: "failed"` + `audit` when Telegram succeeds and Resend fails).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Mandatory Telegram PDF Delivery
- **Actor**: `WF-05 Fulfillment Orchestrator`
- **Why this priority**: Telegram is the primary conversational channel for every B2B buyer; delivery of the PDF receipt must succeed independently of email.
- **Independent Test**: Execute `WF-05` against `/invoice/generate`, the in-process `Bun.serve` Telegram `multipart/form-data` mock, and live `tg-mock` (`127.0.0.1:8081`) JSON smoke check with special-character customer names (`&`, `<`, `>`).
- **Acceptance Scenarios**:
  1. **Given** a `PAID` order (`order_status === "PAID"` and Redis status not non-`PAID`), **When** `WF-05` fetches `POST /invoice/generate` and dispatches Telegram `sendDocument`, **Then** Telegram receives `multipart/form-data` with `invoice-{orderId}.pdf`, `parse_mode: "HTML"`, and escaped caption (`<= 1024` chars).
  2. **Given** `customer_email` is `null` or malformed, **When** Telegram `sendDocument` succeeds, **Then** Resend is bypassed cleanly with `emailStatus: "skipped_no_email"` and `INVOICE_DELIVERED` is emitted.

### Story 2 (P2): Optional Resend Email & Non-Blocking SMTP Failure
- **Actor**: `B2B Customer with Email`
- **Why this priority**: B2B buyers with accounting emails expect a copy, but Resend outages (`429`/`5xx`) must never block Telegram or roll back `PAID`.
- **Independent Test**: Run `bun test workflows/tests/delivery.test.ts` with Telegram healthy and the local `Bun.serve` Resend mock returning `503`; verify Telegram succeeds, `PAID` remains unchanged, `idemp:fulfill:smtp:{orderId}` releases via Lua CAS for partial retry, and `INVOICE_DELIVERED` emits with `emailStatus: "failed"` + `audit`.
- **Acceptance Scenarios**:
  1. **Given** a valid `customer_email`, **When** Resend returns `2xx`, **Then** the PDF is attached as base64 in JSON and `INVOICE_DELIVERED` records `emailStatus: "sent"`.
  2. **Given** a valid `customer_email` and a Resend `503` outage, **When** bounded retries (`maxTries: 3`) exhaust, **Then** `main[1]` releases `idemp:fulfill:smtp:{orderId}`, writes `audit:delivery:smtp`, preserves `PAID`, and emits `INVOICE_DELIVERED` with `emailStatus: "failed"` + `audit`.

### Story 3 (P3): Domain Event, Concurrency Locks & Error Context Observability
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

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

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
| `DeliveryAuditRecord` | `orderId` + `channel` | `logged` | Non-blocking Redis stream entry (`audit:delivery:telegram` / `audit:delivery:smtp`); keeps `orderStatus: "PAID"` |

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
| `SC-003` | `PAID` finality & concurrency lock isolation | `100%` orders remain `PAID`; `15 pass, 0 fail` (`1323` assertions) | `bun test workflows/tests/delivery.test.ts` |
| `SC-004` | `WF-05` n8n governance & validator compliance | `20` nodes (`<= 25`), `main[1]` wiring, `n8n-mcp` `runtime` & `strict` valid | `n8n-mcp` `WorkflowValidator` + `delivery.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers (`[One-Way Door]`):**
  - `dossiers/TECH-011-multi-channel-delivery.md` — `WF-05` orchestration (`workflows/wf05-delivery.json`, `20` nodes) for mandatory Telegram `sendDocument`, optional Resend HTTPS email, token-checked Redis locks, non-blocking audit logs, and `INVOICE_DELIVERED` Domain Event.
- **Bounded Surfaces Modified:**
  - `DocumentFulfillment` Workflow (`workflows/wf05-delivery.json`, `workflows/tests/delivery.test.ts`): `WF-05` fulfillment sub-workflow triggered by `executeWorkflowTrigger`. `workflows/wf04-settlement.json` remains unwired/untouched by design.
- **Cross-Boundary Interactions:**
  - `WF-05` -> `TECH-010` (`POST /invoice/generate`): Fetches raw PDF bytes in n8n binary memory (`maxTries: 3`, `waitBetweenTries: 5000`, `onError: "continueErrorOutput"`).
  - `WF-05` -> Telegram Bot API (`multipart/form-data` `sendDocument`): Sends `invoice-{orderId}.pdf` with `parse_mode: "HTML"`.
  - `WF-05` -> Resend HTTPS API (`POST https://api.resend.com/emails`): Optional authenticated JSON email with base64 PDF attachment.
- **Public-Seam Testing Decisions:**
  - `workflows/tests/delivery.test.ts` pairs real `RKB-11` compiled PDFs (`handleInvoiceRequest`) into `WF-05` against ephemeral Redis 7.2, an in-process `Bun.serve` Telegram `multipart/form-data` mock, a local `Bun.serve` Resend mock, `n8n-mcp` `WorkflowValidator`, and a live `127.0.0.1:8081` `tg-mock` JSON `sendDocument` parity smoke check (since `watzon/tg-mock` rejects multipart bodies with `400`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `WF-05` retains real Telegram `multipart/form-data` (`INV-DLV-01`) verified via in-process `Bun.serve` Telegram mock, while `127.0.0.1:8081` `tg-mock` validates JSON `sendDocument` caption parity when reachable.
- `workflows/wf04-settlement.json` wiring to `WF-05` is deferred by design outside BC4 (`Q1`).
- Sender domain DNS records (SPF, DKIM, DMARC) are provisioned before production Resend email cutover.

### Open Clarifications (Strictly <= 3 Markers)
None; human `[One-Way Door]` approval for `workflows/**` (`wf05-delivery.json`), Resend HTTPS API (`POST https://api.resend.com/emails`) selection, `wf04-settlement.json` non-wiring (`Q1`), `NX EX 120` -> `EX 86400` lock lifecycle, and `INVOICE_DELIVERED` emission semantics (`Q5`) are resolved in `GRILL-bc4-document-fulfillment.md` and `dossiers/TECH-011-multi-channel-delivery.md`.

### Out of Scope
- PDF compilation internals (owned by `pdf-compilation` / `TECH-010`).
- QRIS payment settlement reconciliation (`SettlementReconciliation` context).
- Any Google Sheets write operations (`Zero-Write Sheets` invariant).
