import {
  degrees,
  PDFDocument,
  type PDFFont,
  type PDFPage,
  PageSizes,
  rgb,
  StandardFonts,
} from "pdf-lib";
import { sanitizeWinAnsi } from "./sanitize";
import type { InvoiceGenerateRequest } from "./types";

const MARGIN_LEFT = 48;
const MARGIN_RIGHT = 547.28;
const QTY_ANCHOR_X = 355;
const UNIT_PRICE_ANCHOR_X = 455;
const SUBTOTAL_ANCHOR_X = MARGIN_RIGHT;
const DESC_MAX_WIDTH_PT = 248;

const MAX_ROWS_PER_PAGE = 18;
const ROW_HEIGHT_PT = 22;
const ROW_HEIGHT_WITH_GRIND_PT = 30;
const FIRST_PAGE_ITEMS_Y = 620;
const CONTINUATION_ITEMS_Y = 780;
const MIN_ITEM_Y = 220;
const FOOTER_CLEARANCE_Y = 80;
const TOTALS_REQUIRED_HEIGHT = 140;
const FOOTER_Y = 56;

const INK_DARK = rgb(0.1, 0.1, 0.12);
const INK_MUTED = rgb(0.38, 0.4, 0.44);
const RULE_GRAY = rgb(0.8, 0.82, 0.85);
const WATERMARK_GREEN = rgb(0.08, 0.55, 0.28);

function formatIdr(amount: number): string {
  const formatted = Math.round(amount)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `Rp ${formatted}`;
}

function drawRightAligned(
  page: PDFPage,
  text: string,
  anchorRightX: number,
  y: number,
  font: PDFFont,
  size: number,
  color = INK_DARK,
): void {
  const width = font.widthOfTextAtSize(text, size);
  page.drawText(text, {
    x: anchorRightX - width,
    y,
    size,
    font,
    color,
  });
}

/**
 * Fits text within maxWidth using O(log N) binary search, appending "..." when space permits.
 */
export function fitTextToWidth(
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number,
): string {
  if (text.length === 0 || maxWidth <= 0) {
    return "";
  }
  if (font.widthOfTextAtSize(text, size) <= maxWidth) {
    return text;
  }

  const ellipsis = "...";
  const includeEllipsis = font.widthOfTextAtSize(ellipsis, size) <= maxWidth;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = includeEllipsis ? `${text.slice(0, mid)}${ellipsis}` : text.slice(0, mid);
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  if (!includeEllipsis) {
    return text.slice(0, lo);
  }
  return lo > 0 ? `${text.slice(0, lo).trimEnd()}${ellipsis}` : ellipsis;
}

function drawRule(page: PDFPage, y: number, thickness = 0.75): void {
  page.drawLine({
    start: { x: MARGIN_LEFT, y },
    end: { x: MARGIN_RIGHT, y },
    thickness,
    color: RULE_GRAY,
  });
}

function drawLunasWatermark(page: PDFPage, fontBold: PDFFont): void {
  const watermarkText = "LUNAS";
  const watermarkSize = 84;
  const textWidth = fontBold.widthOfTextAtSize(watermarkText, watermarkSize);
  const textHeight = fontBold.heightAtSize(watermarkSize);

  page.drawText(watermarkText, {
    x: (PageSizes.A4[0] - textWidth * Math.cos(Math.PI / 4)) / 2,
    y: 360 - textHeight / 4,
    size: watermarkSize,
    font: fontBold,
    color: WATERMARK_GREEN,
    opacity: 0.16,
    rotate: degrees(45),
  });
}

function addInvoicePage(pdfDoc: PDFDocument, settled: boolean, fontBold: PDFFont): PDFPage {
  const page = pdfDoc.addPage(PageSizes.A4);
  if (settled) {
    drawLunasWatermark(page, fontBold);
  }
  return page;
}

function drawTableHeader(page: PDFPage, y: number, fontBold: PDFFont): void {
  page.drawText("Item / Description", {
    x: MARGIN_LEFT,
    y,
    size: 9,
    font: fontBold,
    color: INK_DARK,
  });
  drawRightAligned(page, "Qty", QTY_ANCHOR_X, y, fontBold, 9);
  drawRightAligned(page, "Unit Price", UNIT_PRICE_ANCHOR_X, y, fontBold, 9);
  drawRightAligned(page, "Subtotal", SUBTOTAL_ANCHOR_X, y, fontBold, 9);
  drawRule(page, y - 8, 0.8);
}

/**
 * Compiles a stateless A4 invoice PDF using pdf-lib Standard 14 fonts and WinAnsi sanitization.
 */
export async function compileInvoicePdf(req: InvoiceGenerateRequest): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

  const invoiceNumber = sanitizeWinAnsi(req.invoiceNumber);
  const orderId = sanitizeWinAnsi(req.orderId);
  const paymentTimestamp = sanitizeWinAnsi(req.paymentTimestamp);
  const paymentMethod = sanitizeWinAnsi(req.paymentMethod);
  const settlementRefId = sanitizeWinAnsi(req.settlementRefId);
  const customerName = sanitizeWinAnsi(req.customerName);
  const telegramHandleOrId = sanitizeWinAnsi(req.telegramHandleOrId);
  const customerEmail = req.customerEmail ? sanitizeWinAnsi(req.customerEmail) : null;
  const rawShippingAddress = req.shipping_address?.trim();
  const shippingAddress = rawShippingAddress ? sanitizeWinAnsi(rawShippingAddress) : null;

  let page = addInvoicePage(pdfDoc, req.settled, fontBold);

  // Page 1 header banner (755..802)
  page.drawText("RUMAH KOPI BANJARSENGON", {
    x: MARGIN_LEFT,
    y: 790,
    size: 15,
    font: fontBold,
    color: INK_DARK,
  });
  page.drawText("Official Payment Invoice", {
    x: MARGIN_LEFT,
    y: 773,
    size: 9,
    font: fontRegular,
    color: INK_MUTED,
  });
  drawRightAligned(page, "INVOICE", MARGIN_RIGHT, 790, fontBold, 16);
  drawRightAligned(
    page,
    fitTextToWidth(invoiceNumber, fontMono, 10, 350),
    MARGIN_RIGHT,
    773,
    fontMono,
    10,
    INK_MUTED,
  );
  drawRule(page, 758, 1);

  // Billed party & order metadata (695..745)
  page.drawText(`Customer: ${fitTextToWidth(customerName, fontBold, 10, 270)}`, {
    x: MARGIN_LEFT,
    y: 740,
    size: 10,
    font: fontBold,
    color: INK_DARK,
  });
  page.drawText(`Telegram: ${fitTextToWidth(telegramHandleOrId, fontRegular, 9, 270)}`, {
    x: MARGIN_LEFT,
    y: 725,
    size: 9,
    font: fontRegular,
    color: INK_DARK,
  });
  if (customerEmail) {
    page.drawText(`Email: ${fitTextToWidth(customerEmail, fontRegular, 9, 270)}`, {
      x: MARGIN_LEFT,
      y: 711,
      size: 9,
      font: fontRegular,
      color: INK_MUTED,
    });
  }
  if (shippingAddress) {
    page.drawText(`Address: ${fitTextToWidth(shippingAddress, fontRegular, 9, 270)}`, {
      x: MARGIN_LEFT,
      y: customerEmail ? 697 : 711,
      size: 9,
      font: fontRegular,
      color: INK_MUTED,
    });
  }

  drawRightAligned(
    page,
    fitTextToWidth(`Order ID: ${orderId}`, fontRegular, 9, 170),
    MARGIN_RIGHT,
    740,
    fontRegular,
    9,
  );
  drawRightAligned(page, `Method: ${paymentMethod}`, MARGIN_RIGHT, 725, fontRegular, 9);
  drawRightAligned(
    page,
    `Status: ${req.settled ? "PAID" : "UNPAID"}`,
    MARGIN_RIGHT,
    711,
    fontBold,
    9,
    req.settled ? WATERMARK_GREEN : INK_MUTED,
  );
  drawRule(page, customerEmail && shippingAddress ? 683 : 695, 0.75);

  drawTableHeader(page, 656, fontBold);

  // Line items with > 18 row / y < 220 pagination onto continuation pages at y = 780
  let y = FIRST_PAGE_ITEMS_Y;
  let rowsOnPage = 0;

  for (const item of req.items) {
    if (rowsOnPage >= MAX_ROWS_PER_PAGE || y < MIN_ITEM_Y) {
      page = addInvoicePage(pdfDoc, req.settled, fontBold);
      page.drawText(
        `RUMAH KOPI BANJARSENGON - ${fitTextToWidth(invoiceNumber, fontBold, 9, 300)} (cont.)`,
        {
          x: MARGIN_LEFT,
          y: 808,
          size: 9,
          font: fontBold,
          color: INK_MUTED,
        },
      );
      drawTableHeader(page, 796, fontBold);
      y = CONTINUATION_ITEMS_Y;
      rowsOnPage = 0;
    }

    const sku = sanitizeWinAnsi(item.sku);
    const description = sanitizeWinAnsi(item.description);
    const label = fitTextToWidth(`${sku} - ${description}`, fontRegular, 9.5, DESC_MAX_WIDTH_PT);

    page.drawText(label, {
      x: MARGIN_LEFT,
      y,
      size: 9.5,
      font: fontRegular,
      color: INK_DARK,
    });
    drawRightAligned(page, String(item.qty), QTY_ANCHOR_X, y, fontRegular, 9.5);
    drawRightAligned(page, formatIdr(item.unitPriceIdr), UNIT_PRICE_ANCHOR_X, y, fontRegular, 9.5);
    drawRightAligned(page, formatIdr(item.subtotalIdr), SUBTOTAL_ANCHOR_X, y, fontBold, 9.5);

    const hasGrind = typeof item.grind_size === "string" && item.grind_size.trim().length > 0;
    if (hasGrind) {
      const grindText = fitTextToWidth(
        `Giling: ${sanitizeWinAnsi(item.grind_size!)}`,
        fontRegular,
        8,
        DESC_MAX_WIDTH_PT,
      );
      page.drawText(grindText, {
        x: MARGIN_LEFT,
        y: y - 11,
        size: 8,
        font: fontRegular,
        color: INK_MUTED,
      });
    }

    y -= hasGrind ? ROW_HEIGHT_WITH_GRIND_PT : ROW_HEIGHT_PT;
    rowsOnPage += 1;
  }

  // Ensure totals block never overlaps footer at y = 56
  if (y - FOOTER_CLEARANCE_Y < TOTALS_REQUIRED_HEIGHT) {
    page = addInvoicePage(pdfDoc, req.settled, fontBold);
    page.drawText(
      `RUMAH KOPI BANJARSENGON - ${fitTextToWidth(invoiceNumber, fontBold, 9, 300)} (Summary)`,
      {
        x: MARGIN_LEFT,
        y: 808,
        size: 9,
        font: fontBold,
        color: INK_MUTED,
      },
    );
    y = CONTINUATION_ITEMS_Y;
  }

  const totalsTopY = Math.min(y - 12, 205);
  drawRule(page, totalsTopY + 12, 0.9);

  const summaryRows: ReadonlyArray<readonly [string, string, PDFFont, number, number]> = [
    ["Subtotal", formatIdr(req.subtotalIdr), fontRegular, 10, totalsTopY - 10],
    ["Kode Unik", formatIdr(req.uniqueCode), fontRegular, 10, totalsTopY - 30],
    ["Grand Total", formatIdr(req.grandTotalIdr), fontBold, 11, totalsTopY - 53],
  ];

  for (const [label, value, font, size, rowY] of summaryRows) {
    page.drawText(label, { x: 340, y: rowY, size, font, color: INK_DARK });
    drawRightAligned(page, value, MARGIN_RIGHT, rowY, font, size);
  }

  // Settlement reference & payment timestamp
  const refPrefix = "Settlement Ref: ";
  const refValueX = MARGIN_LEFT + fontMono.widthOfTextAtSize(refPrefix, 8.5);
  const refLine1Max = 76;
  const refLine1 = settlementRefId.slice(0, refLine1Max);
  const refLine2 = settlementRefId.slice(refLine1Max);
  page.drawText(refPrefix, {
    x: MARGIN_LEFT,
    y: totalsTopY - 80,
    size: 8.5,
    font: fontMono,
    color: INK_DARK,
  });
  page.drawText(refLine1, {
    x: refValueX,
    y: totalsTopY - 80,
    size: 8.5,
    font: fontMono,
    color: INK_DARK,
  });
  if (refLine2.length > 0) {
    page.drawText(refLine2, {
      x: refValueX,
      y: totalsTopY - 91,
      size: 8.5,
      font: fontMono,
      color: INK_DARK,
    });
  }
  page.drawText(`Payment Timestamp: ${paymentTimestamp}`, {
    x: MARGIN_LEFT,
    y: totalsTopY - (refLine2.length > 0 ? 105 : 96),
    size: 8.5,
    font: fontMono,
    color: INK_MUTED,
  });

  // Footer & Page X of Y on every page
  const pages = pdfDoc.getPages();
  const totalPages = pages.length;
  for (let idx = 0; idx < totalPages; idx++) {
    const p = pages[idx]!;
    drawRule(p, 70, 0.5);
    p.drawText(
      fitTextToWidth(`Invoice: ${invoiceNumber} | Order: ${orderId}`, fontMono, 9, 410),
      {
        x: MARGIN_LEFT,
        y: FOOTER_Y,
        size: 9,
        font: fontMono,
        color: INK_MUTED,
      },
    );
    drawRightAligned(
      p,
      `Page ${idx + 1} of ${totalPages}`,
      MARGIN_RIGHT,
      FOOTER_Y,
      fontRegular,
      9,
      INK_MUTED,
    );
  }

  return pdfDoc.save({ useObjectStreams: false });
}
