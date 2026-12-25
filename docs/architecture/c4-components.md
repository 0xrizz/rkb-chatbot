# C4 Level 3: Component Views

Detailed component breakdown for each deployable service (`hermes/`, `workers/`, `workflows/`, and `bot/`).

---

## 1. Hermes Cognitive Co-Processor (`hermes/`)

Runs `nousresearch/hermes-agent:v0.23.6` (`gateway run` on `:8642`) with `HERMES_HOME=/opt/rkb-hermes`, `HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes`, `max_turns: 5`, `run_budget_seconds: 28`, 11 host/external toolsets disabled (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`), and `skills` re-enabled (`skill_view`, `skills_list`; `skill_manage` blocked in customer sessions).

<img src="../assets/diagrams/c4-l3-hermes-components.svg" alt="C4 L3 Hermes Components" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/c4-l3-hermes-components.json`_

```mermaid
flowchart LR
    Bot["bot Gateway (:3000)<br/>& n8n (WF-02 / WF-08)"]

    subgraph HermesContainer["hermes-agent:v0.23.6 (:8642)"]
        Gateway["Gateway Server<br/>max_turns=5, 28s budget<br/>11 toolsets disabled"]:::focal
        Terroir["Plugin: rkb_terroir<br/>Fail-closed Guard"]
        Catalog["Plugin: rkb_catalog<br/>Stock & UX Check"]
        Wiki["Plugin: rkb_wiki<br/>FTS5++ wiki.db"]
        Memory["Plugin: rkb_memory<br/>WAL + FTS5 Store"]
        ExaMCP["MCP: exa<br/>Web Search Tool"]
    end

    Redis[("Redis 7.2<br/>Catalogue & Stock")]
    Router["LLM Router<br/>9router / ClassAI"]

    Bot -->|"Chat API"| Gateway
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
| **Gateway Server** | `POST /v1/chat/completions` | `Bearer API_SERVER_KEY`, `X-Hermes-Session-Id`, `max_turns: 5`, `run_budget_seconds: 28`, `HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes`, `skills` (`skill_view`, `skills_list`) enabled |
| **Plugin: `rkb_terroir`** | `pre_llm_call`, `post_llm_call`, `pre_tool_call` | 14 Forbidden Origins + `ALLOWED_SKUS` fail-closed guard (`ORIGIN_REJECTED`); blocks `skill_manage` in customer sessions (`rkb:tg:`, `rkb:outreach:`, or non-maintenance); exposes eval-only `tools_called` for `rkb:tg:eval-*` (`TECH-004`); rejects plain-text and `_INTERNAL_LEAK_RE` responses (`validation_failed`, `TECH-002`) |
| **Plugin: `rkb_catalog`** | `MGET/GET` (`cache:katalog_kopi`, `stock:{sku}`) | `validate_rkb_ux` enforces `<= 40` chars / `<= 64` UTF-8 bytes (`order:`, `detail:`, `brew:`, `grind_size`) |
| **Plugin: `rkb_wiki`** | `rkb_search_wiki` (SQLite FTS5++) | Opens `/opt/rkb-hermes/knowledge/wiki.db` read-only (`?mode=ro`) with 4-column BM25 and meta-file exclusion from `wiki_fts` |
| **Plugin: `rkb_memory`** | SQLite WAL + FTS5 (`/opt/data/memory/rkb_memory.db`), `rkb_memory_update_profile` | Scoped to `(chat_id, epoch)`; ignores `rkb:outreach:*`; `90d` TTL pruning |
| **MCP: `exa`** | `web_search_exa` only | 11 host/external toolsets disabled |

---

## 2. Cloudflare Workers (`workers/`)

Three independent TypeScript Workers deployed to Cloudflare V8 isolates (`128 MB` memory limit):

<img src="../assets/diagrams/c4-l3-workers-components.svg" alt="C4 L3 Workers Components" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/c4-l3-workers-components.json`_

```mermaid
flowchart LR
    N8NCall["n8n Orchestrator<br/>WF-07 & WF-05"]:::focal
    CFMail["CF Email Routing<br/>EOD Settlement"]

    subgraph QRIS["rkb-qris-worker"]
        QAuth["Auth Guard<br/>Secret Check"]
        QMutate["EMVCo Mutator<br/>Dynamic QRIS"]
    end

    subgraph PDF["rkb-pdf-worker"]
        PAuth["Auth Guard<br/>Bearer Token"]
        PSanitize["WinAnsi Sanitiser<br/>address & grind_size"]
        PCompile["PDF Compiler<br/>A4 + LUNAS"]
    end

    subgraph Email["rkb-email-ingest"]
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

| Worker / Config | Auth / Guard | Core Pipeline & Technical Specs |
| :--- | :--- | :--- |
| **`rkb-qris-worker`** (`workers/src/qris/wrangler.jsonc`) | `X-Settlement-Secret` (`timingSafeEqual`) | EMVCo mutator: Tag `01` (`010212`), Tag `54` (Amount), Tag `63` (`CRC-16/CCITT-FALSE`); prod `workers_dev: false`, custom domain `qris.rkb-chatbot-hobby.my.id`; `env.preprod`: `rkb-qris-worker-preprod` |
| **`rkb-pdf-worker`** (`workers/src/pdf/wrangler.jsonc`) | `Bearer INVOICE_API_SECRET` | `sanitize.ts` (WinAnsi, `shipping_address`, optional `items[].grind_size`) -> `compile.ts` (`pdf-lib` Standard 14 Fonts, `Giling: <grind_size>` sub-line, `LUNAS` watermark); prod `workers_dev: false`, custom domain `pdf.rkb-chatbot-hobby.my.id`; `env.preprod`: `rkb-pdf-worker-preprod` |
| **`rkb-email-ingest-worker`** (`workers/src/email-ingest/wrangler.jsonc`) | `ALLOWED_SENDER_DOMAINS` (`shopee.co.id`, `shopeepay.co.id`, `airpay.co.id`) | `parser.ts` (`postal-mime`, 512 KB stream cap) -> `handler.ts` (`POST SETTLEMENT_WEBHOOK_URL`); prod `workers_dev: false`; `env.preprod`: `rkb-email-ingest-worker-preprod` |

---

## 3. n8n Workflows (`workflows/`)

Eight modular workflows (`<= 25` nodes each, `active: false` in Git) coordinating transactional state transitions, settlement, and delivery:

<img src="../assets/diagrams/c4-l3-workflows-components.svg" alt="C4 L3 Workflows Components" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/c4-l3-workflows-components.json`_

```mermaid
flowchart LR
    subgraph Ingress["Intake & Legacy Ingress"]
        WF01["WF-01: TG Ingress<br/>Fast-Ack <50ms"]
        WF02["WF-02: Intake<br/>awaiting_grind -> confirm"]:::focal
    end

    subgraph CatalogOutreach["Catalogue & Outreach"]
        WF03["WF-03: Catalogue<br/>Sheets Sync"]
        WF08["WF-08: Outreach<br/>Proactive Ping"]
    end

    subgraph Transactional["Checkout, Settlement & Delivery"]
        WF07["WF-07: Checkout<br/>Stock & QRIS"]
        WF06["WF-06: Rollback<br/>Expiry & Cancel"]
        WF04["WF-04: Settlement<br/>/webhook/settlement-matching (15)"]:::focal
        WF05["WF-05: Delivery<br/>PDF 4xx Fail-Fast (24)"]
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
| :--- | :---: | :--- | :--- |
| **WF-01: Telegram Fast-Acknowledge Ingress** | 15 | `POST /webhook/tg` | Legacy n8n webhook ingress (`idemp:tg:*` -> `200 OK` -> `WF-02`); superseded on live Telegram ingress by `bot/` (`:3000`) |
| **WF-02: Conversational Intake & State Machine** | 25 | Executed by `WF-01` | `awaiting_grind -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm`, per-order `grind_size` reset, `Grind Size:` summary label, `checkout:confirm` -> `WF-07`, `cancel:*` -> `WF-06` |
| **WF-03: Refresh Catalogue** | 23 | `4m` cron + `POST /webhook/refresh_catalog` | Syncs Google Sheets `Katalog_Kopi` into Redis cache |
| **WF-04: Settlement Matching** | 15 | `POST /webhook/settlement-matching` | `settleLua` CAS -> parallel `< 2,000 ms` Fast-ACK `200 OK` -> async `Pesanan_B2B` `PAID` -> `WF-05` |
| **WF-05: Multi-Channel Delivery** | 24 | `POST /webhook/delivery` (`X-Internal-Secret`) | Preserves `shipping_address` + `grind_size`; `Fetch Invoice PDF` fails fast on `4xx` (`maxTries: 1`, `waitBetweenTries: 0`) -> Telegram `sendDocument` + Resend email |
| **WF-06: Expiry & Cancellation Rollback** | 25 | `60s` cron + `POST /webhook/cancel-order` | Executes `rollback_order.lua` to restore stock & release payment code |
| **WF-07: Checkout & QRIS** | 22 | `POST /webhook/checkout` / `WF-02` | `reserve_stock.lua` + `alloc_paycode.lua` + `rkb-qris-worker` + persists `grind_size` & `shipping_address` |
| **WF-08: Proactive Outreach** | 17 | `5m` cron | `outreach_cap.lua` + Hermes proactive outreach (`20s` timeout) |

---

## 4. Telegram Bot Gateway (`bot/`)

Runs `grammY` + `Bun` on `:3000` (`BOT_MODE=polling|webhook`) as the primary Telegram ingress gateway in front of `n8n` and `hermes:8642`:

<img src="../assets/diagrams/c4-l3-bot-components.svg" alt="C4 L3 BOT Components" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/c4-l3-bot-components.json`_

```mermaid
flowchart LR
    TG["Telegram Bot API<br/>Webhook / Long Polling"]

    subgraph BotContainer["bot/ (grammY + Bun :3000)"]
        Server["server.ts / index.ts<br/>BOT_MODE & /health"]:::focal
        BotHandler["bot.ts<br/>Commands, Callbacks & Draft"]:::focal
        Templates["templates.ts & html.ts<br/>HTML, Chunking & Keyboards"]
        RedisLayer["redis.ts<br/>idemp, draft, epoch, CB"]
        Clients["clients.ts<br/>Hermes 90s & n8n HTTP"]
        Config["config.ts<br/>Env & Timeout Loader"]
    end

    Redis[("Redis 7.2")]
    Hermes["hermes-agent (:8642)"]
    N8N["n8n (:5678)"]

    TG <-->|"POST /webhook/tg<br/>or getUpdates"| Server
    Server --> BotHandler
    BotHandler --> Templates
    BotHandler --> RedisLayer
    BotHandler --> Clients
    Config -.-> Server
    Config -.-> Clients
    RedisLayer <--> Redis
    Clients -->|"90s + CB"| Hermes
    Clients -->|"X-Internal-Secret"| N8N

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Bot Gateway Module Reference

| Module | Responsibilities & Key Contracts |
| :--- | :--- |
| **`bot/src/bot.ts`** | Registers `/start`, `/menu`, `/order`, `/status`, `/batal`, `/reset_preferensi`, `/settle`, callback queries (`detail:`, `brew:`, `order:`, `reorder:`, `grind:`, `brew_confirm:true`, `checkout:confirm`, `checkout:edit`), per-order `grind_size` reset, pre-I/O `answerCallbackQuery`, redacted failure logs (`checkout_failed`, `cancel_failed`, `settle_attempted`, `settle_failed`), and broadened `hermes_wire_fallback` warning |
| **`bot/src/templates.ts`** | Centralised Telegram HTML templates (`renderOrderSummary` with `Grind Size:`), `<= 64`-byte callback validation, and tag-safe `chunkTelegramHtml` (`<= 4096` chars) |
| **`bot/src/clients.ts`** | Authenticated HTTP clients for `hermes:8642` (`Bearer API_SERVER_KEY`, `X-Hermes-Session-Id`, `HERMES_TIMEOUT_MS=90000` in Compose / `60000` default) and `n8n:5678` (`/webhook/checkout`, `/webhook/settlement-matching`, `/webhook/cancel-order` with `X-Internal-Secret` / `X-Settlement-Secret`) |
| **`bot/src/redis.ts`** | Manages `idemp:tg:{update_id}` (`NX EX 900`), `draft:{chatId}`, `rkb:epoch:{chatId}`, `rkb:last_active:{chatId}` (`86400s` idle rotation, `604800s` TTL), `resolveOrderNominal` (`total_tagihan_idr ?? nominal_unik`), and the Hermes circuit breaker (`cb:state:hermes`, `cb:failures:hermes` `300s` TTL, `cb:probe:hermes`) |
| **`bot/src/config.ts`** | Loads and validates `PORT=3000`, `BOT_MODE`, `HERMES_TIMEOUT_MS` (`60000` default; `90000` in Compose), `ADMIN_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, and service URLs |
