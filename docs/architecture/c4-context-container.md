# C4 System Context & Container Views

All diagrams use standard Mermaid `flowchart` and `subgraph` syntax compatible with both **GitHub** and **`obsidianmd/pele`**.

---

## 1. C4 Level 1: System Context

Shows how **RKB Chatbot** interacts with customers, roastery operators, payment notifications, and external SaaS APIs.

<img src="../assets/diagrams/c4-l1-system-context.svg" alt="C4 L1 System Context" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    Customer["Customer (Retail / B2B)<br/>Orders coffee & asks brew advice via Telegram"]
    Barista["Barista / Admin (Ops)<br/>Manages Katalog_Kopi & manual settlement fallback"]

    subgraph RKBSystem["RKB Chatbot System"]
        Platform["rkb-chatbot<br/>Conversational Commerce, QRIS & Invoicing"]
    end

    TG["Telegram Bot API<br/>Messaging & Inline Keyboards"]
    POS["MacroDroid Android POS<br/>Forwards Shopee Partner push notifications"]
    Sheets["Google Sheets<br/>Katalog_Kopi (SSOT) & Pesanan_B2B (Ledger)"]
    LLM["Cloud LLM Router<br/>9router (Dev/Pre-Prod) / ClassAI (Prod)"]
    SMTP["SMTP Relay (Resend)<br/>DKIM/SPF B2B Invoice Email"]
    Exa["Exa Search MCP<br/>Optional grounded web search"]

    Customer -->|"Chat, /menu, /status, /batal"| TG
    TG <-->|"HTTPS Webhook / Bot API"| Platform
    Barista -->|"Updates SKUs & stock"| Sheets
    Barista -->|"Manual confirm (ADMIN_CHAT_ID)"| TG
    POS -->|"POST /webhook/settlement-matching"| Platform
    Platform <-->|"Read Katalog / Write Pesanan_B2B"| Sheets
    Platform <-->|"POST /v1/chat/completions"| LLM
    Platform -->|"Transactional PDF Email"| SMTP
    Platform -.->|"web_search_exa"| Exa
```

</details>

---

## 2. C4 Level 2: Container View

Shows the runtime containers, edge workers, datastores, and network boundaries (`rkb_internal` `172.28.10.0/24` vs Cloudflare Edge).

<img src="../assets/diagrams/c4-l2-container-architecture.svg" alt="C4 L2 Container Architecture" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart LR
    subgraph WAN["Public Internet"]
        TGAPI["Telegram Bot API"]
        MacroDroid["MacroDroid POS"]
        GSheets["Google Sheets API"]
        LLMRouter["9router / ClassAI Router"]
        Resend["Resend SMTP API"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        Tunnel["cloudflared (QUIC UDP/7844)"]
        QRISWorker["rkb-qris-worker<br/>V8 Isolate (128 MB)<br/>POST /qris/generate"]
        PDFWorker["rkb-pdf-worker<br/>V8 Isolate (128 MB)<br/>POST /invoice/generate"]
        EmailWorker["rkb-email-ingest-worker<br/>Deferred EOD Audit<br/>email() + postal-mime"]
    end

    subgraph InternalNet["Docker Bridge: rkb_internal (172.28.10.0/24)"]
        N8N["n8n Gateway (1024M, :5678)<br/>WF-01..WF-08 Orchestrator"]
        Hermes["hermes-agent v0.23.6 (1024M, :8642)<br/>Cognitive Co-Processor + SQLite WAL"]
        Redis["Redis 7.2 Alpine (128M, :6379)<br/>appendonly yes, noeviction"]
    end

    TGAPI -->|"POST /webhook/tg"| Tunnel
    MacroDroid -->|"POST /webhook/settlement-matching"| Tunnel
    EmailWorker -.->|"EOD Settlement POST"| Tunnel
    Tunnel -->|"http://n8n:5678"| N8N

    N8N <-->|"Lua CAS, Redlock, Cache"| Redis
    N8N -->|"POST /v1/chat/completions"| Hermes
    Hermes <-->|"MGET stock:{sku}, cache:katalog_kopi"| Redis
    Hermes <-->|"OpenAI Wire"| LLMRouter

    N8N -->|"X-Settlement-Secret"| QRISWorker
    N8N -->|"Bearer INVOICE_API_SECRET"| PDFWorker
    N8N <-->|"Service Account JSON (RO mount)"| GSheets
    N8N -->|"sendMessage / sendPhoto / sendDocument"| TGAPI
    N8N -->|"POST /emails"| Resend
```

</details>
