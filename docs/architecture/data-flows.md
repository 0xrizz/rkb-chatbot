# Runtime Data Flows (Sequence Diagrams)

All diagrams use standard Mermaid `sequenceDiagram` syntax compatible with GitHub and `obsidianmd/pele`.

---

## 1. Asynchronous Fast-Acknowledge Telegram Ingress & Cognitive Consultation (`WF-01` → `WF-02` → `Hermes`)

<img src="../assets/diagrams/flow-ingress-consultation.svg" alt="Flow Ingress Consultation" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    actor User as Customer (Telegram)
    participant TG as Telegram Bot API
    participant WF01 as n8n WF-01 (/webhook/tg)
    participant Redis as Redis 7.2
    participant WF02 as n8n WF-02 (Intake & 3-Tier CB)
    participant Hermes as hermes-agent (:8642)

    User->>TG: Send message or callback_query
    TG->>WF01: POST /webhook/tg (X-Telegram-Bot-Api-Secret-Token)
    WF01->>Redis: SET idemp:tg:{update_id} NX EX 900
    WF01-->>TG: HTTP 200 OK (< 50 ms Fast-Acknowledge)
    WF01->>WF02: Execute Workflow (async handoff)

    alt Deterministic command (/start, /menu, detail, brew, form)
        WF02->>Redis: GET cache:katalog_kopi / MGET stock:{sku}
        WF02->>TG: sendMessage / editMessageText
    else Natural language consultation
        WF02->>Redis: GET session_epoch:{chat_id}
        WF02->>Hermes: POST /v1/chat/completions (X-Hermes-Session-Id: rkb:tg:chat:vEpoch)
        Hermes->>Hermes: rkb_terroir pre_llm_call + rkb_catalog + rkb_wiki + rkb_memory
        alt Hermes responds within 4,000 ms
            Hermes-->>WF02: JSON reply + rkb_ux + domain_status
            WF02->>TG: sendMessage with inline keyboard
        else Timeout / Error (Circuit Breaker)
            WF02->>TG: Tier 2 Gemini Flash (4s) or Tier 3 static inline keyboard
        end
    end
```

</details>

---

## 2. Checkout, Stock Reservation & Dynamic QRIS (`WF-07`)

<img src="../assets/diagrams/flow-checkout-qris.svg" alt="Flow Checkout Qris" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    actor User as Customer (Telegram)
    participant WF02 as n8n WF-02
    participant WF07 as n8n WF-07 (/webhook/checkout)
    participant Redis as Redis 7.2 (Lua CAS)
    participant QRIS as rkb-qris-worker
    participant Sheets as Google Sheets (Pesanan_B2B)
    participant TG as Telegram Bot API

    User->>WF02: Click "Konfirmasi & Bayar QRIS"
    WF02->>WF07: Invoke checkout (SKU, pack, customer details)
    WF07->>Redis: EVAL reserve_stock.lua (integer-gram SET)
    WF07->>Redis: EVAL alloc_paycode.lua (ZSET active_codes:{subtotal_idr})
    WF07->>QRIS: POST /qris/generate (X-Settlement-Secret, total = subtotal + k)
    QRIS-->>WF07: Dynamic EMVCo QRIS string + PNG (Tag 01/54/63, TTL 1800s)
    WF07->>Redis: SET order:{id}:status = PENDING_PAYMENT & ZADD orders:pending_expiry
    WF07->>Sheets: Append single PENDING_PAYMENT row to Pesanan_B2B
    WF07->>TG: sendPhoto (Dynamic QRIS + Order ID + 30-min deadline)
```

</details>

---

## 3. Real-Time Settlement & Invoice Fulfillment (`WF-04` → `WF-05`)

<img src="../assets/diagrams/flow-settlement-delivery.svg" alt="Flow Settlement Delivery" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    participant POS as MacroDroid Android POS
    participant WF04 as n8n WF-04 (/webhook/settlement-matching)
    participant Redis as Redis 7.2
    participant Sheets as Google Sheets (Pesanan_B2B)
    participant WF05 as n8n WF-05 (/webhook/delivery)
    participant PDF as rkb-pdf-worker
    participant TG as Telegram Bot API
    participant SMTP as Resend SMTP

    POS->>WF04: POST /webhook/settlement-matching (X-Settlement-Secret, sp-{trx_id}, amount_paid)
    WF04->>Redis: GET pending_nominal:{amount_paid}
    alt Matching PENDING_PAYMENT order found
        WF04->>Redis: Update order:{id}:status = PAID & ZREM orders:pending_expiry & active_codes
        WF04->>Sheets: Update Pesanan_B2B row status = PAID
        WF04->>WF05: Trigger invoice delivery
        WF05->>PDF: POST /invoice/generate (Bearer INVOICE_API_SECRET)
        PDF-->>WF05: Stateless A4 LUNAS PDF bytes (< 200 ms)
        WF05->>TG: sendDocument (A4 PDF Invoice)
        opt customer_email provided
            WF05->>SMTP: Send transactional email with PDF attachment
        end
    else Unmatched or already terminal
        WF04-->>POS: HTTP 200 OK (silent drop + audit log)
    end
```

</details>

---

## 4. Order Expiry & Atomic Rollback (`WF-06`)

<img src="../assets/diagrams/flow-expiry-rollback.svg" alt="Flow Expiry Rollback" />

<details>
<summary>Mermaid source</summary>

```mermaid
sequenceDiagram
    participant Cron as WF-06 (60s Cron / /batal)
    participant Redis as Redis 7.2 (rollback_order.lua)
    participant Sheets as Google Sheets (Pesanan_B2B)
    participant TG as Telegram Bot API

    Cron->>Redis: ZRANGEBYSCORE orders:pending_expiry -inf now
    Cron->>Redis: EVAL rollback_order.lua (EXPIRED or CANCELLED)
    Note over Redis: Checks status == PENDING_PAYMENT<br/>Restores stock:{sku} (integer grams)<br/>Score-guarded ZREM active_codes<br/>Deletes pending_nominal & removes pending_expiry
    Redis-->>Cron: Rolled-back order details
    Cron->>Sheets: Update Pesanan_B2B status = EXPIRED / CANCELLED
    Cron->>TG: Notify customer (+ one-click re-order button on expiry)
```

</details>
