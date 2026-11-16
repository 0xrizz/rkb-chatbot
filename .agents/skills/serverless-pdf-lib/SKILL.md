---
name: Serverless PDF Lib
description: Governs serverless PDF document rendering in V8 isolates using pure JavaScript pdf-lib, Standard 14 fonts, and A4 coordinate mathematics. Use when authoring digital invoice generators, Cloudflare Worker PDF microservices, or binary document pipelines.
---

# Serverless PDF Lib

This skill governs the generation of digital invoices and binary PDF documents within edge computing environments and serverless V8 isolates, particularly Cloudflare Workers. It establishes strict constraints on memory consumption, CPU execution budgets, font strategies, coordinate mathematics, and response streaming.

## Core Architectural Invariants

Every PDF generation routine running in an edge isolate must satisfy four foundational invariants:

1. **Pure JavaScript Engine**: Render documents strictly using `pdf-lib` compiled to pure JavaScript. Headless browsers such as Puppeteer or Playwright are forbidden.
2. **Standard 14 Fonts Only**: Use built-in Adobe PDF core fonts (`StandardFonts.Helvetica` and `StandardFonts.HelveticaBold`). Embedding custom TTF, OTF, or WOFF fonts is prohibited to avoid network round-trips and font subsetting CPU overhead.
3. **Deterministic A4 Coordinate System**: Calculate document geometry using point dimensions of 595.28 points by 841.89 points with bottom-left origin tracking.
4. **Direct Binary Response Streaming**: Emit rendered documents as raw binary `Uint8Array` byte buffers with proper HTTP headers. Base64 encoding over HTTP transport is forbidden.

## Rule 1: Elimination of Headless Browsers

All invoice generation microservices must run inside serverless V8 worker isolates without external browser instances.

### Memory and CPU Budget Constraints

Serverless V8 workers operate within a strict memory ceiling (typically 128 MB per isolate) and short CPU execution windows (typically 50 ms on standard plans). Headless Chromium installations managed through Puppeteer or Playwright consume between 350 MB and 550 MB of resident memory. Operating headless browser pools introduces cold start delays of several seconds, fragile process lifecycle management, and high hosting costs.

The pure JavaScript library `pdf-lib` constructs PDF binary objects directly in memory without relying on browser rendering engines, native OS binaries, or DOM abstractions. A complete invoice document generated with `pdf-lib` consumes less than 15 MB of heap memory and executes in 25 to 45 ms of CPU time.

### Forbidden Dependencies in V8 Isolates

Do not import libraries that require Node.js native C++ addons, libc bindings, or filesystem access. The following libraries will fail inside edge isolates:

- `puppeteer`, `puppeteer-core`, `playwright` (spawn child browser processes)
- `canvas`, `node-canvas` (require native Cairo and Pango C libraries)
- `sharp` (requires native libvips binaries)
- `pdfkit` (relies on Node.js streams and filesystem font resolution unless heavily polyfilled)
- `html-pdf`, `wkhtmltopdf` (require system binaries)

Only use pure JavaScript libraries such as `pdf-lib` that operate entirely on typed arrays (`Uint8Array`, `ArrayBuffer`).

## Rule 2: Standard 14 Font Strategy

PDF documents must rely exclusively on the built-in Standard 14 Type 1 font family defined in the PDF specification.

### Built-in Font Family Definitions

All conformant PDF viewing clients (Adobe Acrobat, Apple Preview, Google Chrome PDF Viewer, Firefox PDF.js) bundle 14 standard Type 1 fonts:

- **Helvetica Family**: `StandardFonts.Helvetica`, `StandardFonts.HelveticaBold`, `StandardFonts.HelveticaOblique`, `StandardFonts.HelveticaBoldOblique`
- **Times Family**: `StandardFonts.TimesRoman`, `StandardFonts.TimesRomanBold`, `StandardFonts.TimesRomanItalic`, `StandardFonts.TimesRomanBoldItalic`
- **Courier Family**: `StandardFonts.Courier`, `StandardFonts.CourierBold`, `StandardFonts.CourierOblique`, `StandardFonts.CourierBoldOblique`
- **Symbolic Family**: `StandardFonts.Symbol`, `StandardFonts.ZapfDingbats`

For business invoices and commercial documentation, use `StandardFonts.Helvetica` for regular body text, labels, and table cells, and `StandardFonts.HelveticaBold` for company headers, table column headers, and monetary totals.

### Rationale: Zero Network IO and Zero Subsetting

Embedding custom web fonts (such as Roboto, Inter, or Open Sans) introduces severe performance penalties in serverless isolates:

1. **Network Latency**: Fetching remote `.ttf` files during request processing adds hundreds of milliseconds of external latency and risks network failure.
2. **Bundle Bloat**: Inlining raw font files into worker bundles inflates deployment package sizes by several megabytes.
3. **Subsetting CPU Penalty**: Parsing OpenType font tables, extracting glyph outlines, and creating subset font dictionaries requires substantial CPU computation, frequently exceeding the 50 ms worker CPU execution limit.
4. **Binary Size Economy**: Invoices utilizing Standard 14 fonts reference font names in the PDF resource dictionary without embedding glyph data. This produces compact PDF documents of only 15 to 25 KB, compared to 800 KB to 2 MB for documents containing embedded custom fonts.

### Font Embedding Pattern

Embed the standard fonts asynchronously after creating the `PDFDocument` instance:

```typescript
import { PDFDocument, StandardFonts } from "pdf-lib";

export async function createInvoiceDocument() {
  const pdfDoc = await PDFDocument.create();

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  return { pdfDoc, regularFont, boldFont };
}
```

## Rule 3: A4 Coordinate Mathematics

Document layouts must use exact A4 point dimensions and account for the PDF coordinate system.

### Page Dimensions and Coordinate Orientation

The standard international A4 paper format measures 210 mm by 297 mm. In PostScript and PDF coordinate mathematics, 1 inch equals 72 typographic points. Consequently, standard A4 dimensions are:

- **Width**: `595.28` points (210 mm / 25.4 * 72)
- **Height**: `841.89` points (297 mm / 25.4 * 72)

Unlike web DOM coordinates where origin `(0, 0)` sits at the top-left corner with `y` increasing downward, PDF coordinates place origin `(0, 0)` at the **bottom-left corner** of the page:

- `x = 0` is the left edge; `x = 595.28` is the right edge.
- `y = 0` is the bottom edge; `y = 841.89` is the top edge.

### Cursor Decrement Layout Pattern

To render content top-down, initialize a vertical cursor `cursorY` near the top margin and decrement it as each visual section is drawn:

```typescript
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_LEFT = 40;
const MARGIN_RIGHT = 40;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_LEFT - MARGIN_RIGHT; // 515.28 points

const page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

let cursorY = PAGE_HEIGHT - 50; // Start 50 points from top edge

// Draw header
page.drawText("RUMAH KOPI BANJARSENGON", {
  x: MARGIN_LEFT,
  y: cursorY,
  size: 16,
  font: boldFont,
});
cursorY -= 24;

page.drawText("Faktur Pembayaran Resmi", {
  x: MARGIN_LEFT,
  y: cursorY,
  size: 10,
  font: regularFont,
});
cursorY -= 30;
```

### Table Grid Layout

Tabular data requires explicit column offsets and row height tracking:

```typescript
interface LineItem {
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
}

const COL_ITEM = MARGIN_LEFT;          // x: 40
const COL_QTY = 320;                   // x: 320
const COL_PRICE = 390;                 // x: 390
const COL_TOTAL = 490;                 // x: 490
const ROW_HEIGHT = 20;

// Draw table column headers
page.drawText("Item / Deskripsi", { x: COL_ITEM, y: cursorY, size: 9, font: boldFont });
page.drawText("Qty", { x: COL_QTY, y: cursorY, size: 9, font: boldFont });
page.drawText("Harga", { x: COL_PRICE, y: cursorY, size: 9, font: boldFont });
page.drawText("Subtotal", { x: COL_TOTAL, y: cursorY, size: 9, font: boldFont });
cursorY -= 8;

// Draw dividing rule
page.drawLine({
  start: { x: MARGIN_LEFT, y: cursorY },
  end: { x: PAGE_WIDTH - MARGIN_RIGHT, y: cursorY },
  thickness: 0.75,
  color: rgb(0.7, 0.7, 0.7),
});
cursorY -= 14;

// Render line items
for (const item of items) {
  if (cursorY < 80) {
    // Page overflow handling: allocate new page if margin boundary reached
    const newPage = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    cursorY = PAGE_HEIGHT - 50;
  }

  page.drawText(item.name, { x: COL_ITEM, y: cursorY, size: 9, font: regularFont });
  page.drawText(String(item.quantity), { x: COL_QTY, y: cursorY, size: 9, font: regularFont });
  page.drawText(formatIdr(item.unitPrice), { x: COL_PRICE, y: cursorY, size: 9, font: regularFont });
  page.drawText(formatIdr(item.subtotal), { x: COL_TOTAL, y: cursorY, size: 9, font: regularFont });
  cursorY -= ROW_HEIGHT;
}
```

### Diagonal Watermark Rendering

When an invoice reaches settled status (`PAID` or `LUNAS`), render a diagonal background watermark across the center of the document.

The watermark specification requires:
- Text: `LUNAS` or `LUNAS / PAID`
- Angle: 35 degrees rotation (`degrees(35)`)
- Color: Pale green `rgb(0.85, 0.92, 0.85)`
- Font size: 64 to 72 points in bold font
- Placement: Near page center coordinates `(x: 160, y: 360)`
- Opacity: 0.6 to preserve readability of overlaid line item text

```typescript
import { degrees, rgb } from "pdf-lib";

export function drawPaidWatermark(page: any, font: any) {
  page.drawText("LUNAS", {
    x: 160,
    y: 360,
    size: 72,
    font: font,
    color: rgb(0.85, 0.92, 0.85),
    rotate: degrees(35),
    opacity: 0.6,
  });
}
```

## Rule 4: Binary Stream Emission

Serverless handlers must serialize PDF documents to raw byte arrays and stream them directly as HTTP response bodies.

### Response Serialization Pattern

Compile the document using `pdfDoc.save()`, which yields an in-memory `Uint8Array`. Return this buffer directly using the Web Standard `Response` constructor:

```typescript
const pdfBytes = await pdfDoc.save();

return new Response(pdfBytes, {
  status: 200,
  headers: {
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="inv-${orderId}.pdf"`,
    "Content-Length": String(pdfBytes.byteLength),
    "Cache-Control": "private, no-cache, no-store, must-revalidate",
  },
});
```

### Prohibited Encoding Patterns

- **Never encode PDF binaries as Base64 strings in HTTP responses**: Base64 encoding expands payload size by 33% and demands additional CPU cycles for string conversion.
- **Never wrap binary bytes in JSON envelopes**: Avoid `{ "status": "ok", "pdfBase64": "..." }`. Microservices requiring PDF delivery must provide dedicated binary endpoints or stream binary chunks.
- **Direct Telegram Bot Multipart Upload**: When forwarding an invoice PDF to the Telegram Bot API (`sendDocument`), append the raw `Uint8Array` as a named `Blob` to a `FormData` instance rather than converting to text strings.

## Complete Invoice Implementation Example

The following self-contained TypeScript function illustrates an invoice generator adhering to all serverless constraints:

```typescript
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";

export interface InvoiceData {
  orderId: string;
  customerName: string;
  customerPhone: string;
  createdAt: string;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: number;
    subtotal: number;
  }>;
  uniqueCode: number;
  totalAmount: number;
  isPaid: boolean;
}

function formatIdr(amount: number): string {
  return "Rp " + amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

export async function generateInvoicePdf(data: InvoiceData): Promise<Uint8Array> {
  const PAGE_WIDTH = 595.28;
  const PAGE_HEIGHT = 841.89;
  const MARGIN_X = 40;

  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  // Optional: render background watermark first so content remains legible on top
  if (data.isPaid) {
    page.drawText("LUNAS", {
      x: 160,
      y: 360,
      size: 72,
      font: fontBold,
      color: rgb(0.85, 0.92, 0.85),
      rotate: degrees(35),
      opacity: 0.6,
    });
  }

  let cursorY = PAGE_HEIGHT - 50;

  // Header Title
  page.drawText("RUMAH KOPI BANJARSENGON", {
    x: MARGIN_X,
    y: cursorY,
    size: 15,
    font: fontBold,
    color: rgb(0.12, 0.12, 0.12),
  });
  cursorY -= 18;

  page.drawText("Official Roastery Invoice and Receipt", {
    x: MARGIN_X,
    y: cursorY,
    size: 9,
    font: fontRegular,
    color: rgb(0.4, 0.4, 0.4),
  });
  cursorY -= 25;

  // Metadata Grid
  page.drawText(`Faktur: ${data.orderId}`, { x: MARGIN_X, y: cursorY, size: 9, font: fontBold });
  page.drawText(`Tanggal: ${data.createdAt}`, { x: 350, y: cursorY, size: 9, font: fontRegular });
  cursorY -= 15;

  page.drawText(`Pelanggan: ${data.customerName}`, { x: MARGIN_X, y: cursorY, size: 9, font: fontRegular });
  page.drawText(`Telepon: ${data.customerPhone}`, { x: 350, y: cursorY, size: 9, font: fontRegular });
  cursorY -= 25;

  // Table Column Headers
  page.drawText("Deskripsi Produk", { x: MARGIN_X, y: cursorY, size: 9, font: fontBold });
  page.drawText("Kuantitas", { x: 310, y: cursorY, size: 9, font: fontBold });
  page.drawText("Harga Satuan", { x: 390, y: cursorY, size: 9, font: fontBold });
  page.drawText("Subtotal", { x: 490, y: cursorY, size: 9, font: fontBold });
  cursorY -= 8;

  page.drawLine({
    start: { x: MARGIN_X, y: cursorY },
    end: { x: PAGE_WIDTH - MARGIN_X, y: cursorY },
    thickness: 1,
    color: rgb(0.2, 0.2, 0.2),
  });
  cursorY -= 16;

  // Table Rows
  for (const item of data.items) {
    page.drawText(item.name, { x: MARGIN_X, y: cursorY, size: 9, font: fontRegular });
    page.drawText(String(item.quantity), { x: 310, y: cursorY, size: 9, font: fontRegular });
    page.drawText(formatIdr(item.unitPrice), { x: 390, y: cursorY, size: 9, font: fontRegular });
    page.drawText(formatIdr(item.subtotal), { x: 490, y: cursorY, size: 9, font: fontRegular });
    cursorY -= 18;
  }

  // Summary Rule
  cursorY -= 5;
  page.drawLine({
    start: { x: 350, y: cursorY },
    end: { x: PAGE_WIDTH - MARGIN_X, y: cursorY },
    thickness: 0.5,
    color: rgb(0.6, 0.6, 0.6),
  });
  cursorY -= 16;

  // Unique Code Row
  if (data.uniqueCode > 0) {
    page.drawText("Kode Unik Pembayaran:", { x: 350, y: cursorY, size: 9, font: fontRegular });
    page.drawText(formatIdr(data.uniqueCode), { x: 490, y: cursorY, size: 9, font: fontRegular });
    cursorY -= 16;
  }

  // Grand Total Row
  page.drawText("Total Pembayaran:", { x: 350, y: cursorY, size: 10, font: fontBold });
  page.drawText(formatIdr(data.totalAmount), {
    x: 490,
    y: cursorY,
    size: 10,
    font: fontBold,
    color: rgb(0.1, 0.4, 0.1),
  });
  cursorY -= 30;

  // Footer Notice
  page.drawText("Terima kasih telah mempercayakan kebutuhan kopi Anda kepada Rumah Kopi Banjarsengon.", {
    x: MARGIN_X,
    y: 40,
    size: 8,
    font: fontRegular,
    color: rgb(0.5, 0.5, 0.5),
  });

  return await pdfDoc.save();
}
```

## Quality and Verification Checklist

When authoring or modifying serverless PDF generation routines, verify that:

- [ ] All PDF composition uses `pdf-lib` in pure JavaScript mode without headless browser dependencies.
- [ ] Font definitions use `StandardFonts.Helvetica` and `StandardFonts.HelveticaBold`.
- [ ] No external `.ttf` or `.otf` font files are loaded across the network or embedded into bundles.
- [ ] Document page sizing strictly specifies `[595.28, 841.89]` points for A4 format.
- [ ] Coordinate tracking decrements `cursorY` from the top edge and accounts for bottom-left origin.
- [ ] Paid documents render the diagonal watermark `LUNAS` rotated at 35 degrees using color `rgb(0.85, 0.92, 0.85)`.
- [ ] HTTP responses stream raw binary `Uint8Array` bytes with `Content-Type: application/pdf`.
- [ ] Memory footprint remains below 15 MB and CPU execution time finishes within 50 ms.
