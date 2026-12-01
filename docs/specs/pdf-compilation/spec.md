---
title: Stateless PDF Invoice Compilation Living Specification
feature_slug: pdf-compilation
target: rkb-chatbot
tier: subfeature
bounded_context: DocumentFulfillment
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-010-pdf-compilation.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-01
version: 1.0.0
verified_commit: ee3443f370885d88722a80bbb0494656340e477d
last_updated: 2026-12-01
---
# Living Spec: Stateless PDF Invoice Compilation

> **Lifecycle Status: LIVING**
> Authoritative specification at `docs/specs/pdf-compilation/spec.md` (graduated from `.scratch/pdf-compilation/spec.draft.md`).
> Behavioral changes MUST enter through `.scratch/pdf-compilation/spec.draft.md` and graduate via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature pdf-compilation --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Compile settled B2B coffee orders into print-ready A4 PDF invoices on demand at the edge without headless browsers, custom font binaries, or object storage persistence. The capability transforms verified settlement metadata and line items into a signed-off digital receipt ready for immediate multi-channel delivery.

### Problem Statement
- **Trigger**: A B2B order transitions to `PAID` after Dynamic QRIS settlement verification and requires an official invoice PDF.
- **Current Behavior**: No stateless PDF generation endpoint exists in the runtime, blocking automated invoice fulfillment.
- **Impact**: Customers and B2B buyers do not receive formatted tax/payment receipts, and heavy browser-based PDF tools would breach Cloudflare Workers CPU (`< 50 ms`) and memory (`128 MB`) limits.

### Proposed Solution
Expose an authenticated `POST /invoice/generate` Cloudflare Worker endpoint (`rkb-pdf-worker`) that enforces a `64 KB` body limit across both `Content-Length` and chunked request streams, validates payload schema, optional `customerEmail` syntax, and Option A arithmetic consistency (`subtotalIdr === sum(items.subtotalIdr)`, `grandTotalIdr === subtotalIdr + uniqueCode`), sanitizes UTF-8 text into WinAnsi-safe strings, clamps dynamic header/footer metadata via `O(log N)` binary search (`fitTextToWidth`), renders A4 pages with Standard 14 fonts (`Helvetica`, `HelveticaBold`, `Courier`) and a `45°` `LUNAS` watermark (`opacity: 0.16`) strictly when `settled === true`, and returns raw `Uint8Array` bytes (`useObjectStreams: false`) with `Content-Type: application/pdf`.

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

### Story 3 (P3): Enforce Edge CPU, Memory & Zero-Bloat Budgets
- **Actor**: `Platform Operator`
- **Why this priority**: Protects Cloudflare Workers isolate stability and ensures compliance with `edge/cli.ts check`.
- **Independent Test**: Run `edge/cli.ts check` and a Miniflare latency benchmark across 50 requests.
- **Acceptance Scenarios**:
  1. **Given** the compiled Worker bundle, **When** `edge/cli.ts check` runs, **Then** zero banned imports (`puppeteer`, `playwright`, `fontkit`, `node:fs`, `R2`) are detected.
  2. **Given** 50 sequential `POST /invoice/generate` calls in Miniflare, **When** latency is measured, **Then** P99 stays `< 200 ms` and CPU time remains `< 50 ms` per invocation.

### Edge Cases & Unwanted Behavior
- **Malformed, Arithmetic-Invalid, or Oversized Payload**: Bodies exceeding `64 KB` (`65536` bytes, checked via `Content-Length` and bounded chunked stream reader), invalid UTF-8/JSON, unknown properties, `subtotalIdr`/`grandTotalIdr` mismatches (while allowing per-line wholesale discounts where `item.subtotalIdr !== qty * unitPriceIdr`), or `""`/malformed `customerEmail` values return `413` (`RKB_PAYLOAD_TOO_LARGE`) or `400` (`RKB_INVALID_PAYLOAD`) RFC 9457 ProblemDetails envelopes before invoking `pdf-lib`.
- **Route & Method Discipline**: Unknown routes return `404 RKB_NOT_FOUND` and non-`POST` methods on `/invoice/generate` return `405 RKB_METHOD_NOT_ALLOWED` with `Allow: POST`.
- **Unsettled Draft Preview**: When `settled` is `false`, the Worker omits the `"LUNAS"` watermark and `0.16` `ExtGState` alpha across all pages while rendering the full A4 layout.
- **Empty Sanitized String & Schema-Max Metadata**: If `customerName` or `settlementRefId` consists solely of emojis, sanitization yields `"-"`; schema-max 64-char `invoiceNumber`/`orderId` and 120-char `customerName` are clamped via `O(log N)` `fitTextToWidth` so headers and footers never overlap `Order ID:` or `Page X of Y`.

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

### Requirement: [REQ-010-04] Auth & Boundary Rejection Matrix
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
| `InvoiceLineItem` | `sku` | `validated -> rendered` | `qty >= 1` and all IDR amounts are non-negative integers |

### State Transition Guardrails
- **Stateless Purity**: Every invocation MUST execute purely in V8 isolate memory and release all buffers upon returning `Response`.
- **WinAnsi Safety**: No un-sanitized UTF-8 string SHALL reach `pdf-lib` `drawText` or `widthOfTextAtSize`.
- **No Zlib Object Streams**: `pdfDoc.save({ useObjectStreams: false })` MUST be used to stay within the `< 50 ms` CPU budget.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Endpoint P99 latency (50-req Miniflare) | `< 200 ms` (verified `< 15 ms`) | `bun test workers/tests/pdf.test.ts` |
| `SC-002` | Warmed 100-item compile & HTTP latency | `< 100 ms` compile/HTTP; `< 50 ms` CPU | `bun test workers/tests/pdf.test.ts` |
| `SC-003` | Banned dependency compliance | `0` violations across `workers/` | `edge/cli.ts check --json` |
| `SC-004` | WinAnsi, arithmetic, email, and pagination suite | `21 pass, 0 fail` (`686` assertions) | `bun test workers/tests/pdf.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers (`[One-Way Door]`):**
  - `dossiers/TECH-010-pdf-compilation.md` — Stateless Cloudflare Worker `rkb-pdf-worker` (`POST /invoice/generate`) using `pdf-lib` Standard 14 fonts, WinAnsi sanitization, Option A arithmetic, `O(log N)` `fitTextToWidth` clamping, conditional `45°` `LUNAS` watermark, and `useObjectStreams: false`.
- **Bounded Surfaces Modified:**
  - `DocumentFulfillment` Edge Worker (`workers/src/pdf/{types,sanitize,compile,index}.ts`, `workers/src/pdf/wrangler.jsonc`, `workers/tests/pdf.test.ts`): Exposes `POST /invoice/generate` with SHA-256 `timingSafeEqual` Bearer auth and `application/pdf` binary response.
- **Cross-Boundary Interactions:**
  - `WF-05` (`multi-channel-delivery`) -> `/invoice/generate`: Synchronous HTTPS `POST` with `INVOICE_API_SECRET`, receiving raw `Uint8Array` PDF bytes in memory.
- **Public-Seam Testing Decisions:**
  - Test exclusively through Miniflare HTTP `fetch` (`bun test workers/tests/pdf.test.ts`) and `handleInvoiceRequest` asserting HTTP status, headers, PDF content streams, `ExtGState` opacity (`0.16` when `settled === true`, absent when `false`), and latency without mocking `pdf-lib` internals.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Cloudflare Workers Paid tier is active in production (`30 s` default CPU ceiling, providing headroom above `< 50 ms` target); `wrangler.jsonc` enables `observability.enabled: true`, `logs.enabled: true`, and `traces.enabled: true`.
- `INVOICE_API_SECRET` is provisioned via Wrangler secrets and shared with n8n `WF-05`.

### Open Clarifications (Strictly <= 3 Markers)
None; human `[One-Way Door]` approval for `workers/**`, canonical `"LUNAS"` (`45°`, `opacity: 0.16`) watermark behavior, Option A arithmetic validation, and `customerEmail` validation rules are resolved in `dossiers/TECH-010-pdf-compilation.md`.

### Out of Scope
- Telegram `sendDocument` and Resend transactional email dispatch (owned by `multi-channel-delivery` / `TECH-011`).
- Raster logo embedding (omitted to preserve `< 50 ms` CPU and `< 15 MB` heap).
- Persistent archiving of PDFs in R2 or Google Drive.
