# A4 Invoice Layout, Pagination, and LUNAS Watermark Geometry

## A4 Coordinate Grid

`PageSizes.A4` defines a page width of `595.28` points and height of `841.89` points (`[595.28, 841.89]`). PDF coordinates place `(0, 0)` at the bottom-left corner, with `y` increasing upward.

| Region | Y Range (pt) | X Margin (pt) | Content |
| :--- | :--- | :--- | :--- |
| Header Banner | `755..802` | `48..547.28` | Merchant name, invoice ID, issue timestamp |
| Billed Party | `685..740` | `48..547.28` | Sanitized customer name, handle, payment status |
| Line-Item Table Header | `645..665` | `48..547.28` | Description, Qty, Unit Price (IDR), Subtotal |
| Line-Item Rows | `220..640` | `48..547.28` | `22 pt` row height; max `18` rows per page |
| Totals Block | `140..205` | `340..547.28` | Subtotal, unique payment code, Grand Total (IDR) |
| Footer | `48..95` | `48..547.28` | Verification reference and page number |

## Line-Item Table Math & `widthOfTextAtSize`

Use fixed column anchors within the `499.28 pt` printable width (`595.28 - 2 * 48`):

- **Description Column**: `x = 48`, max width `240 pt`, left-aligned (`StandardFonts.Helvetica`, `10 pt`).
- **Quantity Column**: right anchor `x = 355`, width `45 pt`, right-aligned (`StandardFonts.Helvetica`, `10 pt`).
- **Unit Price Column**: right anchor `x = 455`, width `85 pt`, right-aligned (`StandardFonts.Helvetica`, `10 pt`).
- **Subtotal Column**: right anchor `x = 547.28`, width `82.28 pt`, right-aligned (`StandardFonts.HelveticaBold`, `10 pt`).

Right-align numeric and IDR currency strings using `anchorRightX - font.widthOfTextAtSize(text, size)` and compute line heights with `font.heightAtSize(size)`:

```ts
import type { PDFFont, PDFPage } from "pdf-lib";

export function drawRightAligned(
  page: PDFPage,
  text: string,
  anchorRightX: number,
  y: number,
  font: PDFFont,
  size = 10
): void {
  const width = font.widthOfTextAtSize(text, size);
  page.drawText(text, {
    x: anchorRightX - width,
    y,
    size,
    font,
  });
}

export function formatIdr(amount: number): string {
  return `Rp ${Math.round(amount).toLocaleString("id-ID")}`;
}
```

## Diagonal `LUNAS` Watermark Geometry

Render the `LUNAS` watermark on settled invoices before drawing final foreground borders so line items remain readable:

```ts
import { degrees, rgb, type PDFFont, type PDFPage } from "pdf-lib";

export function drawLunasWatermark(page: PDFPage, fontBold: PDFFont): void {
  const watermarkText = "LUNAS";
  const watermarkSize = 84;
  const textWidth = fontBold.widthOfTextAtSize(watermarkText, watermarkSize);
  const textHeight = fontBold.heightAtSize(watermarkSize);

  page.drawText(watermarkText, {
    x: (595.28 - textWidth * Math.cos(Math.PI / 4)) / 2,
    y: 360 - textHeight / 4,
    size: watermarkSize,
    font: fontBold,
    color: rgb(0.08, 0.55, 0.28),
    opacity: 0.16,
    rotate: degrees(45),
  });
}
```

## Multi-Page Pagination (`> 18` Line Items)

Never shrink fonts below `8 pt` or clip rows below `y = 220`. When `items.length > 18`, paginate onto continuation `PageSizes.A4` pages starting at `y = 780`:

```ts
import { PDFDocument, PageSizes, StandardFonts } from "pdf-lib";

export interface InvoiceItem {
  description: string;
  qty: number;
  unitPriceIdr: number;
}

export const MAX_ITEMS_FIRST_PAGE = 18;
export const ROW_HEIGHT_PT = 22;

export async function renderPaginatedInvoice(
  items: InvoiceItem[],
  settled: boolean,
  sanitize: (s: string) => string
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  let page = pdfDoc.addPage(PageSizes.A4);
  if (settled) drawLunasWatermark(page, fontBold);

  let y = 620;
  let rowsOnPage = 0;

  for (const item of items) {
    if (rowsOnPage >= MAX_ITEMS_FIRST_PAGE || y < 220) {
      page = pdfDoc.addPage(PageSizes.A4);
      if (settled) drawLunasWatermark(page, fontBold);
      y = 780;
      rowsOnPage = 0;
    }

    const desc = sanitize(item.description).slice(0, 42);
    const lineTotal = item.qty * item.unitPriceIdr;

    page.drawText(desc, { x: 48, y, size: 10, font: fontRegular });
    drawRightAligned(page, String(item.qty), 355, y, fontRegular, 10);
    drawRightAligned(page, formatIdr(item.unitPriceIdr), 455, y, fontRegular, 10);
    drawRightAligned(page, formatIdr(lineTotal), 547.28, y, fontBold, 10);

    y -= ROW_HEIGHT_PT;
    rowsOnPage += 1;
  }

  return pdfDoc.save({ useObjectStreams: false });
}
```

## Page Footer, Totals Block & Page Numbering

Render the totals block (`y = 140..205`) and footer (`y = 48..95`) on the final page after all line items are drawn. If pagination added continuation pages, stamp `Page X of Y` across every page using `pdfDoc.getPages()`:

```ts
export function drawTotalsAndFooters(
  pdfDoc: PDFDocument,
  subtotalIdr: number,
  uniqueCode: number,
  grandTotalIdr: number,
  fontRegular: PDFFont,
  fontBold: PDFFont
): void {
  const pages = pdfDoc.getPages();
  const lastPage = pages[pages.length - 1];

  const rows: Array<[string, string, PDFFont, number]> = [
    ["Subtotal", formatIdr(subtotalIdr), fontRegular, 185],
    ["Kode Unik", formatIdr(uniqueCode), fontRegular, 165],
    ["Grand Total", formatIdr(grandTotalIdr), fontBold, 142],
  ];

  for (const [label, value, font, y] of rows) {
    lastPage.drawText(label, { x: 340, y, size: 10, font });
    drawRightAligned(lastPage, value, 547.28, y, font, 10);
  }

  pages.forEach((p, idx) => {
    const label = `Page ${idx + 1} of ${pages.length}`;
    drawRightAligned(p, label, 547.28, 56, fontRegular, 9);
  });
}
```

## Layout Invariants Checklist

1. **Zero Shrinking Below `8 pt`**: Never reduce table font size below `8 pt` to squeeze more than `18` rows onto page 1.
2. **Minimum Bottom Margin `y >= 220`**: Stop drawing line items before `y = 220` so the totals block (`y = 140..205`) never collides with row text.
3. **Watermark Layering**: Draw `LUNAS` (`degrees(45)`, `opacity: 0.16`) before foreground text so `fontBold` numbers remain crisp.
4. **Right-Aligned Currency**: Always compute `anchorRightX - font.widthOfTextAtSize(text, size)` for Qty, Unit Price, Subtotal, and Grand Total.
