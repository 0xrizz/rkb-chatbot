# 01 - System Topology & Zero-Trust Ingress Architecture

**Specification Reference**: [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) Section 4  
**Target Enterprise**: RKB Roastery (Rumah Kopi Banjarsengon)  
**Renderer Compatibility**: Obsidian Pele / Mermaid Standard (`flowchart TD`)  

---

## Architecture Overview

The RKB Roastery chatbot ecosystem enforces a **Zero-Trust Network Access (ZTNA)** model. The private host running the containerized n8n workflow engine exposes **zero public inbound ports** (ports 80, 443, and 5678 are dropped at the packet filter level). Ingress is mediated exclusively through persistent, encrypted outbound Cloudflare Tunnels (`cloudflared`). Heavy computational tasks (cryptographic EMVCo QRIS mutation and serverless binary PDF rendering) are offloaded to Cloudflare Workers at the edge.

```mermaid
flowchart TD
    subgraph Client_Layer["1. Client Layer"]
        User["Customer / Telegram Client"]
    end

    subgraph Edge_Routing["2. Cloudflare Edge Layer (*.domain.tld)"]
        CF_Edge["Cloudflare Edge Anycast DNS / WAF / Full Strict SSL"]
        CF_Email_Routing["Cloudflare Email Routing (settlement@domain.tld)"]
    end

    subgraph Edge_Workers["3. Serverless Edge Workers"]
        QRIS_Worker["QRIS Generator Worker\nPOST /qris/generate\nEMVCo Mutation & CRC16"]
        Email_Worker["Email Parser Worker\nRegex Extraction & Webhook POST"]
        PDF_Worker["PDF Generator Worker\npdf-lib Binary Renderer\nInvoice Generator"]
    end

    subgraph VPS_Runtime["4. Private VPS Runtime (Zero Inbound Ports)"]
        Tunnel_Client["cloudflared Daemon\nOutbound Port 7844 QUIC/H2"]
        N8N_Engine["n8n Workflow Engine (Docker Container)\nN8N_PROXY_HOPS=1\nWindow Buffer Memory K=4\n15-Min Idempotency Filter"]
    end

    subgraph Datastores_External["5. External APIs & Datastores"]
        GSheets["Google Sheets API\nTab: Katalog_Kopi (SSOT)\nTab: Pesanan_B2B (Ledger)"]
        Gemini_API["Google AI Studio (Gemini API)\nStructured JSON Outputs (Temp 0.0)\nBarista RKB Domain Guardrails"]
        Telegram_API["Telegram Bot API\nWebhook Gateway & Outbound Dispatch"]
        Shopee_Merchant["Shopee Partner / Airpay\nStatic Merchant QRIS\nSettlement Notification Email"]
        SMTP_Relay["Transactional SMTP Relay\nResend / Brevo\nSPF, DKIM, DMARC Verified"]
    end

    %% Ingress and Egress Flows
    User <-->|"Telegram Updates & Messages"| Telegram_API
    Telegram_API -->|"Webhook Ingress (< 1000ms)"| CF_Edge
    CF_Edge -->|"Encrypted Outbound Tunnel"| Tunnel_Client
    Tunnel_Client -->|"Local Proxy (Port 5678)"| N8N_Engine

    %% AI & Data Pipeline
    N8N_Engine <-->|"Intent & Slot Extraction"| Gemini_API
    N8N_Engine <-->|"Inventory & Ledger Read/Write"| GSheets

    %% QRIS Edge Offload
    N8N_Engine -->|"POST /qris/generate"| QRIS_Worker
    QRIS_Worker -->|"PNG Binary Buffer (< 100ms)"| N8N_Engine
    N8N_Engine -->|"sendPhoto (Dynamic QRIS)"| Telegram_API

    %% Settlement Ingestion
    Shopee_Merchant -->|"Settlement Email"| CF_Email_Routing
    CF_Email_Routing -->|"Forward Stream"| Email_Worker
    Email_Worker -->|"POST /webhook/settlement-callback"| CF_Edge

    %% Invoicing Pipeline
    N8N_Engine -->|"Order Metadata"| PDF_Worker
    PDF_Worker -->|"PDF Binary Buffer (< 200ms)"| N8N_Engine
    N8N_Engine -->|"sendDocument (Invoice PDF)"| Telegram_API
    N8N_Engine -->|"Transactional Email"| SMTP_Relay
    SMTP_Relay -->|"Delivered PDF Attachment"| User
```

---

## Component Invariants

1. **Zero Open Ports**: The VPS security group drops all incoming packets from `0.0.0.0/0`. Only established outbound states via `cloudflared` are permitted.
2. **Reverse Proxy Configuration**: The environment variable `N8N_PROXY_HOPS=1` ensures n8n reads the true client IP from `CF-Connecting-IP`.
3. **Synchronous Acknowledgement**: Telegram webhooks must be acknowledged with `HTTP 200 OK` within 1,000 ms to eliminate retry loops.
4. **Idempotency Guarantee**: A 15-minute TTL cache inspects `update_id` to ensure duplicate Telegram payloads are silently discarded.
