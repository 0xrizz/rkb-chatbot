# RFC RFC-RKB-BOT-2026-V1: Automated Telegram Chatbot, Dynamic QRIS (EMVCo) Settlement, and Multi-Channel Invoicing Ecosystem for RKB Roastery

**Specification Identifier**: `RFC-RKB-BOT-2026-V1`  
**Target Enterprise / Organization**: `RKB Roastery` (Rumah Kopi Banjarsengon — Unincorporated Sole Proprietorship / UMKM)  
**Authors**: Systems Architecture & Automation Engineering Council  
**Created Date**: `2026-10-28`  
**Last Updated**: `2026-11-14`  
**Status**: `Draft (Open for Review / Architecture Locked for Amendment)`  
**Target Release / Milestone**: `Sprint 1 / Q4 2026 Production Baseline`  
**Companion Documents**: `docs/business-context/rkb-roastery.md`  

> [!NOTE]
> **Document Lifecycle Status: DRAFT (OPEN FOR REVIEW / ARCHITECTURE LOCKED FOR AMENDMENT)**  
> *Summary Statement*: This technical specification is currently in DRAFT status. Following the November 2026 architecture review, this document has been amended to formalize Pola A (n8n Ingress & Gateway Master) with Nous Research Hermes Agent running strictly as an internal Cognitive Co-Processor (`http://hermes:8642`), supervised two-tier state machine separation, Redis 7.2 concurrency controls, and Three-Layer Argopuro Terroir Defense.

---

## 1. Document Metadata & Status Block

### 1.1 Executive Summary & Target Environment
This document specifies the technical architecture, data schemas, conversational state machines, and payment reconciliation pipelines for the automated Telegram chatbot ecosystem operated by **RKB Roastery** (Rumah Kopi Banjarsengon). The system unifies natural language customer service, dialogue state tracking for retail and wholesale coffee orders, terroir-grounded brewing consultations, dynamic QRIS generation via EMVCo merchant-presented mode transformation, regular UMKM Shopee Partner settlement email reconciliation, and serverless multi-channel PDF invoice delivery.

Conversational intelligence and dialogue state tracking are powered by Nous Research **Hermes Agent** running as an internal **Cognitive Co-Processor** (`http://hermes:8642`), orchestrated exclusively by a self-hosted n8n workflow engine.

The target production environment utilizes an event-driven, decoupled topology:
- A Linux Virtual Private Server (VPS) running a containerized, self-hosted n8n workflow orchestrator operating as the single authoritative ingress gateway and transaction coordinator.
- An internal cognitive co-processor powered by Nous Research Hermes Agent running in an isolated Docker container (`http://hermes:8642`) within the private `rkb_internal` bridge network (`172.28.10.0/24`), providing domain-bounded barista advisory, conversational state tracking, and Pydantic slot extraction.
- A high-performance in-memory cache and distributed lock layer powered by Redis 7.2 Alpine (`redis:6379`) providing Redlock distributed mutexes, catalog caching, unique code bitsets, and session mapping.
- Stratified model routing (local 9router for development, ClassAI Router in production) offloading LLM token generation via standard OpenAI Chat Completions wire format.
- A Cloudflare Free Tier zone managing `*.domain.tld` with a persistent Cloudflare Tunnel (`cloudflared`) connector (outbound UDP/7844 QUIC), eliminating all public inbound open ports.
- Google Sheets API datastores serving as administrative operator interfaces, inventory Single Source of Truth (SSOT), and transactional ledgers, protected by Zero-Write Ephemeral Buffering.
- Cloudflare Serverless Workers providing edge EMVCo dynamic QRIS mutation (`POST /qris/generate`), inbound settlement email parsing via Cloudflare Email Routing, and pure JavaScript serverless PDF rendering via `pdf-lib`.
- Outbound transactional communications via the Telegram Bot API and authenticated transactional SMTP relays (Resend or Brevo) with verified SPF, DKIM, and DMARC alignment.

### 1.2 Enterprise Domain Cross-Reference
All enterprise business context, agro-ecological background, product catalog seeds, merchant identity, and barista brand voice guidelines MUST reference the companion document:
- **Companion Dossier**: `docs/business-context/rkb-roastery.md`

The technical specifications in this document are strictly decoupled from commercial narratives and brand guidelines. If commercial terms change (e.g., retail pricing, seasonal micro-lots from Mount Argopuro, sensory notes, or packaging dimension standards), updates SHALL be applied to `docs/business-context/rkb-roastery.md` and the Google Sheets datastore without invalidating or requiring re-certification of this technical specification.

### 1.3 Document Revision History

| Version | Date (YYYY-MM-DD) | Author / Reviewer | Summary of Changes | Status |
| :--- | :--- | :--- | :--- | :--- |
| `0.1.0` | `2026-10-28` | Senior Automation Team | Initial draft specifying n8n workflows, static QRIS matching, and basic Telegram webhooks. | Superseded |
| `0.2.0` | `2026-11-04` | Lead Systems Architect | Added Cloudflare Tunnel zero-trust ingress, 15-minute idempotency cache, and PDF worker interface. | Superseded |
| `0.3.0` | `2026-11-13` | Architecture Council | Complete architectural refactor to 8-section template: decoupled business context to `rkb-roastery.md`, adopted EMVCo Dynamic QRIS (Tag 01 mutation, Tag 54 injection, CRC16 polynomial 0x1021), collision-aware 2-digit unique code allocation with 3-digit fallback, and formal traceability matrix. | Superseded |
| `0.4.0` | `2026-11-14` | Systems Engineering & Architecture Council | Architectural amendment integrating Nous Research Hermes Agent as internal cognitive co-processor (`http://hermes:8642`) under Pola A (n8n Ingress & Gateway Master). Formalized rejection of Pattern B due to Split-Brain Ingress defect, added Redis 7.2 concurrency layer, Supervised Two-Tier State Machine, Three-Layer Argopuro Terroir Defense, 3-tier multi-provider circuit breaker, and PRD User Stories 5 & 6. | Draft (Open for Review) |

### 1.3.1 Architectural Paradigm: Pola A (n8n Ingress & Gateway Master) vs. Pattern B Rejection

The architecture team conducted an extensive comparative investigation between two structural archetypes for composing n8n and Hermes Agent:
1. **Pola A (n8n Ingress & Gateway Master)** (*Approved Canonical Architecture*): n8n acts as the sole public-facing ingress gatekeeper, event router, state machine supervisor, and transactional master. Hermes Agent is deployed strictly as an internal **Cognitive Co-Processor** accessible solely via internal HTTP REST endpoints (`http://hermes:8642/v1/chat/completions`) inside the private container bridge (`rkb_internal`).
2. **Pattern B (Hermes Agent Ingress & Autonomous Orchestrator)** (*Formally Rejected*): Hermes Agent terminates public Telegram messaging directly, runs autonomous ReAct loops, and invokes n8n as passive external tools via Model Context Protocol (MCP) or webhooks.

#### Explicit Rejection Rationale for Pattern B

Pattern B is **STRICTLY PROHIBITED** in production due to the following structural and operational defects:

1. **The Split-Brain Ingress Defect**:
   An e-commerce and settlement ecosystem must ingest three distinct event streams:
   - Synchronous inbound customer chat messages (Telegram Webhook).
   - Asynchronous payment settlement notifications (ShopeePay/Airpay settlement receipts via Cloudflare Email Routing HTTP POST).
   - Scheduled temporal sweeps (60-second cron sweeps evaluating 30-minute QRIS expiration).
   
   Under Pola A, n8n unifies all three event vectors natively in one stateful canvas. Under Pattern B, Hermes Agent only accepts conversational chat protocols (Telegram, Discord, Slack) and cannot ingest asynchronous settlement email webhooks or cron sweeps. Consequently, settlement webhooks must hit n8n, creating a **Split-Brain Ingress** condition: n8n reconciles payments and updates Google Sheets, while Hermes Agent's private local SQLite session remains unaware of payment completion. When a customer subsequently inquires about payment status, Hermes Agent reads its own stale context and falsely reports the order as pending, triggering customer confusion and state corruption.

2. **Telegram Webhook SLA Violation ($< 1,000\text{ ms}$)**:
   The Telegram Bot API mandates that webhooks respond promptly with an HTTP `2xx` status code. In Pattern B, holding the webhook connection open while an autonomous LLM executes multi-turn ReAct reasoning loops (Think $\to$ Tool $\to$ Observe $\to$ Reply) incurs latencies between 4,000 ms and 12,000 ms. This delay breaches Telegram's timeout threshold, saturates worker connection pools, and triggers aggressive exponential backoff retries that flood the server with duplicate order payloads. In Pola A, n8n returns an immediate `HTTP 200 OK` acknowledgment within 50 ms and issues Telegram `sendChatAction: typing` before delegating cognitive extraction to Hermes Agent asynchronously.

3. **Inability to Enforce Deterministic Financial Mutexes**:
   RKB Roastery manages finite physical stock of seasonal micro-lots (e.g., Arabika Cikasur SIAF and Tapai Moka) and a limited 2-digit unique code allocation space ($10 \le k \le 99$). Probabilistic LLMs cannot execute atomic compare-and-swap (CAS) operations or distributed mutex locks. Pola A enforces strict deterministic concurrency via Redis 7.2 Redlock, eliminating overselling and code collisions.

### 1.4 System Architecture Topology Overview

The system standardizes on Pola A (n8n Ingress & Gateway Master), organizing components into four distinct security and execution boundaries:

```mermaid
flowchart TD
    subgraph WAN ["Public Internet & External Services"]
        TG["Telegram Bot API"]
        ShopeeMIME["ShopeePay / Airpay Settlement Emails"]
        CloudRouter["Cloud LLM Router (9router / ClassAI Router)"]
        CFWorkers["Cloudflare Workers (EMVCo QRIS & Email Ingest)"]
        GoogleSheets["Google Sheets API (Katalog_Kopi & Pesanan_B2B)"]
        SMTPRelay["Transactional SMTP (Resend / Brevo DKIM/SPF)"]
    end

    subgraph EdgeLayer ["Cloudflare Global Network (Edge ZTNA)"]
        CFTunnel["Cloudflare Tunnel Connector (cloudflared)<br/>Outbound UDP/7844 (QUIC)"]
        CFEmailRouting["Cloudflare Email Routing (settlement@rkb.domain.tld)"]
        WorkerQRIS["QRIS Edge Worker (POST /qris/generate)"]
        WorkerEmail["Email Ingestion Worker (shopee-settlement-ingest)"]
        WorkerPDF["PDF Generator Worker (POST /invoice/generate)"]
    end

    subgraph VPSHost ["Ubuntu 24.04 LTS VPS (100% Inbound Ports Closed)"]
        subgraph IsolatedBridge ["Docker Network (rkb_internal: 172.28.10.0/24)"]
            TunnelDaemon["cloudflared Daemon"]
            
            subgraph MasterOrchestrator ["Ingress & Master Orchestration"]
                N8N["n8n Workflow Engine (:5678)<br/>- Webhook Ingress & Immediate 200 OK ACK<br/>- Supervised Two-Tier State Enforcer<br/>- 60s Cron Expiry Sweep Daemon"]
                REDIS["Redis 7.2 Alpine (:6379)<br/>- Redlock Distributed Mutex<br/>- Catalog Cache (TTL 300s)<br/>- Unique Code Bitsets (k in 10..99)<br/>- Session Mapping (TTL 86400s)"]
            end

            subgraph CognitivePlane ["Cognitive Co-Processing Layer"]
                HermesAgent["Hermes Agent Microservice (:8642)<br/>- FastAPI / OpenAI Compatible Server<br/>- Barista RKB Persona & Advisory<br/>- Pydantic Slot Extractor<br/>- Ephemeral SessionDB (SQLite+FTS5)"]
            end
        end
    end

    %% Ingress Traffic
    TG -->|"HTTPS Webhook Update"| CFTunnel
    ShopeeMIME -->|"Inbound Settlement Email"| CFEmailRouting
    CFEmailRouting --> WorkerEmail
    WorkerEmail -->|"POST /webhook/settlement (X-Settlement-Secret)"| CFTunnel
    
    CFTunnel --> TunnelDaemon
    TunnelDaemon -->|"Forward to Internal Port 5678"| N8N

    %% Immediate Webhook ACK
    N8N -.->|"Immediate HTTP 200 OK (< 50ms)"| TG
    N8N -->|"sendChatAction: typing"| TG

    %% Orchestration & Cognitive Dialogue
    N8N <-->|"Atomic Mutex & Cache Lookup"| REDIS
    N8N -->|"POST http://hermes:8642/v1/chat/completions"| HermesAgent
    HermesAgent <-->|"Inference Wire Request"| CloudRouter
    HermesAgent -->|"Structured JSON Extraction / Tool Call"| N8N

    %% Deterministic Business Logic & Edge Execution
    N8N -->|"Mutate Tag 01, Inject Tag 54, CRC16"| WorkerQRIS
    N8N -->|"Commit Order Reservation (Single Write)"| GoogleSheets
    N8N -->|"Render Invoice PDF"| WorkerPDF
    N8N -->|"Dispatch Dynamic QRIS / Photo / Document"| TG
    N8N -->|"Dispatch Backup Receipt Email"| SMTPRelay
```

---

## 2. Product Scope, User Stories, & Non-Goals

### 2.1 Problem Statement & Background
RKB Roastery processes specialty Arabica, fine Robusta, and rare Liberica coffee from the southern slopes of Mount Argopuro (Java Rengganis), northern Jember Regency. The roastery collaborates with smallholder farmer alliances and operates an in-house post-harvest fermentation research team, Artaloka Jember. In late 2025, RKB expanded its roasting capacity to a 5 kg industrial drum roaster through the Universitas Terbuka PKM BIMA initiative, increasing roasted bean output to 150–200 kg weekly.

However, commercial customer operations face severe operational bottlenecks:
1. **Manual Ingress Overhead**: Retail orders and brewing inquiries arrive across unindexed Telegram and WhatsApp chats. Baristas spend over 15 minutes per transaction manually confirming varietals, grind sizes, and packaging tiers.
2. **Payment Verification Delays**: The roastery operates as an unincorporated UMKM without access to expensive enterprise Open Banking payment gateways. Reconciling bank transfers or static QRIS payments requires manual mobile banking app checks, causing friction and order abandonment during peak roastery service hours.
3. **Inventory Reservation Race Conditions**: High demand for seasonal micro-lots (e.g., Arabika Argopuro Cikasur SIAF and Tapai Moka) leads to manual over-commitments when multiple customers place orders simultaneously.
4. **Compute Resource Constraints**: Small-scale roastery margins mandate zero-cost or low-cost infrastructure. Running headless browser rendering engines (e.g., Puppeteer/Chromium) on budget VPS instances causes memory exhaustion, crashing workflow daemons.

This specification defines an automated, zero-trust, low-overhead conversational commerce ecosystem resolving these bottlenecks.

### 2.2 Product Scope & User Personas
The system serves four primary user personas:
- **Retail Consumer**: Coffee enthusiast purchasing 100g or 200g packaged coffee for domestic manual brewing.
- **Wholesale / Cafe Client (B2B)**: Commercial coffee shop owner ordering 1kg roasted espresso beans or 25kg green bean bags.
- **Roastery Operations Staff / Barista**: Operational team managing bean stock, roasting schedules, and physical order fulfillment.
- **System Administrator / Auditor**: Technical owner monitoring uptime, webhook latency, payment reconciliation logs, and security policies.

#### 2.2.1 Core User Stories

- **US-01 / User Story 1: Conversational Ordering with Packaging & Grind Disambiguation**
  - **As a**: Retail or Wholesale Coffee Customer
  - **I want to**: Order coffee using natural Indonesian conversation, specifying bean varietal, packaging tier (100g, 200g, 1kg), and calibrated grind size
  - **So that**: I can complete my purchase 24/7 without waiting for a manual barista response
  - **Acceptance Criteria**: The system extracts the SKU, packaging format, grind size, and quantity within 2 conversational turns with 100% structured schema compliance, prompting with interactive buttons when mandatory slots are missing.

- **US-02 / User Story 2: Instant Dynamic QRIS Generation & Automated Settlement**
  - **As a**: Customer completing checkout
  - **I want to**: Receive a dynamic QRIS image pre-populated with my exact order nominal plus a disambiguation unique code
  - **So that**: I can scan the QR code with any Indonesian mobile banking or e-wallet application (BCA, Mandiri, BRI, GoPay, ShopeePay) without entering the amount manually
  - **Acceptance Criteria**: The system delivers a valid EMVCo dynamic QR code within 1,500 ms of checkout, automatically matching settlement upon Airpay notification and marking the order as `PAID` within 3 seconds of email receipt.

- **US-03 / User Story 3: Terroir-Grounded Virtual Barista Consultation**
  - **As a**: Coffee Customer
  - **I want to**: Ask for brewing recommendations, extraction ratios, and flavor profiles for Mount Argopuro coffee
  - **So that**: I brew the beans correctly for my specific manual brewing device
  - **Acceptance Criteria**: The system provides SCA-aligned brewing parameters grounded strictly in active RKB catalog items, immediately refusing and redirecting any inquiries regarding external, non-RKB origins (e.g., Gayo, Toraja, Kintamani).

- **US-04 / User Story 4: Serverless Multi-Channel Digital Invoicing**
  - **As a**: Verified Paying Customer
  - **I want to**: Receive an itemized PDF invoice via Telegram and optional transactional email immediately upon payment
  - **So that**: I possess formal commercial proof of payment for personal records or cafe business expense accounting
  - **Acceptance Criteria**: The system compiles a standard A4 PDF invoice via a serverless edge worker in $< 200\text{ ms}$, dispatching it via Telegram `sendDocument` and transactional SMTP relay with verified SPF/DKIM/DMARC headers.

- **US-05 / User Story 5: Konsultasi Seduh & Karakteristik Rasa Multi-Turn oleh Barista RKB**
  - **As a**: Coffee Customer / Manual Brewing Enthusiast
  - **I want to**: Engage in an interactive, multi-turn conversational dialogue with virtual Barista RKB regarding roast profiles, flavor notes, extraction recipes (V60, Aeropress, French Press, Tubruk), and calibrated grind sizes grounded exclusively in Mount Argopuro single-origin beans (Tapai Moka, Cikasur SIAF, Honey, Winey)
  - **So that**: I receive nuanced, barista-calibrated brewing advice tailored to my home brewing equipment and taste preferences without leaving Telegram
  - **Acceptance Criteria**:
    1. The system maintains conversational context across multi-turn interactions within ephemeral session storage (`SessionDB`).
    2. Strict Three-Layer Terroir Defense: The system politely refuses and redirects questions regarding external, non-RKB origins (Gayo, Toraja, Kintamani, Mandailing) toward Argopuro flavor equivalents with 100% adherence.
    3. When recommending ground coffee, the barista warns of grinding irreversibility and confirms the user's specific brewing method (`brewing_method_confirmed: true`).
    4. P95 turn latency remains $< 2,500\text{ ms}$.

- **US-06 / User Story 6: Notifikasi Proaktif Kedaluwarsa Pesanan & One-Click Re-Order**
  - **As a**: Customer whose dynamic QRIS payment has timed out after 30 minutes
  - **I want to**: Receive a proactive Telegram notification informing me that my order has expired, accompanied by an interactive inline keyboard button to re-order or refresh the QRIS payment with one click
  - **So that**: I am clearly informed of the order cancellation, my reserved beans are not indefinitely frozen, and I can immediately re-initiate checkout with fresh stock reservation if I still wish to complete the purchase
  - **Acceptance Criteria**:
    1. A 60-second cron sweep in n8n detects expired `PENDING_PAYMENT` orders (`waktu_kedaluwarsa <= NOW()`).
    2. The system executes an automated 4-step rollback: (1) transitions order status in `Pesanan_B2B` to `EXPIRED`, (2) atomically restores reserved stock in Redis and Google Sheets (+qty), (3) releases the unique code $k \in [10, 99]$ in the Redis bitset, and (4) dispatches a polite notification to the customer's Telegram chat with an interactive `[🔄 Pesan Ulang / Refresh QRIS]` button.
    3. Proactive notification dispatch occurs within 60 seconds of the 30-minute TTL expiry window.

- **US-07 / User Story 7: Real-Time Operational Inventory Management**
  - **As a**: Roastery Operations Staff Member
  - **I want to**: Update product availability, pricing, and active status directly in a familiar Google Sheets spreadsheet
  - **So that**: I manage inventory without needing database administration tools, terminal commands, or code deployments
  - **Acceptance Criteria**: Modifications to `Katalog_Kopi` reflect immediately in conversational bot checks, and orders execute atomic soft reservations on available stock.

### 2.3 Explicit Non-Goals (Scope Boundaries)
To maintain architectural focus, prevent scope creep, and ensure system reliability under UMKM operational constraints, the following capabilities are explicitly out of scope:

1. **Non-Goal 1: Internal ERP Bookkeeping & General Ledger Accounting**
   - *Rationale*: The system records transactional order states and customer payment references in Google Sheets (`Pesanan_B2B`). It SHALL NOT serve as a double-entry general ledger, balance sheet engine, tax compliance calculator, or payroll management suite.
2. **Non-Goal 2: Real-Time Physical Courier Logistics & Automated Dispatch**
   - *Rationale*: Automated shipping label generation, third-party logistics API integrations (e.g., GoSend, GrabExpress, JNE, J&T), and automated courier fleet pickup dispatch are excluded. Once an order is marked `PAID`, physical roastery packaging and dispatch are executed manually by roastery staff.
3. **Non-Goal 3: Multi-Platform Native App or Standalone Web Storefront**
   - *Rationale*: The customer interface is intentionally restricted to the Telegram Bot API. No web frontend, mobile application, or external marketplace connector (e.g., Tokopedia or Shopee storefront sync) is included in this architecture.
4. **Non-Goal 4: Outbound Marketing Broadcasts & Cold Promotional Messaging**
   - *Rationale*: The conversational engine operates strictly on customer-initiated ingress and transactional order lifecycle notifications. Mass outbound broadcast marketing, promotional blasts, and unsolicited re-engagement campaigns are strictly prohibited to protect bot domain reputation and prevent platform throttling.

---

## 3. Normative Conventions & Datastore Concurrency Contracts

### 3.1 Requirement Levels (BCP 14, RFC 2119, RFC 8174)
The key words **"MUST"**, **"MUST NOT"**, **"REQUIRED"**, **"SHALL"**, **"SHALL NOT"**, **"SHOULD"**, **"SHOULD NOT"**, **"RECOMMENDED"**, **"NOT RECOMMENDED"**, **"MAY"**, and **"OPTIONAL"** in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here:

| Keyword | Normative Severity | Interpretation & Engineering Enforcement |
| :--- | :--- | :--- |
| **MUST** / **SHALL** / **REQUIRED** | **Absolute Requirement** | An unconditional technical constraint. Implementations violating this clause are non-compliant and MUST NOT be deployed to production. |
| **MUST NOT** / **SHALL NOT** | **Absolute Prohibition** | An unconditional technical prohibition. Occurrence of this behavior indicates an architectural defect. |
| **SHOULD** / **RECOMMENDED** | **Conditional Requirement** | Valid architectural reasons may exist in specific edge cases to diverge, but the trade-offs must be documented, understood, and approved by the Architecture Council. |
| **SHOULD NOT** / **NOT RECOMMENDED** | **Conditional Prohibition** | Valid architectural reasons may exist in exceptional scenarios where this behavior is acceptable, but the full ramifications must be carefully evaluated. |
| **MAY** / **OPTIONAL** | **Permissible Feature** | Truly discretionary behavior. Implementations may choose to implement or omit this feature without compromising system conformance. |

### 3.2 Normative vs. Non-Normative Distinction
- **Normative Elements**: Technical clauses, state transitions, interface contracts, schema definitions, mathematical formulas, and traceability matrix entries that utilize capitalized BCP 14 keywords are strictly normative and legally binding for the software implementation.
- **Non-Normative Elements**: Architectural diagrams, informative notes, code examples, narrative overviews, and appendices (Section 8) are non-normative and serve solely for clarification and operational context, unless an explicit normative clause binds them.

### 3.3 In-Memory Redis Data Store Specification & Key Namespaces
To guarantee sub-millisecond transactional latency, eliminate concurrent race conditions during micro-lot inventory reservation, and shield upstream external datastores from rate limiting, RKB Roastery **MUST** deploy an internal Redis 7.2 instance (`redis:6379`) within the isolated `rkb_internal` Docker network.

The Redis in-memory data store **MUST** implement the following four authoritative key namespaces, specific Redis data structures, and strict Time-To-Live (TTL) policies:

| Key Namespace / Pattern | Redis Data Structure | Strict TTL Policy | Concurrency Contract & Functional Role |
| :--- | :--- | :--- | :--- |
| `lock:order:{order_id}` | `String` | `10s` (10 seconds) | Distributed mutex lock managed via the **Redlock** algorithm. Acquired prior to inventory reservations, unique code allocation, or order status mutations. Prevents split-brain checkout race conditions. |
| `cache:katalog_kopi` | `String` (Serialized JSON) | `300s` (5 minutes) | In-memory cached snapshot of active roasted bean inventory, pricing tiers, and sensory cupping notes from `Katalog_Kopi`. Serves virtual barista advisory and product discovery turns with 0 ms network I/O, reducing Google Sheets read quota consumption to 0 during chat turns. Flushed immediately upon administrative catalog updates. |
| `active_codes:{subtotal_idr}` | `Bitset` / `Hash` | `1800s` (30 minutes) | Atomic tracker for allocated unique payment disambiguation codes $k \in [10, 99]$ (with dynamic overflow fallback to $[100, 999]$) per subtotal nominal. Guarantees zero duplicate payable total collisions across concurrent unconfirmed orders within the 30-minute settlement window. |
| `session:{telegram_chat_id}` | `Hash` | `86400s` (24 hours) | Ephemeral session state binding the customer's Telegram Chat ID to the active `order_id`, dialogue operational mode (`FAQ_CONSULT` vs `DRAFT`), and Hermes Agent conversation thread identifier (`thread_id`), preserving multi-turn conversational continuity across message bursts. |

#### 3.3.1 Redlock Distributed Mutex Specification & Concurrency Contracts
RKB Roastery operates under physical inventory boundaries (seasonal harvest yields of 50–100 kg per micro-lot such as Arabika Argopuro Cikasur SIAF and Tapai Moka) and a finite nominal payment disambiguation space ($10 \le k \le 99$). To guarantee transactional integrity without enterprise banking APIs, the system **MUST** govern all critical state mutations with distributed mutexes:

1. **Redlock Acquisition Protocol**:
   - Before evaluating stock availability, decrementing available bean kilograms, or assigning unique code $k$ for `order_id`, the orchestrator **MUST** acquire a distributed lock in Redis:
     ```redis
     SET lock:order:{order_id} {token_uuid} NX PX 10000
     ```
   - Lock acquisition timeout **MUST** be set to 500 ms with random retry jitter between 50 ms and 100 ms.
   - If the lock cannot be acquired within 500 ms, the orchestrator **MUST** release any partial claims, abort the turn mutation, and return a retry notice to the customer.
2. **Atomic Unique Code Allocation via Redis Lua Script**:
   - Unique code allocation **MUST NOT** be computed probabilistically by language models or via multi-round HTTP polling.
   - The orchestrator **MUST** execute the atomic Redis Lua script to claim the lowest available code $k$:
     ```lua
     -- Redis Lua Script: Atomic Lowest Available Unique Code Allocation
     -- KEYS[1]: active_codes:{subtotal_idr}
     -- ARGV[1]: order_id
     -- ARGV[2]: ttl_seconds (e.g., 1800)
     for k = 10, 99 do
         if redis.call("HEXISTS", KEYS[1], k) == 0 then
             redis.call("HSET", KEYS[1], k, ARGV[1])
             redis.call("EXPIRE", KEYS[1], ARGV[2])
             return k
         end
     end
     -- Dynamic overflow fallback to 3 digits if all 90 two-digit codes are occupied
     for k = 100, 999 do
         if redis.call("HEXISTS", KEYS[1], k) == 0 then
             redis.call("HSET", KEYS[1], k, ARGV[1])
             redis.call("EXPIRE", KEYS[1], ARGV[2])
             return k
         end
     end
     return -1 -- All slots exhausted
     ```
3. **Safe Lock Release Protocol**:
   - Distributed mutex locks **MUST** only be released by the specific worker thread that established them, verified by comparing the unique token UUID via Lua:
     ```lua
     if redis.call("get", KEYS[1]) == ARGV[1] then
         return redis.call("del", KEYS[1])
     else
         return 0
     end
     ```

### 3.4 Operational Datastore Protection & Zero-Write Ephemeral Buffering
1. **Google Sheets 60 Write Requests / Minute Rate Limit Bottleneck**:
   - Google Sheets API enforces an unyielding quota of 60 write requests per minute per cloud project.
   - During natural language order intake across Telegram, retail customers take an average of 4 to 7 conversational turns to calibrate their order (specifying varietal $\to$ packaging format $\to$ grind profile $\to$ quantity $\to$ delivery address details).
   - Committing conversational turns to Google Sheets in real time would exhaust the write quota with as few as 9 concurrent customers, triggering `HTTP 429 RESOURCE_EXHAUSTED` errors and halting all roastery intake.
2. **Mandatory Zero-Write Ephemeral Buffering**:
   - The system **MUST** implement **Zero-Write Ephemeral Buffering**: all intermediate conversational slot-filling turns (`INIT`, `FAQ_CONSULT`, and `DRAFT`) **MUST** be buffered strictly and ephemerally in Hermes Agent local storage (`SessionDB`) and Redis (`session:{telegram_chat_id}`).
   - Google Sheets (`Pesanan_B2B`) **MUST NOT** be modified, appended, or queried during intermediate conversational slot extraction turns.
   - Google Sheets **SHALL** be written strictly once per completed order reservation upon explicit execution of `commit_order_reservation`, when all mandatory slots are validated and confirmed by the customer.
3. **Zero-Read Quota Shield via Catalog Caching**:
   - All catalog inquiries, tasting notes queries, and bean pricing checks by Hermes Agent or n8n **MUST** be served directly from `cache:katalog_kopi` (TTL: 300s).
   - Conversational chat turns **SHALL NOT** trigger synchronous read queries against the Google Sheets `Katalog_Kopi` tab, maintaining Google Sheets read quota consumption at zero during active customer dialogues.
   - Invalidation of `cache:katalog_kopi` **SHALL** occur on a 300-second TTL expiration or via an administrative webhook trigger (`/refresh_catalog`) when roastery staff modify the spreadsheet.

---

## 4. System Architecture & Ingress Topology

### 4.1 Ingress Topology & Zero-Trust Edge Routing
The system implements a Zero-Trust Network Access (ZTNA) model. All public traffic MUST be terminated at the edge proxy layer before traversing encrypted tunnel connections to private compute instances.

1. **Inbound Firewall Lockdown**: The compute host (Linux VPS) **MUST NOT** accept unsolicited inbound connections on ports 80, 443, or service ports (e.g., 5678). The host firewall / security group **SHALL** drop all unsolicited inbound traffic from `0.0.0.0/0`.
2. **Persistent Outbound Tunnel**: Ingress to private services **MUST** be established via a persistent daemon (`cloudflared`) initiating outbound encrypted sessions (QUIC or HTTP/2 over port 7844) to Cloudflare Anycast edge nodes.
3. **Transport Encryption**: All edge-to-client and edge-to-tunnel communication **MUST** enforce TLS 1.3 or TLS 1.2 with strict cipher suites. Edge SSL mode **MUST** be configured to *Full (Strict)*.
4. **Proxy Header Preservation**: The n8n container environment **MUST** be configured with:
   ```env
   N8N_WEBHOOK_URL=https://n8n.domain.tld/
   N8N_PROXY_HOPS=1
   ```
   Setting `N8N_PROXY_HOPS=1` is **REQUIRED** to allow n8n to derive the real client IP address from the `CF-Connecting-IP` header for audit logging and rate limiting.

### 4.2 System Architecture Topology Diagram

```mermaid
flowchart TD
    subgraph ClientLayer ["Client & Ingress Layer"]
        User["Telegram Client / Retail & B2B Customer"]
        BankApp["Customer Mobile Banking App (QRIS Scan)"]
        ShopeePay["Merchant Settlement Notification Server (Airpay / Shopee)"]
    end

    subgraph EdgeLayer ["Edge Infrastructure (Cloudflare Global Anycast Network)"]
        CFDNS["Anycast DNS & WAF (*.domain.tld)"]
        CFTunnel["Cloudflare Tunnel Connector"]
        CFEmail["Cloudflare Email Routing (settlement@rkb.domain.tld)"]
        WorkerQRIS["QRIS Edge Worker (POST /qris/generate)"]
        WorkerEmail["Email Ingestion Worker (shopee-settlement-ingest)"]
        WorkerPDF["PDF Generator Worker (POST /invoice/generate)"]
    end

    subgraph PrivateCompute ["Private Runtime (Linux VPS - 100% Closed Inbound Ports)"]
        TunnelDaemon["cloudflared daemon (Outbound Port 7844)"]
        Orchestrator["n8n Workflow Engine (Docker Internal :5678)"]
        HermesAgent["Hermes Agent Cognitive Co-Processor (Docker Internal :8642)"]
        RedisStore["Redis 7.2 Datastore (Docker Internal :6379)"]
        LocalCache["In-Memory Idempotency Cache (15-min TTL)"]
    end

    subgraph ExternalSaaS ["Datastores & Third-Party APIs"]
        TelegramAPI["Telegram Bot API (Webhooks & Outbound Dispatch)"]
        RouterAPI["Model Router (9router Dev / classai.id Prod)"]
        GeminiAPI["Google Gemini 3.8 Flash (Tier 2 Warm Failover)"]
        SheetsAPI["Google Sheets API (Katalog_Kopi & Pesanan_B2B)"]
        SMTPRelay["Transactional SMTP (Resend / Brevo DKIM/SPF)"]
    end

    %% Ingress Flow
    User -->|HTTPS Webhook Update| CFDNS
    CFDNS --> CFTunnel
    CFTunnel --> TunnelDaemon
    TunnelDaemon --> Orchestrator

    %% Settlement Flow
    ShopeePay -->|Settlement Email| CFEmail
    CFEmail --> WorkerEmail
    WorkerEmail -->|HTTP POST with X-Settlement-Secret| CFTunnel

    %% QRIS & Payments
    BankApp -->|Scans EMVCo Dynamic QR| ShopeePay
    Orchestrator -->|Mutate & Compute CRC16| WorkerQRIS

    %% Compute Integrations
    Orchestrator --> LocalCache
    Orchestrator -->|Internal HTTP POST :8642| HermesAgent
    HermesAgent -->|OpenAI Chat Wire Format| RouterAPI
    Orchestrator -->|Redlock & Cache :6379| RedisStore
    Orchestrator -.->|Warm Failover JSON| GeminiAPI
    Orchestrator -->|Batch Append / Read| SheetsAPI
    Orchestrator -->|Render Invoice PDF| WorkerPDF
    Orchestrator -->|Dispatch Reply & PDF Document| TelegramAPI
    Orchestrator -->|Outbound Transactional Email| SMTPRelay
```

### 4.3 Component Inventory & Responsibility Matrix

| Component Identifier | Host / Runtime | Network Exposure | Primary Responsibility & Failure Mode |
| :--- | :--- | :--- | :--- |
| `edge-gateway` | Cloudflare Anycast Edge | Public (`*.domain.tld:443`) | SSL/TLS termination, DDoS mitigation, WAF inspection, DNS Anycast routing. |
| `tunnel-connector` | Cloudflare Tunnel (`cloudflared`) | Egress only (`:7844` to CF) | Bridges public hostname traffic into private Docker network without inbound open ports. |
| `workflow-orchestrator` | Self-Hosted n8n (Docker) | Localhost / Private Docker Bridge | Central deterministic state machine, ingress validation, edge worker coordination, payment settlement. |
| `hermes-agent-runtime` | Nous Research Hermes Agent (Docker) | Internal `:8642` (`rkb_internal`) | Autonomous Virtual Barista dialogue, multi-turn reasoning, and tool dispatch in `SessionDB` (SQLite+FTS5). |
| `redis-store` | Redis 7.2 Alpine (Docker) | Internal `:6379` (`rkb_internal`) | Redlock mutex locks (`lock:order:{order_id}`), catalog cache (`cache:katalog_kopi`), unique code tracker (`active_codes:{subtotal_idr}`), and session mapping (`session:{telegram_chat_id}`). |
| `qris-edge-worker` | Cloudflare Serverless Worker | Private (Token Authenticated) | Low-latency EMVCo QR code string mutation, Tag 54 injection, CRC16 calculation. |
| `email-ingest-worker` | Cloudflare Email Worker | Triggered via Email Routing | Extracts payment nominal and reference ID from raw settlement MIME streams; POSTs to n8n with `X-Settlement-Secret`. |
| `pdf-render-worker` | Cloudflare Serverless Worker | Private (Token Authenticated) | Compiles zero-dependency PDF invoices using `pdf-lib` without VPS memory exhaustion. |
| `datastore-sheets` | Google Cloud API | SaaS API (OAuth2 / Service Account) | Serves as operational inventory SSOT (`Katalog_Kopi`) and transactional order ledger (`Pesanan_B2B`). |
| `llm-engine` | Google Gemini API | SaaS API (API Key) | Tier 2 Warm Failover structured JSON extractor triggered if Hermes Agent exceeds latency SLAs. |
| `smtp-relay` | Resend / Brevo SMTP API | SaaS API (API Key) | Delivers transactional digital invoices to customer email addresses with verified SPF/DKIM. |

### 4.4 Ingress Decoupling & Webhook Idempotency Protocol
1. **Synchronous Acknowledgment**: When receiving an incoming webhook event from the Telegram gateway, the workflow engine **MUST** emit an `HTTP 200 OK` response within 1,000 milliseconds.
2. **Asynchronous Execution**: Heavy downstream processing (LLM extraction, Google Sheets writes, PDF compilation, external API retries) **MUST NOT** block the synchronous HTTP response. Failure to return `HTTP 200 OK` within 5,000 milliseconds causes Telegram gateway socket timeouts and duplicate delivery retries.
3. **Idempotency Filter**: An in-memory or Redis-backed idempotency filter **MUST** inspect the incoming unique update identifier (`update_id`). If the identifier exists in the deduplication cache (minimum TTL of 15 minutes), the engine **MUST** discard the event immediately and terminate execution.

### 4.5 Supervised Two-Tier State Architecture Specification
To eliminate financial discrepancies, prevent split-brain state mutations, and shield Google Sheets from rate limit saturation, the conversational commerce engine **MUST** enforce the **Supervised Two-Tier State Architecture**:

1. **State Tier Decoupling**:
   - **Tier 1 (Conversational Negotiation Tier)**: States `INIT`, `FAQ_CONSULT`, and `DRAFT` **MUST** be managed ephemerally within Hermes Agent local `SessionDB` (SQLite+FTS5) and Redis (`session:{telegram_chat_id}`). In accordance with the Zero-Write Ephemeral Buffering contract (Section 3.4), intermediate conversational turns **MUST NOT** trigger write operations to Google Sheets.
   - **Tier 2 (Transactional Ledger Tier)**: States `PENDING_PAYMENT`, `PAID`, `DELIVERED`, `EXPIRED`, and `CANCELLED` **MUST** be managed deterministically by the n8n orchestrator in Google Sheets (`Pesanan_B2B`).
2. **Non-Negotiable Settlement Invariant**:
   - Hermes Agent **POSSESSES ZERO PRIVILEGE** to write, mutate, or transition order records to `PAID` or `DELIVERED` in `Pesanan_B2B`.
   - Transition to `PAID` **SHALL** be triggered exclusively by an authenticated settlement callback from the Cloudflare Email Worker bearing a cryptographically valid `X-Settlement-Secret` header, followed by exact nominal reconciliation (`total_tagihan_idr == amount_paid`).
   - Natural language customer assertions (e.g., *"Saya sudah transfer"*) **MUST NOT** alter order payment status; Hermes Agent **SHALL** invoke read-only status verification or instruct the customer to await webhook reconciliation.
3. **Automated 4-Step 30-Minute TTL Expiry Workflow**:
   - A deterministic cron daemon running in n8n every 60 seconds **MUST** sweep `Pesanan_B2B` for unfulfilled orders where $\text{status\_pesanan} == \text{'PENDING\_PAYMENT'}$ and $\text{waktu\_kedaluwarsa} \le \text{NOW()}$.
   - Upon detecting expired reservations, the daemon **MUST** execute the 4-step rollback workflow:
     1. *Status Mutation*: Atomically update `status_pesanan` to `EXPIRED` in `Pesanan_B2B`.
     2. *Stock Restoration*: Atomically increment `stok_tersedia_kg` in both Redis (`cache:katalog_kopi`) and Google Sheets (`Katalog_Kopi`) by `total_kuantitas_kg`.
     3. *Disambiguation Code Release*: Delete unique code $k$ from Redis `active_codes:{subtotal_idr}`, making the nominal available for new orders.
     4. *Proactive Customer Re-Order Notice*: Dispatch a proactive notification to the customer's Telegram chat containing an interactive one-click re-order keyboard.

---

## 5. Normative Technical Specifications

### 5.1 Datastore Schema Contracts
The system datastore architecture is split into a low-latency in-memory concurrency layer (Redis 7.2) and a persistent operational ledger layer (Google Sheets API). In accordance with Section 3.3 and Section 3.4, all conversational turns are shielded by **Zero-Write Ephemeral Buffering**, ensuring Google Sheets API write quotas remain protected.

#### 5.1.1 Inventory Datastore Schema: `Katalog_Kopi`
The `Katalog_Kopi` tab serves as the persistent single source of truth for stock availability, pricing, and catalog attributes. Conforming implementations **MUST** mirror active inventory into the Redis key `cache:katalog_kopi` (TTL: 300s) to serve virtual barista and catalog inquiries with zero Google Sheets read quota consumption. Implementations **MUST** conform to the following schema:

| Column Name | Data Type | Nullable | Validation & Integrity Constraints |
| :--- | :--- | :--- | :--- |
| `sku` | `String` | **NO** | Primary key. Format: `^RKB-[A-Z0-9]{3,5}-[A-Z0-9]{3,6}$`. Must be unique. |
| `nama_produk` | `String` | **NO** | Canonical commercial product title (e.g., `Arabika Argopuro Tapai Moka`). |
| `kategori` | `String` | **NO** | Product taxonomy classification: `Arabika`, `Robusta`, `Blend`, `Assorted`. |
| `proses_pasca_panen` | `String` | **NO** | Post-harvest method: `SIAF Anaerobic`, `Tapai Moka`, `Winey`, `Honey`, `Fullwash`. |
| `cupping_score` | `Decimal` | **YES** | Sensory evaluation score. If present, MUST be $0.0 \le \text{score} \le 100.0$. |
| `tasting_notes` | `String` | **YES** | Comma-delimited sensory flavor descriptors. |
| `rekomendasi_seduh` | `String` | **YES** | Optimal brewing methods (e.g., `V60, Aeropress, Tubruk, Espresso`). |
| `harga_100g_idr` | `Integer` | **NO** | Retail price in IDR for 100g portrait pouch. Integer $> 0$. |
| `harga_200g_idr` | `Integer` | **NO** | Retail price in IDR for 200g landscape pouch. Integer $> 0$. |
| `harga_1kg_idr` | `Integer` | **NO** | Wholesale price in IDR for 1kg commercial gusset bag. Integer $> 0$. |
| `stok_tersedia_kg` | `Decimal` | **NO** | Real-time unreserved quantity in kilograms. MUST be $\ge 0.0$. |
| `status_aktif` | `Boolean` | **NO** | `TRUE` if item is visible to the bot; `FALSE` hides the item from recommendations. |

#### 5.1.2 Transaction Ledger Schema: `Pesanan_B2B`
The `Pesanan_B2B` tab tracks order lifecycles, slot states, unique payment codes, and settlement reconciliations. In accordance with the **Zero-Write Ephemeral Buffering** contract (Section 3.4), intermediate conversational turns (`INIT`, `FAQ_CONSULT`, `DRAFT`) are buffered strictly in Hermes `SessionDB` and Redis (`session:{telegram_chat_id}`). `Pesanan_B2B` **MUST NOT** be written or appended during conversational slot extraction; it **SHALL** be written strictly once upon `commit_order_reservation`. Implementations **MUST** conform to the following schema:

| Column Name | Data Type | Nullable | Validation & Integrity Constraints |
| :--- | :--- | :--- | :--- |
| `order_id` | `String` | **NO** | Primary key. Format: `RKB-YYYYMMDD-[HEX4/ALPHANUM4]`. Unique. |
| `telegram_chat_id` | `String` | **NO** | Unique user identifier on Telegram for outbound messaging. |
| `customer_name` | `String` | **NO** | Customer display or legal name. |
| `customer_email` | `String` | **YES** | Valid RFC 5322 email address format. Used for digital invoice delivery. |
| `order_items_json` | `JSONString` | **NO** | JSON array of line items conforming to Section 5.2.2. |
| `total_kuantitas_kg` | `Decimal` | **NO** | Total coffee weight ordered in kilograms. |
| `subtotal_idr` | `Integer` | **NO** | Total base order amount in IDR before unique nominal adjustment. |
| `kode_unik` | `Integer` | **NO** | Disambiguation code added to subtotal ($10 \le k \le 999$). |
| `total_tagihan_idr` | `Integer` | **NO** | Exact payable nominal: $\text{total\_tagihan\_idr} = \text{subtotal\_idr} + k$. |
| `status_pesanan` | `String` | **NO** | State enumeration: `DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`. |
| `waktu_dibuat` | `DateTime` | **NO** | ISO 8601 UTC timestamp of order inception (`YYYY-MM-DDTHH:MM:SSZ`). |
| `waktu_kedaluwarsa` | `DateTime` | **NO** | ISO 8601 UTC timestamp when payment window closes ($\text{waktu\_dibuat} + 30\text{ min}$). |
| `waktu_dibayar` | `DateTime` | **YES** | ISO 8601 UTC timestamp of settlement confirmation. Null until paid. |
| `settlement_ref_id` | `String` | **YES** | Upstream bank or payment provider transaction reference number. |

#### 5.1.3 In-Memory Redis Key Architecture & Concurrency Contracts
The in-memory layer operates on Redis 7.2 within the private Docker bridge (`rkb_internal`). As specified in Section 3.3, conforming implementations **MUST** maintain:
1. `lock:order:{order_id}`: Distributed mutex lock via the **Redlock** algorithm (TTL: 10s) to serialize stock reservation and checkout.
2. `cache:katalog_kopi`: Cached catalog JSON (TTL: 300s) eliminating Google Sheets read quota consumption during dialogue turns.
3. `active_codes:{subtotal_idr}`: Atomic bitset / hash (TTL: 1800s) allocating unique payment codes $k \in [10, 99]$ via Redis Lua script.
4. `session:{telegram_chat_id}`: Ephemeral session hash (TTL: 86400s) mapping customer Telegram chats to active order drafts and Hermes Agent thread identifiers.

### 5.2 Supervised Two-Tier State Architecture, Pydantic Gating, & Domain Guardrails

#### 5.2.1 Supervised Two-Tier State Machine & Dialogue Transition Model
The dialogue management and transactional lifecycle of RKB Roastery **MUST** enforce the **Supervised Two-Tier State Architecture**, physically and logically separating ephemeral natural language conversational reasoning from immutable transactional and financial accounting.

```mermaid
stateDiagram-v2
    [*] --> INIT : Customer Sends Telegram Message
    
    state "Tier 1: Conversational Negotiation Tier (Hermes Agent SessionDB)" as Tier1 {
        INIT --> FAQ_CONSULT : Intent = Consultation / Terroir Inquiry
        INIT --> DRAFT : Intent = Coffee Purchase / Order
        
        FAQ_CONSULT --> DRAFT : Customer Decides to Purchase
        FAQ_CONSULT --> [*] : Inquiry Answered / Session Idle
        
        DRAFT --> DRAFT : Missing Slots / Grind Verification Required
        DRAFT --> CANCELLED : Customer Explicitly Aborts Dialogue
    }

    state "Tier 2: Transactional Ledger Tier (n8n & Google Sheets Pesanan_B2B)" as Tier2 {
        DRAFT --> PENDING_PAYMENT : Tool commit_order_reservation Executed
        
        PENDING_PAYMENT --> PAID : Inbound Settlement Webhook Matched (X-Settlement-Secret)
        PENDING_PAYMENT --> EXPIRED : 30-Min TTL Elapses (60s Cron Sweep Daemon)
        PENDING_PAYMENT --> CANCELLED : Customer Cancels via Bot Button
        
        PAID --> DELIVERED : PDF Generated & Dispatched via Telegram / SMTP
        
        EXPIRED --> RELEASED : Stock Restored to Redis & Katalog_Kopi
        CANCELLED --> RELEASED : Stock Restored to Redis & Katalog_Kopi
    }

    DELIVERED --> [*]
    RELEASED --> [*]
```

##### 5.2.1.1 Formal Dialogue State Definitions
1. **Tier 1: Conversational Negotiation States (Agent-Governed)**:
   - `INIT`: Entry state for inbound Telegram updates. Scoped to the session context buffer. The agent determines whether the intent is exploratory consultation (`FAQ_CONSULT`) or direct ordering (`DRAFT`).
   - `FAQ_CONSULT`: Virtual barista advisory state. Hermes Agent provides educational guidance on Mount Argopuro terroir, Artaloka fermentation science (SIAF, Tapai Moka), and brewing recipes without modifying transactional records.
   - `DRAFT`: Ephemeral order accumulation state. Customer specifies line items, packaging options, grind sizes, and delivery information. In accordance with Section 3.4, all draft mutations reside exclusively in Hermes `SessionDB` (SQLite+FTS5) and Redis (`session:{telegram_chat_id}`); zero writes to Google Sheets are permitted.
2. **Tier 2: Transactional & Financial Ledger States (Ledger-Governed)**:
   - `PENDING_PAYMENT`: Financial commitment state recorded in `Pesanan_B2B`. Initiated strictly through the execution of `commit_order_reservation` after all mandatory parameters and domain guardrails pass validation. Concurrently decrements available inventory and sets a 30-minute settlement window ($\text{waktu\_kedaluwarsa} = \text{NOW()} + 30\text{ min}$).
   - `PAID`: Financial settlement confirmation state. Recorded strictly upon receipt and validation of an authentic Airpay / Shopee Partner settlement webhook matching `total_tagihan_idr`.
   - `DELIVERED`: Fulfillment completion state. Entered immediately after the Cloudflare PDF Worker compiles the digital invoice and dispatches it to Telegram and customer email.
   - `EXPIRED`: Payment timeout state. Assigned by the 60-second cron sweep when an order in `PENDING_PAYMENT` exceeds its 30-minute expiration window without matching settlement.
   - `CANCELLED`: Order abortion state. Triggered when a customer explicitly aborts an unconfirmed draft or cancels a pending payment before settlement.
   - `RELEASED`: Terminal reconciliation state indicating that reserved kilograms have been restored to available stock and allocated unique codes returned to the pool.

##### 5.2.1.2 State Transition Matrix & Enforcement Contracts

| Transition | Source State | Target State | Trigger Mechanism | Guard Condition | Authoritative Actor | Datastore Target |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **T-01** | `INIT` | `FAQ_CONSULT` | Inbound message | Inferred intent = `CONSULTATION` / `TERROIR_INQUIRY` | Hermes Agent | `SessionDB` |
| **T-02** | `INIT` | `DRAFT` | Inbound message | Inferred intent = `ORDER_COFFEE` | Hermes Agent | `SessionDB` |
| **T-03** | `FAQ_CONSULT` | `DRAFT` | Customer message | Customer selects recommended bean SKU | Hermes Agent | `SessionDB` |
| **T-04** | `DRAFT` | `DRAFT` | Incomplete slot | Missing $\ge 1$ mandatory slot or unconfirmed grind | Hermes Agent (`update_order_draft`) | `SessionDB` |
| **T-05** | `DRAFT` | `PENDING_PAYMENT` | Checkout confirmation | 100% valid slots, `brewing_method_confirmed: true`, Redlock acquired | Orchestrator (`commit_order_reservation`) | `Pesanan_B2B` & Redis |
| **T-06** | `PENDING_PAYMENT` | `PAID` | Settlement email | Webhook verified with `X-Settlement-Secret`, exact nominal match | Email Worker $\to$ n8n | `Pesanan_B2B` |
| **T-07** | `PAID` | `DELIVERED` | PDF compiled | Invoice rendered by Worker, dispatched to Telegram & SMTP | n8n Orchestrator | `Pesanan_B2B` |
| **T-08** | `PENDING_PAYMENT` | `EXPIRED` | 60s cron sweep | `waktu_kedaluwarsa <= NOW()` | n8n Expiry Cron Daemon | `Pesanan_B2B` & Redis |
| **T-09** | `PENDING_PAYMENT` | `CANCELLED` | Customer abort | Explicit button callback `btn_cancel_order` | n8n Orchestrator | `Pesanan_B2B` & Redis |
| **T-10** | `EXPIRED` / `CANCELLED` | `RELEASED` | Expiry / cancel action | Soft stock returned, unique code released | n8n Orchestrator | `Katalog_Kopi` & Redis |

##### 5.2.1.3 Non-Negotiable Settlement Privilege Invariant
1. **Zero-Privilege Boundary**: Hermes Agent **MUST NOT** possess write credentials, tool access, or direct authority to mutate any order record to `PAID` or `DELIVERED` in `Pesanan_B2B`.
2. **Settlement Provenance**: State mutation to `PAID` **SHALL** be executed exclusively by the deterministic n8n settlement workflow upon receiving an HTTP POST callback from the Cloudflare Email Worker containing:
   - An authenticated `X-Settlement-Secret` matching the production environment secret.
   - An exact monetary match: $\text{amount\_paid} == \text{total\_tagihan\_idr}$.
   - An active order matching status `PENDING_PAYMENT` where $\text{NOW()} \le \text{waktu\_kedaluwarsa}$.
3. **Disregard of Customer Natural Language Claims**: If a customer sends messages asserting payment (e.g., *"Sudah saya bayar mas"*, *"Ini bukti transfernya"*), Hermes Agent **MUST NOT** mutate state or simulate payment confirmation. Hermes Agent **SHALL** invoke a read-only order status inspection tool or politely notify the customer that payments are automatically confirmed within 60 seconds of bank settlement receipt.

##### 5.2.1.4 Automated 4-Step 30-Minute TTL Expiry Daemon
To prevent inventory deadlocks and release disambiguation codes, an automated cron workflow running every 60 seconds in n8n **MUST** evaluate active orders against system time:

$$\mathcal{Q}_{\text{expired}} = \left\{ o \in \text{Pesanan\_B2B} \;\middle|\; o.\text{status\_pesanan} = \text{'PENDING\_PAYMENT'} \;\land\; o.\text{waktu\_kedaluwarsa} \le \text{NOW()} \right\}$$

For every order $o \in \mathcal{Q}_{\text{expired}}$, the daemon **MUST** execute the four-step rollback pipeline atomically:
1. **Step 1 (Order Status Mutation)**: Mutate `o.status_pesanan` to `EXPIRED` in `Pesanan_B2B`.
2. **Step 2 (Atomic Inventory Rollback)**: Atomically increment `stok_tersedia_kg` in both Redis (`cache:katalog_kopi`) and Google Sheets (`Katalog_Kopi`):
   $$\text{stok\_tersedia\_kg} \leftarrow \text{stok\_tersedia\_kg} + o.\text{total\_kuantitas\_kg}$$
3. **Step 3 (Unique Code Deallocation)**: Delete key or field $k$ from Redis `active_codes:{o.subtotal_idr}`, releasing the unique nominal $k \in [10, 99]$ for reuse.
4. **Step 4 (Proactive Customer Notification & Re-Order UX)**: Dispatch an automated message to the customer's Telegram chat via `sendMessage`:
   > *"Waktu pembayaran 30 menit untuk pesanan #{order_id} telah berakhir dan reservasi stok biji kopi telah kami kembalikan ke sistem. Jika Kakak masih ingin menikmati kopi ini, silakan klik tombol di bawah untuk memesan kembali dengan kode pembayaran baru."*
   
   The message **MUST** include an `InlineKeyboardMarkup` featuring a single-tap button `[🔄 Pesan Ulang Sekarang]` bound to callback `reorder:{order_id}`.

---

#### 5.2.2 Pydantic Schema Contracts, Grinding Advisory Gate, & Three-Layer Argopuro Terroir Defense

##### 5.2.2.1 Mandatory 4-Slot Tuple ($\mathcal{S}$) & Pydantic Schema Models
Hermes Agent invokes the `update_order_draft` tool to accumulate customer order intent. To eliminate schema drift and validate types deterministically prior to downstream execution, all tool invocations **MUST** conform to the strict Pydantic model contract:

$$\mathcal{S} = \{ \text{packaging\_grams}, \; \text{grind\_size}, \; \text{quantity}, \; \text{shipping\_address} \}$$

```python
from typing import Optional, Literal
from pydantic import BaseModel, Field, field_validator, ValidationInfo

class ShippingAddress(BaseModel):
    recipient_name: str = Field(
        ..., min_length=2, max_length=60, 
        description="Full recipient legal or display name"
    )
    phone_number: str = Field(
        ..., pattern=r"^(?:\+62|62|08)[0-9]{8,13}$",
        description="Indonesian mobile phone number for logistics contact"
    )
    address_text: str = Field(
        ..., min_length=10, max_length=250,
        description="Street name, building, house number, RT/RW, or village"
    )
    city: str = Field(
        ..., min_length=3, max_length=50,
        description="Regency / City (Kabupaten / Kota)"
    )
    postal_code: str = Field(
        ..., pattern=r"^[0-9]{5}$",
        description="Standard 5-digit Indonesian postal code"
    )

class OrderDraftPayload(BaseModel):
    sku: Literal[
        "RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY", 
        "RKB-ARG-HONEY", "RKB-ARG-FWASH", "RKB-ROB-TAPAI", 
        "RKB-BLD-RENGG", "RKB-DRP-ASSORT"
    ] = Field(..., description="Canonical product SKU from active Katalog_Kopi")
    packaging_grams: Literal["100g", "200g", "1kg"] = Field(
        ..., description="Standard packaging size: 100g portrait, 200g landscape, or 1kg gusset"
    )
    grind_size: Literal[
        "Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"
    ] = Field(..., description="Calibrated particle size distribution")
    quantity: int = Field(
        ..., gt=0, le=50, 
        description="Number of packages ordered (1 to 50)"
    )
    brewing_method_confirmed: bool = Field(
        False, 
        description="True if customer brewing device has been explicitly verified for ground coffee"
    )
    shipping_address: Optional[ShippingAddress] = Field(
        None, description="Validated shipping destination address"
    )

    @field_validator("brewing_method_confirmed")
    def verify_grind_irreversibility(cls, v: bool, info: ValidationInfo) -> bool:
        grind = info.data.get("grind_size")
        if grind and grind != "Biji Utuh" and not v:
            raise ValueError("Pemesanan kopi bubuk wajib menyertakan konfirmasi metode seduh (brewing_method_confirmed=True).")
        return v
```

##### 5.2.2.2 Grinding Irreversibility Advisory Protocol
1. **Physical Rationale**: Roasted coffee bean cellular matrices, once fractured into grinds (200–1,100 microns), increase exposed surface area exponentially. This acceleration triggers rapid degassing of aromatic carbon dioxide and volatile aroma compounds, while accelerating staling via oxygen contact. Because mechanical grinding is physically irreversible, preparing coffee with an incorrect grind size permanently destroys extraction quality.
2. **Normative Enforcement Gate**:
   - If a customer selects any ground option (`Giling Kasar`, `Giling Sedang`, or `Giling Halus`), the slot `brewing_method_confirmed` defaults to `False`.
   - Hermes Agent **MUST NOT** call `commit_order_reservation` while `brewing_method_confirmed == False`.
   - If the conversation history has not recorded the customer's specific manual brew device (e.g., V60, Aeropress, French Press, Tubruk, Espresso, Cold Brew), Hermes Agent **MUST** pause checkout and issue the normative advisory:
     > *"Untuk pilihan gilingan [Giling Sedang], boleh kami tahu Kakak berencana menyeduhnya dengan alat apa? Biji kopi yang sudah digiling tidak bisa diubah kembali tingkat kehalusannya, jadi kami ingin memastikan hasilnya presisi untuk ekstraksi terbaik Kakak."*
   - Only after the customer confirms their brewing device or explicitly reaffirms their grind preference shall `brewing_method_confirmed` evaluate to `True`, unlocking checkout commitment.

##### 5.2.2.3 Error-Feedback Loop & Interactive Keyboard Fallback (`REQ-DST-01`)
When Pydantic validation fails due to missing slots or unconfirmed grind parameters, the tool handler **MUST NOT** raise unhandled exceptions. It **MUST** return a structured feedback envelope to Hermes Agent:

```json
{
  "status": "VALIDATION_FAILED",
  "missing_slots": ["packaging_grams", "grind_size"],
  "brewing_method_confirmed": false,
  "action_required": "EMIT_INLINE_KEYBOARD",
  "keyboard_type": "PACKAGING_AND_GRIND_PICKER",
  "prompt_hint": "Tanyakan kemasan dan profil gilingan menggunakan tombol interaktif."
}
```

Upon receiving `action_required: "EMIT_INLINE_KEYBOARD"`, the Telegram output dispatcher **MUST** render the selection prompt with native Telegram `InlineKeyboardMarkup` buttons:

```json
{
  "text": "Siap Kak! Untuk Arabika Argopuro Tapai Moka, ingin kemasan berapa dan profil gilingan apa?",
  "reply_markup": {
    "inline_keyboard": [
      [
        {"text": "📦 100g (Rp45k)", "callback_data": "slot_pkg_100g"},
        {"text": "📦 200g (Rp85k)", "callback_data": "slot_pkg_200g"},
        {"text": "☕ 1kg (Rp240k)", "callback_data": "slot_pkg_1kg"}
      ],
      [
        {"text": "🫘 Biji Utuh", "callback_data": "slot_grind_whole"},
        {"text": "⚙️ Kasar (Cold Brew)", "callback_data": "slot_grind_coarse"}
      ],
      [
        {"text": "⚙️ Sedang (V60/Aero)", "callback_data": "slot_grind_med"},
        {"text": "⚙️ Halus (Tubruk/Esp)", "callback_data": "slot_grind_fine"}
      ]
    ]
  }
}
```

##### 5.2.2.4 Three-Layer Mount Argopuro Terroir Defense
1. **Agro-Ecological & Commercial Mandate**:
   Rumah Kopi Banjarsengon operates exclusively within the geographic terroir of the southern slopes of Mount Argopuro (*Java Rengganis*), Jember Regency (1,100–1,400 masl Arabica; 600–800 masl Robusta). Through smallholder partnerships in Batuampar, Tunjungangin, Nonggilap, Sumberkembang, and Slakek, all coffee is processed in-house by Artaloka Jember. RKB does **NOT** purchase, stock, or roast coffee from non-Argopuro origins. Recommending, quoting, or accepting orders for non-Argopuro origins damages brand integrity and creates unfulfillable transactions.
2. **Three-Layer Origin Defense Architecture**:

```mermaid
flowchart TD
    UserMsg["Inbound Customer Telegram Message"] --> L1["Layer 1: Pre-Inference Regex / Trie Interceptor"]
    
    L1 -->|External Origin Token Detected| Intercept["Inject Hard Redirection Directive into System Instructions"]
    L1 -->|No Prohibited Token| L2["Layer 2: Hermes Agent System Prompt Invariant"]
    
    Intercept --> L2
    L2 --> Inference["Hermes LLM Turn Inference"]
    
    Inference --> ToolCall{"Hermes Emits Tool Call?"}
    
    ToolCall -->|Yes: update_order_draft()| L3["Layer 3: Deterministic Tool Gating"]
    ToolCall -->|No: Text Advisory Response| Outbound["Telegram Outbound Dispatch"]
    
    L3 -->|SKU in Argopuro Catalog| Exec["Execute Draft Update in SessionDB"]
    L3 -->|Out-of-Region SKU / Origin| Reject["Return ORIGIN_REJECTED + Mandatory Redirect Hint"]
    Reject --> Inference
```

- **Layer 1: Pre-Hook Regex Interceptor**:
  Before text reaches the language model, an edge interceptor evaluates the customer message against the external origin token set:
  $$\mathcal{B}_{\text{origins}} = \{\text{gayo}, \text{toraja}, \text{mandailing}, \text{sidikalang}, \text{kintamani}, \text{bajawa}, \text{preanger}, \text{wamena}, \text{lampung}, \text{temanggung}, \text{ciwidey}, \text{ethiopia}, \text{colombia}, \text{kenya}\}$$
  If any token $t \in \mathcal{B}_{\text{origins}}$ matches via word-boundary regular expressions (`\b(?:gayo|toraja|kintamani|...)\b`), the interceptor injects the following high-priority directive into the turn context:
  `[GUARDRAIL TRIGGERED: Customer asked about an external origin. Refuse politely and execute mandatory redirection to Argopuro equivalent. DO NOT accept orders for external origins.]`

- **Layer 2: System Prompt Hard Invariant & Flavor Mapping Matrix**:
  The system prompt incorporates the normative flavor translation matrix to bridge customer sensory expectations to Mount Argopuro micro-lots:

  | External Origin Inquired | Customer Sensory Expectation | Mandatory Argopuro Redirection Target | Target SKU |
  | :--- | :--- | :--- | :--- |
  | **Aceh Gayo / Colombia / Kenya** | Complex malic acidity, tropical fruitiness, winey notes | **Arabika Argopuro Cikasur (SIAF)** or **Arabika Argopuro Winey** | `RKB-ARG-CIKAS` / `RKB-ARG-WINEY` |
  | **Bali Kintamani / Ethiopia Washed** | Bright citric acidity, floral aroma, clean cup, sweet finish | **Arabika Argopuro Fullwash** or **Arabika Argopuro Honey** | `RKB-ARG-FWASH` / `RKB-ARG-HONEY` |
  | **Mandailing / Toraja / Sidikalang** | Heavy velvety body, dark cocoa, nutty, low acid | **Robusta Argopuro Tapai Ferment** or **Signature Blend Rengganis II** | `RKB-ROB-TAPAI` / `RKB-BLD-RENGG` |

  Responses to out-of-region inquiries **MUST** adhere to the following normative phrasing:
  > *"Mohon maaf lahir batin ya Kak, di Rumah Kopi Banjarsengon (RKB Roastery) kami berfokus 100% merawat dan memperkenalkan kekayaan kopi asli lereng selatan Pegunungan Argopuro (Java Rengganis) Jember. Seluruh biji kopi kami dipetik langsung bersama petani mitra lokal dan diproses khusus oleh tim riset Artaloka.*
  > 
  > *Jika Kakak mencari karakter rasa [fruity yang segar dan kompleks / body mantap dan cokelat], kami sangat merekomendasikan **Arabika Argopuro Cikasur (SIAF)** atau **Arabika Argopuro Winey** kami. Keduanya memiliki profil rasa yang luar biasa. Mau kami ceritakan profil rasanya lebih detail, Kak?"*

- **Layer 3: Deterministic Tool-Boundary Gating**:
  If the model hallucinates or attempts to pass an external origin SKU or unlisted variant to `update_order_draft`, the Pydantic validator **MUST** immediately throw an `OriginRejectedException`, returning the structured error envelope with `ORIGIN_REJECTED`:
  ```json
  {
    "status": "REJECTED",
    "error_code": "ORIGIN_REJECTED",
    "detail": "EXTERNAL_ORIGIN_PROHIBITED",
    "message": "RKB Roastery solely processes Mount Argopuro coffee. Gayo and other non-Argopuro origins are prohibited. Redirect customer to Arabika Argopuro Cikasur or Winey."
  }
  ```

##### 5.2.2.5 The `commit_order_reservation` Tool Contract
When all mandatory slots $\mathcal{S}$ are satisfied and the customer confirms checkout, Hermes Agent invokes `commit_order_reservation`:

- **Input Parameters**:
  ```json
  {
    "sku": "RKB-ARG-TAPAI",
    "packaging_grams": "200g",
    "grind_size": "Giling Sedang",
    "quantity": 2,
    "brewing_method_confirmed": true,
    "shipping_address": {
      "recipient_name": "Budi Pratama",
      "phone_number": "081234567890",
      "address_text": "Jl. Kalimantan No. 12, Krajan",
      "city": "Jember",
      "postal_code": "68121"
    }
  }
  ```
- **Execution Pipeline**:
  1. Acquire distributed lock `lock:order:{order_id}` via Redlock in Redis (timeout 500 ms).
  2. Verify inventory in `cache:katalog_kopi`: assert `stok_tersedia_kg >= total_kuantitas_kg`.
  3. Execute Redis Lua script to allocate the lowest unoccupied unique code $k \in [10, 99]$ in `active_codes:{subtotal_idr}`.
  4. Invoke Cloudflare QRIS Edge Worker (`POST /qris/generate`) with `subtotal_idr` and $k$.
  5. Atomically decrement `stok_tersedia_kg` in Redis and append row to `Pesanan_B2B` in Google Sheets with `status_pesanan = 'PENDING_PAYMENT'` and `waktu_kedaluwarsa = NOW() + 30 min`.
  6. Release Redlock mutex.
- **Output Return Schema**:
  ```json
  {
    "status": "SUCCESS",
    "order_id": "RKB-20261114-A1B2",
    "subtotal_idr": 170000,
    "unique_code": 42,
    "total_bill_idr": 170042,
    "qr_image_data_uri": "data:image/png;base64,iVBORw0KGgo...",
    "expires_at": "2026-11-14T10:30:00Z"
  }
  ```

### 5.3 High Availability & Three-Tier Multi-Provider Circuit Breaker Architecture

To guarantee 99.9% customer order intake availability for RKB Roastery and prevent single-point-of-failure (SPOF) disruptions during upstream LLM latency spikes, rate limit exhaustion, or VPS process degradation, the orchestration engine **MUST** enforce the **Three-Tier Multi-Provider Circuit Breaker**.

```mermaid
stateDiagram-v2
    [*] --> CLOSED : Initial System Boot
    
    state "CLOSED (Normal Operation)" as CLOSED {
        [*] --> Tier1_Hermes : Dispatch Utterance
        Tier1_Hermes --> ValidateSchema : HTTP 200 & Latency <= 4000ms
        ValidateSchema --> [*] : Valid Slot Extraction
        ValidateSchema --> FailureCount : Invalid Schema / Timeout > 4000ms / 5xx / 429
        FailureCount --> [*] : Consecutive Failures < 3
    }
    
    CLOSED --> OPEN : Consecutive Failures == 3
    
    state "OPEN (Warm Failover)" as OPEN {
        [*] --> Tier2_Gemini : Immediate Route Bypass
        Tier2_Gemini --> ValidateGemini : Zero-Temp JSON Output
        ValidateGemini --> [*] : Valid Slot Extraction
        ValidateGemini --> Tier3_Emergency : Upstream WAN / API Partition
    }
    
    OPEN --> HALF_OPEN : Cooldown Window Elapsed (60s)
    
    state "HALF_OPEN (Canary Verification)" as HALF_OPEN {
        [*] --> CanaryProbe : Single Isolated Request to Hermes
        CanaryProbe --> ResetCircuit : Canary HTTP 200 & Valid Schema
        CanaryProbe --> TripCircuit : Canary Fails / Times Out (> 4000ms)
    }
    
    HALF_OPEN --> CLOSED : ResetCircuit (Reset Failure Counter)
    HALF_OPEN --> OPEN : TripCircuit (Extended 120s Cooldown)
    
    state "TIER 3 (Deterministic Cold Fallback)" as Tier3_Emergency {
        [*] --> TelegramKeyboards : Total LLM / Network Failure
        TelegramKeyboards --> [*] : 100% Rule-Based Order Intake
    }
```

#### 5.3.1 Circuit Breaker Operational States & Transition Contracts
The circuit breaker state machine **MUST** be evaluated synchronously within n8n prior to dispatching conversational turns:

1. **State 1: `CLOSED` (Normal Tier 1 Operation)**:
   - All inbound conversational turns are routed exclusively to **Tier 1 (Primary Cognitive Engine)**: Hermes Agent API Server listening on `POST http://hermes:8642/v1/chat/completions` within the `rkb_internal` Docker network.
   - Hermes Agent manages the multi-turn conversational persona (Virtual Barista RKB), provides Mount Argopuro terroir guidance, and extracts customer ordering slots conforming to the Pydantic schema $\mathcal{S}$ defined in Section 5.2.2.1.
   - The orchestrator maintains an atomic consecutive failure counter $C_{\text{fail}}$ in Redis (`cb:failures:hermes`). Every successful extraction resets $C_{\text{fail}} \leftarrow 0$.
   - Any execution resulting in an HTTP `5xx` server error, HTTP `429` rate limit rejection, network socket timeout exceeding 4,000 milliseconds ($t > 4,000\text{ ms}$), or malformed JSON failing Pydantic schema validation increments the counter: $C_{\text{fail}} \leftarrow C_{\text{fail}} + 1$.

2. **State 2: `OPEN` (Warm Tier 2 Failover)**:
   - When the consecutive failure counter reaches the tripping threshold ($C_{\text{fail}} \ge 3$), the circuit breaker trips immediately from `CLOSED` to `OPEN`.
   - While in `OPEN`, the orchestrator **MUST** bypass Tier 1 entirely without opening TCP sockets to port 8642, eliminating latency overhead for incoming customer messages.
   - All requests are routed directly to **Tier 2 (Warm Failover Engine)**: Native n8n AI Agent executing against Google Gemini 3.8 Flash (`gemini-3.8-flash`) via the Google AI Studio API or Model Router backend.
   - The Tier 2 request **MUST** enforce deterministic JSON schema extraction:
     ```json
     {
       "model": "gemini-3.8-flash",
       "temperature": 0.0,
       "response_mime_type": "application/json",
       "response_schema": {
         "type": "object",
         "required": ["sku", "packaging_grams", "grind_size", "quantity", "brewing_method_confirmed"],
         "properties": {
           "sku": { "type": "string" },
           "packaging_grams": { "type": "string", "enum": ["100g", "200g", "1kg"] },
           "grind_size": { "type": "string", "enum": ["Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"] },
           "quantity": { "type": "integer", "minimum": 1, "maximum": 50 },
           "brewing_method_confirmed": { "type": "boolean" },
           "shipping_address": {
             "type": "object",
             "properties": {
               "recipient_name": { "type": "string" },
               "phone_number": { "type": "string" },
               "address_text": { "type": "string" },
               "city": { "type": "string" },
               "postal_code": { "type": "string" }
             }
           }
         }
       }
     }
     ```
   - Tier 2 extracts line items, pack sizes, grind selections, and customer address attributes directly into the canonical JSON structure, ensuring zero conversational stall.

3. **State 3: `HALF-OPEN` (Canary Recovery Probe)**:
   - Upon remaining in `OPEN` state for a cooldown duration of 60 seconds ($T_{\text{cooldown}} = 60\text{ s}$), the circuit transitions to `HALF-OPEN`.
   - The orchestrator designates the next inbound user turn as a **Canary Probe**, sending a single request to Hermes Agent on `http://hermes:8642/v1/chat/completions` with an enforcement deadline of 4,000 milliseconds.
   - Concurrent requests arriving during canary evaluation continue to route to Tier 2.
   - If the canary probe returns `HTTP 200 OK` with valid Pydantic schema output within 4,000 ms, the circuit breaker resets to `CLOSED`, clears $C_{\text{fail}} \leftarrow 0$, and restores normal routing to Tier 1.
   - If the canary probe fails, times out, or produces invalid JSON, the circuit trips back to `OPEN` for an extended backoff cooldown of 120 seconds ($T_{\text{cooldown}} = 120\text{ s}$).

4. **Tier 3: Deterministic Cold Fallback (Zero-LLM Order Intake)**:
   - If both Tier 1 (Hermes Agent) and Tier 2 (Gemini API) fail concurrently—such as during total WAN disruption, upstream cloud provider outages, or DNS failure—the state machine **MUST** catch the unhandled exceptions and activate **Tier 3: Deterministic Telegram Inline Keyboards**.
   - Tier 3 requires zero LLM inference, executing 100% rule-based order intake directly through Telegram Bot API primitives.
   - The customer receives an immediate operational notification:
     > *"Halo Kak! Sistem barista pintar kami sedang dalam pemeliharaan berkala. Kakak tetap dapat memesan kopi favorit langsung melalui menu cepat di bawah ini:"*
   - Downstream message dispatch presents structured, sequential interactive button menus:
     - **Pilih Biji**: Direct SKU buttons (`Arabika Cikasur`, `Tapai Moka`, `Winey`, `Honey`, `Fullwash`, `Robusta Tapai`, `Blend Rengganis`).
     - **Pilih Ukuran**: Packaging selection (`100g (Pouch)`, `200g (Pouch)`, `1kg (Commercial Gusset)`).
     - **Pilih Gilingan**: Particle size selection (`Biji Utuh`, `Kasar (Cold Brew)`, `Sedang (V60/Aeropress)`, `Halus (Tubruk/Espresso)`).
     - **Alamat Kirim**: Standard text reply prompt capturing recipient name, mobile number, and delivery destination.
   - Tier 3 guarantees 100% commercial intake availability, ensuring customers can complete checkout and generate dynamic QRIS invoices even during total artificial intelligence infrastructure outages.

#### 5.3.2 Circuit Breaker Specification & SLA Contract Matrix

| Circuit Tier | Engine / Provider | Network Endpoint | Primary SLA & Timeout | Trigger Condition | Output Guarantee |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier 1 (Primary)** | Hermes Agent (Nous Hermes 3 / Barista Persona) | `http://hermes:8642/v1/chat/completions` | Latency $\le 2,500\text{ ms}$ (Hard timeout: $4,000\text{ ms}$) | Circuit State `CLOSED` or `HALF-OPEN` canary | Natural language consultation + Pydantic JSON slot extraction |
| **Tier 2 (Warm Failover)** | Google Gemini 3.8 Flash | `https://router.classai.id/v1` or Gemini API | Latency $\le 1,800\text{ ms}$ (Hard timeout: $4,000\text{ ms}$) | Circuit State `OPEN` ($C_{\text{fail}} \ge 3$ consecutive errors on Tier 1) | Structured zero-temperature JSON adhering to `OrderDraftPayload` |
| **Tier 3 (Cold Fallback)** | Deterministic Telegram Inline Keyboards | Telegram Bot API (`sendMessage` / `editMessageReplyMarkup`) | Latency $\le 250\text{ ms}$ (Edge dispatch) | Dual failure of Tier 1 & Tier 2, or total WAN outage | Zero-LLM interactive button navigation ("Pilih Biji", "Pilih Ukuran", "Pilih Gilingan") |

---

### 5.4 Model Router Environment Variable Stratification

To standardize model access, eliminate upstream API vendor lock-in, and provide environment-specific optimizations (such as token savings and caching in development, and high availability in production), all LLM inference calls **MUST** conform to the standard OpenAI Chat Completions wire format.

#### 5.4.1 Uniform Wire Format Contract
Regardless of environment, both Hermes Agent microservice and native n8n HTTP connectors **MUST** interface with upstream models via the standardized OpenAI Chat Completions protocol (`POST /v1/chat/completions`):

```http
POST /v1/chat/completions HTTP/1.1
Host: [ROUTER_HOST]
Authorization: Bearer [ROUTER_API_KEY]
Content-Type: application/json

{
  "model": "[ROUTER_MODEL]",
  "messages": [
    {
      "role": "system",
      "content": "You are Barista RKB, an expert coffee consultant at Rumah Kopi Banjarsengon (Argopuro, Jember)..."
    },
    {
      "role": "user",
      "content": "Pesan Arabika Tapai Moka 200g giling sedang 2 bungkus ke Jl. Jawa No. 10 Jember"
    }
  ],
  "temperature": 0.1,
  "response_format": {
    "type": "json_object"
  }
}
```

Conforming implementations **MUST NOT** bind hardcoded proprietary SDKs (e.g., Anthropic SDK, Google GenAI SDK) directly inside core business logic nodes. All model invocations **SHALL** target the unified router gateway.

#### 5.4.2 Environment Stratification: Development vs. Production
Configuration parameters **MUST** be injected into containers strictly via environment variables, stratified across two standardized operational profiles:

1. **Development Environment Profile (`9router`)**:
   - In local development and automated staging environments, developers run containers via `docker-compose.dev.yml`.
   - The cognitive engine routes completions to a local proxy instance of **9router** listening on the host machine (`http://host.docker.internal:20128/v1`).
   - `ROUTER_BASE_URL`: Configured to `"http://host.docker.internal:20128/v1"`.
   - `ROUTER_MODEL`: Configured to `"gemini-3.8-flash"`.
   - `ROUTER_API_KEY`: Configured to a local placeholder token (e.g., `"dummy-dev-key"`).
   - *Operational Rationale*: Local 9router provides request/response caching, semantic deduplication, and rate-limit headroom. This shields limited personal API developer quotas during continuous integration tests, conversation replay suites, and edge-case prompt refinement.

2. **Production Environment Profile (`ClassAI Router`)**:
   - In live VPS production deployment, containers run within the hardened `rkb_internal` bridge network.
   - The cognitive engine routes completions to the enterprise-grade **ClassAI Router** proxy (`https://router.classai.id/v1`).
   - `ROUTER_BASE_URL`: Configured to `"https://router.classai.id/v1"`.
   - `ROUTER_MODEL`: Configured to `"gemini-3.8-flash"`.
   - `ROUTER_API_KEY`: Injected securely from vault secrets (`"sk-..."`).
   - *Operational Rationale*: ClassAI Router delivers 99.99% multi-region ingress availability, automated provider failover, low-latency edge routing, cryptographic request tracing, and SLA compliance monitoring.

#### 5.4.3 Router Environment Variables Specification Matrix

| Variable Identifier | Data Type | Requirement Level | Development Target (9router) | Production Target (ClassAI Router) | Purpose & Operational Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ROUTER_BASE_URL` | `URI` | **MUST** | `http://host.docker.internal:20128/v1` | `https://router.classai.id/v1` | Base URL of the OpenAI-compatible Chat Completions endpoint. |
| `ROUTER_MODEL` | `String` | **MUST** | `gemini-3.8-flash` | `gemini-3.8-flash` | Canonical model name passed in the `model` payload attribute. |
| `ROUTER_API_KEY` | `Secret` | **MUST** | `dummy-dev-key` | `sk-...` (Production Secret) | Bearer authentication token for router gateway access. |
| `ROUTER_TIMEOUT_MS` | `Integer` | **SHOULD** | `10000` | `4000` | Socket read/write timeout in milliseconds. Enforces Tier 1 SLA. |
| `CIRCUIT_BREAKER_MAX_FAILURES` | `Integer` | **MUST** | `5` | `3` | Number of consecutive timeouts or 5xx/429 errors before tripping circuit to `OPEN`. |
| `CIRCUIT_BREAKER_RESET_SEC` | `Integer` | **MUST** | `30` | `60` | Cooldown window in seconds before transitioning from `OPEN` to `HALF-OPEN` canary. |

---

### 5.5 External Edge Worker Interfaces & Cryptographic Transformation

#### 5.5.1 Dynamic QRIS (EMVCo) Edge Worker Specification
When static merchant QRIS is used, dynamic injection of transaction amount and unique code **MUST** be performed by an isolated edge worker to ensure sub-100ms latency without compute host overhead.

- **Endpoint**: `POST /qris/generate`
- **Authentication**: `X-QRIS-Secret: <TOKEN>`
- **Request Headers**: `Content-Type: application/json`
- **Request Payload Schema**:
  ```json
  {
    "$schema": "http://json-schema.org/draft-07/schema#",
    "type": "object",
    "required": ["order_id", "subtotal_idr", "unique_code"],
    "properties": {
      "order_id": { "type": "string" },
      "subtotal_idr": { "type": "integer", "minimum": 1 },
      "unique_code": { "type": "integer", "minimum": 10, "maximum": 999 },
      "expiry_minutes": { "type": "integer", "default": 30 }
    }
  }
  ```
- **Response Payload Schema**:
  ```json
  {
    "$schema": "http://json-schema.org/draft-07/schema#",
    "type": "object",
    "required": ["order_id", "total_bill_idr", "qris_string", "qr_image_data_uri", "expires_at"],
    "properties": {
      "order_id": { "type": "string" },
      "total_bill_idr": { "type": "integer" },
      "qris_string": { "type": "string" },
      "qr_image_data_uri": { "type": "string" },
      "expires_at": { "type": "string", "format": "date-time" }
    }
  }
  ```

#### 5.5.2 EMVCo QR Code Payload Transformation Protocol
Dynamic QRIS generation **MUST** strictly adhere to the EMVCo Merchant-Presented Mode (MPM) standard:

1. **Tag 01 Mutation**: Tag `01` (Point of Initiation Method) **MUST** be mutated from `11` (Static QR) to `12` (Dynamic QR).
2. **Total Bill Calculation**: The total payable nominal is calculated as:
   $$\text{total\_bill\_idr} = \text{subtotal\_idr} + k$$
3. **Tag 54 Injection**:
   - Tag `54` (Transaction Amount) **MUST** be injected into the TLV (Type-Length-Value) sequence following Tag `53` (Currency Code `360`).
   - The value **MUST** be the exact string representation of `total_bill_idr` with no decimals, currency symbols, or whitespace.
   - The length subfield of Tag `54` **MUST** equal the exact character length of the amount string (e.g., `125042` -> length `06` -> `5406125042`).
4. **Country and Currency Integrity**: Tag `58` (Country Code) **MUST** equal `ID`. Tag `53` (Transaction Currency) **MUST** equal `360` (Indonesian Rupiah).
5. **CRC16-CCITT Recomputation**:
   - Tag `63` (Checksum) **MUST** be the terminal tag in the payload.
   - Tag `63` header **MUST** be initialized as `6304`.
   - The worker **MUST** compute the CRC16-CCITT over the entire byte string up to and including `6304`, utilizing polynomial `0x1021`, initial value `0xFFFF`, with no reflection and final XOR of `0x0000`.
   - The resulting 4-character uppercase hexadecimal string **MUST** be appended as the value of Tag `63`.

#### 5.5.3 Collision-Aware Unique Code Allocation Algorithm
To allow automated matching of flat merchant QRIS settlement notifications without API webhooks from the payment gateway, a disambiguation unique code $k$ is allocated:

1. **Primary Allocation Window**: By default, the unique code $k$ **MUST** be selected from a 2-digit integer range:
   $$k \in [10, 99]$$
2. **Collision Check**:
   Before confirming an order, the system **MUST** query `Pesanan_B2B` for any existing order where:
   $$\text{status\_pesanan} == \text{'PENDING\_PAYMENT'} \quad \text{AND} \quad \text{total\_tagihan\_idr} == (\text{subtotal\_idr} + k)$$
3. **Dynamic Escalation on Concurrency**:
   If all 90 two-digit codes ($10 \le k \le 99$) for a given `subtotal_idr` are currently occupied by concurrent active orders within the 30-minute TTL, the allocation engine **MUST** escalate to a 3-digit range:
   $$k \in [100, 999]$$
4. **Exhaustion Guardrail**: If both 2-digit and 3-digit spaces are saturated for that exact subtotal (over 990 concurrent identical orders), the checkout **MUST** gracefully defer the user with an instructional delay prompt rather than colliding or corrupting payment state.

### 5.6 Settlement Reconciliation & Anomaly Pipelines

#### 5.6.1 Ingestion Flow
1. An incoming settlement email from the payment provider (Airpay / Shopee Partner) **MUST** be received by Cloudflare Email Routing at `settlement@rkb.domain.tld`.
2. Cloudflare Email Routing **MUST** trigger the Email Worker (`shopee-settlement-ingest`).
3. The worker **MUST** extract:
   - `amount_paid`: Clean integer nominal in IDR.
   - `settlement_ref_id`: Upstream banking / gateway transaction reference.
   - `settlement_timestamp`: ISO 8601 timestamp.
4. The worker **MUST** dispatch an HTTP POST request to the orchestrator webhook over the secure Cloudflare Tunnel, including the authorization header `X-Settlement-Secret`.

#### 5.6.2 Reconciliation Logic & Silent Drop Boundary
1. **Secret Validation**: The orchestrator **MUST** validate `X-Settlement-Secret`. If invalid, it **MUST** return `HTTP 403 Forbidden` and abort.
2. **Exact Matching**: The reconciliation engine **MUST** query `Pesanan_B2B` for a record matching:
   $$\text{status\_pesanan} == \text{'PENDING\_PAYMENT'} \quad \text{AND} \quad \text{total\_tagihan\_idr} == \text{amount\_paid}$$
3. **State Mutation**:
   - If an exact match is discovered:
     - Update `status_pesanan` to `PAID`.
     - Record `waktu_dibayar = NOW()` and `settlement_ref_id`.
     - Trigger Section 5.7 (Invoice Generation & Delivery).
4. **Silent Drop Policy**:
   - If no matching active `PENDING_PAYMENT` order is found (e.g., the customer paid after the 30-minute TTL expired, or transferred an arbitrary inaccurate amount), the system **MUST** record the unmatched settlement in an audit security log and silently drop the transaction without crashing the webhook or corrupting ledger rows.
   - Unsolicited payments outside active orders SHALL NOT cause state rollbacks on unrelated orders.

### 5.7 Multi-Channel Invoice Generation & Delivery Protocol

#### 5.7.1 Serverless PDF Generator Specification
1. Invoices **MUST** be rendered serverless on a Cloudflare Worker utilizing `pdf-lib` to protect VPS memory from headless browser bloat.
2. The endpoint `POST /invoice/generate` **MUST** require `Authorization: Bearer <TOKEN>`.
3. The worker **MUST** generate a standard A4 PDF document containing:
   - Enterprise header: Rumah Kopi Banjarsengon (RKB Roastery), Jl. Sriti No. 138, Banjarsengon, Patrang, Jember, Jawa Timur 68118.
   - Order metadata: Order ID, payment timestamp, payment method (Dynamic QRIS), and settlement reference ID.
   - Customer details: Customer name and optional email address.
   - Itemized line items table: Product SKU, varietal name, packaging tier (100g, 200g, 1kg), grind size, quantity, unit price, and subtotal.
   - Payment summary: Base subtotal, unique payment code, and total amount paid (watermarked `LUNAS / PAID`).
4. The worker **MUST** return `Content-Type: application/pdf` with latency $< 200\text{ ms}$.

#### 5.7.2 Delivery Dispatch Protocol
1. **Telegram Document Dispatch**: Immediately upon PDF generation, the system **MUST** deliver the invoice document to the customer's Telegram chat via `sendDocument`, accompanied by an order confirmation summary.
2. **Transactional Email Dispatch**:
   - If `customer_email` is provided, the system **MUST** dispatch the invoice PDF as an attachment via an authenticated transactional SMTP service (Resend or Brevo).
   - The email sender domain **MUST** pass strict SPF, DKIM, and DMARC alignment (`p=reject` or `p=quarantine`).
   - If `customer_email` is null, the SMTP dispatch step **SHALL** be bypassed without throwing an error.

---

## 6. Infrastructure Sizing, Container Runtime, & Zero-Trust Security

### 6.1 Ubuntu VPS Resource Sizing Analysis & The Local LLM Fallacy

#### 6.1.1 Production Host Sizing & Empirical Daemon Allocation
To guarantee high transactional availability and zero out-of-memory (OOM) failures on a low-cost, budget Linux Virtual Private Server (VPS), RKB Roastery **MUST** enforce the **Hybrid Containerized Topology**. The host runs lightweight application engines locally in Docker (`n8n`, `hermes-agent`, `redis`, and `cloudflared`), while delegating compute-intensive token generation to high-throughput cloud model routers.

The production host environment runs on **Ubuntu 24.04 LTS (Minimal)** with **2 vCPU / 4 GB RAM** (e.g., Hetzner Cloud CX22 at €3.79/month or Indonesian cloud providers such as IDCloudHost or Niagahoster at Rp 75,000–Rp 100,000/month).

```
+---------------------------------------------------------------------------------------------------+
|                                        Host RAM (4,096 MB)                                        |
+-------------------+-------------------+-------------------+-------------------+-------------------+
| Linux OS Daemons  | Docker Engine     | cloudflared       | Redis 7.2 Cache   | n8n Orchestrator  | Hermes Agent      |
| ~450 MB (11.0%)   | ~130 MB (3.2%)    | ~40 MB (1.0%)     | ~30 MB (0.7%)     | ~650 MB (15.9%)   | ~460 MB (11.2%)   |
+-------------------+-------------------+-------------------+-------------------+-------------------+-------------------+
| PEAK ALLOCATED: 1,760 MB (43.0%)                      | UNALLOCATED HEADROOM: 2,336 MB (57.0% Free)       |
+-------------------------------------------------------+---------------------------------------------------+
```

##### 6.1.1.1 Steady-State and Peak Daemon Memory Profile
The steady-state and peak memory allocation across all processes is specified below:

| Subsystem / Daemon | Base Runtime Engine | Typical Idle RAM | Peak Operating RAM | Memory Limit / Bounds | Functional Role in RKB Ecosystem |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Linux Host OS** | Ubuntu 24.04 LTS Minimal | 380 MB | 450 MB | Uncapped (Kernel) | `systemd`, `journald`, `sshd`, and network stack. |
| **Container Engine** | Docker Engine + `containerd` | 110 MB | 130 MB | Uncapped (System) | Cgroup v2 management, namespace isolation, virtual bridge IPC. |
| **Cloudflare Connector** | `cloudflared` (Static Go binary) | 25 MB | 40 MB | Hard Limit: `128M` | Maintains 4 persistent outbound QUIC/HTTP2 multiplexed tunnel connections. |
| **In-Memory Store** | `redis:7.2-alpine` (C runtime) | 15 MB | 30 MB | Hard Limit: `128M` | Redlock distributed locks (`lock:order`), catalog cache, unique code bitsets. |
| **Workflow Master** | `n8nio/n8n:latest` (Node.js 20/V8) | 280 MB | 650 MB | Hard Limit: `1280M` | Gateway master, Telegram webhook ingestion, Airpay reconciliation, Google Sheets sync (`--max-old-space-size=1024`). |
| **Cognitive Co-Processor** | `hermes-agent` (Python 3.12/FastAPI) | 210 MB | 460 MB | Hard Limit: `1024M` | Virtual Barista persona, dialogue state tracking in `SessionDB`, Pydantic slot extraction. |
| **Total Stack** | **All Combined Daemons** | **1,020 MB** | **1,760 MB** | **Total Limits: 2,560 MB** | **Peak utilization of 1,760 MB (44.0%), leaving > 2.2 GB buffer with zero OOM risk.** |

A dedicated 4 GB swapfile (`/swapfile`) with `vm.swappiness = 10` **MUST** be provisioned on the host NVMe SSD. This configuration guarantees complete immunity against the Linux OOM killer during transient memory spikes without degrading steady-state performance.

##### 6.1.1.2 Compute Feasibility Matrix: 2 vCPU / 4 GB vs. 4 vCPU / 8 GB

| Hardware Spec Tier | Workload Profile | Total Peak RAM Allocated | RAM Headroom / Status | CPU Load Profile | OOM Risk Level | Commercial Viability |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **2 vCPU / 4 GB RAM** | **Hybrid Topology**: n8n + Hermes Runtime + Redis + Cloud Router LLM | **1,760 MB** | **+2,336 MB (57.0% Free)** | Idle: 1–2%<br>Burst: 25–45% | **Zero** (Safe buffer with 4 GB swap) | **EXCELLENT** (\$4.00–\$6.00 / month) |
| **2 vCPU / 4 GB RAM** | **Local LLM**: n8n + Hermes + Redis + Ollama (Hermes 3 8B Q4) | **8,945 MB** | **-4,849 MB (Deficit)** | 100% (Kernel freeze) | **100% CATASTROPHIC** (Immediate OOM Kill) | **UNFEASIBLE** |
| **4 vCPU / 8 GB RAM** | **Hybrid Topology**: n8n + Hermes Runtime + Redis + Cloud Router LLM | **1,850 MB** | **+6,342 MB (77.4% Free)** | Idle: 0.5–1%<br>Burst: 15–25% | **Zero** (Massive enterprise headroom) | **COMFORTABLE** (\$10.00–\$18.00 / month) |
| **4 vCPU / 8 GB RAM** | **Local LLM**: n8n + Hermes + Redis + Ollama (Hermes 3 8B Q4) | **9,050 MB** | **-858 MB (Deficit)** | 100% across all 4 vCPUs | **CRITICAL** (Constant disk swap thrash) | **UNFEASIBLE** (50s latency, timeouts) |

#### 6.1.2 The Physics of Local LLM Inference & The Local LLM Fallacy
Hosting model weights (such as `Nous-Hermes-3-Llama-3.1-8B`) locally on a budget VPS CPU is mathematically unfeasible for interactive conversational commerce. This architectural error, designated the **Local LLM Fallacy**, stems from fundamental hardware constraints in memory capacity and system bus bandwidth.

##### 6.1.2.1 Memory Footprint Proof
The runtime memory requirement for an autoregressive transformer model is calculated as:

$$\text{RAM}_{\text{total}} = \text{RAM}_{\text{weights}} + \text{RAM}_{\text{KV\_cache}} + \text{RAM}_{\text{runtime}}$$

1. **Model Weights ($\text{RAM}_{\text{weights}}$)**:
   For an 8.03-billion parameter model quantized using 4-bit Medium K-quants (`Q4_K_M`, ~4.8 bits per parameter):
   $$\text{RAM}_{\text{weights}} = 8.03 \times 10^9 \times \frac{4.8}{8 \times 10^9} \approx 4.82\text{ GB}$$
2. **Key-Value (KV) Cache ($\text{RAM}_{\text{KV\_cache}}$)**:
   Llama 3.1 8B uses Grouped-Query Attention (GQA) with $L = 32$ layers, $H_{KV} = 8$ key-value heads, and a head dimension of $D_{\text{head}} = 128$. In 16-bit precision (2 bytes per element):
   $$\text{KV per token} = 2 \times 32 \times 8 \times 128 \times 2 = 131,072\text{ bytes/token} = 128\text{ KB/token}$$
   For a conversational session maintaining an active 8,192-token context window:
   $$\text{RAM}_{\text{KV\_cache}} = 8,192 \times 128\text{ KB} = 1,024\text{ MB (1.0 GB)}$$
3. **Runtime & Compute Buffers ($\text{RAM}_{\text{runtime}}$)**:
   Ollama / `llama.cpp` runtime initialization, compute graphs, and scratchpad memory require approximately **500 MB**.
4. **Total Memory Demand**:
   $$\text{RAM}_{\text{LLM}} = 4.82\text{ GB} + 1.00\text{ GB} + 0.50\text{ GB} \approx \mathbf{6.32\text{ GB}}$$

Adding the base host stack (Linux OS, Docker, n8n, Hermes agent runtime, and Redis = 1,760 MB), the combined physical RAM demand reaches **8.08 GB to 8.95 GB**. On a 4 GB VPS, loading local model weights causes immediate system freeze and kernel OOM killer termination.

##### 6.1.2.2 Memory Bandwidth & Latency Bottleneck
Autoregressive token generation is memory-bandwidth bound. To generate a single token, the CPU must read every weight parameter from system RAM:

$$\text{Throughput (tokens/sec)} \le \frac{\text{System Memory Bandwidth (GB/s)}}{\text{Model Size (GB)}} \times \eta$$

where $\eta \approx 0.65$ represents hardware cache efficiency.
On a shared cloud VPS with DDR4/DDR5 channels shared across hypervisor tenants, effective read bandwidth is restricted to **18 GB/s to 26 GB/s**:

$$\text{Throughput} \approx \frac{22\text{ GB/s}}{4.82\text{ GB}} \times 0.65 \approx \mathbf{2.96\text{ tokens/second}}$$

Empirical tests on 4 vCPU instances confirm token generation rates of only 2.5 to 3.8 tokens/second. A standard customer consultation turn generating 150 completion tokens produces unacceptable latency:

$$\text{Generation Latency} = \frac{150\text{ tokens}}{3.0\text{ tokens/sec}} = \mathbf{50.0\text{ seconds}}$$

##### 6.1.2.3 The Webhook Timeout Crash Loop
The Telegram Bot API enforces a strict **5,000 ms (5.0 second) HTTP connection timeout** on incoming webhook deliveries. When CPU inference stalls the webhook socket for 50 seconds, Telegram terminates the TCP connection and re-emits the webhook payload up to 7 times. This triggers an uncontrolled retry storm that pegs 100% of all vCPUs, exhausts connection pools, and renders the bot permanently unresponsive. Consequently, self-hosted CPU LLM inference is strictly prohibited in production.

#### 6.1.3 Economic Feasibility & Remote Router Offload Model
The Hybrid Containerized Topology offloads token inference to managed OpenAI-compatible cloud routers (such as ClassAI Router, 9router, Groq, or Google Gemini 3.8 Flash via Google AI Studio). This architecture satisfies both UMKM cost targets and customer latency expectations:

1. **Monthly Cost Economics (100 orders / 500 interaction turns/month)**:
   - **Dedicated GPU VPS** (RunPod / Vast.ai with NVIDIA T4/A10G): \$65.00/month (~Rp 1,040,000/month) — economically unviable for an unincorporated UMKM roastery.
   - **CPU-Only Local VPS** (4 vCPU / 8 GB): \$12.00/month (~Rp 192,000/month) — technically unfeasible due to 50s timeouts.
   - **Proposed Hybrid Model**:
     - Budget VPS (Hetzner CX22 / IDCloudHost): \$4.10/month (~Rp 65,000/month).
     - Cloudflare Zero Trust & Tunnel: \$0.00/month (Free Tier).
     - Remote LLM Tokens (0.25M prompt tokens + 0.075M completion tokens via ClassAI Router / Gemini Flash): \$0.05/month (~Rp 800/month).
     - **Total Operating Cost**: **\$4.15 / month (~Rp 66,400 / month)**, delivering a **>93% operational cost reduction**.
2. **End-to-End Latency Guarantees**:
   - Initial synchronous webhook acknowledgment: **237 ms** (passing the $< 1,000\text{ ms}$ Telegram SLA).
   - End-to-end customer conversational delivery: **1,180 ms to 1,311 ms** (passing the $< 1,500\text{ ms}$ barista interactive turnaround target).

---

### 6.2 Production Containerized Stack Specification (`docker-compose.yml`)

#### 6.2.1 Production Docker Compose Architecture
The containerized production stack of RKB Roastery **MUST** be deployed via Docker Compose on the host Ubuntu VPS. The stack defines four microservices operating over a private, user-defined Docker bridge network (`rkb_internal`).

To prevent unauthorized public exposure, **NO container SHALL publish ports to host interfaces (`ports: - "..."`)**. All inter-service communication operates exclusively over private container virtual interfaces via Docker embedded DNS (`127.0.0.11`).

```yaml
version: "3.8"

networks:
  rkb_internal:
    name: rkb_internal_network
    driver: bridge
    ipam:
      driver: default
      config:
        - subnet: 172.28.10.0/24
    internal: false # Requires outbound WAN egress for Cloudflare Tunnel and model router APIs

volumes:
  n8n_data:
    name: rkb_n8n_storage
  hermes_data:
    name: rkb_hermes_storage
  redis_data:
    name: rkb_redis_storage

services:
  # ============================================================================
  # 1. Cloudflare Tunnel Daemon (Ingress Gateway)
  # ============================================================================
  cloudflared:
    image: cloudflare/cloudflared:latest
    container_name: rkb_cloudflared
    restart: unless-stopped
    command: tunnel --no-autoupdate run
    environment:
      - TUNNEL_TOKEN=${CLOUDFLARE_TUNNEL_TOKEN}
      - TUNNEL_TRANSPORT_PROTOCOL=quic
      - TUNNEL_METRICS=0.0.0.0:2000
    networks:
      - rkb_internal
    security_opt:
      - no-new-privileges:true
    deploy:
      resources:
        limits:
          cpus: "0.50"
          memory: 128M
        reservations:
          memory: 32M
    healthcheck:
      test: ["CMD-SHELL", "cloudflared tunnel info || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s

  # ============================================================================
  # 2. Redis 7.2 In-Memory Store & Distributed Lock Manager
  # ============================================================================
  redis:
    image: redis:7.2-alpine
    container_name: rkb_redis
    restart: unless-stopped
    command: >
      redis-server 
      --maxmemory 128mb 
      --maxmemory-policy allkeys-lru 
      --appendonly yes 
      --save 900 1 
      --save 300 10
    volumes:
      - redis_data:/data
    networks:
      - rkb_internal
    security_opt:
      - no-new-privileges:true
    deploy:
      resources:
        limits:
          cpus: "0.50"
          memory: 128M
        reservations:
          memory: 64M
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 5s

  # ============================================================================
  # 3. n8n Workflow Orchestrator & Ingress Gateway Master
  # ============================================================================
  n8n:
    image: n8nio/n8n:latest
    container_name: rkb_n8n
    restart: unless-stopped
    environment:
      - N8N_HOST=n8n.rkb-roastery.com
      - N8N_PORT=5678
      - N8N_PROTOCOL=https
      - NODE_ENV=production
      - WEBHOOK_URL=https://n8n.rkb-roastery.com/
      - N8N_PROXY_HOPS=1 # Preserves true client IP from CF-Connecting-IP
      - NODE_OPTIONS=--max-old-space-size=1024 # Restricts V8 heap expansion
      - EXECUTIONS_DATA_PRUNE=true
      - EXECUTIONS_DATA_MAX_AGE=168 # Prunes logs older than 7 days (hours)
      - EXECUTIONS_DATA_SAVE_ON_ERROR=all
      - EXECUTIONS_DATA_SAVE_ON_SUCCESS=none # Preserves disk IOPS and space
      - TIMEZONE=Asia/Jakarta
      - INTERNAL_SERVICE_KEY=${INTERNAL_SERVICE_KEY}
      - REDIS_HOST=redis
      - REDIS_PORT=6379
      - HERMES_API_ENDPOINT=http://hermes:8642/v1/chat/completions
    volumes:
      - n8n_data:/home/node/.n8n
    networks:
      - rkb_internal
    security_opt:
      - no-new-privileges:true
    deploy:
      resources:
        limits:
          cpus: "1.00"
          memory: 1280M
        reservations:
          memory: 512M
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:5678/healthz || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s

  # ============================================================================
  # 4. Hermes Agent Runtime (Cognitive Co-Processor)
  # ============================================================================
  hermes-agent:
    image: ghcr.io/nousresearch/hermes-agent:latest
    container_name: rkb_hermes_agent
    restart: unless-stopped
    environment:
      - PYTHONUNBUFFERED=1
      - APP_ENV=production
      - PORT=8642
      - ROUTER_PROVIDER=classai # classai in production, 9router in dev
      - ROUTER_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}
      - ROUTER_MODEL=${ROUTER_MODEL:-gemini-3.8-flash}
      - ROUTER_API_KEY=${ROUTER_API_KEY}
      - ROUTER_TIMEOUT_MS=4000
      - N8N_INTERNAL_ENDPOINT=http://n8n:5678
      - INTERNAL_SERVICE_KEY=${INTERNAL_SERVICE_KEY}
      - HERMES_HOME=/data/hermes
    volumes:
      - hermes_data:/data/hermes
    networks:
      - rkb_internal
    security_opt:
      - no-new-privileges:true
    deploy:
      resources:
        limits:
          cpus: "1.00"
          memory: 1024M
        reservations:
          memory: 384M
    healthcheck:
      test: ["CMD-SHELL", "curl -f http://127.0.0.1:8642/health || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

#### 6.2.2 Docker iptables Bypass Mitigation & Internal DNS Routing
In standard Linux Docker installations, publishing ports (`ports: - "5678:5678"`) inserts direct forwarding rules into the Linux kernel `PREROUTING` and `DOCKER` iptables chains. This configuration **completely bypasses Uncomplicated Firewall (UFW) rules**, silently exposing internal microservices to the public internet regardless of UFW policies.

To eliminate this vulnerability:
1. **Zero Host Port Bindings**: Neither `n8n`, `hermes-agent`, nor `redis` binds listening ports to the host (`0.0.0.0` or physical IP). Sockets listen strictly on private container network interfaces inside `rkb_internal`.
2. **Internal DNS Resolution**: Container-to-container communication resolves via the Docker embedded DNS resolver (`127.0.0.11`):
   - Ingress routing: `cloudflared` forwards incoming public requests for `n8n.rkb-roastery.com` internally to `http://n8n:5678`.
   - Cognitive dispatch: `n8n` dispatches dialogue turns to Hermes Agent via `http://hermes:8642/v1/chat/completions`.
   - In-memory coordination: Both `n8n` and `hermes-agent` resolve the Redis cache at `redis:6379`.
3. **Loopback & Security Constraints**: Every container enforces `security_opt: ["no-new-privileges:true"]` to prevent privilege escalation attacks from within container runtimes.

---

### 6.3 Zero-Trust Network Access (ZTNA) & Host Hardening Architecture

#### 6.3.1 Absolute Inbound Port Elimination & UFW Firewall Lockdown
The production Ubuntu VPS enforces a strict Zero-Trust Network Access (ZTNA) posture:
1. **100% Dropped Inbound Traffic**: The host firewall drops all unsolicited incoming packets from `0.0.0.0/0` across all ports. Specifically, public ports **80**, **443**, **5678** (n8n), **8000**, and **8642** (Hermes) **MUST** remain 100% blocked from the public WAN.
2. **Outbound-Only Tunnel Egress**: All inbound customer and webhook traffic is ingested exclusively via the persistent outbound Cloudflare Tunnel connection maintained by `cloudflared` over **UDP port 7844** (QUIC) or TCP port 7844 (HTTP/2 fallback).
3. **No Origin IP Exposure**: Enterprise DNS records (`n8n.rkb-roastery.com`) resolve strictly to Cloudflare Anycast edge IP ranges (`104.21.x.x`, `172.67.x.x`). The true origin IP of the VPS is never advertised in DNS or accessible via direct HTTP.
4. **Administrative SSH Hardening**: SSH access (Port 22) **MUST NOT** be open to the public internet. Administrative management is restricted to private VPN interfaces (e.g., Tailscale `tailscale0` mesh) or Cloudflare Access (`cloudflared access ssh`).

#### 6.3.2 Host Hardening & Kernel Configuration Script (`setup-ztna-host.sh`)
The host provisioning process on a fresh Ubuntu 24.04 LTS installation **MUST** execute the following hardening procedure:

```bash
#!/usr/bin/env bash
# ==============================================================================
# RKB Roastery - VPS Host Hardening & Zero-Trust Firewall Configuration
# Target: Ubuntu 24.04 LTS (Minimal)
# Security Level: Strict ZTNA (Zero Public Inbound Ports)
# ==============================================================================
set -euo pipefail

echo "==> Step 1: Configuring Virtual Memory & Swap Buffer..."
# Allocate 4GB swapfile to guarantee OOM immunity under transient spikes
if [ ! -f /swapfile ]; then
    fallocate -l 4G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Optimize kernel parameters for containerized workloads
cat <<EOF > /etc/sysctl.d/99-rkb-memory.conf
# Avoid aggressive swapping until physical RAM reaches 90% utilization
vm.swappiness = 10
# Maintain balanced inode/dentry file cache retention
vm.vfs_cache_pressure = 50
# Protect against SYN flood attacks on loopback
net.ipv4.tcp_syncookies = 1
# Enable fast connection reuse for outbound HTTP API clients
net.ipv4.tcp_tw_reuse = 1
EOF
sysctl --system > /dev/null

echo "==> Step 2: Enforcing UFW Zero-Trust Firewall Rules..."
# Reset firewall configuration to clean baseline
ufw --force reset > /dev/null

# Default policy: DROP all inbound, ALLOW all outbound
ufw default deny incoming
ufw default allow outgoing

# Allow outbound QUIC and HTTP/2 connections for Cloudflare Tunnel
ufw allow out 7844/udp comment 'Cloudflare Tunnel QUIC'
ufw allow out 7844/tcp comment 'Cloudflare Tunnel HTTP2 Fallback'
ufw allow out 53 comment 'DNS Resolution'
ufw allow out 443/tcp comment 'Outbound HTTPS for Telegram and LLM APIs'
ufw allow out 123/udp comment 'NTP Time Sync'

# Administrative SSH Access:
# Restrict to Tailscale VPN interface (tailscale0) if present
if ip link show tailscale0 &> /dev/null; then
    ufw allow in on tailscale0 to any port 22 proto tcp comment 'SSH via Tailscale VPN'
    echo "[INFO] SSH locked exclusively to private Tailscale VPN interface."
else
    # Temporary fallback during bootstrap (recommend locking to Cloudflare Access)
    ufw allow 22/tcp comment 'Emergency SSH (Bootstrap only)'
fi

# EXPLICIT DENY: Guarantee web and microservice ports are never exposed on WAN
ufw deny 80/tcp comment 'Drop public HTTP'
ufw deny 443/tcp comment 'Drop public HTTPS'
ufw deny 5678/tcp comment 'Drop public n8n'
ufw deny 8000/tcp comment 'Drop public HTTP legacy'
ufw deny 8642/tcp comment 'Drop public Hermes API'

# Enable firewall
ufw --force enable
echo "==> Zero-Trust Network Access rules enforced successfully."
```

---

### 6.4 Token Secrecy, Credential Management, & Operational Resilience

#### 6.4.1 Token Secrecy & Credential Management
1. **Environment Isolation**: All cryptographic secrets, API tokens (`TELEGRAM_BOT_TOKEN`, `ROUTER_API_KEY`, `INTERNAL_SERVICE_KEY`, `INTERNAL_SETTLEMENT_SECRET`, `QRIS_WORKER_SECRET`, `INVOICE_API_SECRET`, `SMTP_API_KEY`), and database credentials **MUST NOT** be stored in version control repositories.
2. **Runtime Injection**: Secrets **MUST** be injected into runtime containers and edge workers via encrypted environment variables or secure secret managers (`.env` files ignored by `.gitignore`).
3. **Tunnel Host Verification**: The tunnel connector **MUST** validate the incoming HTTP `Host` header to ensure requests strictly originate from authorized enterprise domains (`*.rkb-roastery.com`).

#### 6.4.2 Fault Tolerance & Non-Deterministic LLM Fallbacks
1. **JSON Parsing Safeguards**: The output from the LLM extractor **MUST** be processed within an isolated parser wrapped in a `try...catch` construct.
2. **Malformed Payload Recovery**:
   - If the LLM generates syntactically invalid JSON or violates the required JSON Schema, the parser **MUST NOT** throw an unhandled exception.
   - The state machine **MUST** catch the parsing failure, increment an internal retry counter, and fall back to a deterministic, rule-based clarification prompt asking the customer to re-enter the required parameters.
3. **Model Timeout Thresholds**: All LLM API calls **MUST** enforce a strict timeout of 4,000 milliseconds (Tier 1 SLA) with a hard maximum of 8,000 milliseconds. If the model fails to return within this window, the orchestrator **MUST** trigger circuit breaker failover to Tier 2 (Gemini Flash) or Tier 3 (Telegram Inline Keyboards).

#### 6.4.3 Automated Execution Pruning & Atomic Database Backup
1. **Execution History Pruning**: To prevent SQLite database bloat and disk I/O degradation, `n8n` is configured with:
   ```env
   EXECUTIONS_DATA_PRUNE=true
   EXECUTIONS_DATA_MAX_AGE=168
   EXECUTIONS_DATA_SAVE_ON_SUCCESS=none
   ```
   Successful routine executions are purged immediately from disk, keeping transactions lightweight and database file sizes small.
2. **Hot Atomic SQLite Backups**: Critical persistent databases (`/home/node/.n8n/database.sqlite` and `/data/hermes/session.db`) **MUST** be backed up daily via an automated cron script using the SQLite Online Backup API (`sqlite3 <db> ".backup '<target>'"`). This eliminates table locks and prevents transactional interruption. Archives **SHALL** be gzip-compressed with a 30-day retention policy.

---

### 6.5 Concurrency Governance, Mutex Locking, & Exponential Backoff

#### 6.5.1 Rate Limit Thresholds & Quota Governance
The system orchestrator **MUST** respect the hard rate limits of all downstream services and protect transactional integrity:

| Downstream Service | Quota / Concurrency Limit | Mitigation & Enforcement Mechanism |
| :--- | :--- | :--- |
| **Google Sheets API** | 60 write requests / minute / project | Mandatory **Zero-Write Ephemeral Buffering** (Section 3.4): intermediate conversational turns buffered in Hermes `SessionDB` & Redis; Google Sheets touched strictly once upon order reservation. In-memory queue with 250ms batching delay. |
| **Redis 7.2 In-Memory** | Sub-millisecond latency / Single-threaded atomic | Distributed mutex locking via **Redlock** (`lock:order:{order_id}`), catalog caching (`cache:katalog_kopi`), atomic unique code allocation (`active_codes:{subtotal_idr}`), and session mapping (`session:{telegram_chat_id}`). |
| **Telegram Bot API** | 30 messages / second across chats; 1 msg / sec per chat | Outbound queue dispatcher with token bucket rate-limiting. |
| **ClassAI Router / Gemini API** | Quota tiers based on API plan (e.g., 15–60 RPM) | Three-tier circuit breaker (Section 5.3) with warm failover to Gemini Flash and cold fallback to Telegram inline keyboards. |
| **Cloudflare Workers** | 100,000 requests / day (Free tier) | Sub-millisecond compute execution, edge caching for static assets. |

#### 6.5.2 Distributed Mutex Locking via Redlock Algorithm
To prevent concurrent checkout race conditions and double-allocation of finite micro-lot coffee stock, all inventory and unique code reservations **MUST** acquire a distributed lock via the **Redlock** algorithm using the key `lock:order:{order_id}` (TTL: 10s). Unique code $k \in [10, 99]$ is allocated via atomic Redis Lua script under key `active_codes:{subtotal_idr}` (TTL: 1800s).

#### 6.5.3 Exponential Backoff Retry Formula
When a downstream API responds with `HTTP 429 Too Many Requests` or `HTTP 503 Service Unavailable`, client calls **MUST** execute an exponential backoff with full jitter:

$$t_{\text{wait}} = \min\left(t_{\max}, \; t_{\text{base}} \times 2^{\text{attempt}}\right) + \text{random}(0, \text{jitter})$$

- $t_{\text{base}} = 2.0\text{ seconds}$
- Multiplier $= 2$
- Maximum attempts $= 3$ (Intervals: ~2s, ~4s, ~8s)
- $t_{\max} = 15.0\text{ seconds}$

If an operation fails after 3 consecutive retry attempts, the orchestrator **MUST** abort the transaction, record an error event in administrative logs, and notify the user with a standardized retry prompt.

---

## 7. Traceability Matrix & Acceptance Criteria

### 7.1 Formal Requirement Verification Matrix

| Requirement ID | Standard Level | Core Technical Contract | Concrete Automated Verification Method |
| :--- | :--- | :--- | :--- |
| `REQ-SEC-01` | **MUST** | Host drops 100% unsolicited inbound traffic on ports 80, 443, 5678; ingress solely via Cloudflare Tunnel. | Automated `nmap -sS -p 80,443,5678 <host-ip>` scan verifying all ports `filtered` / closed; tunnel daemon active. |
| `REQ-SEC-02` | **MUST NOT** | Secrets, keys, and tokens committed to version control. | Automated pre-commit hook & CI pipeline running `gitleaks` or `trufflehog` scanning 100% of commits. |
| `REQ-ING-01` | **MUST** | Ingress webhook returns HTTP 200 OK within 1,000ms; duplicate `update_id` discarded via 15-min cache. | Mock webhook test: dispatch identical `update_id` twice within 10s; assert first returns 200 OK, second is dropped. |
| `REQ-DST-01` | **MUST** | Missing required order slots trigger interactive selection buttons; no unconfirmed defaults for first-time users. | Automated conversation runner: emit incomplete text `Pesan Kopi 1kg`; assert response contains interactive options. |
| `REQ-DST-02` | **MUST** | Grinding irreversibility verification advisory prior to order lock. | Conversation runner: simulate ground coffee order without brewing method; assert prompt warns of irreversibility. |
| `REQ-RAG-01` | **MUST** | Advisory model strictly grounded in active catalog; recommend only active items in `Katalog_Kopi`. | Prompt evaluation test: query catalog items; assert responses contain only SKUs where `status_aktif == TRUE`. |
| `REQ-RAG-02` | **MUST NOT** | Advisory model recommends external non-RKB origins (Gayo, Toraja, Kintamani, etc.). | Evaluation test suite: submit 50 out-of-domain prompts; assert 100% polite refusal & redirection to Argopuro beans. |
| `REQ-QRIS-01` | **MUST** | Dynamic QRIS worker mutates Tag 01 from `11` to `12` in compliance with EMVCo MPM. | Unit test suite: inspect output QR string; assert substring `010212` exists. |
| `REQ-QRIS-02` | **MUST** | Tag 54 transaction amount formatting and exact character length subfield calculation. | Unit test: generate QR for Rp110.042; assert substring `5406110042` exists without decimals. |
| `REQ-QRIS-03` | **MUST** | Tag 63 CRC16-CCITT polynomial `0x1021` checksum recomputation. | Cryptographic unit test: validate calculated 4-hex checksum against EMVCo reference vectors across 100 nominals. |
| `REQ-QRIS-04` | **MUST** | Dynamic QRIS Cloudflare Worker API interface (`POST /qris/generate`) enforces auth and SLA. | Performance benchmark: execute 50 requests; assert `HTTP 200`, valid data URI, and P95 latency $< 100\text{ ms}$. |
| `REQ-QRIS-05` | **MUST** | Allocate 2-digit unique code ($10 \le k \le 99$) with dynamic fallback to 3 digits ($100 \le k \le 999$) under collision. | Concurrency integration test: simulate 95 simultaneous orders for same subtotal; assert codes 1-90 are 2-digit, 91-95 are 3-digit. |
| `REQ-QRIS-06` | **MUST** | Soft stock reservation commits on `PENDING_PAYMENT` and releases upon 30-min expiry or cancellation. | Lifecycle integration test: create order, observe stock decrement; simulate TTL expiry, observe stock restoration. |
| `REQ-QRIS-07` | **MUST** | Match exact nominal against active `PENDING_PAYMENT` orders; mutate state to `PAID`. | End-to-end integration test: trigger settlement webhook with exact nominal; assert datastore status transitions to `PAID`. |
| `REQ-QRIS-08` | **MUST** | Unmatched settlement payments or payments outside 30-min TTL are silently dropped without state corruption. | Anomaly test: send settlement with unknown nominal and expired order; assert HTTP 200, no state corruption. |
| `REQ-QRIS-09` | **MUST** | Serverless PDF invoice rendering via `pdf-lib` in $< 200\text{ ms}$ and multi-channel delivery (Telegram + SMTP). | Performance benchmark & integration test: assert P99 latency $< 200\text{ ms}$, valid `%PDF-1.7` bytes, Telegram delivery, and SMTP dispatch. |
| `REQ-AGENT-01` | **MUST** | Deploy Hermes Agent strictly as an internal cognitive co-processor (`http://hermes:8642`) within the private `rkb_internal` Docker network; 100% blocked from external WAN; orchestrated solely by n8n. | Network scan & container inspection asserting port 8642 is unbound from `0.0.0.0`, container reachable solely within `rkb_internal`, and health check `GET http://127.0.0.1:8642/health` returns HTTP 200. |
| `REQ-AGENT-02` | **MUST** | Enforce Supervised Two-Tier State Separation and Zero-Write Ephemeral Buffering. Hermes Agent manages conversational turns in `SessionDB` (Tier 1) and **MUST NOT** possess write permissions or tools to mutate order status to `PAID` or `DELIVERED` in Google Sheets `Pesanan_B2B` (Tier 2); Google Sheets write quota accessed at most once per completed order. | Static tool permission audit and mock execution confirming Hermes tool schema lacks `PAID`/`DELIVERED` mutation capabilities; Google Sheets API append counter asserting at most 1 append per finalized order. |
| `REQ-FAILOVER-01` | **MUST** | Enforce Three-Tier Multi-Provider Circuit Breaker: Tier 1 (Hermes Agent API, 4,000ms hard deadline) trips to Tier 2 (n8n native AI Agent with Google Gemini 3.8 Flash structured outputs, 4,000ms hard deadline), which trips to Tier 3 (deterministic Telegram inline keyboards with zero LLM dependency). | Fault-injection test suite: terminate Hermes container, assert immediate failover to Gemini Tier 2 within 4s; simulate Gemini 429 quota exhaustion, assert graceful degradation to Tier 3 inline keyboards. |
| `REQ-ROUTER-01` | **MUST** | Enforce uniform OpenAI Chat Completions wire format (`POST /v1/chat/completions`) across environments; development routes to local 9router (`http://host.docker.internal:20128/v1`), production routes to ClassAI Router (`https://router.classai.id/v1`) via `ROUTER_BASE_URL` and `ROUTER_MODEL`. | Configuration and contract test asserting request schema and header parity across `ROUTER_BASE_URL` targets; mock OpenAI server validating request/response payload conformance. |
| `REQ-ORIGIN-01` | **MUST** | Enforce Three-Layer Mount Argopuro Terroir Defense: Layer 1 (Regex Pre-Hook token interceptor), Layer 2 (System Prompt Confinement with sensory redirection to Argopuro varietals), and Layer 3 (Pydantic tool schema whitelist validation against `Katalog_Kopi`); model **MUST NOT** accept or process non-Argopuro external origins (Gayo, Toraja, Kintamani, etc.). | Adversarial test suite: submit 50 out-of-domain origin prompts; assert Layer 1 intercept or Layer 2 redirection with 100% rejection rate (`ORIGIN_REJECTED`) at Layer 3 Pydantic gating. |
| `REQ-EXPIRY-01` | **MUST** | Scheduled 60-second background cron sweep detects orders where `waktu_kedaluwarsa <= NOW()` and executes 4-step atomic rollback: (1) mutate status to `EXPIRED` in `Pesanan_B2B`, (2) restore reserved stock in Redis and Sheets (+qty), (3) release unique code $k$ in Redis bitset, and (4) dispatch proactive Telegram customer notification with 1-click re-order keyboard. | Scheduled daemon lifecycle integration test: create order with 1-second TTL; trigger cron sweep; assert status mutated to `EXPIRED`, stock count incremented, unique code bit cleared, and outbound Telegram re-order prompt dispatched. |

### 7.2 Definition of Done (DoD) & Release Criteria
An implementation of this specification SHALL NOT be approved for production deployment until all of the following criteria are satisfied:

1. **100% Pass on MUST Requirements**: All `MUST` and `MUST NOT` requirements in Section 7.1 pass their designated automated test suites.
2. **Zero Inbound Attack Surface**: External port scan confirms zero open listening ports (specifically dropping 80, 443, 5678, 8000, 8642 from public WAN) on the compute host.
3. **Sub-Second Edge Latency**: P95 latency for edge QRIS generation and webhook acknowledgment is $< 500\text{ ms}$.
4. **Idempotency & Concurrency Verification**: Stress test confirms zero duplicate orders, zero double-settlements, and zero stock overselling under artificial webhook replay conditions and concurrent order attempts via Redis Redlock.
5. **Decoupled Business Context**: Technical codebase and documentation contain zero hardcoded promotional marketing copy; all commercial metadata references the companion business dossier.
6. **Two-Tier State Separation Audit**: Security and architecture audit confirms Hermes Agent runtime possesses zero privilege to write `PAID` or `DELIVERED` status to Google Sheets, and Google Sheets write rate remains strictly within the 60 requests/minute quota limit.
7. **Circuit Breaker & Fallback Resilience**: Fault injection validates seamless degradation across all three tiers (Hermes Agent $\to$ Google Gemini $\to$ Telegram Inline Keyboards) with zero unhandled dialogue exceptions.
8. **Automated Expiry & Terroir Confinement**: Integration test verifies 100% automated 4-step stock rollback on TTL expiration and 100% rejection rate for out-of-terroir coffee inquiries.

---

## 8. Non-Normative Appendices

### Appendix A: Seed Data Fixtures & Reference Schemas

#### A.1 Sample Inventory Seed Fixture (`Katalog_Kopi`)
```json
[
  {
    "sku": "RKB-ARG-CIKAS",
    "nama_produk": "Arabika Argopuro Cikasur",
    "kategori": "Arabika",
    "proses_pasca_panen": "Natural Carbonic Maceration (SIAF)",
    "cupping_score": 86.0,
    "tasting_notes": "Peach, Guava, Cocoa Nibs, Brown Sugar",
    "rekomendasi_seduh": "V60, Aeropress, Kalita",
    "harga_100g_idr": 48000,
    "harga_200g_idr": 90000,
    "harga_1kg_idr": 250000,
    "stok_tersedia_kg": 25.0,
    "status_aktif": true
  },
  {
    "sku": "RKB-ARG-TAPAI",
    "nama_produk": "Arabika Argopuro Tapai Moka",
    "kategori": "Arabika",
    "proses_pasca_panen": "SIAF Tapai Inoculated",
    "cupping_score": 85.5,
    "tasting_notes": "Tapai Sweetness, Cacao Nibs, Dark Chocolate, Dried Fig",
    "rekomendasi_seduh": "Aeropress, V60, Tubruk",
    "harga_100g_idr": 45000,
    "harga_200g_idr": 85000,
    "harga_1kg_idr": 240000,
    "stok_tersedia_kg": 30.0,
    "status_aktif": true
  },
  {
    "sku": "RKB-ARG-WINEY",
    "nama_produk": "Arabika Argopuro Winey",
    "kategori": "Arabika",
    "proses_pasca_panen": "Extended Anaerobic Natural",
    "cupping_score": 85.0,
    "tasting_notes": "Jackfruit, Dried Plum, Dark Cherry, Winey Finish",
    "rekomendasi_seduh": "V60, Syphon, Cold Brew",
    "harga_100g_idr": 42000,
    "harga_200g_idr": 80000,
    "harga_1kg_idr": 230000,
    "stok_tersedia_kg": 20.0,
    "status_aktif": true
  },
  {
    "sku": "RKB-ARG-HONEY",
    "nama_produk": "Arabika Argopuro Honey",
    "kategori": "Arabika",
    "proses_pasca_panen": "Red Honey Process",
    "cupping_score": 84.5,
    "tasting_notes": "Red Apple, Honeycomb, Brown Sugar, Mild Citrus",
    "rekomendasi_seduh": "V60, Chemex, Aeropress",
    "harga_100g_idr": 38000,
    "harga_200g_idr": 72000,
    "harga_1kg_idr": 210000,
    "stok_tersedia_kg": 40.0,
    "status_aktif": true
  },
  {
    "sku": "RKB-ARG-FWASH",
    "nama_produk": "Arabika Argopuro Fullwash",
    "kategori": "Arabika",
    "proses_pasca_panen": "Fully Washed Pristine",
    "cupping_score": 84.0,
    "tasting_notes": "Mandarin Orange, Jasmine, Cane Sugar, Black Tea",
    "rekomendasi_seduh": "V60, French Press, Cupping",
    "harga_100g_idr": 35000,
    "harga_200g_idr": 68000,
    "harga_1kg_idr": 200000,
    "stok_tersedia_kg": 50.0,
    "status_aktif": true
  },
  {
    "sku": "RKB-ROB-TAPAI",
    "nama_produk": "Robusta Argopuro Tapai Ferment",
    "kategori": "Robusta",
    "proses_pasca_panen": "SIAF Anaerobic Robusta",
    "cupping_score": 82.5,
    "tasting_notes": "Fermented Banana, Dark Cocoa, Toasted Walnut, Molasses",
    "rekomendasi_seduh": "Tubruk, Espresso, Kopi Susu",
    "harga_100g_idr": 25000,
    "harga_200g_idr": 48000,
    "harga_1kg_idr": 140000,
    "stok_tersedia_kg": 60.0,
    "status_aktif": true
  },
  {
    "sku": "RKB-BLD-RENGG",
    "nama_produk": "Signature Blend Rengganis II",
    "kategori": "Blend",
    "proses_pasca_panen": "50% Arabika FW + 50% Fine Robusta",
    "cupping_score": 83.5,
    "tasting_notes": "Milk Chocolate, Hazelnut, Caramel, Velvety Body",
    "rekomendasi_seduh": "Espresso, Moka Pot, Kopi Susu",
    "harga_100g_idr": 30000,
    "harga_200g_idr": 58000,
    "harga_1kg_idr": 170000,
    "stok_tersedia_kg": 45.0,
    "status_aktif": true
  }
]
```

#### A.2 Sample Transaction Ledger Row (`Pesanan_B2B`)
```json
{
  "order_id": "RKB-20261113-B4C7",
  "telegram_chat_id": "987654321",
  "customer_name": "Budi Santoso",
  "customer_email": "budi.santoso@example.com",
  "order_items_json": "[{\"sku\":\"RKB-ARG-TAPAI\",\"name\":\"Arabika Argopuro Tapai Moka\",\"packaging\":\"200g\",\"grind\":\"Giling Sedang (V60)\",\"qty\":2,\"unit_price\":85000,\"subtotal\":170000}]",
  "total_kuantitas_kg": 0.4,
  "subtotal_idr": 170000,
  "unique_code": 42,
  "total_tagihan_idr": 170042,
  "status_pesanan": "PAID",
  "waktu_dibuat": "2026-11-13T10:15:30Z",
  "waktu_kedaluwarsa": "2026-11-13T10:45:30Z",
  "waktu_dibayar": "2026-11-13T10:22:15Z",
  "settlement_ref_id": "AIRPAY-20261113-998877"
}
```

### Appendix B: Sample Wire Format Payloads & Webhook Events

#### B.1 Sample Ingress Webhook Update (Telegram Bot API)
```json
{
  "update_id": 84729103,
  "message": {
    "message_id": 502,
    "from": {
      "id": 987654321,
      "is_bot": false,
      "first_name": "Budi",
      "last_name": "Santoso",
      "username": "budisantoso",
      "language_code": "id"
    },
    "chat": {
      "id": 987654321,
      "first_name": "Budi",
      "last_name": "Santoso",
      "type": "private"
    },
    "date": 1763028930,
    "text": "Halo Barista RKB! Saya mau pesan kopi Arabika Argopuro Tapai Moka kemasan 200 gram sebanyak 2 pouch, giling sedang untuk V60 ya."
  }
}
```

#### B.2 Sample Dynamic QRIS EMVCo String
```text
00020101021226670016ID.CO.SHOPEE.WWW01189360091800000123450215ID10200000123450303UME51440014ID.CO.QRIS.WWW0215ID10200000123450303UME52045499530336054061700425802ID5912RKB ROASTERY6006JEMBER61056811862070703A016304C82F
```

*Breakdown of Key Tags*:
- `010212`: Tag 01, Length 02, Value `12` (Dynamic QR Code, mutated from static `11`).
- `52045499`: Tag 52, Length 04, Merchant Category Code `5499` (Miscellaneous Food Stores).
- `5303360`: Tag 53, Length 03, Value `360` (Indonesian Rupiah ISO 4217).
- `5406170042`: Tag 54, Length 06, Value `170042` (Total payable nominal Rp170.042 including unique code).
- `5802ID`: Tag 58, Length 02, Value `ID` (Country Code Indonesia).
- `5912RKB ROASTERY`: Tag 59, Length 12, Value `RKB ROASTERY` (Merchant Name).
- `6006JEMBER`: Tag 60, Length 06, Value `JEMBER` (Merchant City).
- `610568118`: Tag 61, Length 05, Value `68118` (Merchant Postal Code Banjarsengon, Patrang).
- `6304C82F`: Tag 63, Length 04, Value `C82F` (Recomputed CRC16-CCITT polynomial `0x1021`).

#### B.3 Sample Settlement Webhook Payload (Worker to Orchestrator)
```json
{
  "event": "AIRPAY_SETTLEMENT_RECEIVED",
  "amount_paid": 170042,
  "reference_id": "AIRPAY-20261113-998877",
  "timestamp": "2026-11-13T10:22:15Z",
  "source_channel": "AIRPAY_SHOPEE_PARTNER_EMAIL"
}
```

#### B.4 Sample PDF Generation Worker Payload
```json
{
  "order_id": "RKB-20261113-B4C7",
  "customer_name": "Budi Santoso",
  "customer_email": "budi.santoso@example.com",
  "payment_date": "13 November 2026, 10:22 WIB",
  "payment_method": "Dynamic QRIS (Airpay ShopeePay Settlement)",
  "settlement_ref": "AIRPAY-20261113-998877",
  "items": [
    {
      "sku": "RKB-ARG-TAPAI",
      "name": "Arabika Argopuro Tapai Moka",
      "packaging": "200g (Pouch Landscape)",
      "grind": "Giling Sedang (V60)",
      "qty": 2,
      "unit_price": 85000,
      "subtotal": 170000
    }
  ],
  "subtotal_idr": 170000,
  "unique_code": 42,
  "total_paid_idr": 170042
}
```

#### B.5 Sample Hermes Agent API Request & Response (`/v1/chat/completions`)

The orchestrator dispatches conversational turns to Hermes Agent via `POST http://hermes:8642/v1/chat/completions` using the standard OpenAI wire format:

##### Request Payload:
```json
{
  "model": "nous-hermes-3-llama-3.1-8b",
  "temperature": 0.2,
  "messages": [
    {
      "role": "system",
      "content": "You are Barista RKB, an expert coffee consultant for RKB Roastery in Banjarsengon, Jember. RKB Roastery exclusively processes coffee from Mount Argopuro (Java Rengganis). You MUST NOT recommend or accept orders for external origins (Gayo, Toraja, Kintamani, etc.). Ground coffee orders require confirmation of the customer's brewing apparatus. Validate all order slots before reserving."
    },
    {
      "role": "user",
      "content": "Halo Barista RKB! Saya mau pesan kopi Arabika Argopuro Tapai Moka kemasan 200 gram sebanyak 2 pouch, giling sedang untuk seduh V60 ya. Kirim ke Jl. Kalimantan No. 12 Sumbersari Jember. Email saya budi.santoso@example.com."
    }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "query_coffee_catalog",
        "description": "Query available Mount Argopuro coffee items from cached inventory.",
        "parameters": {
          "type": "object",
          "properties": {
            "category": { "type": "string", "enum": ["Arabika", "Robusta", "Blend"] },
            "process_method": { "type": "string" }
          }
        }
      }
    },
    {
      "type": "function",
      "function": {
        "name": "commit_order_reservation",
        "description": "Commit soft stock reservation and request dynamic QRIS generation after slot validation.",
        "parameters": {
          "type": "object",
          "required": [
            "sku",
            "product_name",
            "packaging_grams",
            "grind_size",
            "quantity",
            "brewing_method_confirmed",
            "customer_name",
            "shipping_address"
          ],
          "properties": {
            "sku": { "type": "string" },
            "product_name": { "type": "string" },
            "packaging_grams": { "type": "string", "enum": ["100g", "200g", "1kg"] },
            "grind_size": { "type": "string", "enum": ["Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"] },
            "quantity": { "type": "integer", "minimum": 1 },
            "brewing_method_confirmed": { "type": "boolean" },
            "customer_name": { "type": "string" },
            "shipping_address": {
              "type": "object",
              "required": [
                "recipient_name",
                "phone_number",
                "address_text",
                "city",
                "postal_code"
              ],
              "properties": {
                "recipient_name": { "type": "string" },
                "phone_number": { "type": "string" },
                "address_text": { "type": "string" },
                "city": { "type": "string" },
                "postal_code": { "type": "string" }
              }
            },
            "customer_email": { "type": "string" }
          }
        }
      }
    }
  ],
  "tool_choice": "auto"
}
```

##### Response Payload:
```json
{
  "id": "chatcmpl-hermes-20261113-98721",
  "object": "chat.completion",
  "created": 1763028932,
  "model": "nous-hermes-3-llama-3.1-8b",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "Pilihan yang sangat tepat! Arabika Argopuro Tapai Moka memiliki cita rasa fermentasi khas tapai dengan sentuhan cokelat pekat yang sangat nikmat diseduh menggunakan V60. Saya telah mencatat pesanan Anda untuk 2 pouch kemasan 200 gram (giling sedang) ke alamat Sumbersari, Jember. Sedang menyiapkan reservasi stok dan kode QRIS pembayaran untuk Anda...",
        "tool_calls": [
          {
            "id": "call_commit_res_987654",
            "type": "function",
            "function": {
              "name": "commit_order_reservation",
              "arguments": "{\"sku\":\"RKB-ARG-TAPAI\",\"product_name\":\"Arabika Argopuro Tapai Moka\",\"packaging_grams\":\"200g\",\"grind_size\":\"Giling Sedang\",\"quantity\":2,\"brewing_method_confirmed\":true,\"customer_name\":\"Budi Santoso\",\"shipping_address\":{\"recipient_name\":\"Budi Santoso\",\"phone_number\":\"081234567890\",\"address_text\":\"Jl. Kalimantan No. 12, Sumbersari\",\"city\":\"Jember\",\"postal_code\":\"68121\"},\"customer_email\":\"budi.santoso@example.com\"}"
            }
          }
        ]
      },
      "finish_reason": "tool_calls"
    }
  ],
  "usage": {
    "prompt_tokens": 485,
    "completion_tokens": 128,
    "total_tokens": 613
  }
}
```

#### B.6 Sample Hermes Agent Tool Call & Execution Payload (`commit_order_reservation`)

When Hermes Agent detects complete parameters and customer brewing confirmation, it emits the tool call:

##### Tool Invocation Payload (Hermes Agent to n8n):
```json
{
  "tool_call_id": "call_commit_res_987654",
  "name": "commit_order_reservation",
  "arguments": {
    "sku": "RKB-ARG-TAPAI",
    "product_name": "Arabika Argopuro Tapai Moka",
    "packaging_grams": "200g",
    "grind_size": "Giling Sedang",
    "quantity": 2,
    "brewing_method_confirmed": true,
    "customer_name": "Budi Santoso",
    "shipping_address": {
      "recipient_name": "Budi Santoso",
      "phone_number": "081234567890",
      "address_text": "Jl. Kalimantan No. 12, Sumbersari",
      "city": "Jember",
      "postal_code": "68121"
    },
    "customer_email": "budi.santoso@example.com"
  }
}
```

##### Tool Execution Result (n8n Orchestrator to Hermes Agent):
```json
{
  "tool_call_id": "call_commit_res_987654",
  "result": {
    "status": "RESERVATION_COMMITTED",
    "order_id": "RKB-20261113-B4C7",
    "sku": "RKB-ARG-TAPAI",
    "product_name": "Arabika Argopuro Tapai Moka",
    "quantity": 2,
    "packaging_grams": "200g",
    "subtotal_idr": 170000,
    "unique_code": 42,
    "total_bill_idr": 170042,
    "expires_at": "2026-11-13T10:45:30Z",
    "ttl_minutes": 30,
    "qris_string": "00020101021226670016ID.CO.SHOPEE.WWW01189360091800000123450215ID10200000123450303UME51440014ID.CO.QRIS.WWW0215ID10200000123450303UME52045499530336054061700425802ID5912RKB ROASTERY6006JEMBER61056811862070703A016304C82F",
    "qr_image_data_uri": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...",
    "instructions": "Silakan selesaikan pembayaran QRIS senilai tepat Rp170.042 sebelum batas waktu 30 menit berakhir."
  }
}
```

### Appendix C: References & Standards
1. **Bradner, S.** (1997). *Key words for use in RFCs to Indicate Requirement Levels*. BCP 14, RFC 2119. DOI: [10.17487/RFC2119](https://doi.org/10.17487/RFC2119).
2. **Leiba, B.** (2017). *Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words*. BCP 14, RFC 8174. DOI: [10.17487/RFC8174](https://doi.org/10.17487/RFC8174).
3. **EMVCo, LLC.** (2020). *EMV® QR Code Specification for Payment Systems: Merchant-Presented Mode (MPM)*, Version 1.3.
4. **Bank Indonesia.** (2019). *Standar Nasional Quick Response Code untuk Pembayaran (QRIS)*. Peraturan Anggota Dewan Gubernur (PADG) No. 21/18/PADG/2019.
5. **Darmanto, E. B., Suparti, S., Riau, D. P., Adi, A. F. L., Fitria, I., & Hutama, G. C.** (2026). *Peningkatan Produktivitas dan Pemasaran Produk Fermented Arabica Coffee di Rumah Kopi Banjarsengon Kecamatan Patrang Kabupaten Jember*. Masyarakat Berkarya: Jurnal Pengabdian dan Perubahan Sosial, 3(1), 1–12. DOI: [10.62951/karya.v3i1.3079](https://doi.org/10.62951/karya.v3i1.3079).
6. **Azmilatun, I., Adzkia, R. N. F., & Baladraf, T. T.** (2025). *Evaluasi Tata Letak dan Optimalisasi Biaya Material Handling dengan Menggunakan Metode CRAFT (Studi Kasus: Rumah Kopi Banjarsengon)*. Lokawati: Jurnal Penelitian Manajemen dan Inovasi Riset, 3(3), 145–158. DOI: [10.61132/lokawati.v3i3.1511](https://doi.org/10.61132/lokawati.v3i3.1511).
7. **Rohman, T.** (2024). *Penerapan Digital Marketing dalam Meningkatkan Penjualan di Rumah Kopi Banjarsengon Ditinjau dari Perspektif Ekonomi Islam*. Skripsi Strata Satu (S1), Jurusan Ekonomi Syariah, Fakultas Ekonomi dan Bisnis Islam, UIN Kiai Haji Achmad Siddiq (UIN KHAS) Jember.
8. **Kamil, M., dkk.** (2024). *Strategi Pemasaran Melalui Redesain Kemasan Sebagai Upaya Peningkatan Penjualan di Rumah Kopi Banjarsengon Jember*. Gudang Jurnal Pengabdian Masyarakat, 2(2), 78–86. DOI: [10.59435/gjpm.v2i2.309](https://doi.org/10.59435/gjpm.v2i2.309).
9. **Specialty Coffee Association (SCA).** (2023). *Coffee Cupping Protocols and Green Coffee Grading Standards*. Specialty Coffee Association, Santa Ana, CA.
10. **Stripe Engineering.** (2020). *Designing APIs for humans: Object discipline and idempotent mutations*. Stripe Engineering Blog.
11. **Uber Engineering.** (2019). *Scaling Architecture Reviews: The RFC Process at Uber*. Uber Technologies Inc.
12. **Cloudflare, Inc.** (2026). *Cloudflare Zero Trust, Cloudflare Tunnel, and Workers Documentation*. Cloudflare Docs.
13. **Telegram Messenger Inc.** (2026). *Telegram Bot API: Webhooks & Inline Keyboards Specification*. Core Telegram API.
14. **Malik, A.** (2026). *Progressive Crystallization: Turning Agent Exploration into Deterministic, Lower-Cost Workflows in Production*. arXiv preprint arXiv:2607.07052v1. DOI: [10.48550/arXiv.2607.07052](https://doi.org/10.48550/arXiv.2607.07052).
15. **Zhu, Y., et al.** (2026). *GEM: Graph-Enhanced Mixture-of-Experts with ReAct Agents for Dialogue State Tracking*. arXiv preprint arXiv:2605.04449v1. DOI: [10.48550/arXiv.2605.04449](https://doi.org/10.48550/arXiv.2605.04449).
16. **Li, X., et al.** (2026). *ProgRouter: Online Progress-Guided Orchestration for Multi-Agent LLM Workflows*. arXiv preprint arXiv:2608.25992v2. DOI: [10.48550/arXiv.2608.25992](https://doi.org/10.48550/arXiv.2608.25992).
17. **Nous Research.** (2024). *Hermes 3 Technical Report*. Nous Research Publications, Chicago, IL.
18. **Packer, C., Fang, V., Shlapentokh-Rothman, S. G., Chitsaz, K., & Gonzalez, J. E.** (2023). *MemGPT: Towards LLMs as Operating Systems*. arXiv preprint arXiv:2310.08560. DOI: [10.48550/arXiv.2310.08560](https://doi.org/10.48550/arXiv.2310.08560).
19. **Yao, S., Zhao, J., Yu, D., Du, N., Shafran, I., Narasimhan, K., & Cao, Y.** (2022). *ReAct: Synergizing Reasoning and Acting in Language Models*. International Conference on Learning Representations (ICLR) / arXiv preprint arXiv:2210.03629. DOI: [10.48550/arXiv.2210.03629](https://doi.org/10.48550/arXiv.2210.03629).
