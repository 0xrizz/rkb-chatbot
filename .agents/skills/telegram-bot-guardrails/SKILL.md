---
name: telegram-bot-guardrails
description: "Use when formatting outbound Telegram messages, packing inline keyboard callback_data, acknowledging callback queries, streaming PDF/QRIS media, or asserting tg-mock parity."
---

# Telegram Bot Guardrails

## Overview

Enforce strict Telegram Bot API HTML escaping, UTF-8 `callback_data` byte-budgeting, `< 3,000 ms` callback acknowledgment, message length caps, in-memory `multipart/form-data` binary streaming, and `tg-mock` parity for `rkb-chatbot`.

**Core Principle:** Never send unescaped dynamic text, unmeasured `callback_data`, or `MarkdownV2` payloads to Telegram—every `400 Bad Request` drops a customer order step.

## HTML Parse Mode & Escaping Order

Use `parse_mode: "HTML"` exclusively for all outbound formatted messages.

1. **Mandatory Escape Order**: Escape `&` -> `&amp;` **first**, then `<` -> `&lt;`, then `>` -> `&gt;`. Escaping `<` or `>` before `&` double-escapes entities (`&amp;lt;`).
2. **Runnable Helper**:
   ```ts
   export function escapeTelegramHtml(input: string): string {
     return input
       .replaceAll("&", "&amp;")
       .replaceAll("<", "&lt;")
       .replaceAll(">", "&gt;");
   }
   ```
3. **Allowed HTML Tag Subset**: Restrict markup to `<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<pre>`, `<a href="...">`, and `<blockquote>`. Strip or escape any other tag.
4. **Ban `MarkdownV2`**: Never set `parse_mode: "MarkdownV2"`. Unescaped `.`, `-`, `(`, `)`, and `_` in IDR prices (`Rp 125.000`), SKUs (`ARG-NAT-250`), or timestamps trigger `400 Bad Request: can't parse entities`.

## `callback_data` Byte-Budget (`<= 64` Bytes)

Telegram enforces a hard **64-byte UTF-8** ceiling on `callback_data`, not a 64-character ceiling.

- **Schema**: Pack payloads deterministically as `<action>:<order_id>:<sku_idx>` (e.g., `buy:ORD-9482:03`).
- **Byte-Length Check**: Always validate with `Buffer.byteLength(data, "utf8") <= 64` (or `new TextEncoder().encode(data).length <= 64`).
- **Multi-Byte UTF-8 Trap**: Never use `data.length <= 64`. A 30-character string containing emojis or multi-byte characters can exceed 64 UTF-8 bytes and fail with `400 Bad Request: BUTTON_DATA_INVALID`.

```ts
export function packCallbackData(action: string, orderId: string, skuIdx: string): string {
  const payload = `${action}:${orderId}:${skuIdx}`;
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > 64) {
    throw new RangeError(`callback_data exceeds 64 UTF-8 bytes (${bytes}): ${payload}`);
  }
  return payload;
}
```

## `answerCallbackQuery` Latency & Stale Queries

- **Latency Budget**: Call `answerCallbackQuery` within `< 3,000 ms` of webhook receipt to clear the Telegram client loading spinner, before running invoice or payment generation.
- **Stale Query Handling**: If a retry or delayed worker encounters `400 Bad Request: query is too old and response timeout expired or query ID is invalid`, treat it as a non-fatal idempotent no-op and log a warning instead of crashing the workflow.

```ts
if (!res.ok) {
  const body = await res.text();
  if (res.status === 400 && body.includes("query is too old")) {
    console.warn("Ignoring stale callback_query_id:", callbackQueryId);
    return;
  }
  throw new Error(`answerCallbackQuery failed (${res.status}): ${body}`);
}
```

## Message Caps & `multipart/form-data` Streaming

| Method | Field | Hard Limit | Binary Transport |
| :--- | :--- | :--- | :--- |
| `sendMessage` | `text` | `4096` characters | JSON (`parse_mode: "HTML"`) |
| `sendPhoto` | `caption` | `1024` characters | `FormData` + `Blob` (`photo`) |
| `sendDocument` | `caption` | `1024` characters | `FormData` + `Blob` (`document`) |

Stream QRIS PNGs and invoice PDFs directly from memory buffers using `FormData` + `Blob` (`multipart/form-data`). Never persist temporary media files to disk or external object buckets (R2/S3):

```ts
const form = new FormData();
form.set("chat_id", String(chatId));
form.set("parse_mode", "HTML");
form.set("caption", captionHtml.slice(0, 1024));
form.set("document", new Blob([pdfBytes], { type: "application/pdf" }), `invoice-${orderId}.pdf`);
await fetch(`${baseUrl}/bot${token}/sendDocument`, { method: "POST", body: form });
```

## `tg-mock` Parity (`127.0.0.1:8081`)

Validate every outbound adapter change against `tg-mock` on `http://127.0.0.1:8081`:

1. `sendMessage` sets `parse_mode: "HTML"`, escapes dynamic `&`, `<`, `>` entities, and keeps `text.length <= 4096`.
2. Every `inline_keyboard` button satisfies `Buffer.byteLength(callback_data, "utf8") <= 64`.
3. `answerCallbackQuery` fires within `< 3,000 ms` and handles `query is too old` gracefully.
4. `sendPhoto` and `sendDocument` transmit `FormData` + `Blob` with valid `filename` and MIME type (`image/png`, `application/pdf`), respecting `1024`-char captions.

### Runnable `tg-mock` Parity Assertion Snippet

```ts
const res = await fetch("http://127.0.0.1:8081/botTEST/sendMessage", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    chat_id: 99123456,
    parse_mode: "HTML",
    text: `<b>Order</b>: ${escapeTelegramHtml("Kopi & Teh <5kg>")}`,
    reply_markup: {
      inline_keyboard: [[{ text: "Bayar", callback_data: packCallbackData("buy", "ORD-9482", "03") }]],
    },
  }),
});
if (!res.ok) throw new Error(`tg-mock rejected payload: ${res.status}`);
```

## Common Formatting & Payload Mistakes

1. **Double-escaping `&amp;`**: Calling `.replaceAll("<", "&lt;")` before `.replaceAll("&", "&amp;")` turns `<` into `&amp;lt;`. Always run `&` first.
2. **Using `string.length` on `callback_data`**: Emoji or accented characters take 2–4 UTF-8 bytes per JS code unit. Always measure `Buffer.byteLength(data, "utf8") <= 64`.
3. **Blocking `answerCallbackQuery` behind PDF rendering**: Rendering a PDF or QRIS PNG before acknowledging the callback leaves the client spinner hanging and risks `query is too old` 400 errors.
4. **Writing media to disk or R2**: Keep QRIS PNGs and PDF invoices strictly in-memory as `Uint8Array` wrapped in `Blob`.

## Pre-Release Checklist

- [ ] Dynamic user names, SKUs, and notes pass through `escapeTelegramHtml` (`&` -> `<` -> `>`).
- [ ] Zero `parse_mode: "MarkdownV2"` calls anywhere in workflows or workers.
- [ ] All `callback_data` strings validated with `Buffer.byteLength(data, "utf8") <= 64`.
- [ ] `answerCallbackQuery` invoked before slow PDF/QRIS calls (`< 3,000 ms`).
- [ ] `sendMessage <= 4096` chars and `caption <= 1024` chars enforced prior to `fetch`.
- [ ] `tg-mock` (`127.0.0.1:8081`) parity suite passes with zero `400 Bad Request` responses.

## Troubleshooting `400 Bad Request`

| Telegram Error | Root Cause | Fix |
| :--- | :--- | :--- |
| `400 Bad Request: can't parse entities` | Unescaped `&`, `<`, `>` or `MarkdownV2` punctuation | Escape with `escapeTelegramHtml` (`&` -> `<` -> `>`) and use `HTML` |
| `400 Bad Request: BUTTON_DATA_INVALID` | `callback_data` exceeds 64 UTF-8 bytes | Shorten to `<action>:<order_id>:<sku_idx>` and check `Buffer.byteLength <= 64` |
| `400 Bad Request: query is too old...` | `answerCallbackQuery` called after Telegram timeout | Call within `< 3,000 ms`; catch stale query 400 as idempotent no-op |
| `400 Bad Request: message is too long` | `sendMessage` text `> 4096` chars or `caption > 1024` chars | Truncate or paginate before sending |
| Empty file received by Telegram | Sent raw `Uint8Array` without `Blob` + `filename` | Wrap bytes in `new Blob([bytes], { type })` on `FormData` |

## Deep References

- Read [html-escaping-and-callbacks.md](references/html-escaping-and-callbacks.md) for runnable `escapeTelegramHtml` + `packCallbackData` TypeScript helpers, UTF-8 byte-budget examples, `FormData` + `Blob` streaming code, and `tg-mock` parity fixtures.
