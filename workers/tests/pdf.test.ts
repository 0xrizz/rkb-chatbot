import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Miniflare } from "miniflare";
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  StandardFonts,
} from "pdf-lib";
import { handleInvoiceRequest } from "../src/pdf/index";
import { compileInvoicePdf, fitTextToWidth } from "../src/pdf/compile";
import { sanitizeWinAnsi, validateInvoiceRequest } from "../src/pdf/sanitize";
import type { InvoiceGenerateRequest } from "../src/pdf/types";

const TEST_SECRET = "rkb-test-invoice-secret-2026-x9";
const TEST_EMAIL = "customer.secret@banjarsengon.example.id";

function makeValidRequest(overrides: Partial<InvoiceGenerateRequest> = {}): InvoiceGenerateRequest {
  return {
    invoiceNumber: "INV-RKB-2026-0001",
    orderId: "ORD-RKB-2026-0001",
    paymentTimestamp: "2026-12-01T10:15:30+07:00",
    paymentMethod: "Dynamic QRIS",
    settlementRefId: "QRIS-REF-99887766",
    customerName: "Budi Santoso",
    telegramHandleOrId: "@budisantoso",
    customerEmail: TEST_EMAIL,
    items: [
      {
        sku: "ARG-NAT-250",
        description: "Argopuro Natural 250g",
        qty: 2,
        unitPriceIdr: 85000,
        subtotalIdr: 170000,
      },
      {
        sku: "ARG-WAS-250",
        description: "Argopuro Washed 250g",
        qty: 1,
        unitPriceIdr: 80000,
        subtotalIdr: 80000,
      },
      {
        sku: "DRIP-BAG-10",
        description: "Drip Bag Sampler Box",
        qty: 1,
        unitPriceIdr: 50000,
        subtotalIdr: 50000,
      },
    ],
    subtotalIdr: 300000,
    uniqueCode: 123,
    grandTotalIdr: 300123,
    settled: true,
    ...overrides,
  };
}

function makeItems(count: number) {
  const items = [];
  for (let i = 1; i <= count; i++) {
    items.push({
      sku: `SKU-${String(i).padStart(3, "0")}`,
      description: `Kopi Argopuro Lot #${i}`,
      qty: 1,
      unitPriceIdr: 25000,
      subtotalIdr: 25000,
    });
  }
  return items;
}

function decodeHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = Number.parseInt(clean.slice(i, i + 2), 16);
    if (!Number.isNaN(code)) {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

function extractRenderedTextFromStream(streamText: string): string[] {
  const tokens: string[] = [];
  const hexMatches = streamText.matchAll(/<([0-9A-Fa-f\s]+)>\s*Tj/g);
  for (const match of hexMatches) {
    if (match[1]) {
      tokens.push(decodeHexString(match[1]));
    }
  }
  const literalMatches = streamText.matchAll(/\(([^()]*)\)\s*Tj/g);
  for (const match of literalMatches) {
    if (match[1]) {
      tokens.push(match[1]);
    }
  }
  return tokens;
}

interface ExtractedPage {
  readonly width: number;
  readonly height: number;
  readonly streamText: string;
  readonly renderedTokens: string[];
  readonly joinedText: string;
  readonly extGStateAlphas: number[];
}

async function inspectPdf(bytes: Uint8Array): Promise<{
  pageCount: number;
  pages: ExtractedPage[];
}> {
  const pdfDoc = await PDFDocument.load(bytes);
  const decoder = new TextDecoder("latin1");
  const pages: ExtractedPage[] = [];

  for (const page of pdfDoc.getPages()) {
    const { width, height } = page.getSize();
    const contents = page.node.Contents();
    const streams: PDFRawStream[] = [];

    if (contents instanceof PDFRawStream) {
      streams.push(contents);
    } else if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        const lookedUp = pdfDoc.context.lookup(contents.get(i));
        if (lookedUp instanceof PDFRawStream) {
          streams.push(lookedUp);
        }
      }
    }

    const decodedParts = streams.map((stream) =>
      decoder.decode(decodePDFRawStream(stream).decode()),
    );
    const streamText = decodedParts.join("\n");
    const renderedTokens = extractRenderedTextFromStream(streamText);
    const joinedText = renderedTokens.join("\n");

    const extGStateAlphas: number[] = [];
    const resources = page.node.Resources();
    const extGState = resources?.lookup(PDFName.of("ExtGState"));
    if (extGState instanceof PDFDict) {
      for (const [, value] of extGState.entries()) {
        const gsDict = pdfDoc.context.lookup(value);
        if (gsDict instanceof PDFDict) {
          const ca = gsDict.lookup(PDFName.of("ca"));
          if (ca instanceof PDFNumber) {
            extGStateAlphas.push(ca.asNumber());
          }
        }
      }
    }

    pages.push({
      width,
      height,
      streamText,
      renderedTokens,
      joinedText,
      extGStateAlphas,
    });
  }

  return { pageCount: pdfDoc.getPageCount(), pages };
}

function assertRotatedLunasBehindForeground(page: ExtractedPage): void {
  expect(page.renderedTokens).toContain("LUNAS");
  expect(page.extGStateAlphas).toContain(0.16);
  // 45-degree rotation matrix: cos(45) ~= 0.7071, sin(45) ~= 0.7071
  expect(page.streamText).toMatch(
    /0\.7071\d*\s+0\.7071\d*\s+-0\.7071\d*\s+0\.7071\d*\s+[\d.-]+\s+[\d.-]+\s+Tm\s*<4C554E4153>\s*Tj/i,
  );
  const lunasOffset = page.streamText.indexOf("<4C554E4153>");
  const lastTjOffset = page.streamText.lastIndexOf("Tj");
  expect(lunasOffset).toBeGreaterThanOrEqual(0);
  expect(lastTjOffset).toBeGreaterThan(lunasOffset);
}

function assertNoSecretOrStackLeak(rawText: string, extraSensitive?: string): void {
  expect(rawText).not.toContain(TEST_SECRET);
  if (extraSensitive) {
    expect(rawText).not.toContain(extraSensitive);
  }
  expect(rawText).not.toContain("    at ");
  expect(rawText).not.toContain("Error:");
}

let mf: Miniflare;

beforeAll(async () => {
  const entrypoint = new URL("../src/pdf/index.ts", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "esm",
  });
  if (!built.success || built.outputs.length === 0) {
    throw new Error("Failed to bundle workers/src/pdf/index.ts for Miniflare");
  }
  const script = await built.outputs[0]!.text();
  mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: "2026-01-01",
    bindings: {
      INVOICE_API_SECRET: TEST_SECRET,
    },
  });
  await mf.ready;
});

afterAll(async () => {
  if (mf) {
    await mf.dispose();
  }
});

async function postInvoice(
  body: unknown,
  headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${TEST_SECRET}`,
  },
): Promise<{
  res: Response;
  bytes: Uint8Array;
  text: string;
}> {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const res = await mf.dispatchFetch("http://localhost/invoice/generate", {
    method: "POST",
    headers,
    body: rawBody,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  return { res, bytes, text };
}

describe("WinAnsi sanitization (L0)", () => {
  it("normalizes smart punctuation, strips accents and emojis, and falls back to '-'", () => {
    expect(sanitizeWinAnsi("“Kopi” — Special…")).toBe('"Kopi" - Special...');
    expect(sanitizeWinAnsi("☕🇮🇩")).toBe("-");
    expect(sanitizeWinAnsi("Café Kopi ☕🇮🇩")).toBe("Cafe Kopi");
    expect(sanitizeWinAnsi("€ 50 — ‘Promo’\u00A0A1")).toBe("EUR 50 - 'Promo' A1");
    expect(sanitizeWinAnsi("   \n\t  ")).toBe("-");
    expect(sanitizeWinAnsi("Budi\nSantoso")).toBe("Budi Santoso");
    expect(sanitizeWinAnsi("日本語テスト")).toBe("-");
  });
});

describe("fitTextToWidth O(log N) binary search (L0/L1)", () => {
  it("handles empty strings, exact fits, tiny maxWidth < ellipsis, single-char boundaries, and O(log N) probes", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const size = 9.5;
    const ellipsisWidth = font.widthOfTextAtSize("...", size);

    // Empty string & non-positive maxWidth
    expect(fitTextToWidth("", font, size, 100)).toBe("");
    expect(fitTextToWidth("", font, size, 0)).toBe("");
    expect(fitTextToWidth("Argopuro", font, size, 0)).toBe("");
    expect(fitTextToWidth("Argopuro", font, size, -10)).toBe("");

    // Text already fits <= maxWidth (including exact equality boundary)
    const exactFit = "Argopuro Natural";
    const exactFitWidth = font.widthOfTextAtSize(exactFit, size);
    expect(fitTextToWidth(exactFit, font, size, exactFitWidth + 5)).toBe(exactFit);
    expect(fitTextToWidth(exactFit, font, size, exactFitWidth)).toBe(exactFit);

    // Single-char boundaries around ellipsisWidth
    const wWidth = font.widthOfTextAtSize("W", size);
    const iWidth = font.widthOfTextAtSize("i", size);
    expect(iWidth).toBeLessThan(ellipsisWidth);
    expect(ellipsisWidth).toBeLessThan(wWidth);

    // "..." itself wider than maxWidth -> plain fitting prefix (no overflow)
    expect(fitTextToWidth("i", font, size, iWidth)).toBe("i");
    expect(fitTextToWidth("iiiii", font, size, iWidth * 2)).toBe("ii");
    expect(fitTextToWidth("iiiii", font, size, ellipsisWidth - 1)).toBe("iii");
    expect(fitTextToWidth("WWWWW", font, size, ellipsisWidth - 1)).toBe("");
    expect(fitTextToWidth("W", font, size, ellipsisWidth - 1)).toBe("");

    // Single char wider than maxWidth when "..." fits -> "..."
    expect(fitTextToWidth("W", font, size, ellipsisWidth)).toBe("...");

    // Exact prefix + ellipsis boundary ("W..." fits, 0.01pt narrower drops to "...")
    const wEllipsisWidth = font.widthOfTextAtSize("W...", size);
    expect(fitTextToWidth("Wiiiiii", font, size, wEllipsisWidth)).toBe("W...");
    expect(fitTextToWidth("Wiiiiii", font, size, wEllipsisWidth - 0.01)).toBe("...");

    // Trailing whitespace before ellipsis is trimmed
    const spaced = "ABC   DEFGHIJKLMNOPQRSTUVWXYZ";
    const abcEllipsisWidth = font.widthOfTextAtSize("ABC...", size);
    expect(fitTextToWidth(spaced, font, size, abcEllipsisWidth + 1)).toBe("ABC...");

    // Verify O(log N) call count on max-length 267-char "SKU - Description"
    const longLabel = `${"S".repeat(64)} - ${"Argopuro Single Origin ".repeat(9)}`.slice(0, 267);
    let widthCalls = 0;
    const origWidthOfTextAtSize = font.widthOfTextAtSize.bind(font);
    font.widthOfTextAtSize = (value: string, s: number) => {
      widthCalls += 1;
      return origWidthOfTextAtSize(value, s);
    };

    const truncated = fitTextToWidth(longLabel, font, size, 248);
    expect(truncated.endsWith("...")).toBe(true);
    expect(origWidthOfTextAtSize(truncated, size)).toBeLessThanOrEqual(248);
    // 1 initial fit check + 1 ellipsis check + ceil(log2(268)) = 9 search probes = 11 calls
    expect(widthCalls).toBeLessThanOrEqual(12);
  });
});

describe("InvoiceGenerateRequest schema & Q2 validation (L0)", () => {
  it("accepts valid payloads with optional/null/valid customerEmail and wholesale line discounts", () => {
    const valid = makeValidRequest();
    expect(validateInvoiceRequest(valid).ok).toBe(true);

    const noEmail = { ...makeValidRequest() };
    delete (noEmail as { customerEmail?: string | null }).customerEmail;
    expect(validateInvoiceRequest(noEmail).ok).toBe(true);

    const nullEmail = makeValidRequest({ customerEmail: null });
    expect(validateInvoiceRequest(nullEmail).ok).toBe(true);

    // Q2: per-line wholesale discount where item.subtotalIdr !== qty * unitPriceIdr
    const discounted = makeValidRequest({
      items: [
        {
          sku: "WHOLESALE-10",
          description: "Argopuro Wholesale Bundle",
          qty: 10,
          unitPriceIdr: 85000,
          subtotalIdr: 750000,
        },
      ],
      subtotalIdr: 750000,
      uniqueCode: 10,
      grandTotalIdr: 750010,
    });
    expect(validateInvoiceRequest(discounted).ok).toBe(true);
  });

  it("rejects unknown properties, invalid bounds, arithmetic mismatches, and malformed emails", () => {
    const cases: unknown[] = [
      null,
      [],
      { ...makeValidRequest(), extraField: true },
      makeValidRequest({
        items: [{ ...makeValidRequest().items[0]!, extraLineProp: 1 } as never],
      }),
      makeValidRequest({ items: [] }),
      makeValidRequest({
        items: makeItems(101),
        subtotalIdr: 101 * 25000,
        grandTotalIdr: 101 * 25000 + 123,
      }),
      makeValidRequest({ paymentMethod: "Bank Transfer" as never }),
      makeValidRequest({ paymentTimestamp: "2026-02-30T10:00:00Z" }),
      makeValidRequest({ paymentTimestamp: "not-a-timestamp" }),
      makeValidRequest({ uniqueCode: 9 }),
      makeValidRequest({ uniqueCode: 1000 }),
      makeValidRequest({ subtotalIdr: 999999 }),
      makeValidRequest({ grandTotalIdr: 300999 }),
      makeValidRequest({ customerEmail: "" }),
      makeValidRequest({ customerEmail: "invalid-email" }),
      makeValidRequest({ customerEmail: "user@.com" }),
      makeValidRequest({ customerEmail: "user@domain..com" }),
      makeValidRequest({ customerEmail: 42 as never }),
    ];

    for (const candidate of cases) {
      const result = validateInvoiceRequest(candidate);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("RKB_INVALID_PAYLOAD");
      }
    }
  });
});

describe("compileInvoicePdf A4 rendering, watermark, WinAnsi, and pagination (L1)", () => {
  it("compiles a settled 3-item A4 PDF with useObjectStreams: false and rotated LUNAS watermark", async () => {
    const startMs = performance.now();
    const pdfBytes = await compileInvoicePdf(makeValidRequest({ settled: true }));
    const elapsedMs = performance.now() - startMs;

    expect(elapsedMs).toBeLessThan(200);
    expect(new TextDecoder().decode(pdfBytes.subarray(0, 5))).toBe("%PDF-");
    expect(pdfBytes.byteLength).toBeLessThan(25000);
    expect(new TextDecoder("latin1").decode(pdfBytes)).not.toContain("/ObjStm");

    const parsed = await inspectPdf(pdfBytes);
    expect(parsed.pageCount).toBe(1);
    const page0 = parsed.pages[0]!;
    expect(page0.width).toBeCloseTo(595.28, 2);
    expect(page0.height).toBeCloseTo(841.89, 2);

    assertRotatedLunasBehindForeground(page0);
    expect(page0.joinedText).toContain("Page 1 of 1");
    expect(page0.joinedText).toContain("Subtotal");
    expect(page0.joinedText).toContain("Kode Unik");
    expect(page0.joinedText).toContain("Grand Total");
    expect(page0.joinedText).toContain("QRIS-REF-99887766");
    expect(page0.joinedText).toContain("2026-12-01T10:15:30+07:00");
    expect(page0.joinedText).toContain("Rp 300.123");
  });

  it("omits LUNAS watermark completely when settled is false", async () => {
    const pdfBytes = await compileInvoicePdf(makeValidRequest({ settled: false }));
    const parsed = await inspectPdf(pdfBytes);

    expect(parsed.pageCount).toBe(1);
    const page0 = parsed.pages[0]!;
    expect(page0.renderedTokens).not.toContain("LUNAS");
    expect(page0.joinedText).not.toContain("LUNAS");
    expect(page0.streamText).not.toContain("4C554E4153");
    expect(page0.extGStateAlphas).not.toContain(0.16);
  });

  it("sanitizes emojis, smart punctuation, and accents without WinAnsi errors", async () => {
    const pdfBytes = await compileInvoicePdf(
      makeValidRequest({
        customerName: "Café Kopi ☕🇮🇩",
        settlementRefId: "☕🇮🇩",
        items: [
          {
            sku: "SPC-01",
            description: "“Kopi” — Special…",
            qty: 1,
            unitPriceIdr: 50000,
            subtotalIdr: 50000,
          },
        ],
        subtotalIdr: 50000,
        uniqueCode: 100,
        grandTotalIdr: 50100,
      }),
    );

    const parsed = await inspectPdf(pdfBytes);
    expect(parsed.pageCount).toBe(1);
    const joined = parsed.pages[0]!.joinedText;
    expect(joined).toContain("Cafe Kopi");
    expect(joined).toContain('"Kopi" - Special...');
    expect(parsed.pages[0]!.renderedTokens).toContain("-");
  });

  it("paginates 25 items across 2 A4 pages with LUNAS and Page X of Y on every page", async () => {
    const items = makeItems(25);
    const subtotalIdr = 25 * 25000;
    const pdfBytes = await compileInvoicePdf(
      makeValidRequest({
        items,
        subtotalIdr,
        uniqueCode: 456,
        grandTotalIdr: subtotalIdr + 456,
        settled: true,
      }),
    );

    const parsed = await inspectPdf(pdfBytes);
    expect(parsed.pageCount).toBe(2);

    const [page1, page2] = parsed.pages;
    expect(page1!.width).toBeCloseTo(595.28, 2);
    expect(page1!.height).toBeCloseTo(841.89, 2);
    expect(page2!.width).toBeCloseTo(595.28, 2);
    expect(page2!.height).toBeCloseTo(841.89, 2);

    assertRotatedLunasBehindForeground(page1!);
    assertRotatedLunasBehindForeground(page2!);

    expect(page1!.joinedText).toContain("Page 1 of 2");
    expect(page1!.joinedText).toContain("Kopi Argopuro Lot #1");
    expect(page1!.joinedText).toContain("Kopi Argopuro Lot #18");
    expect(page1!.joinedText).not.toContain("Kopi Argopuro Lot #19");

    expect(page2!.joinedText).toContain("Page 2 of 2");
    expect(page2!.joinedText).toContain("Kopi Argopuro Lot #19");
    expect(page2!.joinedText).toContain("Kopi Argopuro Lot #25");
    expect(page2!.joinedText).toContain("Grand Total");
    expect(page2!.joinedText).toContain("Rp 625.456");
  });

  it("keeps exact 18-item boundary on a single A4 page with Page 1 of 1 and totals", async () => {
    const items = makeItems(18);
    const subtotalIdr = 18 * 25000;
    const pdfBytes = await compileInvoicePdf(
      makeValidRequest({
        items,
        subtotalIdr,
        uniqueCode: 321,
        grandTotalIdr: subtotalIdr + 321,
        settled: true,
      }),
    );

    const parsed = await inspectPdf(pdfBytes);
    expect(parsed.pageCount).toBe(1);
    const page0 = parsed.pages[0]!;
    assertRotatedLunasBehindForeground(page0);
    expect(page0.joinedText).toContain("Page 1 of 1");
    expect(page0.joinedText).toContain("Kopi Argopuro Lot #1");
    expect(page0.joinedText).toContain("Kopi Argopuro Lot #18");
    expect(page0.joinedText).toContain("Grand Total");
    expect(page0.joinedText).toContain("Rp 450.321");
  });

  it("paginates 25-item settled: false draft across 2 pages with zero LUNAS watermark on either page", async () => {
    const items = makeItems(25);
    const subtotalIdr = 25 * 25000;
    const pdfBytes = await compileInvoicePdf(
      makeValidRequest({
        items,
        subtotalIdr,
        uniqueCode: 456,
        grandTotalIdr: subtotalIdr + 456,
        settled: false,
      }),
    );

    const parsed = await inspectPdf(pdfBytes);
    expect(parsed.pageCount).toBe(2);

    const [page1, page2] = parsed.pages;
    for (const page of [page1!, page2!]) {
      expect(page.renderedTokens).not.toContain("LUNAS");
      expect(page.joinedText).not.toContain("LUNAS");
      expect(page.streamText).not.toContain("4C554E4153");
      expect(page.extGStateAlphas).not.toContain(0.16);
    }

    expect(page1!.joinedText).toContain("Page 1 of 2");
    expect(page1!.joinedText).toContain("Kopi Argopuro Lot #18");
    expect(page2!.joinedText).toContain("Page 2 of 2");
    expect(page2!.joinedText).toContain("Kopi Argopuro Lot #19");
    expect(page2!.joinedText).toContain("Kopi Argopuro Lot #25");
    expect(page2!.joinedText).toContain("Grand Total");
  });

  it("clamps schema-max 64-char invoiceNumber and orderId so Customer: and Page X of Y never overlap", async () => {
    const maxInvoice = "W".repeat(64);
    const maxOrder = "M".repeat(64);
    const maxCustomer = "C".repeat(120);
    const items = makeItems(25);
    const subtotalIdr = 25 * 25000;

    const pdfBytes = await compileInvoicePdf(
      makeValidRequest({
        invoiceNumber: maxInvoice,
        orderId: maxOrder,
        customerName: maxCustomer,
        items,
        subtotalIdr,
        uniqueCode: 789,
        grandTotalIdr: subtotalIdr + 789,
        settled: true,
      }),
    );

    const parsed = await inspectPdf(pdfBytes);
    expect(parsed.pageCount).toBe(2);

    const doc = await PDFDocument.create();
    const fontRegular = await doc.embedFont(StandardFonts.Helvetica);
    const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
    const fontMono = await doc.embedFont(StandardFonts.Courier);

    const findPositionedToken = (streamText: string, prefix: string) => {
      const matches = [...streamText.matchAll(/1\s+0\s+0\s+1\s+([\d.-]+)\s+([\d.-]+)\s+Tm\s*<([0-9A-Fa-f]+)>\s*Tj/g)];
      for (const m of matches) {
        const text = decodeHexString(m[3]!);
        if (text.startsWith(prefix)) {
          return { x: Number(m[1]), y: Number(m[2]), text };
        }
      }
      return null;
    };

    const page1 = parsed.pages[0]!;
    const page2 = parsed.pages[1]!;

    const customerDraw = findPositionedToken(page1.streamText, "Customer: ");
    const orderDraw = findPositionedToken(page1.streamText, "Order ID: ");
    expect(customerDraw).not.toBeNull();
    expect(orderDraw).not.toBeNull();
    const customerEndX = customerDraw!.x + fontBold.widthOfTextAtSize(customerDraw!.text, 10);
    expect(customerEndX).toBeLessThan(orderDraw!.x);

    const subtitleDraw = findPositionedToken(page1.streamText, "Official Payment Invoice");
    const headerInvDraw = findPositionedToken(page1.streamText, "WWWW");
    expect(subtitleDraw).not.toBeNull();
    expect(headerInvDraw).not.toBeNull();
    expect(headerInvDraw!.text.endsWith("...")).toBe(true);
    expect(fontMono.widthOfTextAtSize(headerInvDraw!.text, 10)).toBeLessThanOrEqual(350);
    const subtitleEndX = subtitleDraw!.x + fontRegular.widthOfTextAtSize(subtitleDraw!.text, 9);
    expect(subtitleEndX).toBeLessThan(headerInvDraw!.x);

    const contHeaderDraw = findPositionedToken(page2.streamText, "RUMAH KOPI BANJARSENGON - ");
    expect(contHeaderDraw).not.toBeNull();
    expect(contHeaderDraw!.text.endsWith(" (cont.)")).toBe(true);
    expect(fontBold.widthOfTextAtSize(contHeaderDraw!.text, 9)).toBeLessThanOrEqual(547.28 - 48);

    for (const [idx, p] of [page1, page2].entries()) {
      const footerDraw = findPositionedToken(p.streamText, "Invoice: ");
      const pageNumDraw = findPositionedToken(p.streamText, `Page ${idx + 1} of 2`);
      expect(footerDraw).not.toBeNull();
      expect(pageNumDraw).not.toBeNull();
      expect(footerDraw!.text.endsWith("...")).toBe(true);
      const footerEndX = footerDraw!.x + fontMono.widthOfTextAtSize(footerDraw!.text, 9);
      expect(footerEndX).toBeLessThan(pageNumDraw!.x);
    }
  });
});

describe("Miniflare POST /invoice/generate HTTP contract & SLA (L1/L2)", () => {
  it("returns 200 application/pdf with Content-Length, X-Trace-Id, and LUNAS on settled invoice", async () => {
    const startMs = performance.now();
    const { res, bytes } = await postInvoice(makeValidRequest(), {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_SECRET}`,
      "X-Trace-Id": "trace-rkb-11-smoke",
    });
    const elapsedMs = performance.now() - startMs;

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Length")).toBe(String(bytes.byteLength));
    expect(res.headers.get("X-Trace-Id")).toBe("trace-rkb-11-smoke");
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
    expect(elapsedMs).toBeLessThan(200);

    const parsed = await inspectPdf(bytes);
    expect(parsed.pageCount).toBe(1);
    assertRotatedLunasBehindForeground(parsed.pages[0]!);
  });

  it("omits LUNAS watermark when settled is false via HTTP POST", async () => {
    const { res, bytes } = await postInvoice(makeValidRequest({ settled: false }));
    expect(res.status).toBe(200);
    const parsed = await inspectPdf(bytes);
    expect(parsed.pages[0]!.renderedTokens).not.toContain("LUNAS");
    expect(parsed.pages[0]!.extGStateAlphas).not.toContain(0.16);
  });

  it("returns 404 RKB_NOT_FOUND for unknown paths and 405 RKB_METHOD_NOT_ALLOWED with Allow: POST", async () => {
    const notFound = await mf.dispatchFetch("http://localhost/health", {
      method: "GET",
      headers: { Authorization: `Bearer ${TEST_SECRET}` },
    });
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("Content-Type")).toContain("application/problem+json");
    const nfJson = (await notFound.json()) as Record<string, unknown>;
    expect(nfJson.code).toBe("RKB_NOT_FOUND");

    const methodNotAllowed = await mf.dispatchFetch("http://localhost/invoice/generate", {
      method: "GET",
      headers: { Authorization: `Bearer ${TEST_SECRET}` },
    });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get("Allow")).toBe("POST");
    const mnaJson = (await methodNotAllowed.json()) as Record<string, unknown>;
    expect(mnaJson.code).toBe("RKB_METHOD_NOT_ALLOWED");
  });

  it("returns 401 RKB_UNAUTHORIZED for missing, non-Bearer, empty, short, and same-length bad tokens without secret leaks", async () => {
    const shortWrong = "short-bad";
    const sameLenWrong = "x".repeat(TEST_SECRET.length);
    const attempts: Array<{ body: unknown; auth?: string }> = [
      { body: makeValidRequest() },
      { body: makeValidRequest(), auth: TEST_SECRET },
      { body: makeValidRequest(), auth: `bearer ${TEST_SECRET}` },
      { body: makeValidRequest(), auth: "Bearer " },
      { body: "{not-json-must-auth-first", auth: `Bearer ${shortWrong}` },
      { body: makeValidRequest(), auth: `Bearer ${sameLenWrong}` },
    ];

    for (const attempt of attempts) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (attempt.auth !== undefined) {
        headers.Authorization = attempt.auth;
      }
      const { res, text } = await postInvoice(attempt.body, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("Content-Type")).toContain("application/problem+json");
      const json = JSON.parse(text) as Record<string, unknown>;
      expect(json.code).toBe("RKB_UNAUTHORIZED");
      expect(json.status).toBe(401);
      expect(typeof json.traceId).toBe("string");
      assertNoSecretOrStackLeak(text, attempt.auth);
    }
  });

  it("returns 413 RKB_PAYLOAD_TOO_LARGE when payload exceeds 64 KB (both Content-Length and chunked stream)", async () => {
    const oversizedJson = JSON.stringify(
      makeValidRequest({
        items: [
          ...makeValidRequest().items,
          {
            sku: "HUGE",
            description: "X".repeat(66 * 1024),
            qty: 1,
            unitPriceIdr: 1000,
            subtotalIdr: 1000,
          },
        ],
        subtotalIdr: 301000,
        grandTotalIdr: 301123,
      }),
    );
    expect(oversizedJson.length).toBeGreaterThan(64 * 1024);

    const { res, text } = await postInvoice(oversizedJson);
    expect(res.status).toBe(413);
    expect(res.headers.get("Content-Type")).toContain("application/problem+json");
    const json = JSON.parse(text) as Record<string, unknown>;
    expect(json.code).toBe("RKB_PAYLOAD_TOO_LARGE");
    assertNoSecretOrStackLeak(text);

    // Chunked stream without Content-Length header exceeding 65536 bytes
    const encoder = new TextEncoder();
    const chunkA = encoder.encode('{"pad":"');
    const chunkB = encoder.encode("A".repeat(40000));
    const chunkC = encoder.encode("B".repeat(30000));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunkA);
        controller.enqueue(chunkB);
        controller.enqueue(chunkC);
        controller.close();
      },
    });
    const chunkedRes = await mf.dispatchFetch("http://localhost/invoice/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(chunkedRes.status).toBe(413);
    const chunkedJson = (await chunkedRes.json()) as Record<string, unknown>;
    expect(chunkedJson.code).toBe("RKB_PAYLOAD_TOO_LARGE");

    // Exact 65536-byte boundary succeeds with 200 OK
    const compact = JSON.stringify(makeValidRequest());
    const exact64Kb = `${compact}${" ".repeat(65536 - compact.length)}`;
    expect(exact64Kb.length).toBe(65536);
    const exactRes = await postInvoice(exact64Kb);
    expect(exactRes.res.status).toBe(200);
  });

  it("logs single-line structured JSON omitting INVOICE_API_SECRET, Authorization, and raw customerEmail", async () => {
    const loggedLines: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => {
      loggedLines.push(String(msg ?? ""));
    };
    try {
      const req = new Request("http://localhost/invoice/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${TEST_SECRET}`,
          "X-Trace-Id": "trace-log-redaction",
        },
        body: JSON.stringify(makeValidRequest({ customerEmail: TEST_EMAIL })),
      });
      const res = await handleInvoiceRequest(req, { INVOICE_API_SECRET: TEST_SECRET });
      expect(res.status).toBe(200);
    } finally {
      console.log = originalLog;
    }

    expect(loggedLines.length).toBe(1);
    const record = JSON.parse(loggedLines[0]!) as Record<string, unknown>;
    expect(record.event).toBe("invoice_generate");
    expect(record.traceId).toBe("trace-log-redaction");
    expect(record.orderId).toBe("ORD-RKB-2026-0001");
    expect(record.invoiceNumber).toBe("INV-RKB-2026-0001");
    expect(typeof record.byteLength).toBe("number");
    expect(typeof record.latencyMs).toBe("number");
    expect(record.status).toBe(200);
    expect(loggedLines[0]).not.toContain(TEST_SECRET);
    expect(loggedLines[0]).not.toContain(TEST_EMAIL);
    expect(loggedLines[0]).not.toContain("Bearer");
  });

  it("returns 500 RKB_PDF_RENDER_ERROR omitting secrets and stack traces on unexpected stream/render failure", async () => {
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(`Internal fault leaking ${TEST_SECRET}`));
      },
    });
    const req = new Request("http://localhost/invoice/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_SECRET}`,
        "X-Trace-Id": "trace-500-redaction",
      },
      body: failingStream,
      duplex: "half",
    } as RequestInit);

    const res = await handleInvoiceRequest(req, { INVOICE_API_SECRET: TEST_SECRET });
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Type")).toContain("application/problem+json");
    expect(res.headers.get("X-Trace-Id")).toBe("trace-500-redaction");
    const json = JSON.parse(text) as Record<string, unknown>;
    expect(json.code).toBe("RKB_PDF_RENDER_ERROR");
    expect(json.status).toBe(500);
    expect(json.traceId).toBe("trace-500-redaction");
    assertNoSecretOrStackLeak(text, "Internal fault");
  });

  it("returns 400 RKB_INVALID_PAYLOAD for malformed JSON, schema violations, arithmetic mismatch, and bad emails", async () => {
    const badMissingOrderId = { ...makeValidRequest() };
    delete (badMissingOrderId as { orderId?: string }).orderId;

    const payloads: unknown[] = [
      "{bad-json",
      badMissingOrderId,
      makeValidRequest({ items: [] }),
      makeValidRequest({
        items: makeItems(101),
        subtotalIdr: 101 * 25000,
        grandTotalIdr: 101 * 25000 + 123,
      }),
      { ...makeValidRequest(), unknownProp: "nope" },
      makeValidRequest({ subtotalIdr: 999 }),
      makeValidRequest({ grandTotalIdr: 999 }),
      makeValidRequest({ customerEmail: "" }),
      makeValidRequest({ customerEmail: "invalid-email" }),
    ];

    for (const payload of payloads) {
      const { res, text } = await postInvoice(payload);
      expect(res.status).toBe(400);
      expect(res.headers.get("Content-Type")).toContain("application/problem+json");
      const json = JSON.parse(text) as Record<string, unknown>;
      expect(json.code).toBe("RKB_INVALID_PAYLOAD");
      assertNoSecretOrStackLeak(text);
    }
  });

  it("maintains P99 latency < 200 ms across 50 Miniflare HTTP requests", async () => {
    const payload = JSON.stringify(makeValidRequest({ items: makeItems(10), subtotalIdr: 250000, grandTotalIdr: 250123 }));
    const latenciesMs: number[] = [];

    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      const { res, bytes } = await postInvoice(payload);
      const elapsed = performance.now() - start;
      expect(res.status).toBe(200);
      expect(bytes.byteLength).toBeGreaterThan(500);
      latenciesMs.push(elapsed);
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p99Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99) - 1);
    const p99 = sorted[p99Index]!;
    console.info(`RKB-11 Miniflare 50-req latencies: p50=${sorted[24]!.toFixed(2)}ms p99=${p99.toFixed(2)}ms max=${sorted[49]!.toFixed(2)}ms`);
    expect(p99).toBeLessThan(200);
  });

  it("compiles a 100-item invoice with 64-char SKUs and 200-char descriptions under 100 ms warmed latency", async () => {
    const items = Array.from({ length: 100 }, (_, idx) => {
      const n = String(idx + 1).padStart(3, "0");
      const sku = `SKU-${n}-${"X".repeat(56)}`;
      const descPrefix = `Argopuro Lot #${n} `;
      const description = `${descPrefix}${"Single Origin Natural Process ".repeat(7)}`.slice(0, 200);
      expect(sku.length).toBe(64);
      expect(description.length).toBe(200);
      return {
        sku,
        description,
        qty: 1,
        unitPriceIdr: 25000,
        subtotalIdr: 25000,
      };
    });

    const subtotalIdr = 100 * 25000;
    const req100 = makeValidRequest({
      items,
      subtotalIdr,
      uniqueCode: 123,
      grandTotalIdr: subtotalIdr + 123,
      settled: true,
    });
    expect(validateInvoiceRequest(req100).ok).toBe(true);

    const rawBody = JSON.stringify(req100);
    const payloadBytes = new TextEncoder().encode(rawBody).byteLength;
    expect(payloadBytes).toBeLessThanOrEqual(64 * 1024);

    // Warm both direct compile and Miniflare worker isolate
    await compileInvoicePdf(req100);
    const warmupHttp = await postInvoice(rawBody);
    expect(warmupHttp.res.status).toBe(200);

    const compileStart = performance.now();
    const compiledBytes = await compileInvoicePdf(req100);
    const compileMs = performance.now() - compileStart;

    const httpStart = performance.now();
    const { res, bytes } = await postInvoice(rawBody);
    const httpMs = performance.now() - httpStart;

    console.info(
      `RKB-11 100-item (64-char SKU, 200-char desc, ${payloadBytes} B): compile=${compileMs.toFixed(2)}ms http=${httpMs.toFixed(2)}ms`,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(compiledBytes.byteLength).toBeGreaterThan(1000);
    expect(compileMs).toBeLessThan(100);
    expect(httpMs).toBeLessThan(100);

    const parsed = await inspectPdf(bytes);
    expect(parsed.pageCount).toBe(6);
    for (let i = 0; i < 6; i++) {
      const page = parsed.pages[i]!;
      expect(page.width).toBeCloseTo(595.28, 2);
      expect(page.height).toBeCloseTo(841.89, 2);
      assertRotatedLunasBehindForeground(page);
      expect(page.joinedText).toContain(`Page ${i + 1} of 6`);
    }
    expect(parsed.pages[5]!.joinedText).toContain("Grand Total");
    expect(parsed.pages[5]!.joinedText).toContain("Rp 2.500.123");
  });
});

interface PdfWranglerConfig {
  name?: string;
  main?: string;
  observability?: {
    enabled?: boolean;
  };
  vars?: Record<string, unknown>;
  env?: {
    preprod?: {
      name?: string;
      workers_dev?: boolean;
      observability?: unknown;
      vars?: Record<string, unknown>;
    };
  };
}

describe("PDF wrangler.jsonc env.preprod contract (RKB-18)", () => {
  it("defines env.preprod with rkb-pdf-worker-preprod, workers_dev: true, inherited observability, and no plaintext INVOICE_API_SECRET", async () => {
    const config = (await Bun.file(
      new URL("../src/pdf/wrangler.jsonc", import.meta.url),
    ).json()) as PdfWranglerConfig;

    expect(config.name).toBe("rkb-pdf-worker");
    expect(config.main).toBe("index.ts");
    expect(config.observability?.enabled).toBe(true);

    expect(config.env?.preprod?.name).toBe("rkb-pdf-worker-preprod");
    expect(config.env?.preprod?.workers_dev).toBe(true);
    expect(config.env?.preprod?.observability).toBeUndefined();

    expect(config.vars?.INVOICE_API_SECRET).toBeUndefined();
    expect(config.env?.preprod?.vars?.INVOICE_API_SECRET).toBeUndefined();
  });
});

describe("Shipping address support (RKB-123)", () => {
  it("renders valid shipping_address on page 1 via handleInvoiceRequest", async () => {
    const payload = makeValidRequest({ shipping_address: "Jl. Argopuro No. 12, Jember" });
    const req = new Request("http://localhost/invoice/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: JSON.stringify(payload),
    });

    const res = await handleInvoiceRequest(req, { INVOICE_API_SECRET: TEST_SECRET });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");

    const bytes = new Uint8Array(await res.arrayBuffer());
    const parsed = await inspectPdf(bytes);
    expect(parsed.pages[0]!.joinedText).toContain("Jl. Argopuro No. 12, Jember");
  });

  it("sanitizes non-WinAnsi emoji and truncates >200 char shipping_address to fit A4 width", async () => {
    const longAddress = `Jl. Argopuro \u{1F33F} ${"A".repeat(220)}`;
    const payload = makeValidRequest({ shipping_address: longAddress });
    const req = new Request("http://localhost/invoice/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: JSON.stringify(payload),
    });

    const res = await handleInvoiceRequest(req, { INVOICE_API_SECRET: TEST_SECRET });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");

    const bytes = new Uint8Array(await res.arrayBuffer());
    const parsed = await inspectPdf(bytes);
    const page1Text = parsed.pages[0]!.joinedText;
    expect(page1Text).toContain("Address: Jl. Argopuro");
    expect(page1Text).toContain("...");
    expect(page1Text).not.toContain("\u{1F33F}");
  });

  it("continues to return 200 application/pdf when shipping_address is omitted", async () => {
    const payload = makeValidRequest();
    const req = new Request("http://localhost/invoice/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_SECRET}`,
      },
      body: JSON.stringify(payload),
    });

    const res = await handleInvoiceRequest(req, { INVOICE_API_SECRET: TEST_SECRET });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");

    const bytes = new Uint8Array(await res.arrayBuffer());
    const parsed = await inspectPdf(bytes);
    expect(parsed.pages[0]!.joinedText).not.toContain("Address:");
  });
});

describe("Optional grind_size sub-line support (TKT-025)", () => {
  it("renders 'Giling: Giling Sedang' sub-line without truncating primary item description", async () => {
    const base = makeValidRequest();
    const payload = makeValidRequest({
      items: [
        {
          ...base.items[0]!,
          grind_size: "Giling Sedang",
        },
        ...base.items.slice(1),
      ],
    });

    const { res, bytes, text } = await postInvoice(payload);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(text.startsWith("%PDF-")).toBe(true);

    const parsed = await inspectPdf(bytes);
    const page1Text = parsed.pages[0]!.joinedText;
    expect(page1Text).toContain("ARG-NAT-250 - Argopuro Natural 250g");
    expect(page1Text).toContain("Giling: Giling Sedang");
  });

  it("accepts legacy payloads omitting grind_size or passing grind_size: null with 200 OK", async () => {
    const base = makeValidRequest();
    const payload = makeValidRequest({
      items: [
        base.items[0]!,
        {
          ...base.items[1]!,
          grind_size: null,
        },
        ...base.items.slice(2),
      ],
    });

    const { res, bytes } = await postInvoice(payload);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");

    const parsed = await inspectPdf(bytes);
    expect(parsed.pages[0]!.joinedText).not.toContain("Giling:");
  });

  it("rejects empty string or > 32 char grind_size with 400 RKB_INVALID_PAYLOAD", async () => {
    const base = makeValidRequest();

    const emptyPayload = makeValidRequest({
      items: [{ ...base.items[0]!, grind_size: "" }, ...base.items.slice(1)],
    });
    const emptyRes = await postInvoice(emptyPayload);
    expect(emptyRes.res.status).toBe(400);
    const emptyJson = JSON.parse(emptyRes.text) as { code?: string };
    expect(emptyJson.code).toBe("RKB_INVALID_PAYLOAD");

    const longPayload = makeValidRequest({
      items: [{ ...base.items[0]!, grind_size: "G".repeat(33) }, ...base.items.slice(1)],
    });
    const longRes = await postInvoice(longPayload);
    expect(longRes.res.status).toBe(400);
    const longJson = JSON.parse(longRes.text) as { code?: string };
    expect(longJson.code).toBe("RKB_INVALID_PAYLOAD");
  });

  it("advances y by 30 pt per grind row and triggers continuation pages before MIN_ITEM_Y = 220", async () => {
    const items = makeItems(15).map((item, idx) => ({
      ...item,
      grind_size: `Giling #${idx + 1}`,
    }));
    const subtotal = items.reduce((sum, item) => sum + item.subtotalIdr, 0);
    const payload = makeValidRequest({
      items,
      subtotalIdr: subtotal,
      uniqueCode: 100,
      grandTotalIdr: subtotal + 100,
    });

    const { res, bytes } = await postInvoice(payload);
    expect(res.status).toBe(200);

    const parsed = await inspectPdf(bytes);
    // 14 items * 30pt = 420pt -> y drops from 620 to 200 (< MIN_ITEM_Y = 220) before item 15
    expect(parsed.pageCount).toBe(2);
    expect(parsed.pages[0]!.joinedText).toContain("Giling: Giling #14");
    expect(parsed.pages[1]!.joinedText).toContain("SKU-015 - Kopi Argopuro Lot #15");
    expect(parsed.pages[1]!.joinedText).toContain("Giling: Giling #15");
  });
});
