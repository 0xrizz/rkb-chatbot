# RFC 2119 Technical Specification: Automated Telegram Chatbot and Airpay Settlement Ecosystem

**Specification Identifier**: `RFC-RASA-BOT-2026-V1`  
**Target Enterprise**: PT Rasa Kopi Nusantara (*Rasa Coffee Roastery*)  
**Authors**: Senior Architecture & Automation Engineering Team  
**Date**: October 2026  
**Status**: Draft (Open for Review / Architecture Unlocked)  

> [!NOTE]
> **Status Dokumen: DRAFT (UNLOCKED / ARSITEKTUR DAPAT DIMODIFIKASI)**  
> Dokumen RFC ini saat ini berstatus **Draft** dan **belum terkunci (unlocked)**. Seluruh rancangan arsitektur, pemilihan komponen teknologi, alur data, integrasi, serta batasan spesifikasi yang tercantum di dalam dokumen ini masih dapat dirubah, disesuaikan, atau dimodifikasi sesuai evaluasi dan kebutuhan pengembangan teknis proyek `rkb-chatbot`.

---

## 1. Introduction and Normative Conventions

### 1.1 Purpose and Scope
This document specifies the technical architecture, data schemas, conversational state machines, and payment reconciliation pipelines for the automated Telegram chatbot ecosystem operated by **PT Rasa Kopi Nusantara** (*Rasa Coffee Roastery*). The system unifies natural language customer service, dialogue state tracking for coffee orders, grounded brewing consultations, dynamic QRIS settlement automation via regular UMKM Shopee Partner merchant notifications, and serverless multi-channel invoice generation.

### 1.2 RFC 2119 and RFC 8174 Keyword Definitions
The key words **"MUST"**, **"MUST NOT"**, **"REQUIRED"**, **"SHALL"**, **"SHALL NOT"**, **"SHOULD"**, **"SHOULD NOT"**, **"RECOMMENDED"**, **"NOT RECOMMENDED"**, **"MAY"**, and **"OPTIONAL"** in this document are to be interpreted as described in BCP 14 [RFC 2119] and [RFC 8174] when, and only when, they appear in all capitals, as shown here.

- **MUST / SHALL / REQUIRED**: An absolute technical requirement of the specification.
- **MUST NOT / SHALL NOT**: An absolute technical prohibition of the specification.
- **SHOULD / RECOMMENDED**: Valid reasons exist in particular circumstances to ignore a particular item, but the full implications must be understood and carefully weighed before choosing a different course.
- **SHOULD NOT / NOT RECOMMENDED**: Valid reasons exist in particular circumstances when the particular behavior is acceptable, but the full implications should be understood and the case carefully weighed before implementing any behavior described with this label.
- **MAY / OPTIONAL**: The item is truly optional.

### 1.3 System Overview and Enterprise Context
Rasa Coffee Roastery processes specialty Indonesian Arabica single-origin coffees (Gayo Pantan Musara, Bali Kintamani Ulian, and Toraja Sapan). The business model operates with simple, transparent wholesale and retail pricing per kilogram without complex tiered minimums or credit lines. The automation stack comprises:
- An Amazon Web Services (AWS) Virtual Private Server (EC2 or Lightsail).
- A containerized, self-hosted n8n workflow orchestrator.
- A Cloudflare Free Tier zone managing `*.my.id` with persistent Cloudflare Tunnel (`cloudflared`) connectors.
- Google Sheets API datastores serving as administrative interfaces and single sources of truth.
- Google Gemini API (Free Tier via Google AI Studio) providing structured language processing and contextual advisory.
- Regular UMKM Shopee Partner static QRIS paired with an Airpay settlement email ingestion pipeline.
- Cloudflare Serverless Workers providing email extraction and zero-dependency PDF rendering.

```
+----------------------------------------------------------------------------------------------------+
|                                  EDGE LAYER (CLOUDFLARE FREE TIER)                                 |
| - Domain: *.my.id (Anycast DNS, Universal SSL/TLS Full Strict, WAF, Zero Open Inbound Ports)       |
+-------------------------------------------------+--------------------------------------------------+
                                                  |
                  +-------------------------------+-------------------------------+
                  |                                                               |
                  v (Persistent Outbound Socket)                                  v (Serverless Edge)
+-------------------------------------------------+             +------------------------------------+
|             AWS VPS RUNTIME ENVIRONMENT         |             |    CLOUDFLARE WORKERS ECOSYSTEM    |
| - Inbound Firewall: 100% Closed Ports           |             | 1. Email Worker (settlement@*):    |
| - Process: cloudflared Tunnel Client            |             |    Parse settlement, POST to n8n   |
| - Docker: n8n Workflow Orchestrator             |             | 2. PDF Worker (invoice.*):         |
| - Memory: Window Buffer Memory (K=4)            |             |    Generate PDF binary via pdf-lib |
+-----------------------+-------------------------+             +-----------------+------------------+
                        |                                                         |
                        +----------------------------+----------------------------+
                                                     |
                                                     v
+----------------------------------------------------+-----------------------------------------------+
|                                      DATASTORE & EXTERNAL APIS                                     |
| - Google Sheets API: "Katalog_Kopi" (Inventory SSOT) & "Pesanan_B2B" (Transaction Ledger)          |
| - Google AI Studio: Gemini API (Structured Extraction, Intent Router, Grounded Barista RAG)        |
| - Telegram Bot API: Webhook Ingress & Outbound Dispatcher (Inline Keyboards, Documents)            |
| - Merchant Settlement: Shopee Partner (Static QRIS + 3-Digit Unique Code + 30-Min Expiry Window)   |
| - Ingestion Pipeline: Shopee Settlement -> Gmail Filter -> Cloudflare Email Worker -> n8n          |
| - Outbound Email: Transactional SMTP Relay (Resend / Brevo) with DKIM/SPF/DMARC                     |
+----------------------------------------------------------------------------------------------------+
```

---

## 2. System Architecture and Ingress Topology

### 2.1 Zero-Trust Edge Ingress via Cloudflare Tunnel
1. The AWS VPS instance **MUST NOT** expose public inbound ports 80, 443, or 5678 to the public internet. The AWS Security Group **SHALL** drop all unsolicited inbound traffic from `0.0.0.0/0`.
2. The AWS host **MUST** run the `cloudflared` daemon as a persistent system service. The daemon **SHALL** establish encrypted outbound tunnels (HTTP/2 or QUIC over port 7844) to Cloudflare edge nodes.
3. The public hostname `n8n.domain.my.id` **MUST** route through Cloudflare Edge with Universal SSL/TLS set to Full (Strict).
4. In the n8n environment configuration, the administrator **MUST** declare:
   ```env
   N8N_WEBHOOK_URL=https://n8n.domain.my.id/
   N8N_PROXY_HOPS=1
   ```
5. Setting `N8N_PROXY_HOPS=1` is **REQUIRED** to allow n8n to derive the correct client IP address from the `CF-Connecting-IP` header while evaluating rate limits and audit logs.

### 2.2 Ingress Decoupling and Webhook Idempotency
1. The Telegram Bot API webhook **MUST** be registered with the endpoint URL `https://n8n.domain.my.id/webhook/telegram-gateway`.
2. Upon receiving an update payload, the primary n8n webhook receiver **MUST** return an `HTTP 200 OK` response within 1,000 milliseconds. 
3. The webhook receiver **MUST NOT** block execution on downstream Gemini API calls or Google Sheets lookups. If long-running downstream tasks exceed 5 seconds, Telegram will abort the socket and dispatch duplicate retries.
4. An Idempotency Filter **MUST** inspect the incoming `update_id`. If the received `update_id` exists in the local 15-minute static cache, the workflow **MUST** discard the event immediately to prevent duplicate message processing.

---

## 3. Datastore and State Machine Specification

### 3.1 Google Sheets Schema: Tab `Katalog_Kopi`
The `Katalog_Kopi` tab serves as the Single Source of Truth (SSOT) for product inventory and barista guidance. The schema **MUST** contain the following exact columns:

| Column Name | Data Type | Required | Description and Validation Constraints |
| :--- | :--- | :--- | :--- |
| `sku` | String | **YES** | Unique identifier (e.g., `GAYO-PM-01`, `KINTA-UL-02`, `TORA-SP-03`). |
| `nama_produk` | String | **YES** | Commercial name (e.g., `Arabika Gayo Pantan Musara`). |
| `proses_pasca_panen` | String | **YES** | Post-harvest method (`Washed`, `Natural`, `Honey`, `Anaerobic`). |
| `cupping_score` | Decimal | **YES** | SCA cupping score; must be $\ge 83.5$. |
| `tasting_notes` | String | **YES** | Comma-separated flavor descriptors (e.g., `Peach, Jasmine, Citrus, Brown Sugar`). |
| `rekomendasi_seduh` | String | **YES** | Optimal brewing methods (e.g., `V60, Aeropress, Espresso`). |
| `harga_per_kg` | Integer | **YES** | Selling price in Indonesian Rupiah (e.g., `160000`). |
| `stok_tersedia_kg` | Decimal | **YES** | Available unreserved stock in kilograms. |
| `status_aktif` | Boolean | **YES** | `TRUE` if item is visible to the bot; `FALSE` hides the item. |

### 3.2 Google Sheets Schema: Tab `Pesanan_B2B`
The `Pesanan_B2B` tab tracks transactional order lifecycles and payment states. The schema **MUST** contain the following exact columns:

| Column Name | Data Type | Required | Description and State Values |
| :--- | :--- | :--- | :--- |
| `order_id` | String | **YES** | Format: `RASA-YYYYMMDD-XXXX` (where `XXXX` is a random 4-character token). |
| `telegram_chat_id` | String | **YES** | Telegram user identifier for outbound messaging. |
| `customer_name` | String | **YES** | Extracted customer name or Telegram display name. |
| `customer_email` | String | **NO** | Email address for invoice delivery; optional at checkout. |
| `order_items` | String | **YES** | JSON array containing SKU, varietal name, roast level, grind size, and quantity. |
| `total_kuantitas_kg`| Decimal | **YES** | Total coffee weight ordered in kilograms. |
| `subtotal_idr` | Integer | **YES** | Raw order total before unique nominal addition. |
| `kode_unik` | Integer | **YES** | 3-digit randomized integer between `100` and `999`. |
| `total_tagihan_idr` | Integer | **YES** | Exact amount payable: `subtotal_idr + kode_unik`. |
| `status_pesanan` | String | **YES** | Enumeration: `DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`. |
| `waktu_dibuat` | DateTime | **YES** | ISO 8601 timestamp of order creation. |
| `waktu_kedaluwarsa` | DateTime | **YES** | ISO 8601 timestamp marking exactly 30 minutes past `waktu_dibuat`. |
| `waktu_dibayar` | DateTime | **NO** | Timestamp when payment settlement email matched. |
| `shopee_ref_id` | String | **NO** | Reference identifier extracted from the Airpay settlement email. |

### 3.3 State Machine and Window Buffer Memory
```mermaid
stateDiagram-v2
    [*] --> DRAFT : Customer Initiates Free-Text Order
    DRAFT --> DRAFT : Missing Specs (Inline Clarification Prompts)
    DRAFT --> PENDING_PAYMENT : All Slots Complete (Issue QRIS + Unique Code)
    PENDING_PAYMENT --> PAID : Exact Settlement Matched (< 30 Mins)
    PENDING_PAYMENT --> EXPIRED : 30 Mins Elapsed Without Payment
    PENDING_PAYMENT --> CANCELLED : Customer Explicitly Cancels
    PAID --> [*] : Deliver PDF Invoice via Telegram & Email
    EXPIRED --> [*] : Release Soft Stock Reservation
    CANCELLED --> [*] : Release Soft Stock Reservation
```

1. Short-term conversational context **MUST** be preserved using an n8n Window Buffer Memory node configured with window size $K=4$ turns and keyed by `telegram_chat_id`.
2. When the state is `PENDING_PAYMENT`, the system **MUST** commit a soft stock reservation by decrementing `stok_tersedia_kg` in `Katalog_Kopi`.
3. If the timer exceeds 30 minutes without a matching settlement, a background n8n schedule **MUST** mutate `status_pesanan` to `EXPIRED`, restore the reserved quantity to `stok_tersedia_kg`, and inform the user via Telegram.

---

## 4. Workflow 1: B2B Order Intake and Slot Extraction

### 4.1 Domain Slot Taxonomy and Structured Extraction
When a text message enters through the Telegram gateway, an Intent Classifier node **MUST** categorize the intent as either `ORDER` or `FAQ_CONSULTATION`. If the intent is `ORDER`, the payload **MUST** pass to a Gemini structured extractor configured with temperature $0.0$ and schema enforcement.

The extractor **MUST** evaluate four mandatory domain slots:
$$\mathcal{S} = \{ \text{variety}, \text{roast\_level}, \text{grind\_size}, \text{quantity\_kg} \}$$

Acceptable enumerations for slots are:
- `variety`: Must match a valid `nama_produk` or `sku` in `Katalog_Kopi`.
- `roast_level`: `Light Roast`, `Medium Roast`, `Dark Roast`.
- `grind_size`: `Whole Bean` (biji utuh), `Espresso` (halus), `Filter` (sedang / V60), `Cold Brew` (kasar).
- `quantity_kg`: Numeric float value $> 0.0$.

### 4.2 Hybrid Imputation and Disambiguation Policy
Specialty coffee physical characteristics are irreversible once processed. Grinding coffee increases surface area and accelerates oxidation tenfold within 30 minutes, and coffee ground for espresso cannot be repurposed for filter brewing. Therefore:

1. If any mandatory slot is missing from the customer's request, the bot **MUST NOT** assign an unconfirmed default value for first-time buyers.
2. The bot **MUST** query `Pesanan_B2B` for the customer's prior completed orders matching `telegram_chat_id`.
3. If prior orders exist, the bot **MAY** identify the most frequently ordered roast level and grind size combination.
4. The bot **MUST** present an interactive Telegram Inline Keyboard with up to three guided choices from `Katalog_Kopi`, plus the historical preference button if available:
   - **Row 1 (Prominent)**: `[⭐ Gunakan Profil Terakhir Anda: Medium Roast • Espresso]` *(only if order history exists)*.
   - **Row 2**: `[1. Medium Roast • Biji Utuh]`.
   - **Row 3**: `[2. Medium Roast • Giling Espresso]`.
   - **Row 4**: `[3. Light Roast • Giling Filter / V60]`.
   - **Row 5**: `[Ketik Spesifikasi Kustom]`.
5. Upon the user tapping an inline button, n8n **MUST** capture the callback query, update the Dialogue State in memory, and proceed to checkout without re-asking settled parameters.

### 4.3 Inventory Check, Soft Reservation, and Checkout Dispatch
1. Once all slots are resolved, n8n **MUST** read `stok_tersedia_kg` from `Katalog_Kopi`.
2. If `quantity_kg > stok_tersedia_kg`, the bot **MUST** reject the order, report the current maximum available stock, and prompt the user to adjust the quantity.
3. If stock is sufficient, n8n **MUST**:
   - Generate a randomized 3-digit `kode_unik` between `100` and `999`.
   - Verify that no other active order with `status_pesanan == 'PENDING_PAYMENT'` currently holds that identical `kode_unik`.
   - Decrement `stok_tersedia_kg` in `Katalog_Kopi` by `quantity_kg`.
   - Append a new row to `Pesanan_B2B` with status `PENDING_PAYMENT`.
   - Emit the static UMKM QRIS image to the Telegram chat, displaying the exact bill breakdown:
     ```text
     Detail Pemesanan:
     - 2 kg Arabika Gayo Pantan Musara (Medium Roast, Espresso)
     Harga Kopi: Rp320.000
     Kode Unik Pembayaran: Rp142
     ----------------------------------------
     TOTAL WAJIB DITRANSFER: Rp320.142

     PENTING: Mohon transfer tepat hingga 3 digit terakhir (Rp320.142) agar sistem mendeteksi pembayaran Anda secara otomatis.
     Batas Waktu Pembayaran: 30 Menit.
     ```

---

## 5. Workflow 2: 24/7 Virtual Barista Advisory and FAQ Consultation

### 5.1 Bifurcated Grounding Architecture
The Virtual Barista persona operates under a Bifurcated Grounding Policy:
1. **Catalog and Inventory Grounding**: For product availability, origins, varietals, altitude, processing methods, tasting notes, and prices per kilogram, the model **MUST** ground responses strictly in rows where `status_aktif == TRUE` and `stok_tersedia_kg > 0` in `Katalog_Kopi`.
2. **Open Culinary Advisory**: For general extraction physics, grind adjustments, water temperature formulas, brewing ratios, and bean degassing behavior, the model **MAY** draw upon its internal culinary knowledge base, provided it links suggestions directly back to an active roastery bean.

### 5.2 Hallucination Guardrails and Confinement Rules
1. The model **MUST NOT** confirm, promise, or quote prices for any coffee variety not listed in `Katalog_Kopi`.
2. If a customer inquires about an out-of-stock bean (`stok_tersedia_kg == 0`), the model **MUST** inform the customer that the lot is currently exhausted and **SHALL** recommend the closest sensory substitute among active beans.
3. The model **SHALL** refuse non-coffee inquiries, jailbreak prompts, and competitive comparisons outside specialty coffee domains.

### 5.3 System Prompt Blueprint for Virtual Barista
```text
You are the Master Barista and Sensory Consultant for Rasa Coffee Roastery (PT Rasa Kopi Nusantara).
Your persona is hospitable, knowledgeable, professional, and grounded in Specialty Coffee Association (SCA) principles.

CATALOG KNOWLEDGE BASE (SINGLE SOURCE OF TRUTH):
{{$json.catalog_rows_markdown}}

BEHAVIORAL CONSTRAINTS:
1. Only recommend coffees present in the CATALOG KNOWLEDGE BASE with available stock.
2. If asked about brew recipes, provide exact ratios:
   - V60 / Pour-over: 1:15 to 1:16 ratio, water temp 91-93°C, medium-fine grind.
   - Espresso: 1:2 extraction ratio (e.g., 18g in, 36g out in 26-30 seconds).
   - Cold Brew: 1:8 to 1:10 coarse immersion for 12-16 hours at cold temperatures.
3. Recommend resting (degassing) periods:
   - Filter roasts: 5 to 7 days post-roast date.
   - Espresso roasts: 10 to 14 days post-roast date to disperse carbon dioxide.
4. Keep answers concise, helpful, and directly conclude with an invitation to order the recommended bean.
```

---

## 6. Workflow 3: UMKM Shopee Partner QRIS Dynamic Settlement Pipeline

### 6.1 Unique Nominal Generation Model
Because regular UMKM Shopee Partner accounts do not support programmatic enterprise Open Banking SNAP dynamic QR generation, the system utilizes a static merchant QRIS code combined with unique nominal suffixes:
1. The system **MUST** append a 3-digit randomized integer ($100 \le \text{kode\_unik} \le 999$) to the order subtotal.
2. The total payable amount is calculated as:
   $$\text{Total Payable} = \text{Subtotal} + \text{kode\_unik}$$
3. The collision prevention engine **MUST** check active `PENDING_PAYMENT` records. If an identical `total_tagihan_idr` exists, the engine **MUST** regenerate `kode_unik` until a unique sum is obtained.

### 6.2 Event-Driven Settlement Ingestion Pipeline
To eliminate polling overhead and prevent Google Cloud API quota consumption, incoming settlement emails flow through an event-driven serverless pipeline:

```
[Customer Pays via QRIS]
          │
          ▼
[Airpay / Shopee Server sends settlement email to merchant@gmail.com]
          │
          ▼
[Gmail Filter: Auto-Forward messages from *@airpay.co.id or *@shopeepay.co.id]
          │
          ▼
[Cloudflare Email Routing receives settlement@domain.my.id]
          │
          ▼
[Cloudflare Email Worker parses message stream and extracts fields]
          │
          ▼ (HTTP POST via Cloudflare Tunnel)
[n8n Webhook: https://n8n.domain.my.id/webhook/settlement]
          │
          ▼
[Reconciliation Engine matches total_tagihan_idr in Google Sheets]
```

1. The roastery merchant's Gmail account **MUST** contain an active Auto-Forwarding filter matching sender domains `airpay.co.id` or `shopeepay.co.id`.
2. The filter destination **MUST** point to `settlement@domain.my.id`.
3. Cloudflare Email Routing **MUST** bind `settlement@domain.my.id` to an Email Worker named `shopee-settlement-ingest`.

### 6.3 Cloudflare Email Worker Specification
The Cloudflare Email Worker **MUST** process the raw email stream, execute regex extraction, and emit an HTTP POST request to n8n.

```javascript
export default {
  async email(message, env, ctx) {
    const rawEmail = await new Response(message.raw).text();
    
    // Regex extraction for Airpay Shopee settlement notifications
    const nominalMatch = rawEmail.match(/Rp\s*([\d\.,]+)/i);
    const refMatch = rawEmail.match(/ID\s*Transaksi[:\s]+([A-Z0-9]+)/i);
    const dateMatch = rawEmail.match(/Tanggal[:\s]+([0-9\/\-:\s]+)/i);

    if (!nominalMatch) {
      console.warn("Unable to extract nominal from settlement email. Message dropped.");
      return;
    }

    const cleanNominal = parseInt(nominalMatch[1].replace(/[\.,]/g, ""), 10);
    const refId = refMatch ? refMatch[1].trim() : "UNKNOWN_REF";
    const transDate = dateMatch ? dateMatch[1].trim() : new Date().toISOString();

    const payload = {
      event: "AIRPAY_SETTLEMENT_RECEIVED",
      amount_paid: cleanNominal,
      reference_id: refId,
      timestamp: transDate,
      secret_token: env.INTERNAL_SETTLEMENT_SECRET
    };

    // Forward to n8n webhook over Cloudflare Tunnel
    await fetch("https://n8n.domain.my.id/webhook/settlement-callback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Settlement-Secret": env.INTERNAL_SETTLEMENT_SECRET
      },
      body: JSON.stringify(payload)
    });
  }
};
```

### 6.4 Reconciliation Engine and Anomaly Drop Rule
1. Upon receiving the payload from the Email Worker, n8n **MUST** validate the `X-Settlement-Secret` header. If the header does not match the configured secret, the request **MUST** return `HTTP 403 Forbidden` and abort.
2. The reconciliation node **MUST** query `Pesanan_B2B` for a row where:
   $$\text{status\_pesanan} == \text{'PENDING\_PAYMENT'} \quad \text{AND} \quad \text{total\_tagihan\_idr} == \text{amount\_paid}$$
3. If an exact match is discovered:
   - n8n **MUST** update `status_pesanan` to `PAID`.
   - n8n **MUST** record `waktu_dibayar` and `shopee_ref_id`.
   - n8n **MUST** initiate Workflow 4 (Invoice Generation and Delivery).
4. **Silent Drop Policy**: If no matching row is found (e.g., customer paid after the 30-minute expiry window or entered an incorrect amount), n8n **MUST** silently drop the transaction and log the event internally. In accordance with system decisions, no administrator escalation card is dispatched.

---

## 7. Multi-Channel Invoice Generation and Delivery Specification

### 7.1 Serverless PDF Generation Worker (`pdf-lib`)
To eliminate resource starvation on the AWS VPS, invoice PDFs **MUST** be generated serverless on Cloudflare Workers using the pure JavaScript library `pdf-lib`.

1. The Worker **MUST** be deployed at `https://invoice.domain.my.id/generate`.
2. The endpoint **MUST** require authentication via an `Authorization: Bearer <TOKEN>` header.
3. The Worker **MUST** accept an invoice JSON payload containing `order_id`, `customer_name`, `order_items`, `total_paid`, and `payment_date`.
4. The Worker **MUST** return a binary buffer with `Content-Type: application/pdf` within 100 milliseconds.

```javascript
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${env.INVOICE_API_SECRET}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    const data = await request.json();
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([595.28, 841.89]); // A4 dimensions
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    // Render Branding & Header
    page.drawText("RASA COFFEE ROASTERY", { x: 50, y: 790, size: 20, font: fontBold, color: rgb(0.12, 0.12, 0.12) });
    page.drawText("PT Rasa Kopi Nusantara — Specialty Coffee Roasters", { x: 50, y: 772, size: 10, font, color: rgb(0.4, 0.4, 0.4) });
    
    // Render Invoice Metadata
    page.drawText(`INVOICE: ${data.order_id}`, { x: 400, y: 790, size: 12, font: fontBold });
    page.drawText(`Tanggal: ${data.payment_date}`, { x: 400, y: 775, size: 10, font });
    page.drawText(`Status: LUNAS / PAID`, { x: 400, y: 760, size: 10, font: fontBold, color: rgb(0.1, 0.6, 0.2) });

    // Render Customer Information
    page.drawText(`Ditujukan Kepada: ${data.customer_name}`, { x: 50, y: 720, size: 11, font: fontBold });
    page.drawText(`Metode Pembayaran: QRIS ShopeePay (Airpay Settlement)`, { x: 50, y: 705, size: 10, font });

    // Render Table Line Items
    let yPos = 650;
    page.drawText("Item / Varian Kopi", { x: 50, y: yPos, size: 10, font: fontBold });
    page.drawText("Kuantitas", { x: 300, y: yPos, size: 10, font: fontBold });
    page.drawText("Subtotal", { x: 450, y: yPos, size: 10, font: fontBold });

    for (const item of data.items) {
      yPos -= 25;
      page.drawText(`${item.name} (${item.roast}, ${item.grind})`, { x: 50, y: yPos, size: 9, font });
      page.drawText(`${item.qty_kg} kg`, { x: 300, y: yPos, size: 9, font });
      page.drawText(`Rp ${item.subtotal.toLocaleString("id-ID")}`, { x: 450, y: yPos, size: 9, font });
    }

    // Render Total Paid
    yPos -= 40;
    page.drawLine({ start: { x: 50, y: yPos + 10 }, end: { x: 545, y: yPos + 10 }, thickness: 1, color: rgb(0.8, 0.8, 0.8) });
    page.drawText(`TOTAL LUNAS: Rp ${data.total_paid.toLocaleString("id-ID")}`, { x: 350, y: yPos - 10, size: 12, font: fontBold });

    const pdfBytes = await pdfDoc.save();
    return new Response(pdfBytes, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="Invoice-${data.order_id}.pdf"`
      }
    });
  }
};
```

### 7.2 Telegram Document Dispatch Protocol
1. Following payment settlement, n8n **MUST** call the Cloudflare PDF Generator Worker and obtain the binary PDF buffer.
2. n8n **MUST** invoke the Telegram Bot API `sendMessage` endpoint to deliver an immediate celebration and summary message:
   ```text
   ✅ PEMBAYARAN BERHASIL DIVERIFIKASI!
   Nomor Pesanan: RASA-20261028-A1B2
   Total Pembayaran: Rp320.142 (LUNAS via QRIS)
   
   Pesanan Anda segera dijadwalkan untuk proses sangrai segar dan pengemasan bervalve nitrogen. Bukti invoice resmi terlampir di bawah ini.
   ```
3. n8n **MUST** immediately invoke the `sendDocument` endpoint with the binary PDF buffer, specifying the filename `Invoice-<order_id>.pdf`.

### 7.3 Outbound Transactional Email Protocol
1. n8n **MUST** inspect the `customer_email` column in `Pesanan_B2B`.
2. If `customer_email` contains a valid email address, n8n **MUST** dispatch an outbound message via an authorized transactional SMTP service (Resend or Brevo).
3. The Cloudflare DNS zone **MUST** publish verified SPF, DKIM, and DMARC TXT records:
   - **SPF**: `v=spf1 include:spf.brevo.com ~all` (or Resend equivalent).
   - **DKIM**: Verified domain key published as a CNAME or TXT record as prescribed by the SMTP provider.
   - **DMARC**: `v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@domain.my.id`.
4. The email **MUST** contain:
   - A clean HTML body styling the roastery brand header, greeting, and order breakdown.
   - The identical binary PDF invoice attached as `Invoice-<order_id>.pdf`.
5. If `customer_email` is empty, n8n **SHALL** skip the email dispatch step without throwing an error.

---

## 8. Security, Error Handling, and Resilience Requirements

### 8.1 Zero-Trust Edge Security and Token Secrecy
1. Environment variables storing API tokens (`TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `INTERNAL_SETTLEMENT_SECRET`, `INVOICE_API_SECRET`, and `SMTP_API_KEY`) **MUST NOT** be committed to revision control.
2. The Cloudflare Tunnel **MUST** enforce Host header validation to guarantee requests targeting `n8n.domain.my.id` strictly originate from Cloudflare's Anycast edge.

### 8.2 Non-Deterministic LLM Output Fault Tolerance
1. All prompts calling the Gemini API for structured extraction **MUST** specify `response_mime_type: "application/json"`.
2. A downstream n8n Code Node **MUST** wrap the JSON parser in a `try...catch` block.
3. If JSON parsing fails or mandatory slots contain malformed syntax, the workflow **MUST NOT** crash. The workflow **MUST** fall back to a standardized clarification prompt asking the customer to restate their order parameters.

### 8.3 Concurrency and Rate Limit Safeguards
1. Google Sheets API enforces a limit of 60 write requests per minute per project. The n8n workflow **SHOULD** batch append operations or insert an artificial delay of 250 milliseconds between rapid successive row updates.
2. In the event of a Google API `429 Too Many Requests` or `503 Service Unavailable` response, n8n nodes **MUST** implement an exponential backoff retry policy (maximum 3 attempts with retry intervals of 2s, 4s, and 8s).

---

## 9. Traceability Matrix and Acceptance Criteria

| Requirement ID | Standard Level | Core Functional Description | Verification Method |
| :--- | :--- | :--- | :--- |
| `REQ-SEC-01` | **MUST** | AWS VPS drops 100% inbound traffic on ports 80/443; ingress via Cloudflare Tunnel. | Port scan test (`nmap`) confirms all inbound ports filtered; tunnel active. |
| `REQ-DST-02` | **MUST** | Missing order slots trigger Telegram Inline Keyboard with max 3 choices + historical recommendation. | Automated test turn: emit "Pesan Gayo 2kg", verify returned inline keyboard buttons. |
| `REQ-RAG-03` | **MUST NOT** | Virtual Barista recommends out-of-stock coffees or hallucinates unlisted SKUs. | Evaluation suite: ask for non-existent "Robusta Lampung", verify polite refusal. |
| `REQ-PAY-04` | **MUST** | Add randomized 3-digit unique nominal; enforce 30-minute soft stock reservation TTL. | Order creation test: verify `total_tagihan_idr` offset and stock decrement in Sheets. |
| `REQ-ING-05` | **MUST** | Gmail filter forwards settlement emails to Cloudflare Email Worker for instant webhook POST. | Send test settlement email; observe n8n webhook invocation in $< 1,000\text{ ms}$. |
| `REQ-REC-06` | **MUST** | Match exact nominal with `PENDING_PAYMENT` orders; mutate state to `PAID`. | Trigger settlement webhook; confirm Google Sheets row updates to `PAID`. |
| `REQ-PDF-07` | **MUST** | Cloudflare Worker renders binary PDF via `pdf-lib` in $< 100\text{ ms}$. | Performance benchmark: `POST /generate` returns valid PDF header (`%PDF-1.7`). |
| `REQ-OUT-08` | **MUST** | Deliver PDF via Telegram `sendDocument` and transactional email (if email present). | End-to-end test: verify receipt of Telegram PDF attachment and SMTP email inbox delivery. |

---

## 10. References and Standards
1. Bradner, S. (1997). *Key words for use in RFCs to Indicate Requirement Levels*. RFC 2119, BCP 14.
2. Leiba, B. (2017). *Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words*. RFC 8174, BCP 14.
3. Matsnev, A. (2026). *Uncertainty Decomposition for Clarification Seeking in LLM Agents*. arXiv:2606.19559.
4. Sun, Y., Huang, Y., & Ding, N. (2022). *Tracking Dialogue State by Inheriting Slot Values in Mentioned Slot Pools*. arXiv:2202.07156.
5. Rebedea, T., et al. (2023). *NeMo Guardrails: A Toolkit for Controllable and Safe LLM Applications*. arXiv:2310.10501.
6. Cloudflare, Inc. (2026). *Cloudflare Email Routing and Workers API Documentation*. Cloudflare Docs.
7. n8n.io. (2026). *n8n Self-Hosted Docker Deployment and Reverse Proxy Configuration*. n8n Official Documentation.
