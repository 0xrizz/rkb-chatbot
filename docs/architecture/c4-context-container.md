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
    Customer["Customer<br/>Retail & B2B Buyer"]
    Barista["Barista / Admin<br/>Catalog & Ops Fallback"]

    subgraph RKBSystem["RKB Chatbot System"]
        Platform["rkb-chatbot<br/>Commerce, QRIS & PDF"]:::focal
    end

    TG["Telegram Bot API<br/>Chat & Inline UI"]
    POS["MacroDroid POS<br/>Shopee Push Relay"]
    Sheets["Google Sheets<br/>Catalog & Order Ledger"]
    LLM["Cloud LLM Router<br/>9router / ClassAI"]
    SMTP["Resend SMTP<br/>B2B Invoice Email"]
    Exa["Exa Search MCP<br/>Optional Web Search"]

    Customer -->|"Telegram Chat"| TG
    TG <-->|"HTTPS Webhook"| Platform
    Barista -->|"Edit SKUs"| Sheets
    Barista -->|"Manual Confirm"| TG
    POS -->|"Settlement"| Platform
    Platform <-->|"SKU & Orders"| Sheets
    Platform <-->|"LLM API"| LLM
    Platform -->|"Email SMTP"| SMTP
    Platform -.->|"Web Search"| Exa

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### System Actors & Integrations

| Actor / System | Role | Protocol / Endpoint / Details |
| :--- | :--- | :--- |
| **Customer** | Retail & B2B coffee buyer | Telegram commands: `Chat`, `/menu`, `/status`, `/batal` |
| **Barista / Admin** | Roastery ops & fallback | Updates `Katalog_Kopi`; manual confirm via `ADMIN_CHAT_ID` |
| **rkb-chatbot** | Core platform | Conversational commerce, dynamic QRIS, and A4 PDF invoicing |
| **Telegram Bot API** | Messaging & inline UI | `HTTPS Webhook / Bot API` |
| **MacroDroid POS** | Android payment relay | Forwards Shopee Partner push notifications to `POST /webhook/settlement-matching` |
| **Google Sheets** | SSOT & ledger | Read `Katalog_Kopi` (SSOT), write `Pesanan_B2B` (ledger) |
| **Cloud LLM Router** | Inference router | `9router` (Dev/Pre-Prod) / `ClassAI` (Prod) via `POST /v1/chat/completions` |
| **Resend SMTP** | Transactional email | DKIM/SPF B2B invoice PDF delivery |
| **Exa Search MCP** | Optional web search | Grounded lookup via `web_search_exa` |

---

## 2. C4 Level 2: Container View

Shows the runtime containers, edge workers, datastores, and network boundaries (`rkb_internal` `172.28.10.0/24` vs Cloudflare Edge).

<img src="../assets/diagrams/c4-l2-container-architecture.svg" alt="C4 L2 Container Architecture" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph WAN["Public Internet"]
        TGAPI["Telegram Bot API<br/>Chat & Inline UI"]
        POS["MacroDroid POS<br/>Payment Webhooks"]
        GSheets["Google Sheets<br/>Catalog & Ledger"]
        ExtAPIs["LLM & SMTP APIs<br/>9router, ClassAI, Resend"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        Tunnel["cloudflared<br/>QUIC Ingress"]
        CFWorkers["CF Workers<br/>QRIS & PDF Isolates"]
    end

    subgraph InternalNet["Docker: rkb_internal"]
        N8N["n8n Gateway<br/>WF-01..WF-08 (:5678)"]:::focal
        Hermes["hermes-agent<br/>Co-Processor (:8642)"]:::focal
        Redis[("Redis 7.2<br/>AOF, noeviction")]
    end

    TGAPI -->|"Webhook POST"| Tunnel
    POS -->|"Settlement"| Tunnel
    Tunnel -->|"HTTP :5678"| N8N

    N8N <-->|"Lua CAS"| Redis
    N8N -->|"Chat API"| Hermes
    Hermes <-->|"MGET Cache"| Redis
    Hermes <-->|"OpenAI Wire"| ExtAPIs

    N8N -->|"QRIS & PDF"| CFWorkers
    N8N <-->|"RO / Ledger"| GSheets
    N8N -->|"Bot API"| TGAPI
    N8N -->|"SMTP API"| ExtAPIs

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Container Responsibilities

| Container / Service | Network / Runtime | Responsibilities & Key Interfaces |
| :--- | :--- | :--- |
| **n8n Gateway (`:5678`)** | `rkb_internal` (`172.28.10.0/24`) | Orchestrates `WF-01`..`WF-08`, `POST /v1/chat/completions` to Hermes, `Bot API Media/Text`, `POST /emails` to Resend |
| **hermes-agent (`:8642`)** | `rkb_internal` (`172.28.10.0/24`) | Cognitive co-processor + SQLite (`rkb_memory.db`, `wiki.db`); reads `MGET stock / katalog cache` from Redis; calls `9router / ClassAI` |
| **Redis 7.2 (`:6379`)** | `rkb_internal` (`AOF, noeviction`) | Atomic Lua CAS stock reservation, finite Redlock mutexes, payment code ZSET, catalog cache |
| **cloudflared (QUIC)** | Cloudflare Edge | Ingress tunnel for `POST /webhook/tg` and `Settlement Webhook POST` -> `http://n8n:5678` |
| **CF Workers (128 MB V8)** | Cloudflare Edge | `rkb-qris-worker` (`X-Settlement-Secret`), `rkb-pdf-worker` (`Bearer INVOICE_SECRET`); `rkb-email-ingest` deferred EOD audit |
| **Google Sheets API** | Public Internet | Read-only Service Account JSON (`Katalog_Kopi`) & order ledger writes (`Pesanan_B2B`) |
| **LLM & SMTP APIs** | Public Internet | `9router` / `ClassAI` (`OpenAI Wire`) & `Resend` (`POST /emails`) |
