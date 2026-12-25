# C4 System Context & Container Views

All diagrams use standard Mermaid `flowchart` and `subgraph` syntax compatible with both **GitHub** and **`obsidianmd/pele`**.

---

## 1. C4 Level 1: System Context

Shows how **RKB Chatbot** interacts with customers, roastery operators, payment notifications, and external SaaS APIs.

<img src="../assets/diagrams/c4-l1-system-context.svg" alt="C4 L1 System Context" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/c4-l1-system-context.json`_

```mermaid
flowchart LR
    Customer["Customer<br/>Retail & B2B Buyer"]
    Barista["Barista / Admin<br/>Catalogue & Ops Fallback"]

    subgraph RKBSystem["RKB Chatbot System"]
        Platform["rkb-chatbot<br/>Bot, Commerce, QRIS & PDF"]:::focal
    end

    TG["Telegram Bot API<br/>Chat & Inline UI"]
    POS["MacroDroid POS<br/>Shopee Push Relay"]
    Sheets["Google Sheets<br/>Catalogue & Order Ledger"]
    LLM["Cloud LLM Router<br/>9router / ClassAI"]
    SMTP["Resend API<br/>B2B Invoice Email"]
    Exa["Exa Search MCP<br/>Optional Web Search"]

    Customer -->|"Telegram Chat"| TG
    TG <-->|"Webhook / Polling"| Platform
    Barista -->|"Edit SKUs"| Sheets
    Barista -->|"Manual /settle"| TG
    POS -->|"Settlement"| Platform
    Platform <-->|"SKU & Orders"| Sheets
    Platform <-->|"LLM API"| LLM
    Platform -->|"Email API"| SMTP
    Platform -.->|"Web Search"| Exa

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### System Actors & Integrations

| Actor / System | Role | Protocol / Endpoint / Details |
| :--- | :--- | :--- |
| **Customer** | Retail & B2B coffee buyer | Telegram commands: `Chat`, `/menu`, `/order`, `/status`, `/batal`, `/reset_preferensi` |
| **Barista / Admin** | Roastery ops & fallback | Updates `Katalog_Kopi`; manual `/settle` confirmation via `ADMIN_CHAT_ID` |
| **rkb-chatbot** | Core platform | `bot/` Telegram gateway, `hermes` consultation, `n8n` orchestration, dynamic QRIS, and A4 PDF invoicing |
| **Telegram Bot API** | Messaging & inline UI | `HTTPS Webhook` (`POST /webhook/tg`) or long polling (`BOT_MODE=polling\|webhook`) |
| **MacroDroid POS** | Android payment relay | Forwards Shopee Partner push notifications to `POST /webhook/settlement-matching` |
| **Google Sheets** | SSOT & ledger | Read `Katalog_Kopi` (SSOT), write `Pesanan_B2B` (ledger) |
| **Cloud LLM Router** | Inference router | `9router` (Dev/Pre-Prod, `ROUTER_MODEL`) / `ClassAI` (Prod) via `POST /v1/chat/completions` |
| **Resend API** | Transactional email | DKIM/SPF B2B invoice PDF delivery (`SMTP_API_URL`) |
| **Exa Search MCP** | Optional web search | Grounded lookup via `web_search_exa` |

---

## 2. C4 Level 2: Container View

Shows the runtime containers, edge workers, datastores, and network boundaries (`rkb_internal` `172.28.10.0/24` vs Cloudflare Edge). `bot/` (`rkb-bot-dev` / `rkb-bot-preprod` / `rkb-bot-prod`, `:3000`) sits in front of `n8n` and `hermes:8642` as the Telegram ingress gateway, using `HERMES_TIMEOUT_MS=90000` (`60000` `bot/` default) and the `cb:state:hermes` Redis circuit breaker (`cb:failures:hermes` `300s` TTL).

<img src="../assets/diagrams/c4-l2-container-architecture.svg" alt="C4 L2 Container Architecture" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/c4-l2-container-architecture.json`_

```mermaid
flowchart LR
    subgraph WAN["Public Internet"]
        TGAPI["Telegram Bot API<br/>Chat & Inline UI"]
        POS["MacroDroid POS<br/>Payment Webhooks"]
        GSheets["Google Sheets<br/>Catalogue & Ledger"]
        ExtAPIs["LLM & Email APIs<br/>9router, ClassAI, Resend"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        Tunnel["cloudflared<br/>QUIC Ingress"]
        CFWorkers["CF Workers<br/>QRIS, PDF & Email"]
    end

    subgraph InternalNet["Docker: rkb_internal"]
        Bot["bot Gateway<br/>grammY + Bun (:3000)"]:::focal
        N8N["n8n Orchestrator<br/>WF-01..WF-08 (:5678)"]:::focal
        N8NRunners["n8n Task Runners<br/>JS & Python (:5680)"]
        Hermes["hermes-agent<br/>Co-Processor (:8642)"]
        Redis[("Redis 7.2<br/>AOF, noeviction")]
    end

    TGAPI -->|"Webhook / Polling"| Tunnel
    Tunnel -->|"HTTP :3000"| Bot
    POS -->|"Settlement"| Tunnel
    Tunnel -->|"/webhook/settlement-matching"| N8N

    Bot <-->|"Bot API"| TGAPI
    Bot <-->|"Idemp/Draft/CB"| Redis
    Bot -->|"Chat API 90s"| Hermes
    Bot -->|"Checkout/Cancel"| N8N

    N8N <-->|"External Runners"| N8NRunners
    N8N <-->|"Lua CAS"| Redis
    N8N -->|"Outreach API"| Hermes
    Hermes <-->|"MGET Cache"| Redis
    Hermes <-->|"OpenAI Wire"| ExtAPIs

    N8N -->|"QRIS & PDF"| CFWorkers
    CFWorkers -.->|"EOD Settle"| N8N
    N8N <-->|"RO / Ledger"| GSheets
    N8N -->|"Bot API"| TGAPI
    N8N -->|"Resend API"| ExtAPIs

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Container Responsibilities

| Container / Service | Network / Runtime | Responsibilities & Key Interfaces |
| :--- | :--- | :--- |
| **bot Gateway (`:3000`)** | `rkb_internal` + `rkb_preprod_egress` / `rkb_dev_net` | `rkb-bot-dev` / `rkb-bot-preprod` / `rkb-bot-prod` (`BOT_MODE=polling\|webhook`): owns `/webhook/tg`, `GET /health`, `idemp:tg:*`, `draft:{chatId}`, `rkb:epoch:{chatId}`, `rkb:last_active:{chatId}`, HTML templates, `cb:state:hermes` circuit breaker (`cb:failures:hermes` `300s` TTL, `HERMES_TIMEOUT_MS=90000` Compose / `60000` default), and calls `hermes:8642` + `n8n:5678` |
| **n8n Orchestrator (`:5678`)** | `rkb_internal` + `rkb_preprod_egress` | Runs `WF-01`..`WF-08` (`n8nio/n8n:3.6.8`, `N8N_RUNNERS_MODE=external`): checkout (`WF-07`), settlement (`WF-04`), PDF/email delivery (`WF-05`), expiry/cancel rollback (`WF-06`), Sheets catalogue sync (`WF-03`), outreach (`WF-08`) |
| **n8n Task Runners (`:5680`)** | `rkb_internal` (`n8nio/runners:3.6.8`) | External JS + Python runner sidecar (`0.50 CPU / 512M`, `/healthz`, `n8n/n8n-task-runners.json`) authenticated via `N8N_RUNNERS_AUTH_TOKEN` |
| **hermes-agent (`:8642`)** | `rkb_internal` (+ `rkb_preprod_egress` in preprod) | Cognitive co-processor + SQLite (`rkb_memory.db`, `wiki.db`); reads `MGET` catalogue/stock cache from Redis; calls `9router` (`ROUTER_MODEL`) or `ClassAI` |
| **Redis 7.2 (`:6379`)** | `rkb_internal` (`AOF, noeviction`) | Atomic Lua CAS stock reservation, finite Redlock mutexes, payment code `ZSET`, `cb:state:hermes`, `cb:failures:hermes` (`300s` TTL), `rkb:epoch:{chatId}`, `rkb:last_active:{chatId}`, `idemp:*`, `draft:{chatId}`, catalogue cache |
| **cloudflared (QUIC)** | Cloudflare Edge | Outbound QUIC ingress tunnel routing `/webhook/tg` -> `bot:3000` and `/webhook/settlement-matching` -> `n8n:5678` |
| **CF Workers (128 MB V8)** | Cloudflare Edge | `rkb-qris-worker` (`qris.rkb-chatbot-hobby.my.id`, `X-Settlement-Secret`), `rkb-pdf-worker` (`pdf.rkb-chatbot-hobby.my.id`, `Bearer INVOICE_API_SECRET`), `rkb-email-ingest-worker` (EOD settlement audit); production sets `workers_dev: false` |
| **Google Sheets API** | Public Internet | Read-only Service Account JSON (`Katalog_Kopi`) & order ledger writes (`Pesanan_B2B`) |
| **LLM & Email APIs** | Public Internet | `9router` (`ROUTER_MODEL`) / `ClassAI` (`OpenAI Wire`) & `Resend` (`POST /emails`) |
