---
title: Stateless PDF Invoice Compilation Specification
feature_slug: pdf-compilation
target: rkb-chatbot
tier: subfeature
bounded_context: DocumentFulfillment
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-010-pdf-compilation.md
  - TECH-015-pdf-env-preprod.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-05
version: 1.0.2
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: "2026-12-05"
---
# Living Spec: Stateless PDF Invoice Compilation

## 1. Purpose & Architecture Overview

Compile settled B2B coffee orders into print-ready A4 PDF invoices on demand at the edge (`POST /invoice/generate`) without headless browsers, custom font binaries, or object storage persistence, deployed as `rkb-pdf-worker-preprod` (`env.preprod`).

- **Worker Endpoint (`workers/src/pdf/index.ts`, `compile.ts`, `sanitize.ts`, `types.ts`)**: Enforces SHA-256 `crypto.subtle.timingSafeEqual` Bearer auth (`INVOICE_API_SECRET`), `64 KB` body limit (`MAX_INVOICE_BODY_BYTES = 64 * 1024`, header + chunked stream), and RFC 9457 `application/problem+json` errors (`401 RKB_UNAUTHORIZED`, `400 RKB_INVALID_PAYLOAD`, `404 RKB_NOT_FOUND`, `405 RKB_METHOD_NOT_ALLOWED`, `413 RKB_PAYLOAD_TOO_LARGE`).
- **PDF Rendering (`workers/src/pdf/compile.ts`)**: Uses `pdf-lib` Standard 14 fonts with `useObjectStreams: false`, conditional `"LUNAS"` watermark (`45°`, `opacity: 0.16`) when `settled === true`, `O(log N)` `fitTextToWidth`, pagination constants `CONTINUATION_ITEMS_Y = 780`, `MIN_ITEM_Y = 220`, `TOTALS_REQUIRED_HEIGHT = 140`, `FOOTER_Y = 56`, and `Page X of Y` footers.
- **WinAnsi Sanitization (`workers/src/pdf/sanitize.ts`)**: NFKD diacritic normalization, Windows-1252 punctuation mapping, non-WinAnsi stripping, and `"-"` fallback.
- **Preprod Wrangler Config (`workers/src/pdf/wrangler.jsonc`)**: Defines `env.preprod` (`name: "rkb-pdf-worker-preprod"`, `workers_dev: true`), inherited top-level `observability`, and zero plaintext secrets in `vars`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Generate Settled A4 PDF Invoice
- **Actor**: `WF-05 Delivery` / `PDF Worker`
- **Acceptance Scenarios**:
  1. **Given** a valid settled order payload and Bearer token, **When** `POST /invoice/generate` is called, **Then** the Worker returns `200 OK` with `Content-Type: application/pdf` and raw `Uint8Array` bytes in `< 200 ms` P99.
  2. **Given** `settled: true`, **When** the PDF is compiled, **Then** every page contains the `"LUNAS"` watermark rotated `45°` behind foreground totals (`settled: false` omits it).
  3. **Given** a missing or invalid Bearer token, **When** `POST /invoice/generate` is called, **Then** the Worker rejects with `401 RKB_UNAUTHORIZED` RFC 9457 error.

### Story 2 (P2): WinAnsi Sanitization & Multi-Page Pagination
- **Actor**: `B2B Customer / Order Payload`
- **Acceptance Scenarios**:
  1. **Given** a `customerName` containing emojis or accented characters, **When** `POST /invoice/generate` compiles the PDF, **Then** diacritics normalize to ASCII/Latin-1, emojis are stripped (`"-"` if empty), and compilation succeeds with `200 OK`.
  2. **Given** an order with 25 line items, **When** `POST /invoice/generate` compiles the PDF, **Then** items overflow cleanly onto a second A4 page with `Page X of Y` footers and totals intact.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Stateless A4 PDF Compilation & WinAnsi Sanitization
`POST /invoice/generate` SHALL compile an A4 PDF using `pdf-lib` Standard 14 fonts (`useObjectStreams: false`), stamp `"LUNAS"` (`45°`, `opacity: 0.16`) when `settled === true`, sanitize all dynamic strings via WinAnsi normalization, and paginate at `MIN_ITEM_Y = 220` (`TOTALS_REQUIRED_HEIGHT = 140`) with `Page X of Y` footers.

```gherkin
Scenario: Compile settled A4 invoice with LUNAS watermark
  Given a valid settled InvoiceGenerateRequest payload with 3 coffee SKU items
  When POST /invoice/generate is called with a valid Bearer token
  Then the response status is 200
  And the Content-Type header is "application/pdf"
  And the response body starts with "%PDF-"
  And the PDF contains the "LUNAS" watermark rotated 45 degrees
```

### Requirement: [REQ-002] Auth & Boundary Rejection Matrix
`POST /invoice/generate` SHALL enforce SHA-256 `timingSafeEqual` Bearer auth, `64 KB` header/chunked stream limits, Option A arithmetic, and `customerEmail` validation, returning RFC 9457 `application/problem+json` on failure.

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

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `InvoiceDocument` | `invoiceNumber` | `received -> authenticated -> validated -> rendered \| rejected` | Stateless; zero persistence in R2, KV, or Redis |
| `PdfPreprodEnv` | `rkb-pdf-worker-preprod` | `configured -> secret_bound -> deployed` | `INVOICE_API_SECRET` bound out-of-band; zero plaintext secrets in git |

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Endpoint P99 latency (50-req Miniflare) | `< 200 ms` (`< 50 ms` CPU) | `bun test workers/tests/pdf.test.ts` |
| `SC-002` | Banned dependency compliance & `env.preprod` dry-run | `0` violations; `dry-run` exit `0` | `edge/cli.ts check` & `wrangler deploy --dry-run --env preprod` |

- **Owned Dossiers**:
  - [TECH-010-pdf-compilation.md](dossiers/TECH-010-pdf-compilation.md)
  - [TECH-015-pdf-env-preprod.md](dossiers/TECH-015-pdf-env-preprod.md)
