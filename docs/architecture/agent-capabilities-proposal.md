<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# Developer Agent Harness Capabilities Proposal: Skills, MCP Servers, and Local Tooling

**Document Reference**: `RKB-PROP-HARNESS-2026-V1`  
**Governing Technical Specification**: `RFC-RKB-BOT-2026-V1` (`.scratch/prd.md`) and [domain-design-proposal.md](file:///home/rizz/dev/rkb-chatbot/docs/architecture/domain-design-proposal.md)  
**Harness Target**: Autonomous Coding Agents (Antigravity, Claude Code, Cursor, OpenCode)  
**Target Application**: Conversational Commerce and Settlement Bot Ecosystem  
**Author**: Lead Principal Enterprise & Agent Systems Architect  
**Status**: Temporal Architecture Proposal (Approved by Engineering Sponsor)  
**Date**: November 2026  
**Companion Research Synthesis**: [synthesized-skills-proposal.md](file:///home/rizz/.gemini/antigravity/brain/5f7f0a83-135c-42c7-b686-896af42e9e71/synthesized-skills-proposal.md)

---

## 1. Architectural Scope and Context Boundary

This proposal defines the official tooling, procedural knowledge, and protocol capabilities required by **Autonomous Developer Agents (the Harness Layer)** operating within this repository. 

To maintain strict conceptual clarity, this specification decouples the *Subject* (the engineering agent writing code) from the *Object* (the runtime application being built):

```
===================================================================================================
                                THE AGENT CONTEXT SEPARATION MODEL
+-------------------------------------------------------------------------------------------------+
| CONTEXT A: DEVELOPER AGENT HARNESS (Meta-Level: "The Builder")                                  |
| Subject: Coding assistants (Antigravity, Claude Code, Cursor, OpenCode) operating in this repo.|
| Assets:  Procedural Skills (.agents/skills/), Protocol MCP Servers, and Local CLI Test Tools.   |
| Mandate: Prevent hallucinations, enforce domain constraints, and automate deterministic testing.|
+-------------------------------------------------------------------------------------------------+
                                                │
                                                ▼ (Designs, Codes, Tests, Deploys)
+-------------------------------------------------------------------------------------------------+
| CONTEXT B: PRODUCTION RUNTIME BOT (Object-Level: "The System Under Construction")               |
| Subject: Conversational commerce application running on VPS and Cloudflare Edge.               |
| Assets:  n8n supervisor workflows, Hermes co-processor container, Edge Workers, and Redis.     |
| Mandate: Ingest Telegram updates, serve coffee inquiries, reserve stock, and settle QRIS.      |
+-------------------------------------------------------------------------------------------------+
===================================================================================================
```

By establishing this separation, all skills specified in this document serve as **Engineering Rulebooks and Guardrails for Developer Agents**, ensuring that any coding agent assigned to implement a feature slice adheres to the physical, financial, and concurrency invariants of the target platform.

---

## 2. Target Application Constraints and Architectural Invariants

The target application operates within strict physical boundaries on an unmanaged Ubuntu 24.04 LTS VPS with 2 vCPUs, 4,096 MB RAM, and a 4 GB NVMe swapfile. Developer agents must design, write, and verify code that complies with the following six non-negotiable invariants:

```
===================================================================================================
                                TARGET VPS RAM ALLOCATION ENVELOPE (4,096 MB)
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
    subgraph WAN ["Cloudflare Edge and Public Ingress (Edge ZTNA)"]
        TG["Telegram Bot API Gateway"]
        ShopeeMIME["ShopeePay and Airpay Settlement Emails"]
        CFTunnel["Cloudflare Tunnel Connector (UDP/7844 QUIC)"]
        CFEmail["Cloudflare Email Routing (settlement@domain.tld)"]
        WorkerQRIS["Dynamic QRIS Edge Worker (POST /qris/generate)<br/>Tag 01 Mutation, Tag 54, CRC16 0x1021"]
        WorkerEmail["Email Ingestion Worker (postal-mime)<br/>POST /webhook/settlement"]
        WorkerPDF["PDF Invoice Worker (POST /invoice/generate)<br/>pdf-lib Pure JS Engine (&lt; 200ms)"]
        RouterAPI["Model Router (9router Dev / ClassAI Prod)"]
    end

    subgraph VPSHost ["Ubuntu 24.04 LTS VPS (100% Inbound Ports Dropped)"]
        TunnelDaemon["cloudflared Daemon"]
        
        subgraph BridgeNet ["Docker Network: app_internal (172.28.10.0/24)"]
            subgraph IngressPlane ["Authoritative Ingress and State Master"]
                N8N["n8n Workflow Engine (:5678)<br/>- Fast-ACK (&lt; 50ms Immediate 200 OK)<br/>- Two-Tier State Machine Supervisor<br/>- 60s Expiry Rollback Daemon<br/>- Three-Tier Circuit Breaker Tripper"]
                Redis["Redis 7.2 Alpine (:6379)<br/>- maxmemory-policy: noeviction<br/>- Atomic Lua Stock CAS (stock:SKU)<br/>- Atomic Lua ZSET Unique Code Allocator<br/>- Catalog Cache (TTL 300s) and 15m Dedup"]
            end

            subgraph CognitivePlane ["Cognitive Co-Processing Plane"]
                Hermes["Hermes Agent Container (:8642)<br/>- Internal FastAPI / OpenAI Wire Server<br/>- Multi-Layer Domain Defense<br/>- Pydantic v2 Slot Extractor (S)<br/>- Grinding Irreversibility Gate<br/>- Ephemeral SessionDB (SQLite+FTS5)"]
            end
        end
    end

    subgraph Datastores ["External Persistent Storage"]
        Sheets["Google Sheets API v4 (Service Account JSON)<br/>- Inventory Catalog (Persistent Inventory SSOT)<br/>- Transactional Ledger (Pesanan_B2B)<br/>- Zero-Write Ephemeral Buffering Protected"]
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

### 2.1 Invariant Rules for Developer Agents

| Invariant Identifier | Architectural Contract | Mandatory Rule for Developer Agents |
| :--- | :--- | :--- |
| **`INV-POLA-A`** | **Pola A Ingress and Gateway Master** | Never write code exposing Hermes Agent directly to public webhooks. n8n must remain the sole public ingress point via Cloudflare Tunnel. Hermes listens strictly inside internal Docker network `app_internal`. |
| **`INV-FAST-ACK`** | **Sub-50ms Webhook Fast-ACK** | Ensure n8n Webhook triggers operate in *Immediate Response Mode* returning `HTTP 200 OK` within 50 ms. Coding agents must insert atomic Redis deduplication (`SET idemp:tg:{update_id} 1 NX EX 900`) immediately after the trigger. |
| **`INV-ZERO-WRITE`** | **Zero-Write Ephemeral Buffering** | Never emit Google Sheets write calls during conversational turns (`INIT`, `FAQ_CONSULT`, `DRAFT`). Buffer chat turns in Redis session hashes and Hermes SQLite `SessionDB`. Commit to Google Sheets strictly once upon `commit_order_reservation`. |
| **`INV-TWO-TIER`** | **Supervised Two-Tier State Separation** | Never grant Hermes tools authority to mutate order status to `PAID` or `DELIVERED`. The `PAID` transition belongs exclusively to n8n upon receiving authenticated settlement callbacks bearing `X-Settlement-Secret`. |
| **`INV-TERROIR`** | **Multi-Layer Domain Defense** | Implement a three-layer boundary guardrail: (1) Regex pre-hook interceptor, (2) System prompt redirection matrix, and (3) Pydantic tool gate raising `OriginRejectedException` for unapproved origins. |
| **`INV-CONCURRENCY`** | **Deterministic Concurrency and QRIS Settlement** | Mandate Redis `noeviction` policy, atomic stock CAS Lua scripts (`atomic_stock_decrement.lua`), atomic ZSET unique payment code allocation, and 60-second cron rollback sweeps. |

---

## 3. The Trinity of Developer Agent Capabilities

To turn coding agents into high-confidence implementers, this proposal organizes harness capabilities into three synchronized layers:
1. **Agent Skills (`.agents/skills/`)**: Agnostic procedural knowledge, technical guardrails, and domain heuristics.
2. **Model Context Protocol (MCP) Servers**: Protocol bridges allowing coding agents to inspect active runtimes, databases, and container states.
3. **Local CLI Tools and Test Harnesses**: Offline deterministic test suites and binaries enforcing code correctness in CI.

```
===================================================================================================
                        THE CONSOLIDATED DEVELOPER HARNESS MATRIX
+---------------------------------+---------------------------------+-------------------------------+
|     1. AGENT SKILLS (IN-REPO)   |       2. MCP PROTOCOL SERVERS   |       3. LOCAL CLI HARNESS    |
+---------------------------------+---------------------------------+-------------------------------+
| - n8n-workflow-governance       | Profile A (Local Workstation):  | - mise (Toolchain runtime)    |
| - telegram-bot-guardrails       | - cloudflare-api (Remote MCP)   | - n8n-workflow-validator      |
| - emvco-qris-mutator            | - cloudflare-docs (Remote MCP)  | - n8n-lint (16 static rules)  |
| - serverless-pdf-lib            | - google-sheets-mcp (Local dev) | - compose-lint and checkov    |
| - redis-concurrency-persistence | - czlonkowski/n8n-mcp           | - watzon/tg-mock (Docker mock)|
| - cognitive-coprocessor-patterns| Profile B (Remote / VPS Host):  | - redis-cli (--ldb Lua debug) |
| - czlonkowski/n8n-skills (Pack) | - @mcp/server-docker (VPS CE)   | - 9router v0.5.119 (:20128)   |
| - wrangler and cf-email (Upstrm)| - redis/mcp-redis (VPS Redis)   | - bun test, uv run pytest     |
| - fastapi and prompt-injection  | - timoncool/telegram-api-mcp    | - ./bin/zerog & sdd/cli.ts    |
+---------------------------------+---------------------------------+-------------------------------+
```

### 3.1 Domain Capabilities Mapping

```mermaid
flowchart LR
    subgraph D1 ["Domain 1: Orchestration Governance"]
        S1["Skill: n8n-workflow-governance<br/>Adopted: n8n-skills suite"]
        M1["MCP: czlonkowski/n8n-mcp (Profile A)<br/>docker-mcp (Profile B)"]
        C1["CLI: n8n-workflow-validator<br/>n8n-lint, compose-lint"]
    end

    subgraph D2 ["Domain 2: Messaging Guardrails"]
        S2["Skill: telegram-bot-guardrails<br/>Adopted: telegram-bot-api"]
        M2["MCP: timoncool/telegram-api-mcp (Profile B)"]
        C2["CLI: watzon/tg-mock<br/>bun test (webhook fixtures)"]
    end

    subgraph D3 ["Domain 3: Cryptography and Edge Engine"]
        S3["Skill: emvco-qris-mutator<br/>Skill: serverless-pdf-lib<br/>Adopted: wrangler, cf-email"]
        M3["MCP: cloudflare-api, cloudflare-docs (Profile A)"]
        C3["CLI: wrangler v4, miniflare<br/>bun test (CRC16/PDF vectors)"]
    end

    subgraph D4 ["Domain 4: State and Storage Protection"]
        S4["Skill: redis-concurrency-persistence"]
        M4["MCP: google-sheets-mcp (Profile A)<br/>redis/mcp-redis (Profile B)"]
        C4["CLI: redis-cli --ldb<br/>verify-inventory-atomicity.ts"]
    end

    subgraph D5 ["Domain 5: Cognitive Co-Processing"]
        S5["Skill: cognitive-coprocessor-patterns<br/>Adopted: fastapi, prompt-injection"]
        M5["MCP: promptfoo red-teaming (Profile A)"]
        C5["CLI: 9router (:20128), uv pytest<br/>k6, autocannon"]
    end
```

---

## 4. Agnostic Custom Skills Specifications

The repository standardizes all developer agent instructions under `.agents/skills/<skill-name>/SKILL.md`. These files serve as **Engineering Rulebooks and Heuristics** for autonomous coding agents:

```
===================================================================================================
                            AGNOSTIC DEVELOPER SKILLS CATALOG
+---+------------------------------------+--------------------------------------------------------+
| # | Skill Directory                    | Core Engineering Guardrails Enforced                   |
+---+------------------------------------+--------------------------------------------------------+
| 1 | skills/n8n-workflow-governance/    | Pola A Fast-ACK, Sub-workflow decomposition, pruning   |
| 2 | skills/telegram-bot-guardrails/    | HTML parse_mode standard, 64-byte callbacks, buffers   |
| 3 | skills/emvco-qris-mutator/         | EMVCo MPM TLV, Tag 01/54, CRC16 0x1021 math, PNG URI   |
| 4 | skills/serverless-pdf-lib/         | Pure JS pdf-lib in V8 isolates, Standard 14 fonts, A4  |
| 5 | skills/redis-concurrency-pers/     | noeviction, atomic stock CAS Lua, ZSET unique code Lua |
| 6 | skills/cognitive-coprocessor-pat/  | FastAPI co-processor, Pydantic v2, Domain Confinement  |
+---+------------------------------------+--------------------------------------------------------+
```

### 4.1 Skill 1: `skills/n8n-workflow-governance/SKILL.md`

- **Harness Role**: Guides coding agents when creating or modifying n8n workflow JSON configurations.
- **Rules Enforced**:
  1. *Immediate Response Mode*: Webhook Trigger nodes must set `responseMode: "responseNode"`. The immediate subsequent node must execute Redis deduplication (`SET idemp:tg:{update_id} 1 NX EX 900`). If fresh, invoke `Respond to Webhook` (`HTTP 200 OK`, `{"status":"ok"}`) and `sendChatAction: typing` before branching to cognitive sub-workflows.
  2. *Sub-Workflow Modularity*: Workflows must not exceed 25 nodes; monolithic workflows are forbidden. Logic must decompose into 6 discrete sub-workflows (`WF-01-TelegramIngress`, `WF-02-CognitiveRouter`, `WF-03-StockReservation`, `WF-04-Settlement`, `WF-05-ExpiryDaemon`, `WF-06-DigitalInvoicing`).
  3. *Zero-Write Ephemeral Buffering*: Google Sheets write nodes are forbidden in conversational turn handling workflows; confined strictly to `commit_order_reservation` and terminal updates.
  4. *Execution Data Hygiene*: Exported workflow JSON must specify `active: false` and contain zero hardcoded credentials. The environment must configure `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` and `EXECUTIONS_DATA_MAX_AGE=168`.

### 4.2 Skill 2: `skills/telegram-bot-guardrails/SKILL.md`

- **Harness Role**: Guides coding agents when authoring Telegram messaging handlers, formatters, and dispatchers.
- **Rules Enforced**:
  1. *Mandatory HTML Formatting*: Standardize 100% of outbound messages on `parse_mode: "HTML"`. The use of `Markdown` or `MarkdownV2` is forbidden due to escaping fragility across 18 reserved characters (`.`, `-`, `!`, `(`, `)`). Sanitize dynamic strings using `escapeHtml(str)`: escape only `<`, `>`, and `&`.
  2. *64-Byte Callback Data Ceiling*: Telegram restricts `callback_data` to 64 UTF-8 bytes. Never serialize raw JSON into callback data. Use compact prefixed tokens (`pkg_100g`, `grd_med`, `btn_cancel`, `reord:{id}`).
  3. *Callback Acknowledgment SLA*: Always invoke `answerCallbackQuery` within 3,000 ms of receiving `callback_query` to clear the client loading spinner.
  4. *Multipart Binary Media Streaming*: Telegram `sendPhoto` does not accept Base64 data URIs. Strip `data:image/png;base64,` prefixes, convert to binary Buffers, and dispatch as `multipart/form-data` with MIME `image/png`. Deliver PDF invoices via `sendDocument` with explicit filename `Invoice-{id}.pdf` and MIME `application/pdf`.

### 4.3 Skill 3: `skills/emvco-qris-mutator/SKILL.md`

- **Harness Role**: Guides coding agents when authoring EMVCo Merchant-Presented Mode dynamic QRIS generator functions.
- **Rules Enforced**:
  1. *TLV Ordering and Tag 01 Mutation*: QRIS payloads must maintain strict ascending Tag order. Mutate Tag `01` from `11` (Static) to `12` (Dynamic). Length remains `02`.
  2. *Tag 54 Injection*: Format total payable amount (\(\text{subtotal} + k\)) as an integer string without decimals, spaces, or currency symbols. Compute length prefix (for example, `170042` to length `06` to `5406170042`). Inject immediately following Tag `53` (`5303360`).
  3. *Merchant Identity Preservation*: Tags `26` through `51` (Merchant Account Information), including Tag `51` subtag `02` (NMID under `ID.CO.QRIS.WWW`), Tag `52` (MCC `5499`), and merchant location tags must remain completely untouched.
  4. *CRC16-CCITT Polynomial 0x1021*: Strip existing Tag `63`, append literal `6304`, and compute CRC-16/CCITT-FALSE over all characters up to `6304`. Width: 16 bits; Polynomial: `0x1021`; Init: `0xFFFF`; RefIn/RefOut: `false`; XorOut: `0x0000`. Test vector check: `CRC("123456789") == "29B1"`. Append 4-character uppercase hex checksum.

### 4.4 Skill 4: `skills/serverless-pdf-lib/SKILL.md`

- **Harness Role**: Guides coding agents when generating serverless PDF invoices inside Cloudflare Workers using pure JavaScript `pdf-lib`.
- **Rules Enforced**:
  1. *Elimination of Headless Browsers*: Headless Chromium (Puppeteer/Playwright) is forbidden due to 350 to 550 MB RAM requirements. All invoices must be compiled using `pdf-lib` within Cloudflare Workers V8 isolates (< 15 MB RAM, 25 to 45 ms CPU time).
  2. *Standard 14 Font Strategy*: Use Standard 14 PDF fonts (`Helvetica`, `Helvetica-Bold`). Embedding standard fonts requires zero external network I/O, zero TTF font subsetting CPU penalty, and generates compact PDF binaries (15 to 25 KB).
  3. *A4 Coordinate Mathematics*: Standard A4 dimensions: 595.28 x 841.89 points. Maintain coordinate tracking (\(y\) decrements) for dynamic line items. Draw table headers, borders, customer details, and a diagonal watermark `LUNAS / PAID` (color `rgb(0.85, 0.92, 0.85)`, rotation \(35^\circ\)).
  4. *Binary Stream Emission*: Return `new Response(pdfBytes, { headers: { "Content-Type": "application/pdf" } })`.

### 4.5 Skill 5: `skills/redis-concurrency-persistence/SKILL.md`

- **Harness Role**: Guides coding agents when authoring concurrency locks, stock decrement routines, and datastore adapters.
- **Rules Enforced**:
  1. *Memory Eviction Hardening*: Redis must run with `--maxmemory-policy noeviction`. Financial ledgers, active distributed locks, and payment code bitsets must never be subject to LRU eviction.
  2. *Atomic Stock CAS Script*: Inventory decrement on micro-lots must be executed via `atomic_stock_decrement.lua` on key `stock:{sku}` in \(< 0.1\text{ ms}\) (replaces coarse order locks and eliminates overselling).
  3. *ZSET Unique Code Allocator*: `active_codes:{subtotal_idr}` must use a Redis Sorted Set (ZSET) with score = \(\text{epoch} + 1800\). Execute `ZREMRANGEBYSCORE` lazy-pruning inside the Lua script before claiming the lowest available 2-digit code (\(10 \le k \le 99\), with dynamic fallback to \(100 \le k \le 999\)).
  4. *Zero-Write Ephemeral Buffering*: Conversational turns (`INIT`, `FAQ_CONSULT`, `DRAFT`) must not write or append to Google Sheets. Commits occur strictly once upon `commit_order_reservation`. Decouple stock locking from Sheets network I/O via the Write-Behind queue (`queue:sheets_sync`) throttled to 45 writes/minute.
  5. *Dynamic Header Introspection*: Fetch row 1 (`Pesanan_B2B!1:1`) on startup to construct an in-memory column index map, neutralizing column reordering by human operators.

### 4.6 Skill 6: `skills/cognitive-coprocessor-patterns/SKILL.md`

- **Harness Role**: Guides coding agents when writing FastAPI microservice endpoints, Pydantic v2 schemas, and cognitive guardrails.
- **Rules Enforced**:
  1. *FastAPI Microservice Standards*: Conforms to OpenAI Chat Completions wire format (`POST /v1/chat/completions`). Use `Annotated` for dependency injection; forbid ellipsis `...` in Pydantic fields; use typed response models with Rust-based `pydantic-core` serialization.
  2. *Multi-Layer Domain Defense*:
     - **Layer 1 (Regex Interceptor)**: Flag forbidden domain terms and inject redirection instructions into conversational context.
     - **Layer 2 (System Prompt Matrix)**: Ground agent system instructions strictly in authorized product domains and sensory translation matrices.
     - **Layer 3 (Pydantic Tool Gating)**: Restrict tool schemas strictly to active catalog SKU literals. External inputs trigger `OriginRejectedException` returning `ORIGIN_REJECTED`.
  3. *Grinding Irreversibility Advisory Gate*: Pydantic validator mandates `brewing_method_confirmed: true` if `grind_size != "Biji Utuh"`. If unconfirmed, pause checkout and emit structured feedback envelope (`action_required: "EMIT_INLINE_KEYBOARD"`).
  4. *Zero Settlement Authority*: Hermes Agent possesses zero tools to mutate order status to `PAID` or `DELIVERED`. Customer claims must be met with polite guidance to await automated webhook reconciliation.

---

## 5. Model Context Protocol Stratification

To prevent tool connection failures, the harness divides MCP servers into two operational profiles:

```
===================================================================================================
                                MCP ENVIRONMENT STRATIFICATION
+-----------------------------------+-----------------------------------+-------------------------+
| Profile Identifier                | Target Environment                | Active MCP Servers      |
+-----------------------------------+-----------------------------------+-------------------------+
| Profile A (Local Workstation)     | Developer machine (No Docker CE)  | - cloudflare-api        |
|                                   |                                   | - cloudflare-docs       |
|                                   |                                   | - google-sheets-mcp     |
|                                   |                                   | - czlonkowski/n8n-mcp   |
+-----------------------------------+-----------------------------------+-------------------------+
| Profile B (Remote / VPS Staging)  | Ubuntu 24.04 LTS VPS Host         | - @mcp/server-docker    |
|                                   |                                   | - redis/mcp-redis       |
|                                   |                                   | - telegram-api-mcp      |
+-----------------------------------+-----------------------------------+-------------------------+
===================================================================================================
```

### 5.1 Profile A: Local Dev Workstation Configuration

Activated when developer agents work in this local IDE repository:
- `cloudflare-api` (Remote official MCP via Code Mode): Allows agents to scaffold, configure, and inspect Cloudflare Worker deployments.
- `cloudflare-docs` (Remote official MCP): Provides authoritative Cloudflare documentation directly to the agent context.
- `google-sheets-mcp`: Enables agents to verify spreadsheet headers and inspect test fixture rows using a local Service Account JSON.
- `czlonkowski/n8n-mcp`: Enables agents to lint, validate, and package n8n workflow nodes locally.

### 5.2 Profile B: Remote / VPS Staging Configuration

Activated when developer agents are dispatched to inspect, configure, or troubleshoot the target VPS environment:
- `@modelcontextprotocol/server-docker`: Allows agents to inspect container health, logs, and bridge networks on the host Docker daemon.
- `redis/mcp-redis`: Enables real-time key inspection, Lua script debugging, and memory eviction monitoring.
- `timoncool/telegram-api-mcp`: Enables end-to-end webhook validation, message dispatch testing, and rate-limit diagnostics.

---

## 6. Local CLI Tooling and Test Harnesses

The developer harness relies on deterministic local binaries managed by `mise`:

1. **Toolchain Runtime Baseline (`mise`)**:
   - Node.js 26.13.1, Bun 1.4.4, Python 3.15.2, uv 0.13.8, wrangler 4.161.0, 9router 0.5.119, k6, autocannon, xh, curlie, jq, yq, and typst.
2. **Local Simulation and Mocking Harnesses**:
   - `watzon/tg-mock`: Lightweight Telegram Bot API mock container for offline test runs without hitting production Telegram endpoints.
   - Golden Fixtures (`tests/fixtures/telegram/`): 8 customer journeys verifying Fast-ACK, slot extraction, grinding gate, and rollback.
   - `9router` (Local port 20128): Zero-cost local developer LLM router providing request caching and prompt deduplication.
3. **Automated Verification Harnesses (`bun test` & `pytest`)**:
   - `webhook` fixtures: Validates sub-50ms Fast-ACK on incoming webhooks.
   - `concurrency` suite: Executes 50 concurrent stock reservations verifying atomic CAS behavior.
   - `unique-codes` suite: Executes 95 concurrent order reservations verifying 2-digit to 3-digit escalation.
   - `sheets-shield` suite: Simulates 75 chat turns verifying Sheets writes remain \(\le 15\) RPM.

---

## 7. Phased Implementation Roadmap for Developer Harness

```
===================================================================================================
                                HARNESS ROLLOUT ROADMAP
+-------------------------------------------------------------------------------------------------+
| P0: CRITICAL FOUNDATION (Agnostic Skills in .agents/skills/ and Core Concurrency Lua Scripts)   |
| P1: HIGH-VALUE ACCELERATORS (MCP Profile A Registration and Write-Behind Persistence Harness)   |
| P2: ERGONOMIC POLISH (Local Telegram Mock, Automated Test Harnesses, and Static CI Linters)     |
+-------------------------------------------------------------------------------------------------+
```

### 7.1 Tier P0: Critical Foundation (Blockers)

1. **Author Agnostic Skills in `.agents/skills/`**:
   - Scaffold the 6 custom skills: `skills/n8n-workflow-governance/`, `skills/telegram-bot-guardrails/`, `skills/emvco-qris-mutator/`, `skills/serverless-pdf-lib/`, `skills/redis-concurrency-persistence/`, and `skills/cognitive-coprocessor-patterns/`.
2. **Implement Concurrency Lua Scripts and Redis Config**:
   - Deploy `atomic_stock_decrement.lua` and `atomic_allocate_unique_code.lua`.
   - Configure `--maxmemory-policy noeviction` in Docker Compose configurations.
3. **Deploy Fast-ACK and Idempotency Sub-workflows**:
   - Implement sub-50ms Fast-ACK and 15-minute Redis idempotency deduplication in n8n.
4. **Deploy EMVCo Dynamic QRIS Edge Worker**:
   - Implement Tag 01 mutation, Tag 54 injection, and CRC16-CCITT polynomial `0x1021` verification in `workers/qris-generator`.

### 7.2 Tier P1: High-Value Accelerators

1. **Register MCP Profile A (Local Workstation)**:
   - Configure `cloudflare-api`, `google-sheets-mcp`, and `czlonkowski/n8n-mcp` in project configuration.
2. **Implement Pure JS PDF Invoice Worker**:
   - Scaffold `workers/invoice-generator` using `pdf-lib` with Standard 14 fonts.
3. **Implement Write-Behind Persistence Queue**:
   - Build throttled Redis queue worker capping Sheets write commits at 45 requests/minute.
4. **Scaffold Dynamic Header Introspection Adapter**:
   - Implement startup introspection of `Pesanan_B2B!1:1`.

### 7.3 Tier P2: Ergonomic Polish

1. **Scaffold Local Telegram Mock (`watzon/tg-mock`)**:
   - Deploy Docker Compose mock service on port 8081 with 8 Golden Fixtures.
2. **Add Automated Verification Suites (`mise run test`)**:
   - Implement `webhook`, `concurrency`, `unique-codes`, and `sheets-shield` test suites.
3. **Configure CI Static Linters**:
   - Add `npm run lint:workflows` with `n8n-lint` and `n8n-workflow-validator`.
   - Add `compose-lint` for container security audits.

---

## 8. Implementation Hand-off Protocol

With this proposal approved by the engineering sponsor, implementation proceeds under the Spec-Driven Development (SDD) lifecycle established in [spec-driven-development.md](file:///home/rizz/dev/rkb-chatbot/docs/agents/spec-driven-development.md).

```mermaid
flowchart TD
    Step1["1. Author Agnostic Skills in .agents/skills/"]
    Step2["2. Configure MCP Profile A in Project Tooling"]
    Step3["3. Implement Tier P0 Foundations (Redis Lua, CF Tunnel, Fast-ACK)"]
    Step4["4. Execute CI Verification Suite (verify-master.sh, sdd/cli.ts validate)"]
    Step5["5. Graduate Feature Slices to Living Specs"]

    Step1 --> Step2
    Step2 --> Step3
    Step3 --> Step4
    Step4 --> Step5
```

### 8.1 Command Sequence for Future Implementer Agents

Future coding agents assigned to implement feature slices must execute the following sequence:

1. **Verify Toolchain Prerequisites**:
   ```bash
   mise current
   9router --version
   wrangler --version
   ```
2. **Verify Master Test Suite**:
   ```bash
   ./docs/superpowers/plans/verify-master.sh
   bun test ./.agents/scripts/sdd/tests/cli.test.ts ./.agents/scripts/sdd/tests/bootstrap.test.ts
   ```
3. **Scaffold First SDD Tracer Bullet (`qris-settlement-engine`)**:
   ```bash
   ./bin/zerog feature new qris-settlement-engine --context=settlement-reconciliation
   ```
