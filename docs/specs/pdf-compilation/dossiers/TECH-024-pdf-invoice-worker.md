---
id: TECH-024
title: "Stateless A4 PDF Invoice Compilation Worker (pdf-lib, shipping_address & grind_size)"
category: technical-spec
status: accepted
feature_slug: pdf-compilation
domain: "pdf-compilation"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect", "human-reviewer"]
governing_tickets: ["BOT-10", "RKB-11", "RKB-012"]
supersedes: ["TECH-010", "TECH-047"]
---

# TECH-024: Stateless A4 PDF Invoice Compilation Worker (`pdf-lib`, `shipping_address` & `grind_size`)

> **[One-Way Door]** Governs `workers/src/pdf/**` (`workers/**` in `ONE_WAY_DOOR_GLOBS`). Requires `approved_one_way_doors: ["workers/**"]` before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 4 (`DocumentFulfillment`, `US-04`).
  - Cloudflare Workers V8 isolate (`128 MB` limit, `< 50 ms` CPU, `< 200 ms` P99 latency, `< 15 MB` peak heap, `pdf-lib@^1.17.1`, `useObjectStreams: false`).
  - Zero Chromium/Playwright/Puppeteer, zero `@pdf-lib/fontkit`, zero R2/KV/Redis/filesystem writes (enforced by `.agents/scripts/edge/cli.ts check`).
  - Resolves prior `TECH-010` schema drift: includes both **`shipping_address?: string | null`** (from `TECH-033`/`TECH-043`) and **`grind_size?: string | null`** (from `TECH-047`).
- **Explicit Non-Goals:**
  - **Custom TTF/OTF Font Embedding:** Excluded — Standard 14 fonts + WinAnsi sanitization prevent heap/CPU spikes.
  - **Persistent PDF Storage (R2/S3/Disk):** Excluded — returns raw `Uint8Array` directly.
  - **Outbound Delivery & `WF-05` Formatting:** Owned by `multi-channel-delivery/TECH-028`.
  - **Deployment Topology (`env.preprod` & custom domain):** Owned by `TECH-025`.

```mermaid
flowchart TD
    WF05["n8n WF-05 Delivery (TECH-028)"] -->|"HTTPS POST /invoice/generate (Bearer INVOICE_API_SECRET)"| AUTH["Bearer Auth + 64 KB Header/Stream Guard"]
    AUTH --> SANITIZE["Schema (shipping_address, grind_size) + WinAnsi Sanitizer"]
    SANITIZE --> PDFLIB["pdf-lib A4 Renderer (Standard 14, LUNAS 45 deg, Giling sub-line)"]
    PDFLIB -->|"200 OK application/pdf (Uint8Array, useObjectStreams: false)"| WF05
```

## 2. Architecture Decisions (MADR 4.0)

| Option | Summary | Pros | Cons | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: No PDF Endpoint** | Skip invoice generation | Zero effort | Fails `US-04` | **Rejected** |
| **Option 1: Worker + `pdf-lib` Standard 14 (`useObjectStreams: false`)** | Stateless V8 in-memory A4 PDF compilation | `< 50 ms` CPU, zero Chromium/fontkit/R2, deterministic WinAnsi | Emojis/CJK/Arabic stripped (`"-"`) | **Accepted** |
| **Option 2: Headless Chromium / PDFKit** | Render HTML to PDF in Docker | Full CSS & Unicode | Exceeds `< 200 ms` P99; banned in `workers/**` | **Rejected** |

- **Rollback Path:** Revert `workers/src/pdf/**` via `git restore`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface & Guards (`workers/src/pdf/index.ts`)

- Endpoint: `POST /invoice/generate` (`Authorization: Bearer <INVOICE_API_SECRET>` verified via SHA-256 + `crypto.subtle.timingSafeEqual`).
- Unknown path -> `404 RKB_NOT_FOUND` (`Connection: close`); non-`POST` -> `405 RKB_METHOD_NOT_ALLOWED` (`Allow: POST`, `Connection: close`).
- `X-Trace-Id` matching `/^[A-Za-z0-9._-]{1,64}$/` echoed; otherwise `crypto.randomUUID()`.
- `64 KB` (`65536` bytes) ceiling enforced via **both** `Content-Length` fast-path and `readStreamUpTo` chunked stream reader (`MAX_DRAIN_BYTES = 262144`) -> `413 RKB_PAYLOAD_TOO_LARGE`.
- Response: `new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf", "Content-Length": String(pdfBytes.byteLength), "X-Trace-Id": traceId } })` from `pdfDoc.save({ useObjectStreams: false })`.

### 3.2 Validation, Arithmetic, Sanitization & Rendering Rules

- **Strict Keys (`workers/src/pdf/sanitize.ts`):** `ALLOWED_ROOT_KEYS` (incl. `shipping_address?: string | null`) and `ALLOWED_ITEM_KEYS` (incl. `grind_size?: string | null`), fatal UTF-8 JSON decoding, RFC 3339 calendar-validated `paymentTimestamp` (`20..64` chars), `paymentMethod === "Dynamic QRIS"`, `1 <= items.length <= 100`, `10 <= uniqueCode <= 999`.
- **Option A Arithmetic:** `subtotalIdr === sum(items.subtotalIdr)` and `grandTotalIdr === subtotalIdr + uniqueCode` (per-line wholesale discounts allowed).
- **`customerEmail` Policy:** `undefined`, `null`, or valid email (`3..254` chars, local `1..64`, domain `3..253`, TLD `[A-Za-z]{2,63}`); rejects `""`, malformed, or non-string with `400 RKB_INVALID_PAYLOAD`.
- **`grind_size` Policy (`items[i].grind_size`):** `undefined`/`null` valid; otherwise bounded string `1..32` chars (`isBoundedString(rawItem.grind_size, 1, 32)`). Empty string `""` rejected (`400 RKB_INVALID_PAYLOAD`).
- **WinAnsi Sanitization & `O(log N)` Clamping (`fitTextToWidth`):**
  1. Replace `\r`, `\n`, `\t` with space; map Win-1252 punctuation (`\u2018`/`\u2019` -> `'`, `\u201C`/`\u201D` -> `"`, `\u2013`/`\u2014` -> `-`, `\u20AC` -> `EUR`, `\u2026` -> `...`, `\u00A0` -> space).
  2. `.normalize("NFKD")` and strip `[\u0300-\u036f]`.
  3. Filter to `0x20-0x7E` and `0xA0-0xFF`, collapse whitespace, fallback `"-"`.
  4. Binary-search clamp `invoiceNumber` (`350 pt`), `Customer`/`Telegram`/`Email` (`270 pt`), `Order ID` (`170 pt`), `(cont.)`/`(Summary)` (`300 pt`), `sku - description` (`DESC_MAX_WIDTH_PT = 248 pt`), footer (`410 pt`).
- **`grind_size` Muted Sub-Line (`workers/src/pdf/compile.ts`):**
  - Keep primary line `${sku} - ${description}` untouched (`9.5 pt`, `DESC_MAX_WIDTH_PT = 248`).
  - When `grind_size` is non-empty after `sanitizeWinAnsi`, draw `Giling: ${grindText}` (`8 pt`, `fontRegular`, `INK_MUTED`, `x: MARGIN_LEFT`, `y: y - 11`) and advance `y` by **`ROW_HEIGHT_WITH_GRIND_PT = 30`** (vs `ROW_HEIGHT_PT = 22`).
- **Watermark & Pagination:**
  - Stamp `"LUNAS"` (`84 pt`, `HelveticaBold`, `45°`, `opacity: 0.16`, behind foreground) on every page **only** when `settled === true`.
  - Pagination guards: `rowsOnPage >= MAX_ROWS_PER_PAGE || y < MIN_ITEM_Y` (`220`) and `y - FOOTER_CLEARANCE_Y` (`80`) `< TOTALS_REQUIRED_HEIGHT` (`140`); append `(cont.)`/`(Summary)` page at `y = 780`; stamp `Page X of Y` at `FOOTER_Y = 56`.

### 3.3 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-024-invoice-generate.json",
  "title": "InvoiceGenerateRequest",
  "$defs": {
    "InvoiceLineItem": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "minLength": 1, "maxLength": 64 },
        "description": { "type": "string", "minLength": 1, "maxLength": 200 },
        "qty": { "type": "integer", "minimum": 1 },
        "unitPriceIdr": { "type": "integer", "minimum": 0 },
        "subtotalIdr": { "type": "integer", "minimum": 0 },
        "grind_size": { "type": ["string", "null"], "minLength": 1, "maxLength": 32 }
      },
      "required": ["sku", "description", "qty", "unitPriceIdr", "subtotalIdr"],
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
    "shipping_address": { "type": ["string", "null"], "maxLength": 500 },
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
    "invoiceNumber", "orderId", "paymentTimestamp", "paymentMethod",
    "settlementRefId", "customerName", "telegramHandleOrId",
    "items", "subtotalIdr", "uniqueCode", "grandTotalIdr", "settled"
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
  readonly grind_size?: string | null;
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
  readonly shipping_address?: string | null;
  readonly items: readonly InvoiceLineItem[];
  readonly subtotalIdr: number;
  readonly uniqueCode: number;
  readonly grandTotalIdr: number;
  readonly settled: boolean;
}
```

## 4. Failure Modes & RFC 9457 Error Matrix

| Code | HTTP | Retryable? | Caller Action |
| :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Fix `Authorization: Bearer` header |
| `RKB_NOT_FOUND` | `404` | No (`4xx`) | Target `POST /invoice/generate` |
| `RKB_METHOD_NOT_ALLOWED` | `405` | No (`4xx`) | Send HTTP `POST` (`Allow: POST`) |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Fix JSON schema, `customerEmail`, `grind_size`, `shipping_address`, or Option A arithmetic |
| `RKB_PAYLOAD_TOO_LARGE` | `413` | No (`4xx`) | Body or chunked stream exceeds `65536` bytes |
| `RKB_PDF_RENDER_ERROR` | `500` | Yes (`5xx`) | Stateless Worker; retry with bounded backoff |

## 5. Security Threat Model

- **Spoofing / Tampering:** Constant-time SHA-256 `timingSafeEqual` on `Authorization: Bearer <INVOICE_API_SECRET>`.
- **Info Disclosure:** Redact `Authorization`, `INVOICE_API_SECRET`, and raw `customerEmail` in logs; RFC 9457 omits stack traces.
- **DoS / Privilege:** `64 KB` body cap, `items <= 100`, `useObjectStreams: false`, `edge/cli.ts check` bans Node/browser/fontkit imports.

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-PDF-01** | `/invoice/generate` MUST compile A4 PDFs using `pdf-lib` Standard 14 fonts (`useObjectStreams: false`), zero Chromium/fontkit/R2, `< 50 ms` CPU, `< 200 ms` P99. | `bun test workers/tests/pdf.test.ts` + `edge/cli.ts check` (`L0`/`L1`/`L2`) | `BOT-10`, `RKB-11` |
| **INV-PDF-02** | Dynamic text MUST pass WinAnsi sanitization + `O(log N)` `fitTextToWidth`, and `"LUNAS"` (`45°`, `opacity: 0.16`) MUST render iff `settled === true`. | `bun test workers/tests/pdf.test.ts` (`L1`) | `BOT-10`, `RKB-11` |
| **INV-PDF-03** | Schema MUST enforce SHA-256 `timingSafeEqual` Bearer auth, `<= 64 KB` header/chunked stream limits, Option A arithmetic, `customerEmail` syntax, `shipping_address?: string \| null`, and `grind_size?: string \| null` (`1..32` chars, muted `"Giling: ..."` sub-line, `ROW_HEIGHT_WITH_GRIND_PT = 30`). | `bun test workers/tests/pdf.test.ts` (`L1`) | `BOT-10`, `RKB-012` |
