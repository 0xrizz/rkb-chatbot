---
title: Stateless PDF Invoice Compilation Draft Specification
feature_slug: pdf-compilation
target: rkb-chatbot
tier: subfeature
bounded_context: DocumentFulfillment
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-015
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-02
version: 1.0.1
verified_commit: 353f96edc5db2fd7be4de246886b91068f1d30a9
last_updated: 2026-12-03
---
# Living Spec: Stateless PDF Invoice Compilation

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/pdf-compilation/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/pdf-compilation/spec.md` (`status: living`) via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature pdf-compilation --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Compile settled B2B coffee orders into print-ready A4 PDF invoices on demand at the edge without headless browsers, custom font binaries, or object storage persistence, and support isolated `env.preprod` Cloudflare Worker deployment with dedicated `INVOICE_API_SECRET` binding.

### Problem Statement
- **Trigger**: A B2B order transitions to `PAID` requiring an official `LUNAS` A4 invoice PDF, and `WF-05` needs an isolated `env.preprod` PDF Worker endpoint.
- **Current Behavior**: Stateless PDF compilation exists for local/top-level Wrangler config, but `workers/src/pdf/wrangler.jsonc` lacks an `env.preprod` block and `INVOICE_API_SECRET` binding contract.
- **Impact**: Pre-production deployment cannot isolate `rkb-pdf-worker-preprod` from production credentials or telemetry.

### Proposed Solution
Preserve the authenticated `POST /invoice/generate` Cloudflare Worker (`64 KB` body limit, Option A arithmetic, WinAnsi sanitization, `O(log N)` `fitTextToWidth`, Standard 14 fonts, conditional `45°` `LUNAS` watermark, `useObjectStreams: false`) and add `env.preprod` (`rkb-pdf-worker-preprod`, `workers_dev: true`, inherited `observability`, out-of-band `INVOICE_API_SECRET`) to the PDF Worker Wrangler configuration.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Generate Settled A4 PDF Invoice
- **Actor**: `DocumentFulfillment Orchestrator`
- **Why this priority**: Core `US-04` requirement; downstream Telegram and email delivery cannot attach an invoice without valid PDF bytes.
- **Independent Test**: Invoke `POST /invoice/generate` via Miniflare HTTP `fetch` with a valid Bearer token and settled order JSON; verify HTTP `200`, `application/pdf`, valid PDF header `%PDF-`, and `"LUNAS"` watermark presence.
- **Acceptance Scenarios**:
  1. **Given** a valid settled order payload and Bearer token, **When** `POST /invoice/generate` is called, **Then** the Worker returns `200 OK` with `Content-Type: application/pdf` and raw `Uint8Array` bytes in `< 200 ms` P99.
  2. **Given** `settled: true`, **When** the PDF is compiled, **Then** every page contains the `"LUNAS"` watermark rotated `45°` behind foreground totals.
  3. **Given** a missing or invalid Bearer token, **When** `POST /invoice/generate` is called, **Then** the Worker rejects with `401` RFC 9457 error without compiling a PDF.

### Story 2 (P2): Sanitize UTF-8 Customer Input & Paginate Long Orders
- **Actor**: `B2B Customer / Order Payload`
- **Why this priority**: Indonesian customer names and Telegram handles frequently contain diacritics, smart quotes, or emojis that crash WinAnsi encoders, and large B2B orders exceed 18 line items.
- **Independent Test**: Send payloads containing emojis/CJK/diacritics and a 25-item order to Miniflare `fetch`; verify zero `500` errors and `Page 1 of 2` / `Page 2 of 2` pagination.
- **Acceptance Scenarios**:
  1. **Given** a `customerName` containing emojis or accented characters, **When** `POST /invoice/generate` compiles the PDF, **Then** diacritics normalize to ASCII/Latin-1, emojis are stripped (falling back to `"-"` if empty), and compilation succeeds with `200 OK`.
  2. **Given** an order with 25 line items, **When** `POST /invoice/generate` compiles the PDF, **Then** items overflow cleanly onto a second A4 page with `Page X of Y` footers and totals intact.

### Story 3 (P3): Isolated Pre-Production Deployment & Edge Budget Compliance
- **Actor**: `Platform Operator`
- **Why this priority**: Enables isolated `rkb-pdf-worker-preprod` deployment with dedicated `INVOICE_API_SECRET` while preserving `< 50 ms` CPU and zero banned imports.
- **Independent Test**: Run `wrangler deploy --dry-run --env preprod`, `edge/cli.ts check`, and Miniflare latency benchmarks.
- **Acceptance Scenarios**:
  1. **Given** `env.preprod` is configured in the PDF Wrangler config, **When** `wrangler deploy --dry-run --env preprod` runs, **Then** it targets `rkb-pdf-worker-preprod` with `workers_dev: true`, inherited `observability`, and zero plaintext secrets in `vars`.
  2. **Given** 50 sequential `POST /invoice/generate` calls in Miniflare, **When** latency is measured, **Then** P99 stays `< 200 ms` and CPU time remains `< 50 ms` per invocation.

### Edge Cases & Unwanted Behavior
- **Malformed, Arithmetic-Invalid, or Oversized Payload**: Bodies exceeding `64 KB` (`65536` bytes), invalid UTF-8/JSON, unknown properties, `subtotalIdr`/`grandTotalIdr` mismatches, or `""`/malformed `customerEmail` return `413` (`RKB_PAYLOAD_TOO_LARGE`) or `400` (`RKB_INVALID_PAYLOAD`) RFC 9457 envelopes.
- **Route & Method Discipline**: Unknown routes return `404 RKB_NOT_FOUND` and non-`POST` methods on `/invoice/generate` return `405 RKB_METHOD_NOT_ALLOWED` with `Allow: POST`.
- **Unsettled Draft Preview**: When `settled` is `false`, omit the `"LUNAS"` watermark and `0.16` `ExtGState` alpha.
- **Secret Leakage in Wrangler Config**: `INVOICE_API_SECRET` MUST NOT appear in `vars` inside `wrangler.jsonc`; it MUST be provisioned via `wrangler secret put --env preprod`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-010-01] Stateless A4 PDF Compilation
When an authenticated `POST /invoice/generate` request arrives with a valid invoice payload, the `DocumentFulfillment` Worker SHALL compile an A4 PDF using `pdf-lib` Standard 14 fonts (`useObjectStreams: false`), stamping `"LUNAS"` (`45°`, `opacity: 0.16`) behind foreground text only when `settled === true`, and return `200 application/pdf` `Uint8Array` bytes within `< 200 ms` P99 and `< 50 ms` CPU.

#### Scenario: Compile settled A4 invoice with LUNAS watermark
```gherkin
Background:
  Given the PDF compilation Worker is running in Miniflare with INVOICE_API_SECRET configured

Scenario: Compile settled A4 invoice with LUNAS watermark
  Given a valid settled InvoiceGenerateRequest payload with 3 coffee SKU items
  When POST /invoice/generate is called with a valid Bearer token
  Then the response status is 200
  And the Content-Type header is "application/pdf"
  And the response body starts with "%PDF-"
  And the PDF contains the "LUNAS" watermark rotated 45 degrees
```

### Requirement: [REQ-010-02] WinAnsi Input Sanitization
When compiling any dynamic string field (`customerName`, `description`, `telegramHandleOrId`, `invoiceNumber`, `orderId`, `settlementRefId`, `customerEmail`), the Worker SHALL normalize NFKD diacritics, map Windows-1252 punctuation, strip non-WinAnsi characters, substitute `"-"` if empty, and clamp bounded layout fields via `O(log N)` `fitTextToWidth` before calling `drawText`.

#### Scenario: Sanitize UTF-8 emojis and diacritics without WinAnsi crash
```gherkin
Scenario: Sanitize UTF-8 emojis and diacritics without WinAnsi crash
  Given an InvoiceGenerateRequest with customerName "Café Kopi ☕🇮🇩"
  When POST /invoice/generate is called with a valid Bearer token
  Then the response status is 200
  And no WinAnsi encoding error is thrown
```

### Requirement: [REQ-010-03] Multi-Page A4 Pagination
While an order contains more than 18 line items or remaining vertical space falls below `220 pt` (`y - 80 < 140` for the totals block), the Worker SHALL append `(cont.)` or `(Summary)` A4 pages starting at `y = 780` and stamp `Page X of Y` at `y = 56` on every page.

#### Scenario: Paginate orders exceeding 18 line items
```gherkin
Scenario: Paginate orders exceeding 18 line items
  Given an InvoiceGenerateRequest with 25 line items
  When POST /invoice/generate is called with a valid Bearer token
  Then the response status is 200
  And the generated PDF contains 2 A4 pages
```

### Requirement: [REQ-010-04] Auth and Boundary Rejection Matrix
If a `POST /invoice/generate` request fails SHA-256 `timingSafeEqual` Bearer auth, route/method checks, the `64 KB` header/chunked stream limit, Option A arithmetic, or `customerEmail` validation, then the Worker SHALL return an RFC 9457 `application/problem+json` response without invoking PDF compilation.

#### Scenario: Reject unauthorized or malformed invoice requests
```gherkin
Scenario Outline: Reject unauthorized or malformed invoice requests
  Given a POST /invoice/generate request with "<condition>"
  When the Worker processes the request
  Then the response status is <http_status>
  And the error code is "<error_code>"

  Examples:
    | condition                 | http_status | error_code             |
    | invalid_bearer            | 401         | RKB_UNAUTHORIZED       |
    | missing_order_id          | 400         | RKB_INVALID_PAYLOAD    |
    | empty_customer_email      | 400         | RKB_INVALID_PAYLOAD    |
    | arithmetic_mismatch       | 400         | RKB_INVALID_PAYLOAD    |
    | body_exceeds_64kb         | 413         | RKB_PAYLOAD_TOO_LARGE  |
    | chunked_body_exceeds_64kb | 413         | RKB_PAYLOAD_TOO_LARGE  |
```

### Requirement: [REQ-015-01] Pre-Production PDF Worker Isolation and Secret Binding
The PDF Worker Wrangler configuration SHALL define `env.preprod` with `name: "rkb-pdf-worker-preprod"`, `workers_dev: true`, inherited top-level `observability`, and zero plaintext secrets in `vars`, requiring `INVOICE_API_SECRET` via `wrangler secret put --env preprod`.

#### Scenario: PDF Worker env.preprod dry-run succeeds without plaintext secrets
```gherkin
Scenario: PDF Worker env.preprod dry-run succeeds without plaintext secrets
  Given the PDF Wrangler config defines env.preprod for rkb-pdf-worker-preprod
  When wrangler deploy --dry-run --env preprod is executed
  Then the dry-run succeeds with workers_dev true and inherited observability
  And INVOICE_API_SECRET is absent from vars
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
| `InvoiceDocument` | `invoiceNumber` | `received -> authenticated -> validated -> rendered \| rejected` | Stateless; zero persistence in R2, KV, or Redis |
| `PdfPreprodEnv` | `rkb-pdf-worker-preprod` | `configured -> secret_bound -> deployed` | `INVOICE_API_SECRET` bound out-of-band; zero plaintext secrets in git |

### State Transition Guardrails
- **Stateless Purity**: Every invocation MUST execute purely in V8 isolate memory and release all buffers upon returning `Response`.
- **WinAnsi Safety**: No un-sanitized UTF-8 string SHALL reach `pdf-lib` `drawText` or `widthOfTextAtSize`.
- **No Zlib Object Streams**: `pdfDoc.save({ useObjectStreams: false })` MUST be used to stay within the `< 50 ms` CPU budget.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Endpoint P99 latency (50-req Miniflare) | `< 200 ms` | `bun test workers/tests/pdf.test.ts` |
| `SC-002` | Warmed 100-item compile & HTTP latency | `< 100 ms` compile/HTTP; `< 50 ms` CPU | `bun test workers/tests/pdf.test.ts` |
| `SC-003` | Banned dependency compliance & `env.preprod` dry-run | `0` violations; `dry-run` exit `0` | `edge/cli.ts check` & `wrangler deploy --dry-run --env preprod` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers (`[One-Way Door]`):**
  - `.scratch/pdf-compilation/dossiers/TECH-015-pdf-env-preprod.md` — `env.preprod` (`rkb-pdf-worker-preprod`, `workers_dev: true`, `INVOICE_API_SECRET` binding) extending `TECH-010-pdf-compilation.md`.
- **Bounded Surfaces Modified:**
  - `workers/src/pdf/wrangler.jsonc` and `workers/tests/pdf.test.ts`.
- **Public-Seam Testing Decisions:**
  - Test `POST /invoice/generate` via Miniflare HTTP `fetch` (`workers/tests/pdf.test.ts`) and verify `env.preprod` config invariants + `wrangler deploy --dry-run --env preprod`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `wrangler@3.111.0` inherits top-level `observability` when `env.preprod` omits `observability`.
- `INVOICE_API_SECRET` is provisioned via `wrangler secret put INVOICE_API_SECRET --env preprod` and matches `WF-05`.

### Open Clarifications (Strictly <= 3 Markers)
None; resolved in `TECH-010` and `TECH-015` (`Authorization: Bearer <INVOICE_API_SECRET>` verified, `observability` inherited).

### Out of Scope
- Modifying `pdf-lib` rendering or WinAnsi sanitization in `workers/src/pdf/index.ts`.
- Parameterizing `workflows/wf05-delivery.json` (tracked in `preprod-runtime` / `TECH-013`).
