# 04 - Airpay Settlement Reconciliation & Silent Drop Flow

**Specification Reference**: [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) Section 5.4 & 5.5  
**Target Enterprise**: RKB Roastery (Rumah Kopi Banjarsengon)  
**Renderer Compatibility**: Obsidian Pele / Mermaid Standard (`sequenceDiagram`)  

---

## Reconciliation Overview

Because regular UMKM Shopee Partner merchant accounts do not provide open API webhooks, settlement ingestion is achieved through an automated email pipeline. 

The notification email dispatched by Shopee/Airpay is forwarded via **Cloudflare Email Routing** to a serverless **Email Worker**. The worker extracts the settlement nominal and reference ID via regex, then dispatches an authenticated HTTP POST to n8n. If an exact nominal match is found, the order mutates to `PAID`, stock reservation locks permanently, and an official PDF invoice is generated and delivered via Telegram and SMTP.

```mermaid
sequenceDiagram
    autonumber
    actor Customer as "Customer"
    participant Airpay as "Shopee Partner / Airpay"
    participant CF_Mail as "Cloudflare Email Worker"
    participant n8n as "n8n Workflow Engine"
    participant Sheets as "Google Sheets (Pesanan_B2B)"
    participant PDF as "Cloudflare Worker (PDF Generator)"
    participant Bot as "Telegram Bot API"
    participant SMTP as "Transactional SMTP (Resend/Brevo)"

    Customer->>Airpay: Completes QRIS payment (Rp75.042)
    activate Airpay
    Airpay->>CF_Mail: Dispatches settlement notification email to settlement@domain.tld
    deactivate Airpay

    activate CF_Mail
    Note over CF_Mail: 1. Ingest raw email stream<br/>2. Execute Regex Extraction:<br/>   amount_paid: 75042<br/>   shopee_ref_id: 'ID20261113ABC123'<br/>   timestamp: ISO-8601
    CF_Mail->>n8n: POST /webhook/settlement-callback<br/>Headers: X-Settlement-Secret<br/>Body: { amount_paid, shopee_ref_id, timestamp }
    deactivate CF_Mail

    activate n8n
    Note over n8n: Authenticate X-Settlement-Secret header<br/>(Drop with HTTP 403 if invalid)
    n8n->>Sheets: Query active rows where:<br/>status_pesanan == 'PENDING_PAYMENT'<br/>AND total_tagihan_idr == amount_paid
    Sheets-->>n8n: Return matching row (or empty array)

    alt Matching Order Found (Happy Path)
        rect rgb(240, 255, 240)
            n8n->>Sheets: Mutate row:<br/>status_pesanan = 'PAID'<br/>waktu_dibayar = timestamp<br/>shopee_ref_id = 'ID20261113ABC123'
            
            Note over n8n,PDF: Multi-Channel Invoice Generation
            n8n->>PDF: POST /invoice/generate<br/>Headers: X-Invoice-Secret<br/>Body: { order_id, items, total, customer_name }
            PDF-->>n8n: Return PDF binary buffer (%PDF-1.7, Latency < 200ms)

            par Deliver via Telegram
                n8n->>Bot: sendMessage: "✅ PEMBAYARAN BERHASIL DIVERIFIKASI!"
                n8n->>Bot: sendDocument: Invoice-<order_id>.pdf
                Bot-->>Customer: Displays celebration message & attached PDF invoice
            and Deliver via Transactional Email (If Provided)
                opt customer_email is non-empty
                    n8n->>SMTP: Dispatch transactional email with PDF attachment
                    SMTP-->>Customer: Delivers official email with invoice to customer inbox
                end
            end
        end
    else No Match Found / Expired TTL (Silent Drop Policy)
        rect rgb(255, 240, 240)
            Note over n8n: Silent Drop Policy:<br/>- Customer paid after 30-min expiry window, OR<br/>- Duplicate settlement notification received, OR<br/>- Unmatched transaction nominal.<br/>Action: Append entry to internal audit log;<br/>Silently terminate workflow without corrupting ledger.
            n8n-->>n8n: Log anomaly & emit HTTP 200 OK
        end
    end
    deactivate n8n
```

---

## Reconciliation Invariants

1. **Deterministic Matching**: Payment verification depends strictly on the invariant $\text{amount\_paid} == \text{total\_tagihan\_idr}$ within the 30-minute reservation window.
2. **Silent Drop Enforcement**: Unmatched payments must never throw unhandled 500 errors to the webhook caller, nor corrupt active `PENDING_PAYMENT` records.
3. **Double Verification Prevention**: Once `status_pesanan` mutates to `PAID`, subsequent duplicate webhook callbacks for the same `shopee_ref_id` are ignored.
4. **Zero-Dependency PDF**: Invoices are generated serverlessly on Cloudflare Workers using `pdf-lib` without spinning up headless browser runtimes (Puppeteer/Chromium), preserving VPS RAM.
