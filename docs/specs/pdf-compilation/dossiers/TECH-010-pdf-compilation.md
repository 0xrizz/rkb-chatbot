---
id: TECH-010
title: "[One-Way Door] Stateless A4 PDF Invoice Compilation Worker"
category: technical-spec
status: accepted
domain: "pdf-compilation"
date: "2026-11-30"
decision_makers: ["architect", "human-reviewer"]
governing_tickets: ["BOT-10"]
supersedes: []
---

# TECH-010: [One-Way Door] Stateless A4 PDF Invoice Compilation Worker

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 4 (`DocumentFulfillment`), originating from `BOT-10` (`US-04`).
  - **One-Way Door Classification:** `[One-Way Door]` because implementation touches `workers/**` (`ONE_WAY_DOOR_GLOBS`). Requires explicit human approval before Stage 4 execution.
  - Strict runtime constraints: Cloudflare Workers V8 isolate (`128 MB` limit), `< 50 ms` CPU time, `< 200 ms` P99 end-to-end latency, `< 15 MB` peak heap, zero Chromium/Playwright/Puppeteer, zero `@pdf-lib/fontkit`, zero R2 or filesystem writes.
- **Explicit Non-Goals (with Rationale):**
  - **Custom TTF/OTF Font Embedding:** Excluded because `@pdf-lib/fontkit` font subsetting spikes V8 CPU and heap budgets; Standard 14 fonts with WinAnsi sanitization are used instead.
  - **Persistent PDF Storage (R2 / S3 / Disk):** Excluded to keep the Worker stateless, avoid storage egress latency, and return raw `Uint8Array` bytes directly in memory.
  - **Outbound Delivery (Telegram / SMTP):** Excluded from `TECH-010` and owned by `TECH-011` (`multi-channel-delivery`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / External Caller"]
        CALLER["Authenticated Internal Caller (n8n WF-05)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Compute (Cloudflare Worker)"]
        AUTH["Bearer Auth + Schema Guard"]
        SANITIZE["WinAnsi Sanitizer (NFKD + 0x20-0xFF)"]
        PDFLIB["pdf-lib A4 Renderer (Standard 14 + LUNAS 45 deg)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (Upstream State)"]
        N8N["n8n WF-05 Fulfillment Orchestrator"]
    end

    N8N -->|"HTTPS POST /invoice/generate (Bearer Secret)"| AUTH
    CALLER -.->|"Rejected 401 if missing/invalid Bearer"| AUTH
    AUTH --> SANITIZE --> PDFLIB
    PDFLIB -->|"200 OK application/pdf (Uint8Array, useObjectStreams: false)"| N8N
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Stateless V8 isolate execution under `< 50 ms` CPU and `< 200 ms` P99 latency.
  2. Zero banned runtime dependencies (`puppeteer`, `playwright`, `canvas`, `sharp`, `pdfkit`, `@pdf-lib/fontkit`, `node:fs`) enforced by `edge/cli.ts check`.
  3. Deterministic WinAnsi rendering of Indonesian customer names, SKUs, and IDR amounts without runtime encoding crashes.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | No PDF generation endpoint | Zero effort | Fails `US-04` invoice delivery requirement | **Rejected** — blocks fulfillment |
| **Option 1: Cloudflare Worker + `pdf-lib` (Standard 14 + `useObjectStreams: false`)** | Stateless V8 Worker compiling A4 PDF in memory | `< 50 ms` CPU, zero Chromium/fontkit/R2, deterministic WinAnsi | No custom brand `.ttf` fonts; diacritics/emojis stripped | **Accepted** — satisfies all hard budgets |
| **Option 2: Containerized Headless Chromium / PDFKit** | Render HTML to PDF in Docker | Full CSS & Unicode font support | Exceeds `< 200 ms` P99, high RAM, banned in `workers/**` | **Rejected** — violates edge compute & memory limits |

- **Decision Outcome & Consequences:**
  - *Positive:* Predictable sub-50 ms CPU execution, `4-25 KB` PDF output, and clean Miniflare `fetch` testability.
  - *Negative / Debt:* Non-WinAnsi characters (emojis, CJK, Arabic) are replaced or stripped to `"-"`; watermark text is fixed to `"LUNAS"` at `45°` when `settled === true`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — introduces `workers/**` surface and public/edge API contract; requires `approved_one_way_doors` on Stage 4 `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy `rkb-pdf-worker` (`workers/src/pdf/wrangler.jsonc`, `compatibility_date: "2026-01-01"`, `observability.enabled: true`, `logs.enabled: true`, `traces.enabled: true`) to Cloudflare Workers Paid tier, bind `INVOICE_API_SECRET` as a Worker secret, and wire `WF-05` (`Fetch Invoice PDF`) to `POST /invoice/generate`.
- **Rollback Path:** Revert `workers/src/pdf/**` via `git restore`, disable the `WF-05` HTTP invoice call, and fall back to text-only Telegram payment confirmation until fixed.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /invoice/generate` | Inbound | HTTPS + SHA-256 `timingSafeEqual` `Authorization: Bearer <INVOICE_API_SECRET>` | `< 200 ms` P99 (`< 50 ms` CPU; `< 100 ms` warmed 100-item) | Stateless deterministic render per `invoiceNumber` |

- **Contract Stability:** Breaking changes to the request payload or PDF response headers MUST increment the contract or set `supersedes: [TECH-010]`.
- **Route, Method & Body Guards (`workers/src/pdf/index.ts`):**
  - Unknown path returns `404 RKB_NOT_FOUND` (`Connection: close`); non-`POST` method on `/invoice/generate` returns `405 RKB_METHOD_NOT_ALLOWED` (`Allow: POST`, `Connection: close`).
  - `X-Trace-Id` header matching `/^[A-Za-z0-9._-]{1,64}$/` is echoed in `X-Trace-Id` response header and logs; otherwise a fresh `crypto.randomUUID()` is minted.
  - `64 KB` (`65536` bytes) payload ceiling is enforced via BOTH `Content-Length` fast-path rejection and `readStreamUpTo` bounded chunked stream reader (`MAX_DRAIN_BYTES = 262144`), returning `413 RKB_PAYLOAD_TOO_LARGE` before JSON decoding.

### 3.2 Persistence, Cache & Lock Contracts

- **Stateless Execution Policy:** The `/invoice/generate` Worker holds zero persistent state, zero Redis connections, zero KV writes, and zero R2 object writes.
- **Buffer Discipline:** Return `new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf", "Content-Length": String(pdfBytes.byteLength), "X-Trace-Id": traceId } })` directly from `pdfDoc.save({ useObjectStreams: false })` without base64 duplication.
- **Validation & Arithmetic Policy (Option A, `workers/src/pdf/sanitize.ts`):**
  - Enforce strict root keys (`ALLOWED_ROOT_KEYS`) and line-item keys (`ALLOWED_ITEM_KEYS`), fatal UTF-8 JSON decoding, RFC 3339 calendar-validated `paymentTimestamp` (`20..64` chars), `paymentMethod === "Dynamic QRIS"`, `1 <= items.length <= 100`, and `10 <= uniqueCode <= 999`.
  - **Arithmetic Consistency (Option A):** `subtotalIdr === sum(items.subtotalIdr)` and `grandTotalIdr === subtotalIdr + uniqueCode`. Per-line wholesale discounts where `item.subtotalIdr !== item.qty * item.unitPriceIdr` are permitted.
  - **`customerEmail` Policy:** Omitted (`undefined`), `null`, or syntactically valid email (`3..254` chars, no control/whitespace, valid local `1..64` chars, domain `3..253` chars with `>= 2` labels and `[A-Za-z]{2,63}` TLD) is accepted; `""`, malformed strings, or non-string values are rejected with `400 RKB_INVALID_PAYLOAD`.
- **WinAnsi Sanitization & `O(log N)` Clamping (`workers/src/pdf/sanitize.ts`, `compile.ts`):**
  1. Replace `\r`, `\n`, `\t` with spaces and map Windows-1252 punctuation (`\u2018`/`\u2019` to `'`, `\u201C`/`\u201D` to `"`, `\u2013`/`\u2014` to `-`, `\u20AC` to `EUR`, `\u2026` to `...`, `\u00A0` to space).
  2. Normalize input with `.normalize("NFKD")` and strip combining marks `[\u0300-\u036f]`.
  3. Filter to printable ASCII (`0x20-0x7E`) and Latin-1 Supplement (`0xA0-0xFF`), collapse whitespace, and fall back to `"-"` if empty.
  4. Clamp variable-width text (`invoiceNumber` `350 pt`, `Customer`/`Telegram`/`Email` `270 pt`, `Order ID` `170 pt`, `(cont.)`/`(Summary)` header `300 pt`, `sku - description` `248 pt`, footer `Invoice: ... | Order: ...` `410 pt`) via `O(log N)` binary search `fitTextToWidth`.
  5. Render `"LUNAS"` (`84 pt`, `HelveticaBold`, `45°`, `opacity: 0.16`, behind foreground text) on every page ONLY when `settled === true`; omit completely when `settled === false`. Append `(Summary)` continuation page at `y = 780` if `y - 80 < 140` so totals never overlap the `y = 56` footer.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Received: POST /invoice/generate
    Received --> Authenticated: Valid Bearer Token
    Received --> Rejected: Missing/Invalid Bearer (401)
    Authenticated --> Validated: JSON Schema Valid
    Authenticated --> Rejected: Invalid Payload / Oversized (400/413)
    Validated --> Rendered: WinAnsi Sanitized + pdf-lib A4 + LUNAS 45deg
    Rendered --> [*]: 200 application/pdf (Uint8Array)
    Rejected --> [*]: RFC 9457 ProblemDetails
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Received` | `HTTP_POST` | Path equals `/invoice/generate` | `Received` | Assign `traceId` from `X-Trace-Id` or UUID |
| `Received -> Authenticated` | `VERIFY_BEARER` | SHA-256 + `crypto.subtle.timingSafeEqual` match against `INVOICE_API_SECRET` | `Authenticated` | Proceed to body size & stream check |
| `Received -> Rejected` | `AUTH_ROUTE_METHOD_FAIL` | Unknown path, non-`POST` method, or invalid Bearer token | `Rejected` | Emit `404`/`405`/`401` RFC 9457 (`Connection: close`) |
| `Authenticated -> Validated` | `PARSE_SCHEMA` | Body `<= 64 KB`, valid UTF-8 JSON, Option A arithmetic, and email rules | `Validated` | Sanitize text fields via WinAnsi pipeline |
| `Authenticated -> Rejected` | `SCHEMA_OR_SIZE_FAIL` | Malformed JSON, invalid email/arithmetic, or `> 64 KB` header/chunked stream | `Rejected` | Emit `400` (`RKB_INVALID_PAYLOAD`) or `413` (`RKB_PAYLOAD_TOO_LARGE`) |
| `Validated -> Rendered` | `COMPILE_PDF` | `pdfDoc.save({ useObjectStreams: false })` succeeds | `Rendered` | Return `200` `application/pdf` + `Content-Length` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-010-invoice-generate.json",
  "title": "InvoiceGenerateRequest",
  "$defs": {
    "InvoiceLineItem": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "minLength": 1, "maxLength": 64 },
        "description": { "type": "string", "minLength": 1, "maxLength": 200 },
        "qty": { "type": "integer", "minimum": 1 },
        "unitPriceIdr": { "type": "integer", "minimum": 0 },
        "subtotalIdr": { "type": "integer", "minimum": 0 }
      },
      "required": ["sku", "description", "qty", "unitPriceIdr", "subtotalIdr"],
      "unevaluatedProperties": false
    },
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "invoiceNumber": { "type": "string", "minLength": 1, "maxLength": 64 },
    "orderId": { "type": "string", "minLength": 1, "maxLength": 64 },
    "paymentTimestamp": { "type": "string", "format": "date-time" },
    "paymentMethod": { "type": "string", "const": "Dynamic QRIS" },
    "settlementRefId": { "type": "string", "minLength": 1, "maxLength": 128 },
    "customerName": { "type": "string", "minLength": 1, "maxLength": 120 },
    "telegramHandleOrId": { "type": "string", "minLength": 1, "maxLength": 64 },
    "customerEmail": { "type": ["string", "null"], "format": "email" },
    "items": {
      "type": "array",
      "minItems": 1,
      "maxItems": 100,
      "items": { "$ref": "#/$defs/InvoiceLineItem" }
    },
    "subtotalIdr": { "type": "integer", "minimum": 0 },
    "uniqueCode": { "type": "integer", "minimum": 10, "maximum": 999 },
    "grandTotalIdr": { "type": "integer", "minimum": 0 },
    "settled": { "type": "boolean" }
  },
  "required": [
    "invoiceNumber",
    "orderId",
    "paymentTimestamp",
    "paymentMethod",
    "settlementRefId",
    "customerName",
    "telegramHandleOrId",
    "items",
    "subtotalIdr",
    "uniqueCode",
    "grandTotalIdr",
    "settled"
  ],
  "unevaluatedProperties": false
}
```

```typescript
export interface InvoiceLineItem {
  readonly sku: string;
  readonly description: string;
  readonly qty: number;
  readonly unitPriceIdr: number;
  readonly subtotalIdr: number;
}

export interface InvoiceGenerateRequest {
  readonly invoiceNumber: string;
  readonly orderId: string;
  readonly paymentTimestamp: string;
  readonly paymentMethod: "Dynamic QRIS";
  readonly settlementRefId: string;
  readonly customerName: string;
  readonly telegramHandleOrId: string;
  readonly customerEmail?: string | null;
  readonly items: readonly InvoiceLineItem[];
  readonly subtotalIdr: number;
  readonly uniqueCode: number;
  readonly grandTotalIdr: number;
  readonly settled: boolean;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| WinAnsi Sanitizer | Emoji, CJK, or Arabic in `customerName` | `pdf-lib` throws `WinAnsi cannot encode` | Pre-render sanitization unit test | Strip unsupported code points, normalize NFKD, fallback to `"-"` |
| Pagination Engine | Order has `> 18` line items or `y < 220` | Table or totals block overflows footer | `rowsOnPage >= 18` / `y - 80 < 140` check | Add `(cont.)` or `(Summary)` `PageSizes.A4` page at `y = 780`, stamp `Page X of Y` at `y = 56` |
| Long Header/Footer Text | Schema-max `64`-char `invoiceNumber` or `orderId` | Text overlaps `Order ID:` or `Page X of Y` | `O(log N)` `fitTextToWidth` bounds check | Clamp header/footer metadata and `sku - description` with `"..."` using binary search |
| V8 Isolate CPU | Large `100`-item payload or object streams | Exceeds `50 ms` CPU budget | `pdfDoc.save({ useObjectStreams: false })` | Cap `items <= 100`, disable object streams, use `O(log N)` width fitting, omit custom fonts |
| Request Body | `Content-Length > 64 KB`, chunked stream `> 64 KB`, or non-JSON | Memory spike or parse crash | `Content-Length` + `readStreamUpTo` guard | Reject early with `413` / `400` (`application/problem+json`) before `PDFDocument.create()` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Stateless; no mutation | Fix `Authorization: Bearer` header |
| `RKB_NOT_FOUND` | `404` | No (`4xx`) | Stateless; no mutation | Target `POST /invoice/generate` |
| `RKB_METHOD_NOT_ALLOWED` | `405` | No (`4xx`) | Stateless; no mutation (`Allow: POST`) | Send HTTP `POST` |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Stateless; no mutation | Fix JSON schema, `customerEmail`, or Option A arithmetic |
| `RKB_PAYLOAD_TOO_LARGE` | `413` | No (`4xx`) | Stateless; no mutation | Split or truncate request at or below `65536` bytes |
| `RKB_PDF_RENDER_ERROR` | `500` | Yes (`5xx`) | Safe to retry; Worker is stateless | Retry with bounded backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_EDGE` | `WF-05` Orchestrator | `POST /invoice/generate` with Bearer secret | Unauthenticated access, arbitrary file/R2 access |
| `TZ_EDGE` Worker | V8 Isolate | In-memory `pdf-lib` compilation only | `node:fs`, `puppeteer`, `@pdf-lib/fontkit`, outbound fetch |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized caller invokes `/invoice/generate` | Constant-time Bearer token check against `INVOICE_API_SECRET` | Miniflare `fetch` L2 test |
| **Tampering** | Caller injects fake `settled: true` or altered totals | Only authenticated `WF-05` holds `INVOICE_API_SECRET`; Worker validates schema | Miniflare `fetch` L1/L2 test |
| **Repudiation** | Missing correlation between PDF and order | Log `traceId`, `orderId`, `invoiceNumber`, `latencyMs` in structured JSON | L1 unit test |
| **Info Disclosure** | Secret or stack trace leaked in `500` response | RFC 9457 omits stack traces and redacts `Authorization` header | `edge/cli.ts check` + L1 test |
| **Denial of Service** | Giant `items` array or huge strings exhaust V8 128 MB heap | Cap body `<= 64 KB`, `items <= 100`, disable `useObjectStreams` | L1/L2 boundary test |
| **Elevation of Privilege** | Banned native/browser packages imported in Worker | AST scan via `edge/cli.ts check` forbids Chromium, fontkit, `node:fs` | `edge/cli.ts check` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit single-line JSON per request with `traceId`, `orderId`, `invoiceNumber`, `byteLength`, `latencyMs`, and `status`.
  - Never log `INVOICE_API_SECRET`, `Authorization` headers, or raw `customerEmail`.
- **Rollback Triggers:**
  - Revert `workers/**` if P99 latency exceeds `200 ms`, CPU exceeds `50 ms`, or `edge/cli.ts check` detects banned imports.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-PDF-01** | `/invoice/generate` MUST compile A4 PDFs using `pdf-lib` Standard 14 fonts with `useObjectStreams: false` and zero Chromium/fontkit/R2. | `L1` Miniflare `fetch` + `edge/cli.ts check` | `BOT-10` / `RKB-11` |
| **INV-PDF-02** | All dynamic text MUST pass WinAnsi sanitization before `drawText`, and `fitTextToWidth` MUST clamp bounded fields in `O(log N)` without horizontal overlap. | `L0`/`L1` `workers/tests/pdf.test.ts` | `BOT-10` / `RKB-11` |
| **INV-PDF-03** | `"LUNAS"` MUST render on every page at `45°` (`opacity: 0.16`) behind foreground totals ONLY when `settled === true`, and MUST be omitted when `settled === false`. | `L1` PDF stream & `ExtGState` assertion | `BOT-10` / `RKB-11` |
| **INV-PDF-04** | Request validation MUST enforce SHA-256 `timingSafeEqual` auth, `<= 64 KB` (`Content-Length` + chunked stream), `customerEmail` syntax (`undefined`/`null`/valid), and Option A arithmetic (`subtotalIdr === sum(items.subtotalIdr)`, `grandTotalIdr === subtotalIdr + uniqueCode`). | `L0`/`L1` Miniflare boundary matrix | `BOT-10` / `RKB-11` |
| **INV-PDF-05** | Compilation MUST complete in `< 50 ms` CPU, `< 100 ms` warmed 100-item compile/HTTP, and `< 200 ms` P99 latency, returning `200 application/pdf` `Uint8Array`. | `L2` Miniflare benchmark (`21 pass, 0 fail`) | `BOT-10` / `RKB-11` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun test workers/tests/pdf.test.ts
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | JSON Schema, Option A arithmetic, `O(log N)` width fitting & WinAnsi sanitizer | In-memory (`< 100 ms`) | `bun test workers/tests/pdf.test.ts` |
| `L1` | Worker `fetch` handler via Miniflare `bun test` (`21 pass, 0 fail`) | Miniflare V8 isolate | `tdd/cli.ts verify --layer L1` |
| `L2` | 50-req P99 (`< 200 ms`), 100-item 6-page warmed compile (`< 100 ms`), chunked `413` | Miniflare local runtime | `bun test workers/tests/pdf.test.ts` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `architect` / `planner` only | `evaluateTestsE2eLock` |
