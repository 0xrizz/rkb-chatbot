# Runtime Data Flows (Sequence Diagrams)

All diagrams use standard Mermaid `sequenceDiagram` syntax compatible with GitHub and `obsidianmd/pele`.

---

## 1. Asynchronous Fast-Acknowledge Telegram Ingress & Cognitive Consultation (`WF-01` → `WF-02` → `Hermes`)

<img src="../assets/diagrams/flow-ingress-consultation.svg" alt="Flow Ingress Consultation" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    actor User as Customer (TG)
    participant WF01 as WF-01 (/webhook/tg)
    participant WF02 as WF-02 (Intake & CB)
    participant Redis as Redis 7.2
    participant Hermes as hermes-agent

    User->>WF01: POST /webhook/tg
    WF01->>Redis: SET idemp:tg NX
    WF01-->>User: 200 OK (< 50ms)
    WF01->>WF02: Async handoff

    alt Deterministic command
        WF02->>Redis: GET katalog/stock
        WF02-->>User: sendMessage / edit
    else Natural language (<= 4s)
        WF02->>Redis: GET session_epoch
        WF02->>Hermes: Chat completions
        Hermes-->>WF02: Reply + rkb_ux
        WF02-->>User: Reply + buttons
    end
```

</details>

> **Details:** `WF-01` validates `X-Telegram-Bot-Api-Secret-Token` and deduplicates `idemp:tg:{update_id}`. `WF-02` passes `X-Hermes-Session-Id: rkb:tg:chat:vEpoch` to `hermes-agent` (`rkb_terroir`, `rkb_catalog`, `rkb_wiki`, `rkb_memory`), falling back on a `4,000 ms` timeout to Tier 2 Gemini Flash (`4s`) or Tier 3 static inline keyboard.

---

## 2. Checkout, Stock Reservation & Dynamic QRIS (`WF-07`)

<img src="../assets/diagrams/flow-checkout-qris.svg" alt="Flow Checkout Qris" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    actor User as Customer (TG)
    participant n8n as n8n (WF-02 / WF-07)
    participant Redis as Redis 7.2 (Lua)
    participant QRIS as rkb-qris-worker
    participant Sheets as Pesanan_B2B

    User->>n8n: Confirm & Pay
    n8n->>Redis: reserve_stock.lua
    n8n->>Redis: alloc_paycode.lua
    n8n->>QRIS: POST /qris/gen
    QRIS-->>n8n: QRIS + PNG
    n8n->>Redis: SET PENDING + TTL
    n8n->>Sheets: Append PENDING
    n8n-->>User: sendPhoto (30m)
```

</details>

> **Details:** `reserve_stock.lua` performs integer-gram CAS; `alloc_paycode.lua` allocates a unique payment code from `ZSET active_codes:{subtotal_idr}`. `rkb-qris-worker` (`X-Settlement-Secret`) injects EMVCo Tag `01`/`54`/`63` with a `1800s` TTL.

---

## 3. Real-Time Settlement Matching (`WF-04`)

<img src="../assets/diagrams/flow-settlement-matching.svg" alt="Flow Settlement Matching" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    participant POS as MacroDroid POS
    participant WF04 as WF-04 (Settlement)
    participant Redis as Redis 7.2
    participant Sheets as Pesanan_B2B
    participant WF05 as WF-05 (Delivery)

    POS->>WF04: POST /settlement
    WF04->>Redis: GET pending_nom
    alt Matching PENDING order
        WF04->>Redis: SET PAID + ZREM
        WF04->>Sheets: Set status = PAID
        WF04->>WF05: Trigger WF-05
    else Unmatched or terminal
        WF04-->>POS: 200 OK (drop)
    end
```

</details>

> **Details:** `POS` sends `X-Settlement-Secret`, `sp-{trx_id}`, and `amount_paid` to `/webhook/settlement-matching`. Matched orders release `active_codes` and `orders:pending_expiry` before triggering `WF-05`.

---

## 4. Invoice Delivery (`WF-05`)

<img src="../assets/diagrams/flow-invoice-delivery.svg" alt="Flow Invoice Delivery" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    participant WF05 as WF-05 (Delivery)
    participant PDF as rkb-pdf-worker
    participant TG as Telegram Bot API
    participant SMTP as Resend SMTP

    WF05->>PDF: POST /invoice/gen
    PDF-->>WF05: A4 PDF (< 200ms)
    WF05->>TG: sendDocument PDF
    opt customer_email set
        WF05->>SMTP: Email PDF
    end
```

</details>

> **Details:** `WF-05` authenticates with `Bearer INVOICE_API_SECRET` to `rkb-pdf-worker`, delivers the stateless `pdf-lib` A4 `LUNAS` PDF to Telegram, and optionally dispatches a transactional email via Resend SMTP.

---

## 5. Order Expiry & Atomic Rollback (`WF-06`)

<img src="../assets/diagrams/flow-expiry-rollback.svg" alt="Flow Expiry Rollback" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    participant Cron as WF-06 (60s / /batal)
    participant Redis as Redis 7.2 (Lua)
    participant Sheets as Pesanan_B2B
    participant TG as Telegram Bot API

    Cron->>Redis: ZRANGEBYSCORE
    Cron->>Redis: rollback_order.lua
    Note over Redis: Verify PENDING<br/>Restore stock
    Redis-->>Cron: Rollback OK
    Cron->>Sheets: Set EXPIRED/CANCEL
    Cron->>TG: Notify + re-order
```

</details>
