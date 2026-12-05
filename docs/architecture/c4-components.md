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
    N8N["n8n (WF-02 / WF-08)<br/>POST /v1/chat/completions<br/>Header: X-Hermes-Session-Id"]

    subgraph HermesContainer["hermes-agent:v0.23.6 (:8642)"]
        Gateway["Gateway API Server<br/>Bearer API_SERVER_KEY"]
        Terroir["Plugin: rkb_terroir<br/>pre_llm_call & pre_tool_call hooks<br/>14 Forbidden Origins + ALLOWED_SKUS"]
        Catalog["Plugin: rkb_catalog<br/>Reads cache:katalog_kopi + stock:{sku}<br/>validate_rkb_ux (max 40c / 64B)"]
        Wiki["Plugin: rkb_wiki<br/>rkb_search_wiki (SQLite FTS5)<br/>/opt/rkb-hermes/knowledge/wiki.db"]
        Memory["Plugin: rkb_memory<br/>SQLite WAL + FTS5 (rkb_memory.db)<br/>Isolated by (chat_id, epoch)"]
        ExaMCP["MCP: exa<br/>web_search_exa only"]
    end

    Redis[("Redis 7.2<br/>cache:katalog_kopi<br/>stock:{sku}")]
    Router["LLM Router<br/>9router / ClassAI"]

    N8N --> Gateway
    Gateway --> Terroir
    Terroir --> Catalog
    Terroir --> Wiki
    Terroir --> Memory
    Catalog -->|"Read-Only MGET/GET"| Redis
    Gateway <-->|"OpenAI Chat Completions"| Router
    Gateway -.->|"web_search_exa"| ExaMCP
```

</details>

---

## 2. Cloudflare Workers (`workers/`)

Three independent TypeScript Workers deployed to Cloudflare V8 isolates (`128 MB` memory limit):

<img src="../assets/diagrams/c4-l3-workers-components.svg" alt="C4 L3 Workers Components" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart LR
    subgraph QRIS["rkb-qris-worker (src/qris/)"]
        QAuth["Auth Guard<br/>X-Settlement-Secret (timingSafeEqual)"]
        QMutate["EMVCo Mutator<br/>Tag 01 (010212), Tag 54 (Amount),<br/>Tag 63 (CRC-16/CCITT-FALSE)"]
        QAuth --> QMutate
    end

    subgraph PDF["rkb-pdf-worker (src/pdf/)"]
        PAuth["Auth Guard<br/>Bearer INVOICE_API_SECRET"]
        PSanitize["WinAnsi Sanitizer<br/>sanitize.ts"]
        PCompile["PDF Compiler (compile.ts)<br/>pdf-lib Standard 14 Fonts + LUNAS Watermark"]
        PAuth --> PSanitize --> PCompile
    end

    subgraph Email["rkb-email-ingest-worker (src/email-ingest/, Deferred EOD)"]
        EGuard["Sender Domain Guard<br/>shopee.co.id / shopeepay.co.id / airpay.co.id"]
        EParse["MIME Parser (parser.ts)<br/>postal-mime (512 KB stream cap)"]
        EPost["Forwarder (handler.ts)<br/>POST SETTLEMENT_WEBHOOK_URL"]
        EGuard --> EParse --> EPost
    end
```

</details>

---

## 3. n8n Workflows (`workflows/`)

Eight modular workflows (`<= 25` nodes each, `active: false` in Git) coordinating all ingress, state transitions, and fulfillment:

<img src="../assets/diagrams/c4-l3-workflows-components.svg" alt="C4 L3 Workflows Components" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Ingress["Ingress & Conversational Intake"]
        WF01["WF-01: Telegram Fast-Acknowledge Ingress (15 nodes)<br/>POST /webhook/tg -> idemp:tg:* -> 200 OK"]
        WF02["WF-02: Conversational Intake & 3-Tier CB (25 nodes)<br/>/start, /menu, 3-step form, 3-btn confirm, Hermes"]
        WF01 -->|"Execute Workflow"| WF02
    end

    subgraph CatalogOutreach["Catalog & Outreach"]
        WF03["WF-03: Refresh Catalog (23 nodes)<br/>4m cron + POST /webhook/refresh_catalog"]
        WF08["WF-08: Proactive Outreach (17 nodes)<br/>5m cron + outreach_cap.lua + Hermes"]
    end

    subgraph Transactional["Checkout, Settlement, Rollback & Delivery"]
        WF07["WF-07: Checkout & QRIS (22 nodes)<br/>reserve_stock.lua + alloc_paycode.lua + qris-worker"]
        WF04["WF-04: Settlement Matching (14 nodes)<br/>POST /webhook/settlement-matching -> PAID"]
        WF05["WF-05: Multi-Channel Delivery (22 nodes)<br/>pdf-worker -> Telegram sendDocument + SMTP"]
        WF06["WF-06: Expiry & Cancellation Rollback (25 nodes)<br/>60s cron + /webhook/cancel-order -> rollback_order.lua"]

        WF02 -->|"checkout:confirm"| WF07
        WF02 -->|"cancel:*"| WF06
        WF04 -->|"Matched PAID"| WF05
    end
```

</details>
