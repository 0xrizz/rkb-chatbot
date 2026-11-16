<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# Agent Capabilities Installation Proposal: Skills, MCP Servers, and CLI Tooling

**Document Reference**: `RKB-PROP-CAP-2026-V1`  
**Governing Technical Specification**: [RFC-RKB-BOT-2026-V1](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) and [ADR-0001](file:///home/rizz/dev/rkb-chatbot/docs/architecture/domain-design-proposal.md)  
**Target Enterprise**: Rumah Kopi Banjarsengon (RKB Roastery, Jember, East Java)  
**Author**: Lead Principal Enterprise & Agent Systems Architect  
**Status**: Temporal Architecture Proposal (Approved by Engineering Sponsor)  
**Date**: November 2026  
**Companion Artifact**: [synthesized-skills-proposal.md](file:///home/rizz/.gemini/antigravity/brain/5f7f0a83-135c-42c7-b686-896af42e9e71/synthesized-skills-proposal.md)

---

## 1. Executive Summary and Invariants Alignment

This document establishes the official Agent Capabilities Proposal (encompassing Agent Skills, Model Context Protocol servers, and Local CLI Test Tools) for the Rumah Kopi Banjarsengon (RKB Roastery) conversational commerce and settlement ecosystem.

RKB Roastery operates within strict physical resource boundaries: a single unmanaged Ubuntu 24.04 LTS Virtual Private Server (VPS) provisioned with 2 vCPUs, 4,096 MB RAM, and a 4 GB NVMe swapfile (`vm.swappiness = 10`). Margin constraints mandate low-cost, high-reliability infrastructure ($4.15/month VPS, Cloudflare Free Tier, Google Cloud Service Account, and stratified remote LLM routing).

```
===================================================================================================
                                VPS RAM ALLOCATION ENVELOPE (4,096 MB)
+-------------------+-------------------+-------------------+-------------------+-------------------+
| Linux Host Daemons| Docker Engine     | cloudflared       | Redis 7.2 Store   | n8n Orchestrator  | Hermes Agent      |
| ~450 MB (11.0%)   | ~130 MB (3.2%)    | ~40 MB (1.0%)     | ~30 MB (0.7%)     | ~650 MB (15.9%)   | ~460 MB (11.2%)   |
+-------------------+-------------------+-------------------+-------------------+-------------------+-------------------+
| TOTAL PEAK ALLOCATED: 1,760 MB (43.0%)                | UNALLOCATED HEADROOM: 2,336 MB (57.0% Free)       |
+-------------------------------------------------------+---------------------------------------------------+
===================================================================================================
```

```mermaid
flowchart TD
    subgraph WAN ["Public Internet and Cloudflare Edge (Edge ZTNA)"]
        TG["Telegram Bot API Gateway"]
        ShopeeMIME["ShopeePay and Airpay Settlement Emails"]
        CFTunnel["Cloudflare Tunnel Connector (UDP/7844 QUIC)"]
        CFEmail["Cloudflare Email Routing (settlement@rkb.domain.tld)"]
        WorkerQRIS["QRIS Edge Worker (POST /qris/generate)<br/>Tag 01 Mutation, Tag 54, CRC16 0x1021"]
        WorkerEmail["Email Ingestion Worker (postal-mime)<br/>POST /webhook/settlement"]
        WorkerPDF["PDF Invoice Worker (POST /invoice/generate)<br/>pdf-lib Pure JS Engine (&lt; 200ms)"]
        RouterAPI["Model Router (9router Dev / ClassAI Prod)"]
    end

    subgraph VPSHost ["Ubuntu 24.04 LTS VPS (100% Inbound Ports Dropped)"]
        TunnelDaemon["cloudflared Daemon"]
        
        subgraph BridgeNet ["Docker Network: rkb_internal (172.28.10.0/24)"]
            subgraph IngressPlane ["Authoritative Ingress and State Master"]
                N8N["n8n Workflow Engine (:5678)<br/>- Fast-ACK (&lt; 50ms Immediate 200 OK)<br/>- Two-Tier State Machine Supervisor<br/>- 60s Expiry Rollback Daemon<br/>- Three-Tier Circuit Breaker Tripper"]
                Redis["Redis 7.2 Alpine (:6379)<br/>- maxmemory-policy: noeviction<br/>- Redlock Distributed Mutex<br/>- Atomic Lua Stock CAS (stock:SKU)<br/>- Atomic Lua ZSET Unique Code Allocator<br/>- Catalog Cache (TTL 300s) and 15m Dedup"]
            end

            subgraph CognitivePlane ["Cognitive Co-Processing Plane"]
                Hermes["Hermes Agent Container (:8642)<br/>- Internal FastAPI / OpenAI Wire Server<br/>- Three-Layer Argopuro Terroir Defense<br/>- Pydantic v2 Slot Extractor (S)<br/>- Grinding Irreversibility Gate<br/>- Ephemeral SessionDB (SQLite+FTS5)"]
            end
        end
    end

    subgraph Datastores ["External Persistent Storage"]
        Sheets["Google Sheets API v4 (Service Account JSON)<br/>- Katalog_Kopi (Persistent Inventory SSOT)<br/>- Pesanan_B2B (Transactional Ledger)<br/>- Zero-Write Ephemeral Buffering Protected"]
        SMTPRelay["Transactional SMTP (Resend / Brevo DKIM and SPF)"]
    end

    %% Ingress Flows
    TG -->|"Webhook Update"| CFTunnel
    CFTunnel --> TunnelDaemon
    TunnelDaemon -->|"Forward to Internal Port 5678"| N8N
    N8N -.->|"Immediate HTTP 200 OK (&lt; 50ms)"| TG
    N8N -->|"sendChatAction: typing"| TG

    %% Settlement Flows
    ShopeeMIME --> CFEmail
    CFEmail --> WorkerEmail
    WorkerEmail -->|"POST /webhook/settlement (X-Settlement-Secret)"| CFTunnel
    N8N -->|"Transition to PAID and Trigger Fulfillment"| N8N

    %% Inter-service Orchestration
    N8N <-->|"Atomic Lua Mutex and Stock"| Redis
    N8N -->|"POST http://hermes:8642/v1/chat/completions"| Hermes
    Hermes <-->|"Inference Wire Request"| RouterAPI
    Hermes -->|"Structured JSON Extraction / Tool Call"| N8N

    %% Edge and Datastore Dispatch
    N8N -->|"Mutate Tag 01, Inject 54, CRC16"| WorkerQRIS
    N8N -->|"Single-Write Commit Reservation"| Sheets
    N8N -->|"Render A4 PDF Invoice"| WorkerPDF
    N8N -->|"sendPhoto (QRIS Buffer) and sendDocument (PDF)"| TG
    N8N -->|"Outbound Backup Invoice Email"| SMTPRelay
```

### 1.1 Invariants Compliance Matrix

Every tool, skill, and configuration recommended in this synthesis reinforces the six non-negotiable architectural invariants established in [RFC-RKB-BOT-2026-V1](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md):

| Invariant Identifier | Architectural Contract | Concrete Enforcement Mechanism |
| :--- | :--- | :--- |
| **`INV-POLA-A`** | **Pola A Ingress and Gateway Master** (Hermes Agent strictly internal co-processor at `http://hermes:8642`) | n8n acts as the sole public-facing gateway. It receives Telegram updates via Cloudflare Tunnel. Hermes container publishes zero host ports. The architecture rejects Pattern B to eliminate split-brain ingress defects. |
| **`INV-FAST-ACK`** | **Sub-50ms Webhook Acknowledgment and 15-Minute Idempotency** (`REQ-ING-01`) | n8n Webhook node operates in *Immediate Response Mode* returning `HTTP 200 OK` within 50 ms. Atomic Redis deduplication (`SET idemp:tg:{update_id} 1 NX EX 900`) discards duplicate updates. The gateway emits `sendChatAction: typing` before calling downstream nodes. |
| **`INV-ZERO-WRITE`** | **Zero-Write Ephemeral Buffering** (`REQ-AGENT-02`) | Google Sheets API enforces a 60 write requests/minute hard ceiling. Intermediate conversational turns (`INIT`, `FAQ_CONSULT`, `DRAFT`) buffer strictly in Redis session hashes and Hermes SQLite `SessionDB`. Google Sheets (`Pesanan_B2B`) receives writes strictly once upon checkout commitment (`commit_order_reservation`). Inquiries read completely from Redis `cache:katalog_kopi` (Zero-Read Quota Shield). |
| **`INV-TWO-TIER`** | **Supervised Two-Tier State Separation and Settlement Privilege** (`REQ-AGENT-01/02`) | Ephemeral negotiation states (`INIT`, `FAQ_CONSULT`, `DRAFT`) reside in Tier 1. Authoritative transactional states (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`, `DELIVERED`) reside in Tier 2. Hermes Agent possesses zero privilege and zero tools to mutate order status to `PAID` or `DELIVERED`. Transition to `PAID` occurs exclusively within n8n upon receiving an authenticated callback from the Email Worker bearing `X-Settlement-Secret` and exact nominal matching (`amount_paid == total_tagihan_idr`). |
| **`INV-TERROIR`** | **Three-Layer Mount Argopuro Terroir Defense** (`REQ-ORIGIN-01`) | The system enforces complete rejection of non-Argopuro origins (Gayo, Toraja, Kintamani, Colombia): **Layer 1** Regex pre-hook interceptor, **Layer 2** Barista RKB system prompt sensory redirection matrix, and **Layer 3** Pydantic tool gate raising `OriginRejectedException`. |
| **`INV-CONCURRENCY`** | **Deterministic Concurrency and Dynamic QRIS Settlement** (`REQ-QRIS-01..06`) | Redis `noeviction` memory policy, atomic Lua CAS stock decrement on `stock:{sku}`, atomic Lua ZSET unique code allocator (\(10 \le k \le 99\) with dynamic \(100 \le k \le 999\) fallback), EMVCo Dynamic QRIS (Tag 01 mutation, Tag 54 injection, CRC16-CCITT polynomial `0x1021` recalculation), and a 60-second cron sweep executing a 4-step rollback for expired orders. |

---

## 2. Comprehensive Trinity Capabilities Matrix

The capabilities required to implement, operate, and maintain the RKB Roastery ecosystem divide into three unified layers:
1. **Agent Skills (`SKILL.md`)**: Procedural instructions, domain heuristics, formatting standards, and schema contracts.
2. **Model Context Protocol (MCP) Servers**: Structured tool interfaces enabling agents to inspect running runtimes, modify configurations, run automated diagnostics, and manage containers.
3. **Local CLI Tools and Test Harnesses**: Deterministic binaries and simulation scripts verifying technical invariants offline and in continuous integration pipelines.

```
===================================================================================================
                                THE CONSOLIDATED TRINITY MATRIX
+---------------------------------+---------------------------------+-------------------------------+
|         1. AGENT SKILLS         |          2. MCP SERVERS         |       3. LOCAL CLI TOOLS      |
+---------------------------------+---------------------------------+-------------------------------+
| - czlonkowski/n8n-skills suite  | - czlonkowski/n8n-mcp           | - mise runtime manager        |
| - rkb-orchestration (Custom)    | - @mcp/server-docker            | - n8n-workflow-validator      |
| - rkb-telegram-messaging (Custom| - timoncool/telegram-api-mcp    | - n8n-lint (16 static rules)  |
| - emvco-qris-mutator (Custom)   | - cloudflare-api (Remote MCP)   | - compose-lint and checkov    |
| - serverless-pdf-lib (Custom)   | - cloudflare-docs (Remote MCP)  | - watzon/tg-mock (Docker)     |
| - redis-concurrency-pers (Custom| - redis/mcp-redis (Official)    | - redis-cli (--ldb debugger)  |
| - argopuro-terroir-copro (Custom| - adalpan/google-sheets-mcp     | - 9router v0.5.119 (Port 20128|
| - wrangler and cf-email (Adopted| - promptfoo (Red-Teaming MCP)   | - bun test, uv run pytest     |
| - fastapi (Adopted Upstream)    |                                 | - bin/rkb (Custom CLI suite)  |
+---------------------------------+---------------------------------+-------------------------------+
```

### 2.1 Domain by Domain Capabilities Audit

```mermaid
flowchart LR
    subgraph D1 ["Track 1: Orchestration"]
        S1["Skills: n8n-skills Pack and rkb-orchestration"]
        M1["MCP: czlonkowski/n8n-mcp and docker-mcp"]
        C1["CLI: n8n-workflow-validator, n8n-lint, compose-lint"]
    end

    subgraph D2 ["Track 2: Messaging"]
        S2["Skills: rkb-telegram-messaging"]
        M2["MCP: timoncool/telegram-api-mcp"]
        C2["CLI: watzon/tg-mock, rkb test webhook, fixtures"]
    end

    subgraph D3 ["Track 3: Edge and QRIS"]
        S3["Skills: emvco-qris-mutator, serverless-pdf-lib, wrangler"]
        M3["MCP: cloudflare-api and cloudflare-docs"]
        C3["CLI: wrangler v4, miniflare, bun test (CRC16/PDF)"]
    end

    subgraph D4 ["Track 4: State and Data"]
        S4["Skills: redis-concurrency-persistence"]
        M4["MCP: redis/mcp-redis and adalpan/google-sheets-mcp"]
        C4["CLI: redis-cli --ldb, verify-inventory-atomicity.ts"]
    end

    subgraph D5 ["Track 5: Cognitive AI"]
        S5["Skills: argopuro-terroir-coprocessor, fastapi"]
        M5["MCP: promptfoo MCP, hermes doctor, SessionDB"]
        C5["CLI: 9router (:20128), uv run pytest, k6/autocannon"]
    end
```

| Architecture Domain | 1. Agent Skill (`SKILL.md`) | 2. MCP Server | 3. Local CLI Tool / Test Harness | Primary Architectural Invariant Enforced |
| :--- | :--- | :--- | :--- | :--- |
| **Track 1: Workflow Orchestration and Host Runtime** | `czlonkowski/n8n-skills` (14 skills)<br>`rkb-orchestration` (Custom) | `czlonkowski/n8n-mcp`<br>`@modelcontextprotocol/server-docker`<br>n8n built-in MCP server | `n8n-workflow-validator`<br>`n8n-lint`<br>`compose-lint`<br>`docker compose config` | Pola A Ingress Master, sub-workflow modularity, V8 heap capping (`NODE_OPTIONS=--max-old-space-size=1024`), and execution pruning (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`). |
| **Track 2: Conversational Messaging and Telegram Ingress** | `rkb-telegram-messaging` (Custom)<br>`clawic-telegram-bot-api` | `timoncool/telegram-api-mcp` (185 methods, token bucket rate limiter, token masking) | `watzon/tg-mock` (Docker API mock)<br>`bin/rkb test webhook`<br>Golden Fixtures (8 customer journeys) | Synchronous Fast-ACK (\(< 50\text{ ms}\)), 15-minute idempotency filter (`idemp:tg:{update_id}`), HTML formatting invariant, 64-byte `callback_data` limit, and Base64-to-Buffer multipart `sendPhoto`. |
| **Track 3: Edge Computing, Dynamic QRIS, and PDF Engine** | `emvco-qris-mutator` (Custom)<br>`serverless-pdf-lib` (Custom)<br>`wrangler` (Adopted)<br>`cloudflare-email-service` (Adopted) | `cloudflare-api` (Remote official MCP via Code Mode)<br>`cloudflare-docs` (Remote official MCP) | `wrangler` v4.x (mise)<br>`miniflare` (mise)<br>`bun test` (CRC16 check vectors and Tag 54 injection tests) | EMVCo MPM Tag 01 mutation (`11` to `12`), Tag 54 injection, CRC16-CCITT polynomial `0x1021` verification, pure JS `pdf-lib` in V8 isolate (\(< 200\text{ ms}\), \(< 15\text{ MB}\) RAM, Standard 14 fonts). |
| **Track 4: High-Concurrency State and Datastore Protection** | `redis-concurrency-persistence` (Custom) | `redis/mcp-redis` (Official Redis Inc.)<br>`adalpan/google-sheets-mcp` (Docker/Service Account JSON) | `redis-cli` (with `--ldb` Lua debugger)<br>`verify-inventory-atomicity.ts`<br>`verify-unique-codes.ts`<br>`verify-sheets-shield.ts` | Redis `noeviction` memory policy, atomic Lua CAS stock decrement (`stock:{sku}`), atomic Lua ZSET unique code allocator, Zero-Write Ephemeral Buffering, and Dynamic Header Introspection adapter. |
| **Track 5: Cognitive AI Co-Processor and Model Routing** | `argopuro-terroir-coprocessor` (Custom)<br>`fastapi` (Adopted upstream)<br>`prompt-injection-auditor` (Adopted) | `promptfoo` MCP (Red-teaming integration)<br>Hermes native `doctor` and `SessionDB` SQLite FTS5 | `9router` v0.5.119 (mise, port 20128)<br>`uv` v0.13.8 (mise test runner)<br>`xh` v0.26.3 and `curlie` v1.8.2<br>`k6` v2.4.0 and `autocannon` v9.0.0 | Three-Layer Argopuro Terroir Defense, Pydantic v2 slot extraction, grinding irreversibility gate, and Three-Tier Multi-Provider Circuit Breaker (Hermes to Gemini Flash to Telegram Inline Keyboards). |

---

## 3. Prioritized Implementation Roadmap

All recommended tools, skills, and configuration changes follow three operational tiers to eliminate implementation blockers and maintain strict traceability:

```
===================================================================================================
                                IMPLEMENTATION PRIORITY ROADMAP
+-------------------------------------------------------------------------------------------------+
| P0: CRITICAL FOUNDATION (Blockers: Required for Core Conversational Commerce and Settlement)    |
| P1: HIGH-VALUE ACCELERATORS (Reliability, Quota Buffering, Failovers, and Developer Tooling)    |
| P2: ERGONOMIC POLISH (Observability, Adversarial Red-Teaming, and Static CI Linters)            |
+-------------------------------------------------------------------------------------------------+
```

### 3.1 Tier P0: Critical Foundation (Blockers)

Tier P0 items form the mandatory baseline. Without these, the system cannot ingest messages safely, prevent inventory overselling, or settle payments.

```mermaid
flowchart TD
    P0_1["1. Redis noeviction and Atomic Lua Scripts<br/>(Finding G-1, G-2, G-3)"]
    P0_2["2. Cloudflare Tunnel and UFW Hardening<br/>(Zero host open ports, UDP/7844)"]
    P0_3["3. n8n Ingress Fast-ACK and Dedup Sub-workflow<br/>(HTTP 200 OK &lt;50ms, 15-min TTL)"]
    P0_4["4. Dynamic QRIS Edge Worker<br/>(Tag 01 mutation, Tag 54, CRC16 0x1021)"]
    P0_5["5. Cognitive Co-Processor Baseline<br/>(Pydantic v2, Grinding Gate, 3-Layer Terroir)"]
    P0_6["6. Settlement Ingestion and Reconciliation<br/>(postal-mime, X-Settlement-Secret)"]
    P0_7["7. 60-Second Expiry Rollback Daemon<br/>(4-step rollback: Sheets, Redis stock, code, Telegram)"]

    P0_1 --> P0_3
    P0_2 --> P0_3
    P0_3 --> P0_5
    P0_5 --> P0_4
    P0_4 --> P0_6
    P0_6 --> P0_7
```

1. **Redis 7.2 Configuration Hardening and Atomic Lua Scripts (Findings G-1, G-2, G-3)**:
   - Amend `docker-compose.yml` to enforce `--maxmemory-policy noeviction` (replaces unsafe `allkeys-lru` which silently evicts active locks and payment codes).
   - Deploy `atomic_stock_decrement.lua` operating directly on numeric keys `stock:{sku}` (replaces coarse order mutexes and eliminates micro-lot overselling).
   - Deploy `atomic_allocate_unique_code.lua` using a Redis Sorted Set (ZSET) with score = \(\text{epoch} + 1800\) and `ZREMRANGEBYSCORE` lazy-pruning (replaces Hash TTL renewal defects).
2. **Cloudflare Tunnel (`cloudflared`) and Host UFW Hardening (`REQ-SEC-01`)**:
   - Deploy `cloudflared` container in isolated bridge network `rkb_internal`.
   - Configure tunnel ingress routing `https://n8n.domain.tld` to `http://n8n:5678`.
   - Execute UFW host lockdown: drop 100% unsolicited inbound traffic on ports 80, 443, 5678, 6379, and 8642.
3. **n8n Ingress Fast-ACK and Idempotency Sub-workflow (`WF-01-TelegramIngress`)**:
   - Configure Webhook Trigger in *Immediate Response Mode* returning `HTTP 200 OK` within 50 ms.
   - Execute atomic 15-minute idempotency filter in Redis: `SET idemp:tg:{update_id} 1 NX EX 900`.
   - Dispatch `sendChatAction: typing` to customer chat before triggering cognitive reasoning.
4. **EMVCo Dynamic QRIS Edge Worker (`workers/qris-generator`)**:
   - Scaffold Cloudflare Worker with `wrangler.jsonc` at `POST /qris/generate`.
   - Implement TLV parser: mutate Tag `01` from `11` to `12`, inject Tag `54` with exact integer total \(\text{subtotal} + k\), and recompute Tag `63` CRC16-CCITT polynomial `0x1021` (confirming `CRC("123456789") == "29B1"`).
   - Synchronous in-memory Base64 PNG rasterization via `teiqr` and `@juit/qrcode`.
5. **Cognitive Co-Processor Baseline (`http://hermes:8642`)**:
   - Deploy Nous Research Hermes Agent in headless mode (`API_SERVER_ENABLED=true`, `TELEGRAM_ENABLED=false`).
   - Implement Pydantic v2 `OrderDraftPayload` with grinding irreversibility gate (`brewing_method_confirmed: true`).
   - Enforce Three-Layer Mount Argopuro Terroir Defense: Layer 1 regex pre-hook, Layer 2 Barista RKB system prompt sensory matrix, and Layer 3 Pydantic SKU enum rejection.
   - Enforce Zero-Write Ephemeral Buffering: Hermes writes zero rows to Google Sheets; Sheets receives writes strictly once on `commit_order_reservation`.
6. **Inbound Email Settlement Webhook and Exact Reconciliation (`WF-04-Settlement`)**:
   - Cloudflare Email Worker (`shopee-settlement-ingest`) parsing Airpay and ShopeePartner settlement MIME via `postal-mime`.
   - POST callback to n8n over Cloudflare Tunnel bearing `X-Settlement-Secret`.
   - Exact monetary match (\(\text{amount\_paid} == \text{total\_tagihan\_idr}\)) and status transition to `PAID`. Unmatched payments log to audit streams.
7. **Automated 60-Second Expiry Rollback Daemon (`WF-05-ExpiryDaemon`)**:
   - n8n `Schedule Trigger` running every 60 seconds (`* * * * *`).
   - Evaluates active orders where \(\text{status\_pesanan} == \text{'PENDING\_PAYMENT'}\) and \(\text{waktu\_kedaluwarsa} \le \text{NOW()}\).
   - Executes atomic 4-step rollback: (1) Mutates status to `EXPIRED` in `Pesanan_B2B`, (2) Restores stock to Redis and `Katalog_Kopi`, (3) Releases unique code \(k\) in Redis, and (4) Sends proactive notification to customer Telegram chat with one-click refresh button.

---

### 3.2 Tier P1: High-Value Accelerators (Reliability and Scaling)

Tier P1 items insulate the system against third-party latency spikes, provider downtime, and human spreadsheet errors.

1. **Three-Tier Multi-Provider Circuit Breaker (`REQ-FAILOVER-01`)**:
   - Stateful circuit breaker tripper in n8n backed by Redis counter `cb:failures:hermes`:
     - **Tier 1 (Primary)**: Hermes Agent co-processor (`http://hermes:8642`, 4,000 ms hard deadline).
     - **Tier 2 (Warm Failover)**: Google Gemini Flash via ClassAI Router in production / 9router in development (zero-temperature structured JSON adhering to `OrderDraftPayload`, 4,000 ms hard deadline).
     - **Tier 3 (Cold Fallback)**: Deterministic Telegram Inline Keyboards (rule-based button checkout with zero LLM dependency).
2. **Serverless Pure JS PDF Invoice Worker (`workers/invoice-generator`)**:
   - Pure JavaScript `pdf-lib` running in V8 isolate at `POST /invoice/generate`.
   - Execution metrics: 25 to 45 ms execution time, ~12 MB memory, and 15 to 25 KB payload size. Eliminates Puppeteer and headless browser VPS bloat.
   - Dispatches itemized invoice via Telegram `sendDocument` and transactional SMTP relay (Resend/Brevo) with verified SPF and DKIM.
3. **Write-Behind Persistence Queue (`queue:sheets_sync`) (Finding G-4)**:
   - Decouples stock reservation and QRIS delivery from Google Sheets API network latency.
   - Redis List queue drained by a background worker with a token bucket rate limiter strictly capping writes at 45 requests/minute (leaving 15 RPM safety headroom below the 60 RPM quota).
4. **Dynamic Header Introspection Adapter (Finding G-5)**:
   - Introspects row 1 of `Pesanan_B2B` on startup (`GET Pesanan_B2B!1:1`) to build an in-memory column dictionary.
   - Prevents column corruption when human operators manually insert or reorder spreadsheet columns.
5. **Agent Trinity Tooling Installation**:
   - Install `czlonkowski/n8n-skills` suite into agent configuration.
   - Register MCP servers: `czlonkowski/n8n-mcp`, `@modelcontextprotocol/server-docker`, `timoncool/telegram-api-mcp`, `redis/mcp-redis`, `adalpan/google-sheets-mcp`.
   - Scaffold custom skills in `.agents/skills/`.

---

### 3.3 Tier P2: Ergonomic Polish (Observability and Simulation)

Tier P2 items establish developer ergonomic tools, offline simulation utilities, and automated CI quality gates.

1. **Local Telegram Mock Utility (`watzon/tg-mock`)**:
   - Deploy `watzon/tg-mock` Docker container on local port 8081 for offline test execution without hitting `api.telegram.org`.
   - Populate Golden Fixtures in `tests/fixtures/telegram/` covering 8 canonical customer journeys (complete order, missing slots, callback query clicks, grind confirmation, re-order, cancellation, adversarial external origin, and duplicate update ID).
2. **Custom CLI Test Commands in `bin/rkb`**:
   - `bin/rkb test webhook [fixture]`: Injects test update into local n8n ingress and asserts \(< 50\text{ ms}\) response.
   - `bin/rkb test concurrency`: Executes 50 concurrent requests reserving the last 2.0 kg of `RKB-ARG-CIKAS` to prove zero overselling.
   - `bin/rkb test unique-codes`: Executes 95 concurrent orders for the same subtotal to verify 2-digit to 3-digit escalation.
   - `bin/rkb test sheets-shield`: Simulates 75 chat turns and proves Sheets writes \(\le 15\) RPM.
3. **Automated Adversarial Red-Teaming Suite (`promptfoo`)**:
   - 50-prompt test matrix evaluating jailbreak resistance, prompt injection, and the Three-Layer Argopuro Terroir Defense.
4. **Static CI Linter Gates**:
   - Integrate `n8n-lint` (16 static rules) and `n8n-workflow-validator` into `package.json` scripts (`npm run lint:workflows`).
   - Integrate `compose-lint` to enforce CIS Docker security benchmarks.

---

## 4. Custom Skills Specification

Autonomous coding agents (Claude Code, Hermes, OpenCode) require exact domain context, heuristics, and technical invariants. We specify six tailored repository skills for authoring in `.agents/skills/`:

```
===================================================================================================
                                REPOSITORY CUSTOM SKILLS CATALOG
+---+------------------------------------+--------------------------------------------------------+
| # | Skill Directory                    | Core Governance and Technical Invariants               |
+---+------------------------------------+--------------------------------------------------------+
| 1 | skills/rkb-orchestration/          | Pola A Fast-ACK, Sub-workflow decomposition, pruning   |
| 2 | skills/rkb-telegram-messaging/     | HTML parse_mode standard, 64-byte callbacks, buffers   |
| 3 | skills/emvco-qris-mutator/         | EMVCo MPM TLV, Tag 01/54, CRC16 0x1021 math, PNG URI   |
| 4 | skills/serverless-pdf-lib/         | Pure JS pdf-lib in V8 isolates, Standard 14 fonts, A4  |
| 5 | skills/redis-concurrency-pers/     | noeviction, atomic stock CAS Lua, ZSET unique code Lua |
| 6 | skills/argopuro-terroir-copro/     | FastAPI co-processor, Pydantic v2, 3-Layer Terroir     |
+---+------------------------------------+--------------------------------------------------------+
```

### 4.1 Skill 1: `skills/rkb-orchestration/SKILL.md`

- **Purpose**: Governs n8n workflow authoring under Pola A (n8n Ingress and Gateway Master).
- **Core Rules**:
  1. *Immediate Response Mode*: Webhook Trigger must be configured with `responseMode: "responseNode"`. The immediate next node must execute Redis deduplication (`SET idemp:tg:{update_id} 1 NX EX 900`). If fresh, invoke `Respond to Webhook` (`HTTP 200 OK`, `{"status":"ok"}`) and `sendChatAction: typing` before branching to cognitive sub-workflows.
  2. *Sub-Workflow Modularity*: Workflows must not exceed 25 nodes; logic must be decomposed into 6 discrete sub-workflows (`WF-01-TelegramIngress`, `WF-02-CognitiveRouter`, `WF-03-StockReservation`, `WF-04-Settlement`, `WF-05-ExpiryDaemon`, `WF-06-DigitalInvoicing`).
  3. *Zero-Write Ephemeral Buffering Guardrail*: Google Sheets write nodes are forbidden in conversational turn handling workflows; confined strictly to `commit_order_reservation` and terminal updates.
  4. *Execution Data Hygiene*: All exported workflow JSON must specify `active: false` and contain zero hardcoded API keys. Environment must enforce `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` and `EXECUTIONS_DATA_MAX_AGE=168`.

### 4.2 Skill 2: `skills/rkb-telegram-messaging/SKILL.md`

- **Purpose**: Governs Telegram Bot API interactions, message formatting, and media dispatch.
- **Core Rules**:
  1. *HTML Formatting Mandatory*: Standardize 100% of outbound messages on `parse_mode: "HTML"`. The use of `Markdown` or `MarkdownV2` is forbidden due to escaping fragility on 18 reserved characters (`.`, `-`, `!`, `(`, `)`). Sanitize dynamic parameters using `escapeHtml(str)`: escape only `<`, `>`, and `&`.
  2. *64-Byte Callback Data Limit*: Telegram restricts `callback_data` to a maximum of 64 UTF-8 bytes. Never serialize raw JSON into callback data. Use compact prefixed tokens (`slot_pkg_100g`, `slot_grind_med`, `btn_cancel_order`, `reorder:{order_id}`).
  3. *Callback Query Acknowledgment SLA*: Always invoke `answerCallbackQuery` within 3,000 ms of receiving `callback_query` to clear the client loading spinner.
  4. *Multipart Binary Media Streaming*: Telegram `sendPhoto` does not accept Base64 data URIs. Strip `data:image/png;base64,` prefixes, convert to binary Buffers, and dispatch as `multipart/form-data` with MIME `image/png`. Deliver PDF invoices via `sendDocument` with explicit filename `Invoice-{order_id}.pdf` and MIME `application/pdf`.

### 4.3 Skill 3: `skills/emvco-qris-mutator/SKILL.md`

- **Purpose**: Governs EMVCo Merchant-Presented Mode (MPM) dynamic QRIS payload transformation and CRC16 recalculation.
- **Core Rules**:
  1. *TLV Ordering and Tag 01 Mutation*: QRIS payloads must maintain strict ascending Tag order. Mutate Tag `01` from `11` (Static) to `12` (Dynamic). Length remains `02`.
  2. *Tag 54 Injection*: Format total payable amount (\(\text{subtotal} + k\)) as an integer string without decimals, spaces, or currency symbols. Compute length prefix (for example, `170042` to length `06` to `5406170042`). Inject immediately following Tag `53` (`5303360`).
  3. *Merchant Identity Preservation*: Tags `26` through `51` (Merchant Account Information), including Tag `51` subtag `02` (NMID under `ID.CO.QRIS.WWW`), Tag `52` (MCC `5499`), and merchant location tags (`RKB ROASTERY`, `JEMBER`) must remain completely untouched.
  4. *CRC16-CCITT Polynomial 0x1021*: Strip existing Tag `63`, append literal `6304`, and compute CRC-16/CCITT-FALSE over all characters up to `6304`. Width: 16 bits; Polynomial: `0x1021`; Init: `0xFFFF`; RefIn/RefOut: `false`; XorOut: `0x0000`. Test vector check: `CRC("123456789") == "29B1"`. Append 4-character uppercase hex checksum.

### 4.4 Skill 4: `skills/serverless-pdf-lib/SKILL.md`

- **Purpose**: Governs zero-dependency serverless PDF invoice generation inside Cloudflare Workers using pure JavaScript `pdf-lib`.
- **Core Rules**:
  1. *Elimination of Headless Browsers*: Headless Chromium (Puppeteer/Playwright) is forbidden due to 350 to 550 MB RAM requirements. All invoices must be compiled using `pdf-lib` within Cloudflare Workers V8 isolates (< 15 MB RAM, 25 to 45 ms CPU time).
  2. *Standard 14 Font Strategy*: Use Standard 14 PDF fonts (`Helvetica`, `Helvetica-Bold`). Embedding standard fonts requires zero external network I/O, zero TTF font subsetting CPU penalty, and generates compact PDF binaries (15 to 25 KB).
  3. *A4 Coordinate Mathematics*: Standard A4 dimensions: 595.28 x 841.89 points. Maintain coordinate tracking (\(y\) decrements) for dynamic line items. Draw table headers, borders, customer details, and a diagonal watermark `LUNAS / PAID` (color `rgb(0.85, 0.92, 0.85)`, rotation \(35^\circ\)).
  4. *Binary Stream Emission*: Return `new Response(pdfBytes, { headers: { "Content-Type": "application/pdf" } })`.

### 4.5 Skill 5: `skills/redis-concurrency-persistence/SKILL.md`

- **Purpose**: Governs Redis 7.2 in-memory concurrency controls, atomic Lua scripting, and Google Sheets Zero-Write Ephemeral Buffering.
- **Core Rules**:
  1. *Memory Eviction Hardening*: Redis must run with `--maxmemory-policy noeviction`. Financial ledgers, active distributed locks, and payment code bitsets must never be subject to LRU eviction.
  2. *Atomic Stock CAS Script*: Inventory decrement on micro-lots must be executed via `atomic_stock_decrement.lua` on key `stock:{sku}` in \(< 0.1\text{ ms}\) (replaces coarse order locks and eliminates overselling).
  3. *ZSET Unique Code Allocator*: `active_codes:{subtotal_idr}` must use a Redis Sorted Set (ZSET) with score = \(\text{epoch} + 1800\). Execute `ZREMRANGEBYSCORE` lazy-pruning inside the Lua script before claiming the lowest available 2-digit code (\(10 \le k \le 99\), with dynamic fallback to \(100 \le k \le 999\)).
  4. *Zero-Write Ephemeral Buffering*: Conversational turns (`INIT`, `FAQ_CONSULT`, `DRAFT`) must not write or append to Google Sheets. Commits occur strictly once upon `commit_order_reservation`. Decouple stock locking from Sheets network I/O via the Write-Behind queue (`queue:sheets_sync`) throttled to 45 writes/minute.
  5. *Dynamic Header Introspection*: Fetch row 1 (`Pesanan_B2B!1:1`) on startup to construct an in-memory column index map, neutralizing column reordering by human operators.

### 4.6 Skill 6: `skills/argopuro-terroir-coprocessor/SKILL.md`

- **Purpose**: Governs the Cognitive Co-Processor (`http://hermes:8642`), FastAPI endpoints, Pydantic v2 schemas, and Three-Layer Argopuro Terroir Defense.
- **Core Rules**:
  1. *FastAPI Microservice Standards*: Conforms to OpenAI Chat Completions wire format (`POST /v1/chat/completions`). Use `Annotated` for dependency injection; forbid ellipsis `...` in Pydantic fields; use typed response models with Rust-based `pydantic-core` serialization.
  2. *Three-Layer Argopuro Terroir Defense*:
     - **Layer 1 (Regex Interceptor)**: Flag forbidden non-Argopuro origins (`\b(?:gayo|toraja|mandailing|sidikalang|kintamani|...)\b`) and inject redirection instructions.
     - **Layer 2 (System Prompt Matrix)**: System instructions ground Barista RKB strictly in Mount Argopuro (*Java Rengganis*) terroir, Artaloka fermentation science, and sensory translation matrix.
     - **Layer 3 (Pydantic Tool Gating)**: Restrict `sku` strictly to active Argopuro literals (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`). External origin inputs trigger `OriginRejectedException` returning `ORIGIN_REJECTED`.
  3. *Grinding Irreversibility Advisory Gate*: Pydantic validator mandates `brewing_method_confirmed: true` if `grind_size != "Biji Utuh"`. If unconfirmed, pause checkout and emit structured feedback envelope (`action_required: "EMIT_INLINE_KEYBOARD"`).
  4. *Zero Settlement Authority*: Hermes Agent possesses zero tools to mutate order status to `PAID` or `DELIVERED`. Customer claims must be met with polite guidance to await automated webhook reconciliation.

---

## 5. Risk and Resource Impact Analysis

### 5.1 Host VPS Memory and CPU Budget Analysis

The host environment runs Ubuntu 24.04 LTS on a 2 vCPU, 4,096 MB RAM Virtual Private Server with a 4 GB NVMe swapfile. The containerized stack consists of four services:

```
+---------------------------------------------------------------------------------------------------+
| Container Service       | Base Image / Runtime     | Memory Limit  | Steady-State RAM | CPU Quota |
+---------------------------------------------------------------------------------------------------+
| Host OS and Daemons     | Ubuntu 24.04 LTS         | N/A           | ~450 MB          | Shared    |
| Docker Engine           | Docker CE 27.x           | N/A           | ~130 MB          | Shared    |
| cloudflared             | cloudflare/cloudflared   | 128 MB        | ~40 MB           | 0.25 vCPU |
| Redis Store             | redis:7.2-alpine         | 128 MB        | ~30 MB           | 0.25 vCPU |
| n8n Master Orchestrator | n8nio/n8n:latest (V8)    | 1280 MB       | ~650 MB          | 1.00 vCPU |
| Hermes Agent Co-Proc    | Python 3.12 / FastAPI    | 1024 MB       | ~460 MB          | 1.00 vCPU |
+---------------------------------------------------------------------------------------------------+
| TOTAL PEAK ALLOCATION   | 1,760 MB (43.0% of Host RAM)             | FREE HEADROOM: 2,336 MB (57.0%)   |
+---------------------------------------------------------------------------------------------------+
```

- **Memory Safety Margin**: Steady-state utilization consumes 1,760 MB, leaving 2,336 MB (57.0%) unallocated headroom. This eliminates kernel OOM killer triggers and guarantees ample page cache memory for Linux VFS.
- **The Local LLM Fallacy Disproven**: Loading local 8B model weights (for example, Nous Hermes 3 8B Q4) requires 6.32 GB RAM, instantly exhausting host memory and crashing VPS daemons. Offloading token generation to OpenAI-compatible cloud routers solves both memory and latency constraints.
- **V8 Heap Constraint**: n8n container environment enforces `NODE_OPTIONS=--max-old-space-size=1024`. Execution pruning (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`) prevents SQLite disk bloat and IOPS thrashing on VPS NVMe storage.

### 5.2 Cloudflare Free Tier Edge Worker Boundaries

```
+---------------------------------------------------------------------------------------------------+
| Metric / Constraint            | Cloudflare Free Limit    | RKB Worker Consumption| Safety Margin |
+---------------------------------------------------------------------------------------------------+
| Memory Limit per Isolate       | 128 MB                   | 8 MB to 15 MB         | > 88% Free    |
| CPU Execution Time per Request | 10 ms to 50 ms           | 3 ms to 45 ms         | > 50% Free    |
| Compressed Bundle Size         | 1,000 KB (1 MB)          | 35 KB to 210 KB       | > 79% Free    |
| Daily Request Quota            | 100,000 requests / day   | ~1,500 requests / day | 98.5% Free    |
+---------------------------------------------------------------------------------------------------+
```

- **QRIS Edge Worker**: Runs synchronously in 3 to 8 ms CPU time, allocating ~8 MB RAM.
- **PDF Invoice Worker**: `pdf-lib` executes pure JavaScript layout in 25 to 45 ms CPU time, allocating ~12 MB RAM. Fits within the 128 MB isolate limit.
- **Email Ingestion Worker**: `postal-mime` processes raw email streams in 10 to 20 ms CPU time, allocating ~15 MB RAM.

### 5.3 Google Sheets API Quota Protection Budget

Google Sheets API v4 enforces a strict ceiling of 60 write requests per minute per project:

$$\mathcal{Q}_{\text{write\_limit}} = 60 \text{ requests / minute}$$

```
===================================================================================================
                                GOOGLE SHEETS QUOTA CONSUMPTION COMPARISON
+-----------------------------------+-----------------------------------+-------------------------+
| Architecture Model                | Peak 15 Concurrent Customers      | Write Quota Status      |
+-----------------------------------+-----------------------------------+-------------------------+
| Naive Architecture (No Buffering) | 15 users x 5 turns = 75 writes/min| EXHAUSTED (HTTP 429)    |
| Zero-Write Ephemeral Buffering    | 15 users x 1 write = 15 writes/min| PROTECTED (25% Quota)   |
| Write-Behind Queue (Throttled)    | Capped at 45 writes/min maximum   | 100% PROTECTED (15 Head)|
+-----------------------------------+-----------------------------------+-------------------------+
===================================================================================================
```

- **Zero-Write Ephemeral Buffering**: Turns 1 to \(N-1\) are buffered strictly in Redis and Hermes SQLite `SessionDB`. Google Sheets receives writes strictly once per confirmed order reservation.
- **Zero-Read Quota Shield**: Catalog inquiries, pricing checks, and tasting notes read completely from Redis `cache:katalog_kopi` (TTL 300s). Google Sheets read consumption during customer chat dialogues remains at 0 reads/minute.
- **Write-Behind Queue Headroom**: Queue worker caps write commits at 45 RPM, leaving an unyielding 15 RPM safety buffer for administrative updates in `Katalog_Kopi`.

### 5.4 Token Budget, Latency SLAs, and Circuit Breaker Guardrails

- **Token Budget Optimization**:
  - *Development Profile*: Model completions route through `9router` (port 20128). In-memory request caching and semantic deduplication reduce developer token expenditure to $0.00 during test cycles.
  - *Production Profile*: Model completions route through `ClassAI Router` using `gemini-3.8-flash`. Progressive Disclosure (`skills_list()`) limits initial context injection to ~3,000 tokens, maintaining turn cost at \(< \$0.0003\).
- **End-to-End Latency SLAs**:
  - *Telegram Synchronous ACK*: Enforced \(< 50\text{ ms}\) (Telegram timeout boundary: 5,000 ms).
  - *Tier 1 Cognitive Turn*: Target P95 \(< 2,500\text{ ms}\); hard socket deadline \(4,000\text{ ms}\).
  - *Tier 2 Warm Failover Turn*: Target P95 \(< 1,800\text{ ms}\); hard socket deadline \(4,000\text{ ms}\).
  - *Tier 3 Cold Fallback Turn*: Target P95 \(< 250\text{ ms}\) (deterministic Telegram button dispatch).
  - *Dynamic QRIS Generation*: P95 \(< 100\text{ ms}\) at Cloudflare edge.
  - *Automated Settlement Reconciliation*: Order transitioned to `PAID` within 3,000 ms of email delivery.

---

## 6. Implementation Handoff and Verification Protocol

With this proposal approved by the engineering sponsor, implementation proceeds under the Spec-Driven Development (SDD) lifecycle established in [spec-driven-development.md](file:///home/rizz/dev/rkb-chatbot/docs/agents/spec-driven-development.md).

```mermaid
flowchart TD
    Step1["1. Author Custom Skills in .agents/skills/"]
    Step2["2. Configure MCP Servers in Project Configuration"]
    Step3["3. Implement Tier P0 Foundations (Redis Lua, CF Tunnel, Fast-ACK)"]
    Step4["4. Execute CI Verification Suite (verify-master.sh, bin/rkb test)"]
    Step5["5. Graduate Feature Slices to Living Specs"]

    Step1 --> Step2
    Step2 --> Step3
    Step3 --> Step4
    Step4 --> Step5
```

### 6.1 Hand-off Command Reference

Future implementer subagents must execute the following procedures:

1. **Verify Host Tooling Prerequisites**:
   ```bash
   mise current
   9router --version
   wrangler --version
   ```
2. **Execute Test Fixture Verification**:
   ```bash
   ./docs/superpowers/plans/verify-master.sh
   ./docs/superpowers/plans/verify-rkb-cli.sh
   ```
3. **Scaffold First SDD Tracer Bullet (`feat-qris-settlement-engine`)**:
   ```bash
   bin/rkb new-feature qris-settlement-engine
   ```
