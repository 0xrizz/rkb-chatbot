---
name: Telegram Bot Guardrails
description: Enforces Telegram Bot API messaging constraints, HTML formatting, 64-byte callback data budgets, and binary media streaming. Use when writing Telegram message dispatchers, formatters, keyboard builders, or webhook update handlers.
---

# Telegram Bot Guardrails

This skill defines messaging constraints, formatting standards, and payload budgets for all interactions with the Telegram Bot API within the Rumah Kopi Banjarsengon (RKB) ecosystem.

## Core Invariants

Every Telegram interaction component must adhere to four foundational constraints:

1. **Mandatory HTML Parse Mode**: Outbound messages must specify `parse_mode: "HTML"`. Markdown and MarkdownV2 are forbidden because entity parsing breaks on unescaped punctuation.
2. **64-Byte Callback Budget**: The `callback_data` field in inline keyboards must never exceed 64 UTF-8 bytes. Raw JSON payloads are forbidden.
3. **Sub-3000ms Callback Acknowledgment**: Every incoming `callback_query` must receive an `answerCallbackQuery` invocation within 3,000 ms to clear client loading indicators.
4. **Multipart Binary Media Streaming**: Binary assets such as QRIS code images and PDF invoices must stream as `multipart/form-data`. Telegram endpoints reject Base64 data URIs.

## Rule 1: Mandatory HTML Formatting

All message dispatchers, notification templates, and conversational formatters must standardize on HTML formatting.

### Parse Mode Configuration
- Always set `parse_mode: "HTML"` in message dispatch payloads (`sendMessage`, `editMessageText`, `sendPhoto`, `sendDocument`).
- Never use `Markdown` or `MarkdownV2`. Telegram Markdown parsers mandate manual escaping for 18 reserved characters (`_`, `*`, `[`, `]`, `(`, `)`, `~`, `` ` ``, `>`, `#`, `+`, `-`, `=`, `|`, `{`, `}`, `.`, `!`). Dynamic customer names, catalog notes, or address strings containing punctuation trigger Telegram API error `400 Bad Request: can't parse entities` and abort message delivery.

### Dynamic Content Sanitization
Dynamic strings inserted into HTML message templates must pass through an HTML entity escaper. Dynamic values must never undergo raw string interpolation.

Escape only the three characters with syntactic meaning in Telegram HTML:
- `&` becomes `&amp;`
- `<` becomes `&lt;`
- `>` becomes `&gt;`

```typescript
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
```

### Supported HTML Elements
Telegram supports a restricted subset of HTML tags. Use only the following supported tags:
- Bold: `<b>text</b>` or `<strong>text</strong>`
- Italic: `<i>text</i>` or `<em>text</em>`
- Underline: `<u>text</u>` or `<ins>text</ins>`
- Strikethrough: `<s>text</s>`, `<strike>text</strike>`, or `<del>text</del>`
- Monospace inline code: `<code>code</code>`
- Preformatted code block: `<pre><code class="language-json">code</code></pre>`
- Expandable quote: `<blockquote expandable>quote</blockquote>`
- Links: `<a href="https://example.com">label</a>`

Never use unsupported tags such as `<div>`, `<p>`, `<span>` (without class), `<h1>` through `<h6>`, `<table>`, or `<br>`. Use standard newline characters (`\n`) for line breaks.

## Rule 2: 64-Byte Callback Data Budget

Inline keyboard buttons use `callback_data` to transmit user actions back to webhooks. Telegram enforces a hard limit of 64 UTF-8 bytes on `callback_data`. Exceeding this limit causes immediate API rejection with `400 Bad Request: BUTTON_DATA_INVALID`.

### Payload Tokenization
- Never serialize raw JSON objects (for example, `{"action":"buy","id":12}`) into `callback_data`.
- Use concise, delimited token strings composed of an action prefix and compact identifier.
- Format pattern: `{action_prefix}:{id_or_parameter}`.

Approved callback token patterns:
- Package selection: `pkg_100g`, `pkg_200g`, `pkg_500g`, `pkg_1kg`
- Grind size selection: `grd_whole`, `grd_coarse`, `grd_med`, `grd_fine`
- Order actions: `reord:{id}`, `ord_cancel:{id}`, `ord_pay:{id}`
- Navigation controls: `nav_main`, `nav_back`, `btn_cancel`, `btn_confirm`

### Multi-Byte Character Defense
When passing variable parameters, measure length using byte count rather than character count. A UTF-8 character outside ASCII consumes between two and four bytes. When generating dynamic callback strings, validate byte size with `Buffer.byteLength(token, "utf8") <= 64`.

If an action requires extensive state, store state in Redis (`state:{token}`) with a 15-minute time-to-live and place only the short token key in `callback_data`.

## Rule 3: Callback Acknowledgment SLA

When a user taps an inline keyboard button, the Telegram client displays a progress spinner on the button. The client maintains this spinner until it receives an explicit acknowledgment.

### 3,000 Millisecond SLA Mandate
- The webhook handler or orchestrator must invoke `answerCallbackQuery` within 3,000 ms of update receipt.
- Failure to acknowledge causes the button spinner to persist indefinitely until the client triggers an internal network timeout.
- Acknowledgment must occur before starting lengthy operations, such as external API calls or PDF generation.

### Acknowledgment Modes
The `answerCallbackQuery` method supports two presentation modes:

1. **Silent Clearing (Default)**:
   Invoke with target query identifier:
   ```json
   {
     "callback_query_id": "1234567890123456",
     "cache_time": 0
   }
   ```
2. **Notification Toast or Alert Box**:
   Provide visual feedback for fast confirmation without sending a new chat message:
   ```json
   {
     "callback_query_id": "1234567890123456",
     "text": "Pesanan Anda sedang diproses...",
     "show_alert": false
   }
   ```
   Set `show_alert: true` only for critical error dialogs that require explicit user dismissal.

### Execution Ordering
Follow this execution sequence for callback handling:
1. Extract `callback_query.id` from the incoming webhook update.
2. Dispatch `answerCallbackQuery` immediately.
3. Execute downstream business logic (such as Redis stock decrement or cart update).
4. Update the source message interface using `editMessageText` or `editMessageReplyMarkup`.

## Rule 4: Multipart Binary Media Streaming

Telegram media endpoints (`sendPhoto`, `sendDocument`, `sendVoice`) require binary data transfer. Developers must handle binary streams correctly.

### Photo Delivery (`sendPhoto`)
Telegram `sendPhoto` does not accept Base64 data URI strings. Sending a string prefixed with `data:image/png;base64,` fails with `400 Bad Request: wrong file identifier/HTTP URL specified`.

Handling image buffers (such as dynamic QRIS code PNGs):
1. Strip any `data:image/png;base64,` prefix from the encoded image string.
2. Convert the clean Base64 string into a binary Buffer.
3. Dispatch the request using `multipart/form-data` with field name `photo` and filename `qris.png`.
4. Supply `caption` formatted in HTML along with `parse_mode: "HTML"`.

Example Node.js dispatcher:
```typescript
export async function sendQrisPhoto(
  botToken: string,
  chatId: number | string,
  base64Png: string,
  captionHtml: string
): Promise<Response> {
  const cleanBase64 = base64Png.replace(/^data:image\/png;base64,/, "");
  const binaryBuffer = Buffer.from(cleanBase64, "base64");
  const blob = new Blob([binaryBuffer], { type: "image/png" });

  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("photo", blob, "qris.png");
  form.append("caption", captionHtml);
  form.append("parse_mode", "HTML");

  return fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
    method: "POST",
    body: form,
  });
}
```

### Document Delivery (`sendDocument`)
Send digital receipts and invoices via `sendDocument` to preserve raw binary fidelity without photographic compression artifacts.

Document delivery requirements:
- Use explicit filename pattern: `Invoice-{id}.pdf` (for example, `Invoice-RKB-202611-001.pdf`).
- Set MIME type header strictly to `application/pdf`.
- Submit through `multipart/form-data` under the field name `document`.
- Provide HTML caption including payment status, invoice ID, and order summary.

## Verification Checklist

Before releasing or committing Telegram integration code, verify:

1. Every message dispatch specifies `parse_mode: "HTML"`.
2. Dynamic text interpolation uses `escapeHtml(value)` escaping `&`, `<`, and `>`.
3. No Markdown or MarkdownV2 parse mode appears in any template.
4. Inline keyboard `callback_data` strings are under 64 UTF-8 bytes and avoid raw JSON.
5. All `callback_query` events invoke `answerCallbackQuery` within 3,000 ms.
6. Images and documents stream as `multipart/form-data` binary buffers, never Base64 data URIs.
7. PDF documents specify filename `Invoice-{id}.pdf` with MIME `application/pdf`.
