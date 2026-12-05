---
title: Multi-Channel Delivery Shipping Address Forwarding Draft Specification
feature_slug: multi-channel-delivery
target: rkb-chatbot
tier: subfeature
bounded_context: OrderFulfillment
prd_ref: "PRD.md#us-06"
approved_dossiers:
  - TECH-033-shipping-address-delivery-forwarding.md
status: living
author: architect
created_date: 2026-12-05
updated_date: 2026-12-05
version: 1.0.4
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-05
---
# Living Spec: Multi-Channel Delivery Shipping Address Forwarding

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/multi-channel-delivery/spec.draft.md`
> Graduates to `docs/specs/multi-channel-delivery/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature multi-channel-delivery --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Forward `shipping_address` persisted in `order:${orderId}:meta` from `WF-04` settlement to `WF-05` delivery, and render it in the generated A4 PDF invoice (`InvoiceGenerateRequest`) and Resend HTML email.

### Problem Statement
- **Trigger**: An order settles in `WF-04` and triggers `WF-05` invoice generation and customer delivery.
- **Current Behavior**: `WF-07` writes `shipping_address` to `order:${orderId}:meta`, but `WF-04` does not forward `shipping_address` to `WF-05`, and `WF-05` / `InvoiceGenerateRequest` do not consume or render it.
- **Impact**: Paid B2B invoices and confirmation emails omit the customer's shipping address required by `[REQ-027-07]`.

### Proposed Solution
Extend `InvoiceGenerateRequest` and `workers/src/pdf/` to accept and render optional `shipping_address` (sanitized for WinAnsi), and update `WF-04` -> `WF-05` to forward `shipping_address` from `order:${orderId}:meta` into both the PDF Worker request and Resend HTML email.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): End-to-End `shipping_address` Forwarding & Rendering
- **Actor**: `WF-04 Settlement` / `WF-05 Delivery` / `PDF Worker`
- **Why this priority**: Fulfills `[REQ-027-07]` B2B invoice completeness without breaking orders that lack `shipping_address`.
- **Independent Test**: `(cd workers && bun test)` and `(cd workflows && bun test tests/delivery.test.ts)`.
- **Acceptance Scenarios**:
  1. **Given** `order:${orderId}:meta` contains `shipping_address: "Jl. Argopuro No. 12, Jember"`, **When** `WF-04` settles and invokes `WF-05`, **Then** `WF-05` forwards `shipping_address` to `InvoiceGenerateRequest` and renders it in both the PDF invoice and Resend email HTML.
  2. **Given** `shipping_address` is absent or empty in a legacy payload, **When** `PDF Worker` generates the invoice, **Then** it remains backward-compatible and renders cleanly without throwing.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Forward & Render `shipping_address` Across `WF-04` -> `WF-05` -> `PDF Worker`
`WF-04` SHALL forward `shipping_address` from `order:${orderId}:meta` to `WF-05`; `WF-05` SHALL include `shipping_address` in `InvoiceGenerateRequest` and the Resend email body; and `workers/src/pdf/` SHALL sanitize and render `shipping_address` when provided.

```gherkin
Scenario: Settled order forwards shipping_address into PDF invoice and email
  Given order:ORD-200:meta contains shipping_address "Jl. Argopuro No. 12, Jember"
  When WF-04 settles ORD-200 and dispatches WF-05
  Then WF-05 sends shipping_address in InvoiceGenerateRequest
  And the generated PDF and Resend email include "Jl. Argopuro No. 12, Jember"
```
