# V8 Isolate Memory Profiling, WinAnsi Sanitization, and Font Rules

## Memory & CPU Budget Under 15 MB Heap

Pure V8 isolates enforce `< 50 ms` CPU time, `< 200 ms` total latency, and `< 15 MB` peak heap per `/invoice/generate` invocation:

1. **Zero Custom Fontkit Registration**: Never embed `.ttf`/`.otf` font buffers or call `registerFontkit`. Standard 14 fonts require zero external binary parsing and zero font-subsetting heap allocations.
2. **Avoid Large Raster Images**: Prefer vector lines and text headers. If a merchant mark is required, embed only a pre-compressed monochrome PNG strictly under `16 KB` (`pngBytes.byteLength < 16384`).
3. **Disable Object Streams (`useObjectStreams: false`)**: Calling `await pdfDoc.save({ useObjectStreams: false })` skips zlib object-stream compression, cutting V8 CPU time on small 1–3 page invoices while keeping output under `20 KB`.
4. **Zero Buffer Duplication**: Pass the returned `Uint8Array` directly to `new Response(pdfBytes, { headers: { "Content-Type": "application/pdf" } })` or `new Blob([pdfBytes], { type: "application/pdf" })` in `FormData`. Never convert to base64 strings.

## Standard 14 Font Selection & `StandardFontEmbedder.ts` Limits

| Purpose | Standard Font Enum | Weight |
| :--- | :--- | :--- |
| Body copy and table cells | `StandardFonts.Helvetica` | Regular |
| Headings, totals, and `LUNAS` | `StandardFonts.HelveticaBold` | Bold |
| Reference codes and QRIS IDs | `StandardFonts.Courier` | Monospace |

In `pdf-lib` (`StandardFontEmbedder.ts`), all Standard 14 fonts encode strings using `Encodings.WinAnsi` (218 Latin characters). Any unsupported codepoint—including emojis, CJK glyphs, Indonesian/regional non-Latin symbols, or unmapped Unicode punctuation—throws:

```text
Error: WinAnsi cannot encode "<char>"
```

## Runnable WinAnsi Pre-Sanitizer

Always sanitize customer names, shipping addresses, and order notes before passing them to `page.drawText(...)`:

```ts
const WINANSI_0X80_0X9F_REPLACEMENTS: Record<string, string> = {
  "\u20AC": "EUR",
  "\u201A": ",",
  "\u0192": "f",
  "\u201E": '"',
  "\u2026": "...",
  "\u2020": "+",
  "\u2021": "++",
  "\u02C6": "^",
  "\u2030": "o/oo",
  "\u0160": "S",
  "\u2039": "<",
  "\u0152": "OE",
  "\u017D": "Z",
  "\u2018": "'",
  "\u2019": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u2022": "*",
  "\u2013": "-",
  "\u2014": "-",
  "\u02DC": "~",
  "\u2122": "(TM)",
  "\u0161": "s",
  "\u203A": ">",
  "\u0153": "oe",
  "\u017E": "z",
  "\u0178": "Y",
  "\u00A0": " ",
};

export function sanitizeWinAnsi(raw: string, fallback = "-"): string {
  const mapped = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/./g, (ch) => WINANSI_0X80_0X9F_REPLACEMENTS[ch] ?? ch);

  let clean = "";
  for (const ch of mapped) {
    const code = ch.codePointAt(0) ?? 0;
    const isAsciiPrintable = code >= 0x20 && code <= 0x7e;
    const isLatin1Supplement = code >= 0xa0 && code <= 0xff;
    if (isAsciiPrintable || isLatin1Supplement) {
      clean += ch;
    }
  }

  return clean.replace(/\s+/g, " ").trim() || fallback;
}
```

## `useObjectStreams: false` Trade-Off Matrix

| Option | V8 CPU Cost | Output Size (1-Page Invoice) | Use in RKB Workers |
| :--- | :--- | :--- | :--- |
| `useObjectStreams: false` | Minimal (no zlib stream pass) | ~4–12 KB | **Mandatory** |
| `useObjectStreams: true` (default) | Higher zlib compression CPU | ~3–9 KB | Prohibited |

## Dependency Hygiene in `workers/package.json`

Keep `workers/package.json` minimal so bundle size and cold-start parse time stay low:

- **Allowed PDF Dependency**: `pdf-lib` only.
- **Prohibited Packages**: `puppeteer`, `playwright`, `canvas`, `node-canvas`, `sharp`, `pdfkit`, `html-pdf`, `wkhtmltopdf`, `@pdf-lib/fontkit`, and DOM polyfills (`happy-dom`, `jsdom`).
- **Prohibited Runtime APIs**: `node:fs`, `node:child_process`, `R2`, and `vitest` (`edge/cli.ts` scanner enforces this across `workers/**`).
- **Verification**: Run `bun .agents/scripts/edge/cli.ts check --json` before committing or graduating any Worker change.

## Monochrome PNG Logo Guard (`< 16 KB`)

If a merchant mark is embedded, validate its byte length before calling `pdfDoc.embedPng(...)`:

```ts
export const MAX_LOGO_PNG_BYTES = 16 * 1024; // 16 KB

export async function embedSafeMerchantLogo(
  pdfDoc: PDFDocument,
  pngBytes: Uint8Array | null
) {
  if (!pngBytes || pngBytes.byteLength === 0) return null;
  if (pngBytes.byteLength >= MAX_LOGO_PNG_BYTES) {
    throw new Error(
      `Logo PNG (${pngBytes.byteLength} bytes) exceeds 16 KB V8 heap guard`
    );
  }
  return pdfDoc.embedPng(pngBytes);
}
```

## WinAnsi Edge-Case Test Vectors

| Raw Input | Sanitized Output | Why |
| :--- | :--- | :--- |
| `"Budi ☕ Santoso"` | `"Budi Santoso"` | Strips emoji (`U+2615`) that throws `WinAnsi cannot encode` |
| `"Toko “Maju” — Jakarta"` | `'Toko "Maju" - Jakarta'` | Maps smart quotes and em-dash (`0x80..0x9F`) to ASCII |
| `"Café Nusantara"` | `"Cafe Nusantara"` | `NFKD` decomposes `é` and strips combining accent cleanly |
| `"日本語テスト"` | `"-"` | Non-Latin CJK stripped; falls back to `"-"` rather than empty string |
| `"   "` | `"-"` | Whitespace-only input falls back safely |

## Direct `Uint8Array` Multipart Streaming

Avoid base64 encoding or intermediate `Buffer.from(...)` copies when forwarding generated PDFs over HTTP or Telegram Bot API `sendDocument`:

```ts
export function buildPdfMultipartBody(
  chatId: string,
  invoiceId: string,
  pdfBytes: Uint8Array
): FormData {
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(
    "document",
    new Blob([pdfBytes], { type: "application/pdf" }),
    `invoice-${sanitizeWinAnsi(invoiceId)}.pdf`
  );
  return form;
}
```

## V8 Isolate Profiling Checklist

1. Measure wall-clock latency (`< 200 ms`) and CPU time (`< 50 ms`) under Miniflare with a 25-item multi-page invoice.
2. Confirm `pdfBytes.byteLength < 25000` for typical 1–2 page invoices with `useObjectStreams: false`.
3. Verify zero `node:fs`, `node:child_process`, or `registerFontkit` references via `bun .agents/scripts/edge/cli.ts check --json`.
