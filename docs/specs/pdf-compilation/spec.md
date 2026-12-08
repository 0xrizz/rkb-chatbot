---
title: Stateless PDF Invoice Compilation Draft Specification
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
  - TECH-054-pdf-prod-worker-custom-domain.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-12-08
version: 1.0.6
verified_commit: 534e7f65df4e594291f6842a732088b8f503d694
last_updated: 2026-12-08
---
# Living Spec: Stateless PDF Invoice Compilation

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/pdf-compilation/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/pdf-compilation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature pdf-compilation --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Compile settled B2B coffee orders into print-ready A4 PDF invoices on demand at the edge (`POST /invoice/generate`) without headless browsers, custom font binaries, or object storage persistence, serving both pre-production (`rkb-pdf-worker-preprod`) and production (`rkb-pdf-worker` on `pdf.rkb-chatbot-hobby.my.id`).

### Problem Statement
- **Trigger**: Production cutover of `rkb-pdf-worker` onto custom domain `pdf.rkb-chatbot-hobby.my.id` (`workers_dev: false`) exposes a gap in the living spec, which only documents `env.preprod` (`rkb-pdf-worker-preprod`).
- **Current Behavior**: `docs/specs/pdf-compilation/spec.md` tracks `PdfPreprodEnv` (`TECH-015`, `TECH-043`, `TECH-047`) but lacks `PdfProdEnv`, `workers_dev: false`, custom domain routing, and production `INVOICE_API_SECRET` smoke parity.
- **Impact**: Operators and `WF-05 Delivery` lack a verified, spec-backed production contract guaranteeing `401` fail-closed auth and `200 application/pdf` parity for `shipping_address` and `grind_size` on `pdf.rkb-chatbot-hobby.my.id`.

### Proposed Solution
Extend `pdf-compilation` with `TECH-054` and `PdfProdEnv` so top-level `rkb-pdf-worker` enforces `workers_dev: false`, binds `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), keeps `INVOICE_API_SECRET` out-of-band, preserves `env.preprod` (`rkb-pdf-worker-preprod`), and passes production config + live `POST /invoice/generate` smoke parity.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Generate Settled A4 PDF Invoice
- **Actor**: `WF-05 Delivery` / `PDF Worker`
- **Why this priority**: Core invoice compilation and fail-closed Bearer auth cannot be deferred without blocking B2B order settlement.
- **Independent Test**: Invoke `POST /invoice/generate` in Miniflare or against `rkb-pdf-worker` with valid and invalid Bearer tokens.
- **Acceptance Scenarios**:
  1. **Given** a valid settled order payload and Bearer token, **When** `POST /invoice/generate` is called, **Then** the Worker returns `200 OK` with `Content-Type: application/pdf` and raw `Uint8Array` bytes in `< 200 ms` P99.
  2. **Given** `settled: true`, **When** the PDF is compiled, **Then** every page contains the `"LUNAS"` watermark rotated `45°` behind foreground totals (`settled: false` omits it).
  3. **Given** a missing or invalid Bearer token, **When** `POST /invoice/generate` is called, **Then** the Worker rejects with `401 RKB_UNAUTHORIZED` RFC 9457 error.

### Story 2 (P1): Production Cutover, Custom Domain & Smoke Parity
- **Actor**: `Operator` / `WF-05 Delivery`
- **Why this priority**: Production cutover requires `workers_dev: false`, `pdf.rkb-chatbot-hobby.my.id`, out-of-band `INVOICE_API_SECRET`, and parity for `shipping_address` + `grind_size`.
- **Independent Test**: Validate `wrangler.jsonc` via `prod-wrangler-config.test.ts`, run `wrangler deploy --dry-run`, and probe `POST /invoice/generate`.
- **Acceptance Scenarios**:
  1. **Given** production `wrangler.jsonc` configuration, **When** config tests run, **Then** `name` is `"rkb-pdf-worker"`, `workers_dev` is `false`, `routes` binds `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), `env.preprod` is preserved, and zero secrets appear in git.
  2. **Given** `rkb-pdf-worker` is deployed with `INVOICE_API_SECRET` bound out-of-band, **When** `POST /invoice/generate` is probed without auth and with valid auth (`shipping_address` + `grind_size`), **Then** unauthenticated returns `401 RKB_UNAUTHORIZED` and authenticated returns `200 application/pdf` (`%PDF-`).

### Story 3 (P1): Preprod Deploy Parity & `WF-05` `4xx` Fail-Fast
- **Actor**: `WF-05 Delivery` / `Preprod E2E Evaluator`
- **Why this priority**: Prevents stale staging deployments and unnecessary `WF-05` retry loops on `4xx` errors.
- **Independent Test**: Run `PREPROD_E2E=1` Group 4 and `workflows/tests/delivery.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** a `POST /invoice/generate` request including `shipping_address`, **When** `PREPROD_E2E=1` Group 4 probes `pdf-staging.rkb-chatbot-hobby.my.id`, **Then** the Worker accepts `shipping_address` and returns `200 application/pdf` (`%PDF-`).
  2. **Given** `WF-05` `Fetch Invoice PDF` receives a non-retryable `4xx` (`400`, `401`, `413`), **When** error handling runs, **Then** it fails fast in `1` attempt (`retryable: false`) and releases `idemp:fulfill:tg:{orderId}` without waiting 3 retries.

### Story 4 (P2): WinAnsi Sanitization & Multi-Page Pagination
- **Actor**: `B2B Customer / Order Payload`
- **Why this priority**: Prevents `pdf-lib` Standard 14 font encoding crashes and layout overlap on large B2B orders.
- **Independent Test**: Submit accented/emoji strings and 25-item payloads to `POST /invoice/generate`.
- **Acceptance Scenarios**:
  1. **Given** a `customerName` containing emojis or accented characters, **When** `POST /invoice/generate` compiles the PDF, **Then** diacritics normalize to ASCII/Latin-1, emojis are stripped (`"-"` if empty), and compilation succeeds with `200 OK`.
  2. **Given** an order with 25 line items, **When** `POST /invoice/generate` compiles the PDF, **Then** items overflow cleanly onto a second A4 page with `Page X of Y` footers and totals intact.

### Edge Cases & Unwanted Behavior
- **Unauthenticated or Missing Secret**: If `INVOICE_API_SECRET` is unset or mismatched, `verifyBearerSecret` MUST fail closed with `401 RKB_UNAUTHORIZED`.
- **Malformed or Oversized Payload**: Payloads exceeding `64 KB` (`MAX_INVOICE_BODY_BYTES`) or failing `ALLOWED_ROOT_KEYS` / `ALLOWED_ITEM_KEYS` MUST return `413` or `400` RFC 9457 `application/problem+json`.
- **Public `*.workers.dev` Exposure**: Top-level production `workers_dev` MUST remain `false` so traffic enters only via `pdf.rkb-chatbot-hobby.my.id`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-005] Production `rkb-pdf-worker` Custom Domain, `workers_dev: false` & Smoke Parity (`TECH-054`)
Top-level `rkb-pdf-worker` SHALL set `workers_dev: false`, bind custom domain `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), preserve `env.preprod` (`rkb-pdf-worker-preprod`, `workers_dev: true`), store zero plaintext secrets in `wrangler.jsonc`, and serve `POST /invoice/generate` with fail-closed `401` auth and `200 application/pdf` parity for `shipping_address` and `grind_size`.

#### Scenario: Production wrangler.jsonc enforces custom domain, workers_dev false, and zero secrets
```gherkin
Scenario: Production wrangler.jsonc enforces custom domain, workers_dev false, and zero secrets
  Given workers/src/pdf/wrangler.jsonc is loaded
  When production configuration invariants are verified
  Then top-level name is "rkb-pdf-worker" and workers_dev is false
  And routes contains pattern "pdf.rkb-chatbot-hobby.my.id" with custom_domain true
  And env.preprod preserves name "rkb-pdf-worker-preprod" and workers_dev true
  And zero plaintext secrets appear in wrangler.jsonc
```

#### Scenario: Production POST /invoice/generate fails closed on missing auth and renders PDF with shipping_address and grind_size
```gherkin
Scenario: Production POST /invoice/generate fails closed on missing auth and renders PDF with shipping_address and grind_size
  Given rkb-pdf-worker is deployed to pdf.rkb-chatbot-hobby.my.id with INVOICE_API_SECRET bound out-of-band
  When an unauthenticated POST /invoice/generate request is sent
  Then the response status is 401 and error code is "RKB_UNAUTHORIZED"
  When an authenticated POST /invoice/generate request with shipping_address and items[0].grind_size is sent
  Then the response status is 200 and Content-Type is "application/pdf"
```

## MODIFIED Requirements

### Requirement: [REQ-001] Stateless A4 PDF Compilation & WinAnsi Sanitization
`POST /invoice/generate` SHALL compile an A4 PDF using `pdf-lib` Standard 14 fonts (`useObjectStreams: false`), stamp `"LUNAS"` (`45°`, `opacity: 0.16`) when `settled === true`, sanitize all dynamic strings via WinAnsi normalization, and paginate at `MIN_ITEM_Y = 220` (`FOOTER_CLEARANCE_Y = 80`, `TOTALS_REQUIRED_HEIGHT = 140`) with `Page X of Y` footers.

#### Scenario: Compile settled A4 invoice with LUNAS watermark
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

#### Scenario: Reject unauthorized or malformed invoice requests
```gherkin
Scenario Outline: Reject unauthorized or malformed invoice requests
  Given a POST /invoice/generate request with "<condition>"
  When the Worker processes the request
  Then the response status is <http_status>
  And the error code is "<error_code>"

  Examples:
    | condition                 | http_status | error_code            |
    | invalid_bearer            | 401         | RKB_UNAUTHORIZED      |
    | missing_order_id          | 400         | RKB_INVALID_PAYLOAD   |
    | empty_customer_email      | 400         | RKB_INVALID_PAYLOAD   |
    | arithmetic_mismatch       | 400         | RKB_INVALID_PAYLOAD   |
    | body_exceeds_64kb         | 413         | RKB_PAYLOAD_TOO_LARGE |
    | chunked_body_exceeds_64kb | 413         | RKB_PAYLOAD_TOO_LARGE |
```

### Requirement: [REQ-003] `pdf-staging` Deploy Parity & `WF-05` `4xx` Fail-Fast (`TECH-043`)
Live `pdf-staging` (`rkb-pdf-worker-preprod`) SHALL accept `shipping_address` in `POST /invoice/generate` and be verified by `tests/e2e/rkb-preprod-e2e.test.ts` Group 4. `WF-05` `Init Context & Claim TG Lock` SHALL preserve `shipping_address`, while `Fetch Invoice PDF` SHALL fail-fast (`attemptCount: 1`, `retryable: false`) on non-retryable `4xx` (`!= 429`) and retry `429`/`5xx` up to `3` attempts.

#### Scenario: Preprod E2E Group 4 verifies pdf-staging shipping_address parity
```gherkin
Scenario: Preprod E2E Group 4 verifies pdf-staging shipping_address parity
  Given pdf-staging.rkb-chatbot-hobby.my.id is deployed from workers/src/pdf/
  When PREPROD_E2E=1 Group 4 posts an InvoiceGenerateRequest containing shipping_address
  Then the response status is 200 and Content-Type is "application/pdf"
```

#### Scenario: WF-05 fails fast on non-retryable 4xx from Fetch Invoice PDF
```gherkin
Scenario: WF-05 fails fast on non-retryable 4xx from Fetch Invoice PDF
  Given a PAID order in WF-05 with shipping_address in pdfPayload
  When POST /invoice/generate returns HTTP 400 RKB_INVALID_PAYLOAD
  Then Fetch Invoice PDF makes exactly 1 HTTP attempt
  And Release TG Claim & Log Error releases idemp:fulfill:tg:{orderId} and logs retryable=false
```

### Requirement: [REQ-004] Optional `grind_size` Sub-Line Rendering & Deploy-Ordered `WF-05` Propagation (`TECH-047`)
`InvoiceLineItem` and `ALLOWED_ITEM_KEYS` in `workers/src/pdf/` SHALL accept optional/nullable `grind_size` (`1..32` chars or `null`/`undefined`) and render it in `compile.ts` as a muted `8 pt` sub-line (`Giling: <grind_size>`) under `${sku} - ${description}` without truncating `DESC_MAX_WIDTH_PT = 248`. `WF-05` `Init Context & Claim TG Lock` SHALL forward optional non-empty `grind_size` to `pdfPayload` and include it in `tgCaption`/`emailHtml`, strictly deployed **after** `workers/src/pdf/` is live on `rkb-pdf-worker-preprod`.

#### Scenario: PDF Worker accepts optional grind_size and renders muted sub-line
```gherkin
Scenario: PDF Worker accepts optional grind_size and renders muted sub-line
  Given a valid InvoiceGenerateRequest with items[0].grind_size = "Giling Sedang"
  When POST /invoice/generate compiles the PDF
  Then the response status is 200 and Content-Type is "application/pdf"
  And the PDF renders "Giling: Giling Sedang" as a muted sub-line without truncating the item title
```

#### Scenario: Legacy payload without grind_size remains 200 OK
```gherkin
Scenario: Legacy payload without grind_size remains 200 OK
  Given a valid InvoiceGenerateRequest omitting grind_size on all items
  When POST /invoice/generate compiles the PDF
  Then the response status is 200 and no "Giling:" sub-line is rendered
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `InvoiceDocument` | `invoiceNumber` | `received -> authenticated -> validated -> rendered \| rejected` | Stateless; zero persistence in R2, KV, or Redis |
| `PdfPreprodEnv` | `rkb-pdf-worker-preprod` | `configured -> secret_bound -> deployed` | `INVOICE_API_SECRET` bound out-of-band; zero plaintext secrets in git; parity with `sanitize.ts` |
| `PdfProdEnv` | `rkb-pdf-worker` | `configured -> secret_bound -> deployed -> verified` | `workers_dev: false`; custom domain `pdf.rkb-chatbot-hobby.my.id`; `INVOICE_API_SECRET` bound out-of-band; zero plaintext secrets in git |

### State Transition Guardrails
- **Monotonic Transitions**: `PdfProdEnv` MUST NOT be marked `verified` until both unauthenticated `401` and authenticated `200 application/pdf` (`shipping_address` + `grind_size`) parity are observed.
- **Secret Hygiene**: `INVOICE_API_SECRET` MUST never be committed to `wrangler.jsonc` or `.scratch/` artifacts.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Endpoint P99 latency (50-req Miniflare) | `< 200 ms` (`< 50 ms` CPU) | `bun test workers/tests/pdf.test.ts` |
| `SC-002` | Banned dependency compliance & `env.preprod` dry-run | `0` violations; `dry-run` exit `0` | `edge/cli.ts check` & `wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc` |
| `SC-003` | `WF-05` `4xx` fail-fast (`1` attempt) & `pdf-staging` `shipping_address` E2E parity | `1` attempt on `400`/`401`/`413`; `200` on Group 4 E2E | `workflows/tests/delivery.test.ts` & `PREPROD_E2E=1` Group 4 |
| `SC-004` | Optional `grind_size` PDF sub-line & `WF-05` propagation | `200` with/without `grind_size`; no title truncation | `workers/tests/pdf.test.ts` & `workflows/tests/delivery.test.ts` |
| `SC-005` | Production `rkb-pdf-worker` config, `dry-run` & live smoke parity | `workers_dev: false`; `dry-run` exit `0`; `401` unauth / `200 %PDF-` auth | `workers/tests/prod-wrangler-config.test.ts` & `wrangler deploy --dry-run --config src/pdf/wrangler.jsonc` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-010-pdf-compilation.md` — Stateless A4 `pdf-lib` compiler & WinAnsi sanitization
  - `dossiers/TECH-015-pdf-env-preprod.md` — `env.preprod` (`rkb-pdf-worker-preprod`) Wrangler config
  - `dossiers/TECH-043-pdf-staging-deploy-parity-and-wf05-failfast.md` — `pdf-staging` `shipping_address` parity & `WF-05` `4xx` fail-fast
  - `dossiers/TECH-047-grind-size-pdf-invoice-and-wf05-propagation.md` — Optional `grind_size` sub-line & deploy-ordered propagation
  - `dossiers/TECH-054-pdf-prod-worker-custom-domain.md` — Production `rkb-pdf-worker` cutover, `pdf.rkb-chatbot-hobby.my.id`, `workers_dev: false`, and live smoke parity
- **Bounded Surfaces Modified**:
  - `DocumentFulfillment` (`workers/src/pdf/`): Edge PDF compilation Worker and Wrangler production/preprod configuration.
- **Cross-Boundary Interactions**:
  - `WF-05 Delivery -> rkb-pdf-worker`: HTTPS `POST https://pdf.rkb-chatbot-hobby.my.id/invoice/generate` with Bearer `INVOICE_API_SECRET`.
- **Public-Seam Testing Decisions**:
  - Test `wrangler.jsonc` invariants via `workers/tests/prod-wrangler-config.test.ts`, HTTP seam via `workers/tests/pdf.test.ts`, and `wrangler deploy --dry-run`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `INVOICE_API_SECRET` is provisioned out-of-band via `wrangler secret put INVOICE_API_SECRET --config src/pdf/wrangler.jsonc` before live production smoke verification.
- Cloudflare DNS / Custom Domain routing for `pdf.rkb-chatbot-hobby.my.id` is active on the target Cloudflare account.

### Open Clarifications (Strictly <= 3 Markers)
None.

### Out of Scope
- Persisting compiled PDFs to R2, KV, or Redis.
- Modifying `TECH-015` or `WF-05` workflow node structure.
