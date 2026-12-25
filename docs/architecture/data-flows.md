# Runtime Data Flows (Sequence Diagrams)

All diagrams use standard Mermaid `sequenceDiagram` syntax compatible with GitHub and `obsidianmd/pele`.

---

## 1. Asynchronous Fast-Acknowledge Telegram Ingress & Cognitive Consultation (`bot/` → `Hermes`)

<img src="../assets/diagrams/flow-ingress-consultation.svg" alt="Flow Ingress Consultation" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/flow-ingress-consultation.json`_

```mermaid
sequenceDiagram
    actor User as Customer (TG)
    participant Bot as bot/ (:3000)
    participant Redis as Redis 7.2
    participant Hermes as hermes-agent (:8642)

    User->>Bot: POST /webhook/tg (or polling)
    Bot->>Redis: SET idemp:tg:{update_id} NX EX 900
    Bot-->>User: 200 OK (< 50ms in webhook mode)

    alt Deterministic command (/menu, callbacks)
        Bot->>Redis: GET katalog / stock / draft
        Bot-->>User: sendMessage / editMessageText
    else Natural language (cb:state:hermes closed)
        Bot->>Redis: GET rkb:epoch + CB check
        Bot->>Hermes: POST /v1/chat/completions (90s)
        alt Hermes 200 OK
            Hermes-->>Bot: Reply + rkb_ux + order_draft
            Bot-->>User: HTML reply + inline buttons
        else Timeout / 5xx -> Trip cb:state:hermes
            Bot->>Redis: Trip cb:state:hermes
            Bot-->>User: Deterministic /menu fallback
        end
    end
```

</details>

> **Details:** `bot/` (`BOT_MODE=polling|webhook`) validates `X-Telegram-Bot-Api-Secret-Token` (`401` on mismatch) and deduplicates `idemp:tg:{update_id}` (`NX EX 900`) in `< 50 ms`. For free-text turns, `bot/` rotates `rkb:epoch:{chatId}` after `86400s` idle (`rkb:last_active:{chatId}`, `604800s` TTL) and passes `X-Hermes-Session-Id: rkb:tg:chat:vEpoch` to `hermes-agent` (`HERMES_TIMEOUT_MS=90000` in Compose / `60000` `bot/` default), protected by `cb:state:hermes` (`cb:failures:hermes` `300s` TTL) in Redis, falling back to deterministic `/menu` inline keyboards on failure.

---

## 2. Checkout, `grind_size` Gate, Stock Reservation & Dynamic QRIS (`bot/` → `WF-07`)

<img src="../assets/diagrams/flow-checkout-qris.svg" alt="Flow Checkout Qris" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/flow-checkout-qris.json`_

```mermaid
sequenceDiagram
    actor User as Customer (TG)
    participant Bot as bot/ (:3000)
    participant N8N as n8n (WF-07)
    participant Redis as Redis 7.2 (Lua)
    participant QRIS as rkb-qris-worker
    participant Sheets as Pesanan_B2B

    User->>Bot: order:<SKU>:<tier> (reset grind_size)
    Bot-->>User: awaiting_grind (grind:<size>)
    User->>Bot: grind:<size> -> brew_confirm:true
    Bot-->>User: awaiting_name/email/address -> awaiting_confirm
    User->>Bot: checkout:confirm (Grind Size: summary)
    Bot->>N8N: POST /webhook/checkout (grind_size, shipping_address)
    N8N->>Redis: reserve_stock.lua
    N8N->>Redis: alloc_paycode.lua
    N8N->>QRIS: POST /qris/gen
    QRIS-->>N8N: QRIS + PNG
    N8N->>Redis: SET order:{id}:meta + PENDING + TTL
    N8N-->>Bot: 200 OK (async ack)
    Bot-->>User: Edit: menyiapkan QRIS...
    par Async Sheets & QRIS Photo
        N8N->>Sheets: Append PENDING
    and
        N8N-->>User: sendPhoto QRIS (30m TTL)
    end
```

</details>

> **Details:** Every new order resets `grind_size` and `brewing_method_confirmed` (while `checkout:edit` preserves them). Ground coffee requires `brewing_method_confirmed === true` before `checkout:confirm` delegates to `WF-07` (`X-Internal-Secret`). `reserve_stock.lua` performs integer-gram CAS, `alloc_paycode.lua` allocates a unique payment code from `ZSET active_codes:{subtotal_idr}`, and `rkb-qris-worker` (`X-Settlement-Secret`) injects EMVCo Tag `01`/`54`/`63` with a `1800s` TTL. `WF-07` returns an immediate HTTP `200` ack so `bot/` edits the message to `"⏳ Reservasi stok berhasil, menyiapkan QRIS..."` while `WF-07` appends `Pesanan_B2B` and sends the QRIS photo asynchronously.

---

## 3. Real-Time Settlement Matching & Parallel Fast-ACK (`WF-04`)

<img src="../assets/diagrams/flow-settlement-matching.svg" alt="Flow Settlement Matching" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/flow-settlement-matching.json`_

```mermaid
sequenceDiagram
    participant POS as MacroDroid POS / Admin /settle
    participant WF04 as WF-04 (Settlement)
    participant Redis as Redis 7.2 (Lua)
    participant Sheets as Pesanan_B2B
    participant WF05 as WF-05 (Delivery)

    POS->>WF04: POST /webhook/settlement-matching
    WF04->>Redis: Execute settleLua CAS
    alt Matching PENDING order (PAID)
        par Parallel Fast-ACK (< 2,000 ms)
            WF04-->>POS: 200 OK (RKB_SETTLEMENT_PAID)
        and Async Persistence & Delivery
            WF04->>Sheets: Update status = PAID
            WF04->>WF05: POST /webhook/delivery (X-Internal-Secret)
        end
    else Unmatched, duplicate, or EXPIRED
        WF04->>WF04: Record Silent Drop Audit
        WF04-->>POS: 200 OK (auto_refund: false)
    end
```

</details>

> **Details:** `POS` (or `bot/` Admin `/settle`) sends `X-Settlement-Secret`, `settlement_ref_id` (`sp-{trx_id}` or `admin-{order_id}`), and `amount_paid` to `/webhook/settlement-matching`. On `PAID`, `WF-04` returns `200 OK` in parallel (`< 2,000 ms`) while updating `Pesanan_B2B` and calling `WF-05` asynchronously.

---

## 4. Invoice Delivery (`WF-05`)

<img src="../assets/diagrams/flow-invoice-delivery.svg" alt="Flow Invoice Delivery" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/flow-invoice-delivery.json`_

```mermaid
sequenceDiagram
    participant WF05 as WF-05 (Delivery)
    participant PDF as rkb-pdf-worker
    participant TG as Telegram Bot API
    participant SMTP as Resend API

    WF05->>PDF: POST /invoice/generate (shipping_address, grind_size)
    alt 200 OK
        PDF-->>WF05: A4 PDF (< 200ms)
        WF05->>TG: sendDocument PDF (idemp:fulfill:tg)
        opt customer_email set
            WF05->>SMTP: Email PDF (shipping_address + grind_size)
        end
    else Non-retryable 4xx
        PDF-->>WF05: 4xx Problem JSON (maxTries=1 fail-fast)
        WF05->>WF05: Release idemp:fulfill:tg & log error
    end
```

</details>

> **Details:** `WF-05` forwards `shipping_address` and optional `items[].grind_size` to `rkb-pdf-worker` (`Bearer INVOICE_API_SECRET`), failing fast in `1` attempt (`maxTries: 1`, `waitBetweenTries: 0`) on non-retryable `4xx` responses. Valid `pdf-lib` A4 `LUNAS` invoices (`Giling: <grind_size>` sub-line) go to Telegram `sendDocument` and optionally Resend (`SMTP_API_URL`).

---

## 5. Order Expiry & Atomic Rollback (`WF-06`)

<img src="../assets/diagrams/flow-expiry-rollback.svg" alt="Flow Expiry Rollback" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/flow-expiry-rollback.json`_

```mermaid
sequenceDiagram
    participant Trigger as WF-06 (60s Cron / /webhook/cancel-order)
    participant Redis as Redis 7.2 (Lua)
    participant Sheets as Pesanan_B2B
    participant TG as Telegram Bot API

    Trigger->>Redis: ZRANGEBYSCORE orders:pending_expiry
    Trigger->>Redis: rollback_order.lua
    Note over Redis: Verify PENDING<br/>Restore stock & ZREM code
    Redis-->>Trigger: Rollback OK
    Trigger->>Sheets: Set EXPIRED / CANCELLED
    Trigger->>TG: Notify customer + re-order CTA
```

</details>

> **Details:** `WF-06` runs on a `60s` cron for expired orders and handles `POST /webhook/cancel-order` (`X-Internal-Secret`) from `bot/` `/batal` or `cancel:*` callbacks. `rollback_order.lua` atomically restores `stock:{sku}` and frees the allocated payment code before updating `Pesanan_B2B`.
