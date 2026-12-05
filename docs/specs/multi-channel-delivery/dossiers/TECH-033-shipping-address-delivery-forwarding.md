---
id: TECH-033
title: "Forward & Render shipping_address Across WF-04, WF-05, and PDF Worker"
category: technical-spec
status: accepted
domain: "multi-channel-delivery"
date: "2026-12-05"
decision_makers:
  - architect
  - user
governing_tickets:
  - RKB-122
supersedes: []
---

# TECH-033: Forward & Render `shipping_address` Across `WF-04`, `WF-05`, and PDF Worker

## 1. Context, Scope & One-Way Door Approval
- **Context**: `WF-07` persists `shipping_address` into `order:${orderId}:meta`, but `WF-04` omits it when dispatching `WF-05`, and `WF-05` / `InvoiceGenerateRequest` (`workers/src/pdf/types.ts`) do not accept or render it.
- **`[One-Way Door]` Human Approval**: Approved by user during `/grilling` (`F6: A`, `F12: A`) for `workflows/**` and `workers/**`.

## 2. Contract & Implementation Seams
- **PDF Worker (`workers/src/pdf/`)**:
  - `InvoiceGenerateRequest` (`workers/src/pdf/types.ts`): add optional `readonly shipping_address?: string;` (optional for backward compatibility with existing callers/tests).
  - `workers/src/pdf/compile.ts` / `index.ts`: sanitize `shipping_address` via `sanitizeWinAnsi` and render on the A4 invoice when non-empty, staying within `< 50 ms` V8 CPU budget.
- **Workflows (`workflows/wf04-settlement.json`, `workflows/wf05-delivery.json`)**:
  - `WF-04` forwards `shipping_address` from `order:${orderId}:meta` to `WF-05`.
  - `WF-05` passes `shipping_address` in `InvoiceGenerateRequest` and HTML-escapes it in the Resend email body.
  - Both workflows remain `<= 25` nodes and `active: false`.
- **Verification Seams**: `(cd workers && bun test)` (`L2`) and `(cd workflows && bun test tests/delivery.test.ts)` (`L2`).
