# 03 - Dynamic QRIS (EMVCo) Generation Sequence

**Specification Reference**: [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) Section 5.3  
**Target Enterprise**: RKB Roastery (Rumah Kopi Banjarsengon)  
**Renderer Compatibility**: Obsidian Pele / Mermaid Standard (`sequenceDiagram`)  

---

## Protocol Overview

To deliver a zero-friction checkout experience without acquiring a costly banking Payment Gateway aggregator, the system converts RKB Roastery's regular UMKM Shopee Partner **static QRIS** into an **EMVCo-compliant Dynamic QRIS** on the fly. 

The heavy payload transformation and PNG rendering are offloaded to an edge Cloudflare Worker (`POST /qris/generate`). The customer's mobile banking app automatically locks to the exact nominal (including the 2-digit unique code), completely eliminating customer nominal entry errors.

```mermaid
sequenceDiagram
    autonumber
    actor Customer as "Customer (Telegram)"
    participant Bot as "Telegram Bot API"
    participant n8n as "n8n Workflow Engine"
    participant Sheets as "Google Sheets Datastore"
    participant Worker as "Cloudflare Worker (QRIS Generator)"

    Customer->>Bot: Submit final order parameters (SKU, Packaging, Grind, Qty)
    Bot->>n8n: Webhook POST (update_id, message, chat_id)
    n8n-->>Bot: HTTP 200 OK (Sync ACK < 1000ms)

    Note over n8n,Sheets: Step 1: Inventory & Collision-Aware Unique Code Allocation
    n8n->>Sheets: Read stok_tersedia_kg from "Katalog_Kopi"
    Sheets-->>n8n: Return inventory balance (e.g., 25 kg)
    
    rect rgb(240, 248, 255)
        Note over n8n: Algorithm: Collision Detection<br/>Query active PENDING_PAYMENT orders with same subtotal<br/>Select available k in [10, 99] (Fallback: [100, 999])<br/>total_tagihan_idr = subtotal_idr + k
    end

    n8n->>Sheets: Decrement stok_tersedia_kg in "Katalog_Kopi" (Soft Reservation)
    n8n->>Sheets: Append row to "Pesanan_B2B" (status=PENDING_PAYMENT, kode_unik=k)

    Note over n8n,Worker: Step 2: Edge Dynamic QRIS Generation
    n8n->>Worker: POST /qris/generate<br/>Headers: X-QRIS-Secret<br/>Body: { order_id, amount: 75042, expiry_minutes: 30 }

    activate Worker
    Note over Worker: 1. Read Master Static QRIS from Env<br/>2. Mutate Tag 01: '11' -> '12' (Dynamic)<br/>3. Inject Tag 54: '75042' (Exact Nominal)<br/>4. Recalculate Tag 63: CRC16-CCITT (0x1021)<br/>5. Render PNG Binary Buffer via lightweight QR engine
    Worker-->>n8n: Return PNG Binary Image Buffer (HTTP 200 OK, Latency < 100ms)
    deactivate Worker

    Note over n8n,Bot: Step 3: Outbound Telegram Delivery
    n8n->>Bot: POST /sendPhoto<br/>photo: <binary_buffer>, caption: "Tagihan: Rp75.042 (Tepat hingga digit terakhir)"
    Bot-->>Customer: Display Dynamic QRIS Image with 30-Minute Expiry Notice

    Note over Customer: Step 4: Frictionless Scanning
    Customer->>Customer: Scans QRIS using BCA / Mandiri / GoPay / ShopeePay<br/>App locks amount to Rp75.042 automatically (No manual typing)
```

---

## Cryptographic & Specification Invariants

1. **Tag 01 (Point of Initiation Method)**: Mutated from `11` (Static, customer enters amount) to `12` (Dynamic, amount injected into QR string).
2. **Tag 54 (Transaction Amount)**: Exact integer nominal formatted as a plain decimal string (e.g., `75042`), with length indicator `05`.
3. **Tag 63 (Checksum)**: CRC16-CCITT calculated over all preceding characters including `6304`, using polynomial `0x1021`, initial value `0xFFFF`, and final XOR `0x0000`.
4. **Latency SLA**: Worker execution time must not exceed $100\text{ ms}$, ensuring complete round-trip delivery via Telegram in $< 2,500\text{ ms}$.
