# C4 Level 3: Component Views

Detailed component breakdown for each deployable service (`hermes/`, `workers/`, and `workflows/`).

---

## 1. Hermes Cognitive Co-Processor (`hermes/`)

Runs `nousresearch/hermes-agent:v0.23.6` (`gateway run` on `:8642`) with 11 host/external toolsets disabled (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`).

<img src="../assets/diagrams/c4-l3-hermes-components.svg" alt="C4 L3 Hermes Components" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    N8N["n8n Gateway<br/>WF-02 / WF-08"]

    subgraph HermesContainer["hermes-agent:v0.23.6 (:8642)"]
        Gateway["Gateway Server<br/>Bearer Auth"]:::focal
        Terroir["Plugin: rkb_terroir<br/>Fail-closed Guard"]
        Catalog["Plugin: rkb_catalog<br/>Stock & UX Check"]
        Wiki["Plugin: rkb_wiki<br/>FTS5 Knowledge"]
        Memory["Plugin: rkb_memory<br/>WAL + FTS5 Store"]
        ExaMCP["MCP: exa<br/>Web Search Tool"]
    end

    Redis[("Redis 7.2<br/>Catalog & Stock")]
    Router["LLM Router<br/>9router / ClassAI"]

    N8N -->|"Chat API"| Gateway
    Gateway -->|"Pre/Post Hook"| Terroir
    Terroir -->|"Validate SKU"| Catalog
    Terroir -->|"Search KB"| Wiki
    Terroir -->|"Session Mem"| Memory
    Catalog -->|"MGET / GET"| Redis
    Gateway <-->|"OpenAI Wire"| Router
    Gateway -.->|"Web Search"| ExaMCP

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Hermes Plugins & Boundaries

| Component | Hooks / Tools / Storage | Boundaries & Parameters |
| :--- | :--- | :--- |
| **Gateway Server** | `POST /v1/chat/completions` | `Bearer API_SERVER_KEY`, `Header: X-Hermes-Session-Id` |
| **Plugin: `rkb_terroir`** | `pre_llm_call` & `pre_tool_call` | 14 Forbidden Origins + `ALLOWED_SKUS` fail-closed guard |
| **Plugin: `rkb_catalog`** | `MGET/GET` (`cache:katalog_kopi`, `stock:{sku}`) | `validate_rkb_ux` enforces max 40 chars / 64 bytes |
| **Plugin: `rkb_wiki`** | `rkb_search_wiki` (SQLite FTS5) | `/opt/rkb-hermes/knowledge/wiki.db` |
| **Plugin: `rkb_memory`** | SQLite WAL + FTS5 (`rkb_memory.db`) | Isolated by `(chat_id, epoch)` |
| **MCP: `exa`** | `web_search_exa` only | 11 host/external toolsets disabled |

---

## 2. Cloudflare Workers (`workers/`)

Three independent TypeScript Workers deployed to Cloudflare V8 isolates (`128 MB` memory limit):

<img src="../assets/diagrams/c4-l3-workers-components.svg" alt="C4 L3 Workers Components" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart LR
    N8NCall["n8n Gateway<br/>WF-07 & WF-05"]:::focal
    CFMail["CF Email Routing<br/>Deferred EOD"]

    subgraph QRIS["rkb-qris-worker"]
        QAuth["Auth Guard<br/>Secret Check"]
        QMutate["EMVCo Mutator<br/>Dynamic QRIS"]
    end

    subgraph PDF["rkb-pdf-worker"]
        PAuth["Auth Guard<br/>Bearer Token"]
        PSanitize["WinAnsi Sanitizer<br/>Text Cleanup"]
        PCompile["PDF Compiler<br/>A4 + LUNAS"]
    end

    subgraph Email["rkb-email-ingest (Deferred)"]
        EGuard["Domain & MIME<br/>Guard + 512KB"]
        EPost["Webhook Relay<br/>POST Settlement"]
    end

    N8NCall -->|"WF-07 QRIS"| QAuth --> QMutate
    N8NCall -->|"WF-05 PDF"| PAuth --> PSanitize --> PCompile
    CFMail -.->|"EOD Email"| EGuard --> EPost

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Workers Component Reference

| Worker / Path | Auth / Guard | Core Pipeline & Technical Specs |
| :--- | :--- | :--- |
| **`rkb-qris-worker`** (`src/qris/`) | `X-Settlement-Secret` (`timingSafeEqual`) | EMVCo mutator: Tag `01` (`010212`), Tag `54` (Amount), Tag `63` (`CRC-16/CCITT-FALSE`) |
| **`rkb-pdf-worker`** (`src/pdf/`) | `Bearer INVOICE_API_SECRET` | `sanitize.ts` (WinAnsi) -> `compile.ts` (`pdf-lib` Standard 14 Fonts + `LUNAS` watermark) |
| **`rkb-email-ingest-worker`** (`src/email-ingest/`, Deferred EOD) | Sender domain guard (`shopee.co.id`, `shopeepay.co.id`, `airpay.co.id`) | `parser.ts` (`postal-mime`, 512 KB stream cap) -> `handler.ts` (`POST SETTLEMENT_WEBHOOK_URL`) |

---

## 3. n8n Workflows (`workflows/`)

Eight modular workflows (`<= 25` nodes each, `active: false` in Git) coordinating all ingress, state transitions, and fulfillment:

<img src="../assets/diagrams/c4-l3-workflows-components.svg" alt="C4 L3 Workflows Components" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Ingress["Ingress & Intake"]
        WF01["WF-01: TG Ingress<br/>Fast-Ack <50ms"]:::focal
        WF02["WF-02: Intake<br/>3-Tier CB & LLM"]:::focal
    end

    subgraph CatalogOutreach["Catalog & Outreach"]
        WF03["WF-03: Catalog<br/>Sheets Sync"]
        WF08["WF-08: Outreach<br/>Proactive Ping"]
    end

    subgraph Transactional["Checkout, Settlement & Delivery"]
        WF07["WF-07: Checkout<br/>Stock & QRIS"]
        WF06["WF-06: Rollback<br/>Expiry & Cancel"]
        WF04["WF-04: Settlement<br/>Match & PAID"]
        WF05["WF-05: Delivery<br/>PDF & Email"]
    end

    WF01 -->|"Execute"| WF02
    WF02 -->|"Checkout"| WF07
    WF02 -->|"Cancel"| WF06
    WF04 -->|"Matched PAID"| WF05

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Workflow Inventory

| Workflow | Nodes | Trigger / Webhook / Cron | Responsibilities & Scripts / Workers |
| :--- | :--- | :--- | :--- |
| **WF-01: Telegram Fast-Acknowledge Ingress** | 15 | `POST /webhook/tg` | `idemp:tg:*` Redis lock -> `200 OK` -> Execute `WF-02` |
| **WF-02: Conversational Intake & 3-Tier CB** | 25 | Executed by `WF-01` | `/start`, `/menu`, 3-step form, 3-btn confirm, Hermes chat, `checkout:confirm` -> `WF-07`, `cancel:*` -> `WF-06` |
| **WF-03: Refresh Catalog** | 23 | `4m` cron + `POST /webhook/refresh_catalog` | Syncs Google Sheets `Katalog_Kopi` into Redis cache |
| **WF-04: Settlement Matching** | 14 | `POST /webhook/settlement-matching` | Matches payment code & transitions order to `PAID` -> triggers `WF-05` |
| **WF-05: Multi-Channel Delivery** | 22 | Triggered by `WF-04` | Calls `rkb-pdf-worker` -> Telegram `sendDocument` + Resend SMTP |
| **WF-06: Expiry & Cancellation Rollback** | 25 | `60s` cron + `/webhook/cancel-order` | Executes `rollback_order.lua` to restore stock & release payment code |
| **WF-07: Checkout & QRIS** | 22 | Triggered by `WF-02` | `reserve_stock.lua` + `alloc_paycode.lua` + `rkb-qris-worker` |
| **WF-08: Proactive Outreach** | 17 | `5m` cron | `outreach_cap.lua` + Hermes proactive outreach |
