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
  - TECH-043-pdf-staging-deploy-parity-and-wf05-failfast.md
  - TECH-047-grind-size-pdf-invoice-and-wf05-propagation.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-07
version: 1.0.5
verified_commit: bd59ef81dc60c7a027ee89e51b8eace717f1b864
last_updated: "2026-12-07"
---
# Living Spec: Stateless PDF Invoice Compilation

## 1. Purpose & Architecture Overview

Compile settled B2B coffee orders into print-ready A4 PDF invoices on demand at the edge (`POST /invoice/generate`) without headless browsers, custom font binaries, or object storage persistence, deployed as `rkb-pdf-worker-preprod` (`env.preprod`).

- **Worker Endpoint (`workers/src/pdf/index.ts`, `compile.ts`, `sanitize.ts`, `types.ts`)**: Enforces SHA-256 `crypto.subtle.timingSafeEqual` Bearer auth (`INVOICE_API_SECRET`), `64 KB` body limit (`MAX_INVOICE_BODY_BYTES = 64 * 1024`, header + chunked stream), and RFC 9457 `application/problem+json` errors (`401 RKB_UNAUTHORIZED`, `400 RKB_INVALID_PAYLOAD`, `404 RKB_NOT_FOUND`, `405 RKB_METHOD_NOT_ALLOWED`, `413 RKB_PAYLOAD_TOO_LARGE`).
- **PDF Rendering (`workers/src/pdf/compile.ts`)**: Uses `pdf-lib` Standard 14 fonts with `useObjectStreams: false`, conditional `"LUNAS"` watermark (`45°`, `opacity: 0.16`) when `settled === true`, `O(log N)` `fitTextToWidth` (`DESC_MAX_WIDTH_PT = 248`), pagination constants `CONTINUATION_ITEMS_Y = 780`, `MIN_ITEM_Y = 220`, `FOOTER_CLEARANCE_Y = 80`, `TOTALS_REQUIRED_HEIGHT = 140`, `FOOTER_Y = 56`, `Page X of Y` footers, and optional `grind_size` muted `8 pt` sub-line (`Giling: <grind_size>`, advancing row height from `22 pt` to `30 pt`, `TECH-047`).
- **WinAnsi Sanitization (`workers/src/pdf/sanitize.ts`)**: NFKD diacritic normalization, Windows-1252 punctuation mapping, non-WinAnsi stripping, and `"-"` fallback; validates `ALLOWED_ROOT_KEYS` (including optional/nullable `shipping_address`) and `ALLOWED_ITEM_KEYS` (including optional/nullable `grind_size` of `1..32` chars).
- **Preprod Wrangler Config (`workers/src/pdf/wrangler.jsonc`)**: Defines top-level `rkb-pdf-worker` and `env.preprod` (`name: "rkb-pdf-worker-preprod"`, `workers_dev: true`), inherited top-level `observability`, and zero plaintext secrets in `vars`.
- **Deploy Parity & `WF-05` `4xx` Fail-Fast (`TECH-043`, `TECH-047`)**: Keeps `pdf-staging.rkb-chatbot-hobby.my.id` (`rkb-pdf-worker-preprod`) in schema parity with `sanitize.ts` (`shipping_address` and optional `items[].grind_size` allowed), enforces a `shipping_address` parity probe in `PREPROD_E2E=1`, ensures `WF-05` `Fetch Invoice PDF` (`wf05-fetch-pdf`, `maxTries: 1`, `waitBetweenTries: 0`) fails fast on non-retryable `4xx` (`attemptCount: 1`, `retryable: false`), and deploys `workers/src/pdf/` before `WF-05` forwards `grind_size`.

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

### Story 3 (P1): Preprod Deploy Parity & `WF-05` `4xx` Fail-Fast
- **Actor**: `WF-05 Delivery` / `Preprod E2E Evaluator`
- **Acceptance Scenarios**:
  1. **Given** a `POST /invoice/generate` request including `shipping_address`, **When** `PREPROD_E2E=1` Group 4 probes `pdf-staging.rkb-chatbot-hobby.my.id`, **Then** the Worker accepts `shipping_address` and returns `200 application/pdf` (`%PDF-`).
  2. **Given** `WF-05` `Fetch Invoice PDF` receives a non-retryable `4xx` (`400`, `401`, `413`), **When** error handling runs, **Then** it fails fast in `1` attempt (`retryable: false`) and releases `idemp:fulfill:tg:{orderId}` without waiting 3 retries.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Stateless A4 PDF Compilation & WinAnsi Sanitization
`POST /invoice/generate` SHALL compile an A4 PDF using `pdf-lib` Standard 14 fonts (`useObjectStreams: false`), stamp `"LUNAS"` (`45°`, `opacity: 0.16`) when `settled === true`, sanitize all dynamic strings via WinAnsi normalization, and paginate at `MIN_ITEM_Y = 220` (`FOOTER_CLEARANCE_Y = 80`, `TOTALS_REQUIRED_HEIGHT = 140`) with `Page X of Y` footers.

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

### Requirement: [REQ-003] `pdf-staging` Deploy Parity & `WF-05` `4xx` Fail-Fast (`TECH-043`)
Live `pdf-staging` (`rkb-pdf-worker-preprod`) SHALL accept `shipping_address` in `POST /invoice/generate` and be verified by `tests/e2e/rkb-preprod-e2e.test.ts` Group 4. `WF-05` `Init Context & Claim TG Lock` SHALL preserve `shipping_address`, while `Fetch Invoice PDF` SHALL fail-fast (`attemptCount: 1`, `retryable: false`) on non-retryable `4xx` (`!= 429`) and retry `429`/`5xx` up to `3` attempts.

```gherkin
Scenario: Preprod E2E Group 4 verifies pdf-staging shipping_address parity
  Given pdf-staging.rkb-chatbot-hobby.my.id is deployed from workers/src/pdf/
  When PREPROD_E2E=1 Group 4 posts an InvoiceGenerateRequest containing shipping_address
  Then the response status is 200 and Content-Type is "application/pdf"

Scenario: WF-05 fails fast on non-retryable 4xx from Fetch Invoice PDF
  Given a PAID order in WF-05 with shipping_address in pdfPayload
  When POST /invoice/generate returns HTTP 400 RKB_INVALID_PAYLOAD
  Then Fetch Invoice PDF makes exactly 1 HTTP attempt
  And Release TG Claim & Log Error releases idemp:fulfill:tg:{orderId} and logs retryable=false
```

### Requirement: [REQ-004] Optional `grind_size` Sub-Line Rendering & Deploy-Ordered `WF-05` Propagation (`TECH-047`)
`InvoiceLineItem` and `ALLOWED_ITEM_KEYS` in `workers/src/pdf/` SHALL accept optional/nullable `grind_size` (`1..32` chars or `null`/`undefined`) and render it in `compile.ts` as a muted `8 pt` sub-line (`Giling: <grind_size>`) under `${sku} - ${description}` without truncating `DESC_MAX_WIDTH_PT = 248`. `WF-05` `Init Context & Claim TG Lock` SHALL forward optional non-empty `grind_size` to `pdfPayload` and include it in `tgCaption`/`emailHtml`, strictly deployed **after** `workers/src/pdf/` is live on `rkb-pdf-worker-preprod`.

```gherkin
Scenario: PDF Worker accepts optional grind_size and renders muted sub-line
  Given a valid InvoiceGenerateRequest with items[0].grind_size = "Giling Sedang"
  When POST /invoice/generate compiles the PDF
  Then the response status is 200 and Content-Type is "application/pdf"
  And the PDF renders "Giling: Giling Sedang" as a muted sub-line without truncating the item title

Scenario: Legacy payload without grind_size remains 200 OK
  Given a valid InvoiceGenerateRequest omitting grind_size on all items
  When POST /invoice/generate compiles the PDF
  Then the response status is 200 and no "Giling:" sub-line is rendered
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `InvoiceDocument` | `invoiceNumber` | `received -> authenticated -> validated -> rendered \| rejected` | Stateless; zero persistence in R2, KV, or Redis |
| `PdfPreprodEnv` | `rkb-pdf-worker-preprod` | `configured -> secret_bound -> deployed` | `INVOICE_API_SECRET` bound out-of-band; zero plaintext secrets in git; parity with `sanitize.ts` |

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Endpoint P99 latency (50-req Miniflare) | `< 200 ms` (`< 50 ms` CPU) | `bun test workers/tests/pdf.test.ts` |
| `SC-002` | Banned dependency compliance & `env.preprod` dry-run | `0` violations; `dry-run` exit `0` | `edge/cli.ts check` & `wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc` |
| `SC-003` | `WF-05` `4xx` fail-fast (`1` attempt) & `pdf-staging` `shipping_address` E2E parity | `1` attempt on `400`/`401`/`413`; `200` on Group 4 E2E | `workflows/tests/delivery.test.ts` & `PREPROD_E2E=1` Group 4 |
| `SC-004` | Optional `grind_size` PDF sub-line & `WF-05` propagation | `200` with/without `grind_size`; no title truncation | `workers/tests/pdf.test.ts` & `workflows/tests/delivery.test.ts` |

- **Owned Dossiers**:
  - [TECH-010-pdf-compilation.md](dossiers/TECH-010-pdf-compilation.md)
  - [TECH-015-pdf-env-preprod.md](dossiers/TECH-015-pdf-env-preprod.md)
  - [TECH-043-pdf-staging-deploy-parity-and-wf05-failfast.md](dossiers/TECH-043-pdf-staging-deploy-parity-and-wf05-failfast.md)
  - [TECH-047-grind-size-pdf-invoice-and-wf05-propagation.md](dossiers/TECH-047-grind-size-pdf-invoice-and-wf05-propagation.md)
