# HTML Escaping, Callback Budgets, Streaming & `tg-mock` Parity

Runnable TypeScript helpers, byte-budget matrices, `FormData` + `Blob` binary streaming examples, and `tg-mock` (`127.0.0.1:8081`) parity fixtures for `rkb-chatbot`.

## 1. HTML Escaping Helper & Allowed Tag Subset

Telegram `parse_mode: "HTML"` requires `&` to be escaped before `<` and `>`. Escaping `<` or `>` first double-escapes `&lt;` into `&amp;lt;`.

```ts
export function escapeTelegramHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function formatOrderSummaryHtml(
  customerName: string,
  sku: string,
  totalIdr: number,
  notes?: string,
): string {
  const safeName = escapeTelegramHtml(customerName);
  const safeSku = escapeTelegramHtml(sku);
  const safeNotes = notes ? escapeTelegramHtml(notes) : "-";
  const formattedTotal = totalIdr.toLocaleString("id-ID");

  const message = [
    `<b>Konfirmasi Pesanan</b>`,
    `Nama: ${safeName}`,
    `Produk: <code>${safeSku}</code>`,
    `Catatan: <i>${safeNotes}</i>`,
    `Total: <b>Rp ${formattedTotal}</b>`,
    `<blockquote>Pesanan diproses setelah pembayaran QRIS terverifikasi.</blockquote>`,
  ].join("\n");

  if (message.length > 4096) {
    throw new RangeError(`sendMessage text exceeds 4096 chars (got ${message.length})`);
  }
  return message;
}
```

### Escaping & Tag Rules

| Input | Escaped Output | Notes |
| :--- | :--- | :--- |
| `Kopi & Teh` | `Kopi &amp; Teh` | `&` MUST run first |
| `qty < 5` | `qty &lt; 5` | Prevents unclosed tag error |
| `roast > 200C` | `roast &gt; 200C` | Safe inside `<b>` or `<blockquote>` |
| `Rp 125.000 (250g)` | `Rp 125.000 (250g)` | Safe in `HTML`; breaks `MarkdownV2` |

Allowed tags: `<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<pre>`, `<a href="...">`, `<blockquote>`. Never use `parse_mode: "MarkdownV2"`.

## 2. `callback_data` Packing & UTF-8 Byte-Budget

```ts
export function packCallbackData(action: string, orderId: string, skuIdx: string): string {
  const payload = `${action}:${orderId}:${skuIdx}`;
  const byteLen = Buffer.byteLength(payload, "utf8");
  if (byteLen > 64) {
    throw new RangeError(`callback_data exceeds 64 UTF-8 bytes (got ${byteLen}): ${payload}`);
  }
  return payload;
}
```

| Payload | `string.length` | `Buffer.byteLength(utf8)` | Valid (`<= 64`) |
| :--- | :--- | :--- | :--- |
| `buy:ORD-9482:03` | `15` | `15` | Yes |
| `confirm:ord_9f8a7b6c:03` | `23` | `23` | Yes |
| `buy:ORD-9482:☕🔥` + padding (`58` chars) | `60` | `66` | **No** (`BUTTON_DATA_INVALID`) |
| `{"action":"confirm_order","order_id":"ord_9f8a7b6c","sku":"arg"}` | `64` | `64` | Fragile; avoid JSON |

## 3. `answerCallbackQuery` (`< 3,000 ms`) & Stale Query Recovery

```ts
export async function ackCallbackSafe(
  baseUrl: string,
  token: string,
  callbackQueryId: string,
  text = "Pesanan diproses",
): Promise<void> {
  const res = await fetch(`${baseUrl}/bot${token}/answerCallbackQuery`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text,
      show_alert: false,
    }),
    signal: AbortSignal.timeout(2500),
  });

  if (!res.ok) {
    const body = await res.text();
    if (res.status === 400 && body.includes("query is too old")) {
      console.warn("Ignoring stale callback_query_id:", callbackQueryId);
      return;
    }
    throw new Error(`answerCallbackQuery failed (${res.status}): ${body}`);
  }
}
```

## 4. Length Caps (`4096` / `1024`) & `FormData` + `Blob` Streaming

Enforce `text.length <= 4096` for `sendMessage` and `caption.length <= 1024` for `sendPhoto` / `sendDocument`:

```ts
export async function sendInvoicePdf(
  baseUrl: string,
  token: string,
  chatId: number,
  pdfBytes: Uint8Array,
  orderId: string,
  captionHtml: string,
): Promise<Response> {
  if (captionHtml.length > 1024) {
    throw new RangeError(`Caption exceeds 1024 chars (got ${captionHtml.length})`);
  }

  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("parse_mode", "HTML");
  form.set("caption", captionHtml);
  form.set(
    "document",
    new Blob([pdfBytes], { type: "application/pdf" }),
    `invoice-${orderId}.pdf`,
  );

  return fetch(`${baseUrl}/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
  });
}

export async function sendQrisPhoto(
  baseUrl: string,
  token: string,
  chatId: number,
  pngBytes: Uint8Array,
  orderId: string,
  captionHtml: string,
): Promise<Response> {
  if (captionHtml.length > 1024) {
    throw new RangeError(`Caption exceeds 1024 chars (got ${captionHtml.length})`);
  }

  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("parse_mode", "HTML");
  form.set("caption", captionHtml);
  form.set("photo", new Blob([pngBytes], { type: "image/png" }), `qris-${orderId}.png`);

  return fetch(`${baseUrl}/bot${token}/sendPhoto`, {
    method: "POST",
    body: form,
  });
}
```

## 5. `tg-mock` Parity Assertions (`http://127.0.0.1:8081`)

Every Telegram adapter test suite MUST assert against `tg-mock` (`127.0.0.1:8081`):

1. `sendMessage` requests contain `parse_mode === "HTML"` and `text.length <= 4096`.
2. All `reply_markup.inline_keyboard` buttons have `Buffer.byteLength(btn.callback_data, "utf8") <= 64`.
3. `answerCallbackQuery` is dispatched within `< 3,000 ms` and does not throw on `query is too old`.
4. `sendDocument` / `sendPhoto` arrive as `multipart/form-data` with `caption.length <= 1024` and non-empty binary payload.
