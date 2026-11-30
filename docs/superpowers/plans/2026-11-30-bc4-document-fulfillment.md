# BC4 DocumentFulfillment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and locally verify BC4 (`DocumentFulfillment`) consisting of a stateless A4 `pdf-lib` Cloudflare Worker (`POST /invoice/generate`) and an n8n `WF-05` multi-channel delivery workflow (`tg-mock` + mocked non-blocking SMTP).

**Architecture:** Task 1 (`RKB-11`) implements a stateless Cloudflare Worker under `workers/src/pdf/**` that authenticates callers, validates and WinAnsi-sanitizes `InvoiceGenerateRequest` payloads, and compiles A4 PDFs with Standard 14 fonts (`useObjectStreams: false`) and a `45°` `LUNAS` watermark. Task 2 (`RKB-12`) implements `workflows/wf05-delivery.json` (`<= 25` nodes) to stream the in-memory `Uint8Array` PDF to `tg-mock` (`127.0.0.1:8081`) with HTML-escaped captions, optionally dispatch a mocked SMTP endpoint with `main[1]` non-blocking audit logging, preserve `PAID` finality, and emit `INVOICE_DELIVERED` strictly as a Domain Event.

**Tech Stack:** Bun 1.4.4, Cloudflare Workers / Miniflare 3 (`dispatchFetch`), `pdf-lib` (Standard 14 fonts), n8n `WF-05` JSON, `tg-mock` (`127.0.0.1:8081`), local `Bun.serve` mocked SMTP endpoint.

**Spec:**
- `.scratch/pdf-compilation/spec.draft.md`
- `.scratch/pdf-compilation/dossiers/TECH-010-pdf-compilation.md`
- `.scratch/multi-channel-delivery/spec.draft.md`
- `.scratch/multi-channel-delivery/dossiers/TECH-011-multi-channel-delivery.md`

## Global Constraints

- Scope: Development (`full local`) ONLY (`pdf-lib` A4 Worker tested locally via `bun test` + Miniflare `dispatchFetch`, `tg-mock` `127.0.0.1:8081` for `sendDocument`, mocked SMTP non-blocking failure log with zero live Resend/Brevo network calls).
- Stateless V8 isolate execution: `< 50 ms` CPU time, `< 200 ms` P99 latency, `< 15 MB` peak heap, `useObjectStreams: false`, Standard 14 fonts (`Helvetica`, `HelveticaBold`, `Courier`) only.
- Zero banned imports (`edge/cli.ts check`): no `puppeteer`, `playwright`, `canvas`, `sharp`, `pdfkit`, `@pdf-lib/fontkit`, `node:fs`, R2, KV, or Redis inside `workers/**`.
- Buffer & persistence discipline: `POST /invoice/generate` returns raw `Uint8Array` bytes (`200 application/pdf`) directly from memory with zero persistence and zero base64 duplication.
- WinAnsi safety: All dynamic text MUST pass NFKD normalization, Windows-1252 smart punctuation mapping, and `0x20-0x7E`/`0xA0-0xFF` filtering (fallback `"-"`) before `pdf-lib` `drawText`.
- `PAID` finality & state ownership: `Pesanan_B2B.status_pesanan` has strictly 5 states (`DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`); `INVOICE_DELIVERED` is strictly a Domain Event and MUST NOT be added to `status_pesanan`; delivery failures MUST NOT roll back `PAID`, restore `stock:{sku}`, or release `active_codes:{subtotal_idr}`.
- n8n governance & Zero-Write Sheets: `WF-05` MUST have `<= 25` nodes, `onError: "continueErrorOutput"` (`main[1]`) on fallible HTTP nodes, `errctx:exec:{$execution.id}` (`EX 3600`), `idemp:fulfill:*` (`NX EX 86400`), and zero Google Sheets writes.
- Telegram HTML escaping: Escape `&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;` in strict order before enforcing `caption <= 1024` with `parse_mode: "HTML"`.
- One-Way Doors & lease boundaries: `workers/**` (`RKB-11`) and `workflows/**` (`RKB-12`) are `ONE_WAY_DOOR_GLOBS` requiring `approved_one_way_doors` on the active `ExecutionLease`; implementers MUST NOT edit `tests/e2e/**`.

## Review Focus

1. Emoji-only or Windows-1252 smart-punctuation `customerName` (e.g., `"☕🇮🇩"` or `“Kopi” — Special…`): sanitizer MUST map smart punctuation first, strip emojis, and fall back to `"-"` without throwing `WinAnsi cannot encode`. (Pinned in Task 1)
2. Unsettled draft preview (`settled: false`): `POST /invoice/generate` MUST return `200 application/pdf` and omit the `45°` `"LUNAS"` watermark. (Pinned in Task 1)
3. Malformed JSON or out-of-bounds `items` (`items.length === 0` or `> 100`): Worker MUST reject early with `400` (`RKB_INVALID_PAYLOAD`) before invoking `PDFDocument.create()`. (Pinned in Task 1)
4. Telegram caption truncation near `1024` characters after HTML escaping: truncation MUST enforce `caption.length <= 1024` without slicing mid-entity (e.g., leaving trailing `&am`). (Pinned in Task 2)
5. Duplicate `WF-05` retry for the same `orderId` when `idemp:fulfill:tg:{orderId}` or `idemp:fulfill:smtp:{orderId}` is already set: workflow MUST skip duplicate channel dispatch while preserving `PAID` finality. (Pinned in Task 2)

---

### Task 1: Stateless A4 PDF Invoice Compilation Worker (`RKB-11`)

**Files:**
- Create: `workers/src/pdf/types.ts`
- Create: `workers/src/pdf/sanitize.ts`
- Create: `workers/src/pdf/compile.ts`
- Create: `workers/src/pdf/index.ts`
- Test: `workers/tests/pdf.test.ts`

**Interfaces:**
- Consumes: `TECH-010-pdf-compilation.md` (`InvoiceGenerateRequest`, `InvoiceLineItem`, `ProblemDetails`, `INVOICE_API_SECRET`)
- Produces:
  - `sanitizeWinAnsi(input: string): string`
  - `validateInvoiceRequest(raw: unknown): { ok: true; data: InvoiceGenerateRequest } | { ok: false; code: "RKB_INVALID_PAYLOAD"; detail: string }`
  - `compileInvoicePdf(req: InvoiceGenerateRequest): Promise<Uint8Array>`
  - `export default { fetch(request: Request, env: Env): Promise<Response> }` (`POST /invoice/generate`)

- [ ] **Step 1: Write the failing tests in `workers/tests/pdf.test.ts`**

```ts
import { describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";

const SECRET = "test-invoice-secret";

test("compiles settled A4 PDF with LUNAS watermark in < 200ms", async () => {
  const res = await mf.dispatchFetch("http://localhost/invoice/generate", {
    method: "POST",
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify(settledThreeItemPayload),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/pdf");
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder("latin1").decode(bytes);
  expect(text.startsWith("%PDF-")).toBe(true);
  expect(text).toContain("LUNAS");
});

test("omits LUNAS watermark when settled is false", async () => {
  // settled: false -> 200 application/pdf without "LUNAS"
  expect(res.status).toBe(200);
  expect(text).not.toContain("LUNAS");
});

test("sanitizes UTF-8 emojis, smart quotes, and emoji-only fallback to '-'", async () => {
  // customerName: "Café Kopi ☕🇮🇩" and "☕🇮🇩" -> 200 without WinAnsi throw
  expect(sanitizeWinAnsi("“Kopi” — Special…")).toBe('"Kopi" - Special...');
  expect(sanitizeWinAnsi("☕🇮🇩")).toBe("-");
  expect(res.status).toBe(200);
});

test("paginates 25-item order into 2 A4 pages with Page X of Y", async () => {
  // 25 items -> 200 application/pdf with "Page 1 of 2" and "Page 2 of 2"
  expect(res.status).toBe(200);
  expect(text).toContain("Page 1 of 2");
  expect(text).toContain("Page 2 of 2");
});

test("rejects unauthorized, invalid/malformed, and > 64KB payloads fail-closed", async () => {
  // invalid bearer -> 401 RKB_UNAUTHORIZED
  // missing orderId / malformed JSON / items > 100 -> 400 RKB_INVALID_PAYLOAD
  // body > 64 * 1024 bytes -> 413 RKB_PAYLOAD_TOO_LARGE
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workers/tests/pdf.test.ts`
Expected: FAIL because `workers/src/pdf/index.ts` and `workers/src/pdf/sanitize.ts` do not exist.

- [ ] **Step 3: Implement `workers/src/pdf/{types,sanitize,compile,index}.ts`**

- `workers/src/pdf/types.ts`: Define `InvoiceLineItem`, `InvoiceGenerateRequest`, `ProblemDetails`, and `Env` (`readonly INVOICE_API_SECRET: string`) matching `TECH-010` Section 3.4.
- `workers/src/pdf/sanitize.ts`:
  - `sanitizeWinAnsi(input: string): string` — normalize `.normalize("NFKD")`, strip `[\u0300-\u036f]`, map Windows-1252 punctuation (`\u2018`/`\u2019` -> `'`, `\u201C`/`\u201D` -> `"`, `\u2013`/`\u2014` -> `-`, `\u20AC` -> `EUR`, `\u2026` -> `...`, `\u00A0` -> space), filter to `0x20-0x7E` and `0xA0-0xFF`, collapse whitespace, and return `"-"` if empty.
  - `validateInvoiceRequest(raw: unknown)` — enforce required fields, `paymentMethod === "Dynamic QRIS"`, `1 <= items.length <= 100`, integer IDR bounds, and `unevaluatedProperties: false`.
- `workers/src/pdf/compile.ts`:
  - `compileInvoicePdf(req: InvoiceGenerateRequest): Promise<Uint8Array>` — create `PDFDocument` with Standard 14 fonts (`Helvetica`, `HelveticaBold`, `Courier`), A4 pages (`PageSizes.A4`), paginate to a new page at `y = 780` when `items.length > 18` or `y < 220`, stamp `Page X of Y` at `y = 56`, draw `45°` `"LUNAS"` watermark (`opacity: 0.16`) on every page only when `req.settled === true`, and save via `pdfDoc.save({ useObjectStreams: false })`.
- `workers/src/pdf/index.ts`:
  - `export default { fetch(request: Request, env: Env): Promise<Response> }` — route `POST /invoice/generate`, assign `traceId` (`X-Trace-Id` or `crypto.randomUUID()`), verify `Authorization: Bearer` in constant time (`401 RKB_UNAUTHORIZED`), enforce `64 * 1024` byte limit before JSON parse (`413 RKB_PAYLOAD_TOO_LARGE`), validate JSON & schema (`400 RKB_INVALID_PAYLOAD`), return `new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf", "Content-Length": String(pdfBytes.byteLength) } })`, and log single-line JSON without `INVOICE_API_SECRET`, `Authorization`, or raw `customerEmail`.

- [ ] **Step 4: Run tests and verification gates to verify pass**

Run:
```bash
bun test workers/tests/pdf.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
```
Expected: All tests and checks PASS with `0` banned imports and P99 `< 200 ms`.

- [ ] **Step 5: Commit**

```bash
git add workers/src/pdf workers/tests/pdf.test.ts
git commit -m "feat(pdf): add stateless A4 invoice compilation worker (RKB-11)"
```

---

### Task 2: Multi-Channel Invoice Delivery Orchestrator (`WF-05`, `RKB-12`)

**Files:**
- Create: `workflows/wf05-delivery.json`
- Test: `workflows/tests/delivery.test.ts`

**Interfaces:**
- Consumes: `POST /invoice/generate` (`Uint8Array` PDF from Task 1 / `TECH-010`), `TECH-011-multi-channel-delivery.md` (`InvoiceDeliveredEvent`, `DeliveryAuditRecord`, `EmailDeliveryStatus`)
- Produces:
  - `workflows/wf05-delivery.json` (`WF-05` n8n workflow, `<= 25` nodes, `main[1]` `continueErrorOutput` wiring)
  - `InvoiceDeliveredEvent` (`eventType: "INVOICE_DELIVERED"`, `orderStatus: "PAID"`)
  - `DeliveryAuditRecord` (`channel: "telegram" | "smtp"`, `orderStatus: "PAID"`)

- [ ] **Step 1: Write the failing tests in `workflows/tests/delivery.test.ts`**

```ts
import { describe, expect, test } from "bun:test";
import wf05 from "../wf05-delivery.json";

const TG_MOCK_URL = "http://127.0.0.1:8081";

test("WF-05 satisfies n8n governance: <= 25 nodes and main[1] continueErrorOutput", () => {
  expect(wf05.nodes.length).toBeLessThanOrEqual(25);
  const httpNodes = wf05.nodes.filter((n) => n.type === "n8n-nodes-base.httpRequest");
  for (const node of httpNodes) {
    expect(node.onError).toBe("continueErrorOutput");
  }
});

test("delivers in-memory PDF to tg-mock with HTML-escaped caption and skips null email", async () => {
  // POST sendDocument to TG_MOCK_URL with "PT Kopi & <Roast>", customer_email: null
  expect(tgRes.status).toBe(200);
  expect(capturedCaption).toContain("&amp;");
  expect(capturedCaption).toContain("&lt;Roast&gt;");
  expect(capturedCaption.length).toBeLessThanOrEqual(1024);
  expect(event).toMatchObject({
    eventType: "INVOICE_DELIVERED",
    orderStatus: "PAID",
    emailStatus: "skipped_no_email",
  });
});

test("truncates long HTML-escaped caption <= 1024 without splitting an entity", () => {
  // Long customerName with '&' near char 1024 -> ends cleanly without dangling '&am'
  expect(truncated.length).toBeLessThanOrEqual(1024);
  expect(truncated).not.toMatch(/&(?:amp|lt|gt)?$/);
});

test("preserves PAID finality and logs non-blocking audit record when mocked SMTP returns 503", async () => {
  // Local Bun.serve mocked SMTP returns 503; zero live Resend/Brevo network calls
  expect(tgRes.status).toBe(200);
  expect(orderState.orderStatus).toBe("PAID");
  expect(stockAfter).toEqual(stockBefore);
  expect(auditRecord).toMatchObject({
    channel: "smtp",
    emailStatus: "failed",
    orderStatus: "PAID",
  });
});

test("skips duplicate dispatch when idempotency keys idemp:fulfill:* are already set", () => {
  // Duplicate orderId retry -> skips duplicate sendDocument/SMTP while keeping PAID
  expect(duplicateResult.skipped).toBe(true);
  expect(duplicateResult.orderStatus).toBe("PAID");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workflows/tests/delivery.test.ts`
Expected: FAIL because `workflows/wf05-delivery.json` does not exist.

- [ ] **Step 3: Implement `workflows/wf05-delivery.json`**

- Author `workflows/wf05-delivery.json` (`<= 25` nodes) following `TECH-011` Sections 3.1–3.4:
  - Persist `errctx:exec:{$execution.id}` (`EX 3600`) before external HTTP calls.
  - Check `idemp:fulfill:tg:{orderId}` (`NX EX 86400`), escape `&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;` in strict order, truncate `caption <= 1024` without splitting entities, and dispatch `multipart/form-data` `sendDocument` (`invoice-{orderId}.pdf`, `parse_mode: "HTML"`) with `retryOnFail: true`, `maxTries: 3`, `waitBetweenTries: 5000`, `onError: "continueErrorOutput"`.
  - Branch on `customer_email`: if `null`/empty, set `emailStatus: "skipped_no_email"`; otherwise check `idemp:fulfill:smtp:{orderId}` and POST to configured SMTP API URL with `onError: "continueErrorOutput"` (`main[1]`) routing failures to `audit:delivery:smtp` (`DeliveryAuditRecord` with `orderStatus: "PAID"`).
  - Emit `InvoiceDeliveredEvent` (`eventType: "INVOICE_DELIVERED"`, `orderStatus: "PAID"`) without any Google Sheets write nodes or `status_pesanan` mutation.

- [ ] **Step 4: Run tests and verification gates to verify pass**

Run:
```bash
bun test workflows/tests/delivery.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature multi-channel-delivery --json
```
Expected: All `tg-mock`, mocked SMTP, and governance checks PASS.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf05-delivery.json workflows/tests/delivery.test.ts
git commit -m "feat(workflows): add WF-05 multi-channel invoice delivery (RKB-12)"
```
