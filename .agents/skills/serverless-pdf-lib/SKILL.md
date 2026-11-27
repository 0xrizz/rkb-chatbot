---
name: serverless-pdf-lib
description: "Use when generating stateless A4 PDF invoices in Cloudflare Workers with pdf-lib, Standard 14 fonts, WinAnsi sanitization, LUNAS watermarks, or V8 CPU/memory budgets."
origin: inspired
inspired_by: "Hopding/pdf-lib"
---

# Serverless PDF-Lib

## Overview

This skill governs stateless A4 PDF invoice and settled receipt generation on `/invoice/generate` inside pure V8 Cloudflare Workers (`workers/**`) using `pdf-lib`. Every PDF renders in memory with Standard 14 fonts, pre-sanitized WinAnsi text, `useObjectStreams: false`, and raw `Uint8Array` streaming without temporary files or object storage.

## V8 Isolate Resource Budgets

- **CPU Time**: Complete `PDFDocument.create()` through `pdfDoc.save({ useObjectStreams: false })` in `< 50 ms` CPU time.
- **Total Latency**: Complete end-to-end PDF generation and response serialization in `< 200 ms`.
- **Heap Memory**: Stay below `< 15 MB` peak V8 heap per isolate invocation.
- **Binary Output**: Return `Uint8Array` directly from `await pdfDoc.save({ useObjectStreams: false })` for `new Response(pdfBytes, ...)` or `multipart/form-data` streaming. Never base64-duplicate buffers, write temp files, or persist PDFs to R2/object storage.

## Standard 14 Fonts & WinAnsi Pre-Sanitization

`StandardFonts.Helvetica`, `StandardFonts.HelveticaBold`, and `StandardFonts.Courier` use `Encodings.WinAnsi` (218 Latin characters) inside `pdf-lib`'s `StandardFontEmbedder.ts`. Passing emojis, CJK characters, or unsupported Unicode in customer names or order notes throws:

```text
Error: WinAnsi cannot encode "<char>"
```

**Mandatory Mitigation**:

1. **Never embed custom `.ttf`/`.otf` fonts or call `registerFontkit`**: Fontkit parsing and subset embedding spike V8 CPU and heap past isolate limits.
2. **Pre-sanitize every dynamic string before `page.drawText(...)`**: Normalize (`NFKD`), map common typographic punctuation (em-dash, curly quotes, non-breaking space) to ASCII equivalents, and strip any remaining codepoints outside printable ASCII (`0x20–0x7E`) and WinAnsi Latin-1 (`0xA0–0xFF`).

```ts
import { PDFDocument, StandardFonts, PageSizes, rgb, degrees } from "pdf-lib";

export function sanitizeWinAnsi(input: string): string {
  const normalized = input
    .normalize("NFKD")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u00A0/g, " ");

  let out = "";
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
      out += ch;
    }
  }
  return out.trim() || "-";
}

export async function createInvoiceDoc() {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);
  const page = pdfDoc.addPage(PageSizes.A4); // [595.28, 841.89]
  return { pdfDoc, page, fontRegular, fontBold, fontMono };
}
```

## Text Measurement & `useObjectStreams: false`

- **Right-Aligned IDR Columns**: Measure every currency string with `font.widthOfTextAtSize(text, size)` and compute `x = anchorRightX - font.widthOfTextAtSize(text, size)` so IDR totals align on the final digit without switching to monospace fonts. Use `font.heightAtSize(size)` for vertical baseline spacing.
- **Disable Object Streams**: Always call `await pdfDoc.save({ useObjectStreams: false })` on small 1–3 page invoices. Disabling object streams avoids zlib compression CPU overhead in V8 isolates and returns a `Uint8Array` directly.

## A4 Geometry, `LUNAS` Watermark & Pagination

- **Page Size**: `PageSizes.A4` (`[595.28, 841.89]` points) with origin `(0, 0)` at the bottom-left corner.
- **Settled `LUNAS` Watermark**: On settled invoices, draw `"LUNAS"` rotated at `degrees(45)` with `opacity: 0.16` so underlying line items stay legible.
- **Line-Item Pagination (`> 18` Rows)**: Each A4 page holds at most `18` line-item rows (`y = 220..640` at `22 pt` row height). When `items.length > 18`, add a continuation `PageSizes.A4` page starting at `y = 780` rather than shrinking fonts below `8 pt` or clipping rows.
- **Monochrome PNG Logo Cap**: Prefer text headers; if a logo is required, embed only a pre-compressed monochrome PNG under `16 KB`.

```ts
export async function handleInvoiceGenerate(
  invoice: {
    id: string;
    customerName: string;
    settled: boolean;
    items: Array<{ description: string; qty: number; unitPriceIdr: number }>;
  }
): Promise<Response> {
  const { pdfDoc, page, fontRegular, fontBold, fontMono } = await createInvoiceDoc();

  if (invoice.settled) {
    const textWidth = fontBold.widthOfTextAtSize("LUNAS", 84);
    page.drawText("LUNAS", {
      x: (595.28 - textWidth * Math.cos(Math.PI / 4)) / 2,
      y: 360,
      size: 84,
      font: fontBold,
      color: rgb(0.08, 0.55, 0.28),
      opacity: 0.16,
      rotate: degrees(45),
    });
  }

  page.drawText(`INVOICE ${sanitizeWinAnsi(invoice.id)}`, { x: 48, y: 785, size: 16, font: fontBold });
  page.drawText(`Customer: ${sanitizeWinAnsi(invoice.customerName)}`, { x: 48, y: 720, size: 10, font: fontRegular });
  page.drawText(`Ref: ${sanitizeWinAnsi(invoice.id)}`, { x: 48, y: 60, size: 9, font: fontMono });

  // Paginate > 18 items onto continuation PageSizes.A4 pages at y = 780
  let activePage = page;
  let y = 620;
  let rows = 0;
  for (const item of invoice.items) {
    if (rows >= 18 || y < 220) {
      activePage = pdfDoc.addPage(PageSizes.A4);
      y = 780;
      rows = 0;
    }
    const lineTotal = `Rp ${(item.qty * item.unitPriceIdr).toLocaleString("id-ID")}`;
    activePage.drawText(sanitizeWinAnsi(item.description).slice(0, 42), { x: 48, y, size: 10, font: fontRegular });
    activePage.drawText(lineTotal, {
      x: 547.28 - fontBold.widthOfTextAtSize(lineTotal, 10),
      y,
      size: 10,
      font: fontBold,
    });
    y -= 22;
    rows += 1;
  }

  const pdfBytes = await pdfDoc.save({ useObjectStreams: false });
  return new Response(pdfBytes, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(pdfBytes.byteLength),
    },
  });
}
```

## Verification Checklist & Red Flags

- **No Custom Font Embedding**: If any PR adds `@pdf-lib/fontkit` or `.ttf` assets to `workers/`, reject it immediately.
- **No Unsanitized `drawText` Calls**: Every customer name, SKU description, or note must pass through `sanitizeWinAnsi(...)` before `page.drawText(...)`.
- **No `useObjectStreams: true`**: Always pass `{ useObjectStreams: false }` to `pdfDoc.save()` to stay under `< 50 ms` CPU.
- **No Base64 Buffer Copies**: Stream `Uint8Array` directly in `Response` or `FormData` `Blob` to stay under `< 15 MB` heap.
- **No Shrunk Fonts on Large Orders**: Paginate at `18` line items onto a new `PageSizes.A4` page at `y = 780` instead of shrinking text below `8 pt`.
- **Edge CLI Gate**: Run `bun .agents/scripts/edge/cli.ts check --json` before graduation or deployment.

## Banned Packages & APIs

Keep `workers/package.json` strictly minimal (`pdf-lib` only for PDF generation). Never import or install:

- **Headless Browsers / Native Renderers**: `puppeteer`, `playwright`, `canvas`, `node-canvas`, `sharp`, `html-pdf`, `wkhtmltopdf`
- **Alternative PDF / Font Engines**: `pdfkit`, `registerFontkit` / `@pdf-lib/fontkit`
- **Node OS / Storage / Disallowed Test Tools**: `node:fs`, `node:child_process`, `R2`, `vitest`, `happy-dom`

Verify `workers/**` with `bun .agents/scripts/edge/cli.ts check --json`.

## Troubleshooting & Failure Matrix

| Symptom / Error | Root Cause | Fix |
| :--- | :--- | :--- |
| `Error: WinAnsi cannot encode "..."` | Emoji, CJK, or smart punctuation passed to `drawText` | Wrap all dynamic strings in `sanitizeWinAnsi(...)` before `drawText` |
| CPU limit exceeded (`> 50 ms`) | `useObjectStreams: true` (default) or custom `.ttf` fontkit embedding | Pass `{ useObjectStreams: false }` to `pdfDoc.save()` and use Standard 14 fonts |
| Heap spike (`> 15 MB`) | Large PNG logo or base64 string duplication | Omit raster logos or cap monochrome PNG `< 16 KB`; return `Uint8Array` directly |
| Misaligned IDR currency column | Fixed `x` left-alignment instead of width measurement | Compute `anchorRightX - font.widthOfTextAtSize(text, size)` |
| Clipped rows on large orders | Drawing `> 18` line items on a single A4 page | Paginate onto a new `PageSizes.A4` page at `y = 780` |
| `LUNAS` watermark obscures text | Opaque fill or missing rotation | Set `opacity: 0.16` and `rotate: degrees(45)` |

## Deep References

- Load `references/invoice-layout.md` for the A4 `[595.28, 841.89]` coordinate grid, `widthOfTextAtSize` column math, `LUNAS` watermark geometry, and `> 18` item pagination code.
- Load `references/v8-memory-fonts.md` for the full WinAnsi sanitizer, `useObjectStreams: false` CPU/size trade-offs, `< 16 KB` PNG rule, and `workers/package.json` dependency hygiene.
