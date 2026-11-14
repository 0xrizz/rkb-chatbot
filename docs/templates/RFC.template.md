---
title: "RFC [IDENTIFIER]: [System, Service, or Feature Title]"
rfc_identifier: "RFC-[PROJECT]-[DOMAIN]-[YEAR]-V[#]"
target_enterprise: "[Legal / Commercial Entity Name]"
authors: "[Author Name(s) <author@domain.tld>, Engineering Team / Architecture Council]"
created_date: "YYYY-MM-DD"
last_updated: "YYYY-MM-DD"
status: "draft"
target_release: "[Target Sprint / Milestone / Q# YYYY]"
companion_documents:
  - "docs/business-context/<entity-slug>.md"
---

# RFC [IDENTIFIER]: [System, Service, or Feature Title]

<!-- GUIDE: DOCUMENT TITLE & NAMING CONVENTION
WHAT BELONGS:
- A concise, descriptive system, service, or architectural feature title.
- A standardized specification identifier matching the project taxonomy:
  Pattern: `RFC-[PROJECT_CODE]-[DOMAIN]-[YEAR]-[VERSION]` (e.g., `RFC-RKB-BOT-2026-V1`).

WHAT MUST NOT BE INCLUDED:
- Generic labels like "Draft RFC", "Chatbot Doc", or marketing taglines.
- Vague versioning (avoid "final_v2_really_final").
-->

**Specification Identifier**: `RFC-[PROJECT]-[DOMAIN]-[YEAR]-V[#]`  
**Target Enterprise / Organization**: `[Legal / Commercial Entity Name]`  
**Authors**: `[Author Name(s) <author@domain.tld>, Engineering Team / Architecture Council]`  
**Created Date**: `[YYYY-MM-DD]`  
**Last Updated**: `[YYYY-MM-DD]`  
**Status**: `[ Draft | In Review | Approved / Final | Deprecated ]`  
**Target Release / Milestone**: `[Target Sprint / Milestone / Q# YYYY]`  
**Companion Documents**: `[e.g., docs/business-context/<entity-slug>.md, ADR-0001, PRD-0001]`  

<!-- GUIDE: DOCUMENT METADATA BLOCK
WHAT BELONGS:
- Complete administrative metadata establishing document ownership, versioning, target organization, and lifecycle state.
- One-way cross-references to companion business context documents, ADRs, or external PRDs.
  *Note on Decoupled Architecture*: Business domain knowledge (brand voice, barista guidelines, enterprise background, product catalog pricing seeds) MUST be placed in a dedicated companion document (e.g., `docs/business-context/<slug>.md`). This technical RFC MUST focus strictly on architecture, schemas, protocols, and normative contracts.

WHAT MUST NOT BE INCLUDED:
- Marketing narratives, promotional fluff, or investor pitch text.
- Undefined status labels. Only use standard states:
  * Draft: Author is drafting; architecture open for active redesign.
  * In Review: Peer review in progress across security, operations, and product.
  * Approved / Final: Formally accepted and locked; amendments require a new revision or errata.
  * Deprecated: Superseded by a subsequent RFC.
-->

> [!NOTE]
> **Document Lifecycle Status: [DRAFT | IN REVIEW | FINAL / LOCKED]**  
> *Summary Statement*: [Describe the current governance state. For example: "This RFC is currently in DRAFT status and is unlocked for architectural revision. All component selections, schemas, ingress topologies, and state machines are open to modification before formal engineering sign-off."]

---

## 1. Document Metadata & Status Block

<!-- GUIDE: SECTION 1 - METADATA & STATUS GOVERNANCE
WHAT BELONGS:
- Clarification of the RFC's purpose, legal scope, target environment, and governance process.
- Change log / revision history table tracking iterations, authors, reviewers, and approval timestamps.
- Explicit cross-reference clause pointing to external enterprise domain dossiers.

WHAT MUST NOT BE INCLUDED:
- Deep technical algorithms or protocol contracts (reserve those for Section 5).
- Informal discussions or unversioned meeting notes.
-->

### 1.1 Executive Summary & Target Environment
[Provide a rigorous 2-paragraph technical abstract summarizing the technical system, the core problems it resolves, the deployment footprint, and the primary integrations. Avoid buzzwords; focus on system responsibilities, ingress mechanisms, datastore interactions, and operational boundaries.]

### 1.2 Enterprise Domain Cross-Reference
All enterprise business context, domain definitions, merchant identity, brand persona guidelines, and initial commercial catalog seeds MUST be governed by the companion business context document:
- **Companion Dossier**: `[docs/business-context/<filename>.md]`

The technical specifications in this document are decoupled from business and commercial narratives. If commercial terms change (e.g., pricing, seasonal varietals, bean descriptions), the updates SHALL be applied to the companion business dossier and datastore without invalidating this technical specification.

### 1.3 Document Revision History

| Version | Date (YYYY-MM-DD) | Author / Reviewer | Summary of Changes | Status |
| :--- | :--- | :--- | :--- | :--- |
| `0.1.0` | `2026-XX-XX` | `[Author Name]` | Initial architectural draft and schema specification. | Draft |
| `0.2.0` | `2026-XX-XX` | `[Lead Engineer]` | Added edge worker contracts and idempotency filters. | In Review |
| `1.0.0` | `2026-XX-XX` | `[Architecture Council]` | Formal sign-off and baseline lock. | Final |

---

## 2. Product Scope, User Stories, & Non-Goals

<!-- GUIDE: SECTION 2 - PRD BOUNDARIES, USER STORIES, & NON-GOALS
WHAT BELONGS:
- Formal Product Requirement Document (PRD) boundaries defining why this engineering initiative exists.
- The concrete problem statement: quantify customer friction, manual operational overhead, or technical bottlenecks.
- Specific user stories structured with explicit personas, actions, and measurable business/operational value.
- An EXPLICIT Non-Goals subsection (inspired by Stripe and Uber engineering RFC standards). Defining what the system WILL NOT do is critical to prevent scope creep, over-engineering, and architectural sprawl.

WHAT MUST NOT BE INCLUDED:
- Technical API contracts or database DDL (reserve for Section 5).
- Vague user stories (e.g., "As a user, I want a nice bot").
- Omitting Non-Goals. Every production RFC MUST have at least 3-5 concrete Non-Goals.
-->

### 2.1 Problem Statement & Background
[Describe the exact problem space. Quantify the operational pain points: e.g., manual payment verification taking >15 minutes, order details lost in unindexed chat logs, high server maintenance overhead for low-margin operations, or lack of structured inventory reservation leading to stock collisions. Provide sufficient technical background so that any new engineer can understand the system constraints without external consultation.]

### 2.2 Product Scope & User Personas
[Define the primary user personas interacting with the system. Example personas: Retail Customer, B2B Wholesale Client, Store Operations / Barista, System Administrator / Auditor.]

#### 2.2.1 Core User Stories

- **US-01: [User Story Title]**
  - **As a**: `[User Persona, e.g., Retail Customer]`
  - **I want to**: `[Perform a specific, bounded action, e.g., browse coffee inventory and place an order using free-text conversational language]`
  - **So that**: `[Achieve a concrete outcome, e.g., I can complete my purchase 24/7 without waiting for a human barista to respond]`
  - **Acceptance Criteria**: `[Measurable condition, e.g., System extracts coffee varietal, grind size, and quantity within 2 dialogue turns with 100% structured schema compliance]`

- **US-02: [User Story Title]**
  - **As a**: `[User Persona, e.g., Wholesale Customer]`
  - **I want to**: `[e.g., Receive a dynamic QRIS invoice with an embedded exact nominal and unique code]`
  - **So that**: `[e.g., My payment settles immediately and generates a downloadable PDF tax invoice]`
  - **Acceptance Criteria**: `[e.g., System returns a scannable EMVCo QR code within 1,500ms and verifies settlement within 3 seconds of bank notification]`

- **US-03: [User Story Title]**
  - **As an**: `[User Persona, e.g., Roastery Operations Admin]`
  - **I want to**: `[e.g., Manage product inventory, pricing, and active status directly in a synchronized cloud spreadsheet]`
  - **So that**: `[e.g., I do not need database administration tools or code redeployments to update coffee availability]`
  - **Acceptance Criteria**: `[e.g., Changes in Google Sheets reflect in conversational recommendations within the designated TTL cache window]`

### 2.3 Explicit Non-Goals (Scope Boundaries)
To maintain architectural focus and avoid scope creep, the following capabilities are explicitly out of scope for this system release:

1. **Non-Goal 1: [e.g., Comprehensive ERP / Internal Financial Accounting]**
   - *Rationale*: The system provides transactional order settlement and customer invoice generation. It SHALL NOT replace an accounting system, payroll engine, or general ledger ledger audit suite.
2. **Non-Goal 2: [e.g., Real-Time Courier Logistics & Automated Dispatch]**
   - *Rationale*: Automated shipping label generation, third-party logistics API integrations (e.g., GoSend, GrabExpress, JNE), and courier fleet dispatch are excluded. Fulfillment is handled manually by physical operations staff following payment verification.
3. **Non-Goal 3: [e.g., Multi-Platform Web / Native App Storefront]**
   - *Rationale*: The interface is intentionally restricted to the designated messaging platform (e.g., Telegram Bot API). No standalone web frontend, mobile application, or third-party marketplace connector is included.
4. **Non-Goal 4: [e.g., Outbound Marketing Broadcasts & Cold Outreach]**
   - *Rationale*: The chatbot operates strictly on customer-initiated ingress and direct transactional notifications. Mass marketing broadcasts, promotional blast campaigns, and unsolicited messaging are prohibited.

---

## 3. Normative Conventions

<!-- GUIDE: SECTION 3 - NORMATIVE REQUIREMENTS CONVENTIONS
WHAT BELONGS:
- Exact verbatim text from IETF BCP 14 (RFC 2119 and RFC 8174) establishing requirements language.
- Clear definitions of the keyword hierarchy (MUST, MUST NOT, REQUIRED, SHALL, SHOULD, MAY).
- An explicit rule clarifying that capitalization alone determines normative force (RFC 8174).
- A distinction between normative specifications (clauses, tables, protocols) and non-normative illustrations (diagrams, appendices, tutorials).

WHAT MUST NOT BE INCLUDED:
- Custom informal keywords like "strongly suggested", "preferably", or "needs to".
- Lowercase usages intended as requirements (e.g., writing "the server must respond" does NOT carry normative weight under RFC 8174; it must be written "the server MUST respond").
-->

### 3.1 Requirement Levels (BCP 14, RFC 2119, RFC 8174)
The key words **"MUST"**, **"MUST NOT"**, **"REQUIRED"**, **"SHALL"**, **"SHALL NOT"**, **"SHOULD"**, **"SHOULD NOT"**, **"RECOMMENDED"**, **"NOT RECOMMENDED"**, **"MAY"**, and **"OPTIONAL"** in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here:

| Keyword | Normative Severity | Interpretation & Engineering Enforcement |
| :--- | :--- | :--- |
| **MUST** / **SHALL** / **REQUIRED** | **Absolute Requirement** | An unconditional technical constraint. Software or architecture that violates this clause is non-compliant and MUST NOT be deployed to production. |
| **MUST NOT** / **SHALL NOT** | **Absolute Prohibition** | An unconditional technical prohibition. Occurrence of this behavior indicates an architectural defect. |
| **SHOULD** / **RECOMMENDED** | **Conditional Requirement** | Valid architectural reasons may exist in specific edge cases to diverge, but the trade-offs must be documented, understood, and approved by the Architecture Council. |
| **SHOULD NOT** / **NOT RECOMMENDED** | **Conditional Prohibition** | Valid architectural reasons may exist in exceptional scenarios where this behavior is acceptable, but the full ramifications must be carefully evaluated. |
| **MAY** / **OPTIONAL** | **Permissible Feature** | Truly discretionary behavior. Implementations may choose to implement or omit this feature without compromising system conformance. |

### 3.2 Normative vs. Non-Normative Distinction
- **Normative Elements**: Technical clauses, state transitions, interface contracts, schema definitions, mathematical formulas, and traceability matrix entries that utilize capitalized BCP 14 keywords are strictly normative and legally binding for the software implementation.
- **Non-Normative Elements**: Architectural diagrams, informative notes, code examples, narrative overviews, and appendices (Section 8) are non-normative and serve solely for clarification and context, unless an explicit normative clause binds them.

---

## 4. System Architecture & Ingress Topology

<!-- GUIDE: SECTION 4 - SYSTEM ARCHITECTURE & INGRESS TOPOLOGY
WHAT BELONGS:
- Zero-Trust network edge boundaries and ingress topology.
- Explicit network firewall constraints: e.g., inbound port lockdown policies (ports 80, 443, 5678 dropped from 0.0.0.0/0).
- Tunnel client configuration (e.g., Cloudflare Tunnel / `cloudflared` daemon establishing persistent outbound tunnels over port 7844).
- Reverse proxy parameters (e.g., `N8N_PROXY_HOPS`, header forwarding `CF-Connecting-IP`, `X-Forwarded-For`).
- Serverless edge workers vs. persistent containerized services vs. external SaaS APIs.
- Comprehensive Mermaid topology diagram (`flowchart TD` / `flowchart LR`).
- Ingress decoupling & webhook idempotency rules (immediate HTTP 200 within SLA, asynchronous processing, duplicate event suppression).

WHAT MUST NOT BE INCLUDED:
- Cleartext secret tokens, production passwords, or sensitive credentials.
- Loose network paths (e.g., exposing unencrypted HTTP endpoints or unprotected raw database ports).
- Hand-drawn or informal architecture sketches that omit port, protocol, or boundary details.
-->

### 4.1 Ingress Topology & Zero-Trust Edge Routing
The system implements a Zero-Trust Network Access (ZTNA) model. All public traffic MUST be terminated at the edge proxy layer before traversing encrypted tunnel connections to private compute instances.

1. **Inbound Firewall Policy**: The compute host (VPS or bare-metal container host) **MUST NOT** accept unsolicited inbound connections on ports 80, 443, or service ports (e.g., 5678). The host firewall / security group **SHALL** drop all unsolicited inbound traffic from `0.0.0.0/0`.
2. **Persistent Outbound Tunnel**: Ingress to private services **MUST** be established via a persistent daemon (e.g., `cloudflared`) initiating outbound encrypted sessions (QUIC or HTTP/2 over port 7844) to edge Anycast nodes.
3. **Transport Encryption**: All edge-to-client and edge-to-tunnel communication **MUST** enforce TLS 1.3 or TLS 1.2 with strict cipher suites. Edge SSL mode **MUST** be configured to *Full (Strict)*.
4. **Proxy Header Preservation**: The reverse proxy environment **MUST** be configured with proxy hops set appropriately (e.g., `N8N_PROXY_HOPS=1`) so that upstream services correctly resolve real client IP addresses from `CF-Connecting-IP` or `X-Forwarded-For` headers for audit logging and rate limiting.

### 4.2 System Architecture Topology Diagram

```mermaid
flowchart TD
    subgraph ClientLayer ["Client & Ingress Layer"]
        User["Telegram Client / End User"]
        BankApp["Customer Mobile Banking App (QRIS Scan)"]
        ShopeePay["Merchant Payment Settlement Server (Airpay / Shopee)"]
    end

    subgraph EdgeLayer ["Edge Infrastructure (Cloudflare Global Network)"]
        CFDNS["Anycast DNS & WAF (*.domain.tld)"]
        CFTunnel["Cloudflare Tunnel Connector"]
        CFEmail["Cloudflare Email Routing"]
        WorkerQRIS["QRIS Worker (POST /qris/generate)"]
        WorkerEmail["Email Ingestion Worker"]
        WorkerPDF["PDF Generator Worker (POST /generate)"]
    end

    subgraph PrivateCompute ["Private Runtime (VPS / Docker Host - 100% Closed Inbound Ports)"]
        TunnelDaemon["cloudflared daemon (Outbound Port 7844)"]
        Orchestrator["n8n Workflow Engine (Docker Internal :5678)"]
        LocalCache["In-Memory Idempotency Cache"]
    end

    subgraph ExternalSaaS ["Datastores & Third-Party APIs"]
        TelegramAPI["Telegram Bot API (Webhooks & Outbound Dispatch)"]
        LLMAPI["Google Gemini API (Structured Extraction & Barista RAG)"]
        SheetsAPI["Google Sheets API (Inventory SSOT & Orders Ledger)"]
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
    WorkerEmail -->|HTTP POST with X-Secret| CFTunnel

    %% QRIS & Payments
    BankApp -->|Scans EMVCo Dynamic QR| ShopeePay
    Orchestrator -->|Mutate & Compute CRC16| WorkerQRIS

    %% Compute Integrations
    Orchestrator --> LocalCache
    Orchestrator -->|Structured Schema JSON| LLMAPI
    Orchestrator -->|Batch Read/Append| SheetsAPI
    Orchestrator -->|Render Invoice PDF| WorkerPDF
    Orchestrator -->|Dispatch Reply & PDF| TelegramAPI
    Orchestrator -->|Outbound Invoice Email| SMTPRelay
```

### 4.3 Component Inventory & Responsibility Matrix

| Component Identifier | Host / Runtime | Network Exposure | Primary Responsibility & Failure Mode |
| :--- | :--- | :--- | :--- |
| `edge-gateway` | Cloudflare Anycast Edge | Public (`*.domain.tld:443`) | SSL/TLS termination, DDoS mitigation, WAF rules, DNS Anycast routing. |
| `tunnel-connector` | Cloudflare Tunnel (`cloudflared`) | Egress only (`:7844` to CF) | Bridges public hostname traffic into private Docker bridge without inbound open ports. |
| `workflow-orchestrator` | Self-Hosted n8n (Docker) | Localhost / Private Docker Bridge | Core state machine, slot filling, dialogue orchestration, payment reconciliation. |
| `qris-edge-worker` | Cloudflare Serverless Worker | Private (Token Authenticated) | Low-latency EMVCo QR code string mutation, Tag 54 injection, CRC16 calculation. |
| `email-ingest-worker` | Cloudflare Email Worker | Triggered via Email Routing | Extracts payment nominal and reference ID from raw settlement MIME streams; POSTs to n8n. |
| `pdf-render-worker` | Cloudflare Serverless Worker | Private (Token Authenticated) | Compiles zero-dependency PDF invoices using `pdf-lib` without VPS memory exhaustion. |
| `datastore-sheets` | Google Cloud API | SaaS API (OAuth2 / Service Account) | Serves as operational inventory SSOT and transactional order ledger. |
| `llm-engine` | Google Gemini API | SaaS API (API Key) | Zero-temperature structured intent extraction and bounded culinary advisory. |

### 4.4 Ingress Decoupling & Webhook Idempotency Protocol
1. **Synchronous Acknowledgment**: When receiving an incoming webhook event from the messaging gateway, the workflow engine **MUST** emit an `HTTP 200 OK` response within 1,000 milliseconds.
2. **Asynchronous Execution**: Heavy downstream processing (LLM generation, PDF compilation, external API retries) **MUST NOT** block the synchronous HTTP response. Failure to return `HTTP 200 OK` within 5,000 milliseconds will cause gateway socket timeouts and duplicate retries.
3. **Idempotency Filter**: An in-memory or Redis-backed idempotency filter **MUST** inspect the incoming unique update identifier (`update_id`). If the identifier exists in the deduplication cache (minimum TTL of 15 minutes), the engine **MUST** discard the event immediately and terminate execution.

---

## 5. Normative Technical Specifications

<!-- GUIDE: SECTION 5 - NORMATIVE TECHNICAL SPECIFICATIONS
WHAT BELONGS:
- Concrete, testable, and mathematically unambiguous technical specifications.
- Datastore schemas: Exact column names, data types, nullability, validation regex, and relational constraints.
- State machines: Formal states, valid transitions, trigger conditions, timeout intervals, and soft reservation mechanics.
- LLM structured output contracts: Exact JSON Schema, temperature settings, fallback strategies, and anti-hallucination domain boundary rules.
- External worker interfaces: HTTP methods, endpoints, required security headers, request/response JSON schemas, latency SLAs (<100ms).
- Payment mutation protocols: Exact cryptographic / encoding rules (e.g., EMVCo tag parsing, Tag 01 mutation, Tag 54 nominal injection, CRC16-CCITT algorithm).
- Algorithmic specifications: Unique code allocation algorithms, collision detection equations, TTL windows, and dynamic escalation formulas.
- Settlement & reconciliation: Match condition equations, silent drop rules, and state updates.
- Multi-channel delivery: Binary PDF generation parameters, Telegram `sendDocument` calls, SMTP delivery rules (SPF, DKIM, DMARC).

WHAT MUST NOT BE INCLUDED:
- Narrative marketing descriptions of how "cool" or "modern" the features are.
- Ambiguous types (e.g., "date/time or text" - specify ISO 8601 UTC string).
- Incomplete schemas without explicit nullability and validation rules.
- Pseudo-code that obscures boundary conditions.
-->

### 5.1 Datastore Schema Contracts

#### 5.1.1 Inventory Datastore Schema: `[Table_Inventory]`
The inventory datastore serves as the single source of truth for stock availability, pricing, and catalog attributes. Implementations **MUST** conform to the following schema:

| Column Name | Data Type | Nullable | Validation & Integrity Constraints |
| :--- | :--- | :--- | :--- |
| `sku` | `String` | **NO** | Primary key. Format: `^[A-Z0-9]{3,8}-[A-Z0-9]{2,6}-[0-9]{2}$`. Must be unique. |
| `product_name` | `String` | **NO** | Canonical commercial product title. |
| `category` | `String` | **NO** | Product taxonomy classification (e.g., `Beans`, `Drip Bag`, `Merchandise`). |
| `process_method` | `String` | **YES** | Post-harvest processing classification (e.g., `Washed`, `Honey`, `Natural`, `Anaerobic`). |
| `tasting_notes` | `String` | **YES** | Comma-delimited sensory flavor descriptors. |
| `cupping_score` | `Decimal` | **YES** | Sensory evaluation score. If present, MUST be $0.0 \le \text{score} \le 100.0$. |
| `unit_price_idr` | `Integer` | **NO** | Base price in Indonesian Rupiah. MUST be an integer $> 0$. |
| `stock_available` | `Decimal` | **NO** | Real-time unreserved quantity. MUST be $\ge 0.0$. |
| `is_active` | `Boolean` | **NO** | `TRUE` if item is visible to ordering systems; `FALSE` hides item from selection. |

#### 5.1.2 Transaction Ledger Schema: `[Table_Orders]`
The transaction ledger records all order lifecycles, slot states, unique payment codes, and settlement reconciliations. Implementations **MUST** conform to the following schema:

| Column Name | Data Type | Nullable | Validation & Integrity Constraints |
| :--- | :--- | :--- | :--- |
| `order_id` | `String` | **NO** | Primary key. Format: `[PREFIX]-YYYYMMDD-[HEX4/ALPHANUM4]`. Unique. |
| `channel_user_id` | `String` | **NO** | Unique user identifier on the messaging platform (e.g., Telegram `chat_id`). |
| `customer_name` | `String` | **NO** | Customer display or legal name. |
| `customer_email` | `String` | **YES** | Valid RFC 5322 email address format. Used for digital invoice delivery. |
| `order_items_json` | `JSONString` | **NO** | JSON array of line items: `[{"sku": string, "name": string, "qty": number, "unit_price": number, "subtotal": number}]`. |
| `subtotal_idr` | `Integer` | **NO** | Total base order amount in IDR before unique nominal adjustment. |
| `unique_code` | `Integer` | **NO** | Disambiguation code added to subtotal. Must be integer $k \ge 1$. |
| `total_bill_idr` | `Integer` | **NO** | Exact payable nominal: $\text{total\_bill\_idr} = \text{subtotal\_idr} + \text{unique\_code}$. |
| `order_status` | `String` | **NO** | State enumeration: `DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`. |
| `created_at` | `DateTime` | **NO** | ISO 8601 UTC timestamp of order inception (`YYYY-MM-DDTHH:MM:SSZ`). |
| `expires_at` | `DateTime` | **NO** | ISO 8601 UTC timestamp when payment window closes ($\text{created\_at} + \text{TTL}$). |
| `paid_at` | `DateTime` | **YES** | ISO 8601 UTC timestamp of settlement confirmation. Null until paid. |
| `settlement_ref_id` | `String` | **YES** | Upstream bank or payment provider transaction reference number. |

### 5.2 Conversational State Machine & LLM Guardrails

#### 5.2.1 Dialogue State Transition Model

```mermaid
stateDiagram-v2
    [*] --> INIT : User Sends Message
    INIT --> DRAFT : Intent Detected = ORDER
    INIT --> FAQ_CONSULT : Intent Detected = CONSULTATION

    DRAFT --> DRAFT : Missing Required Slots (Interactive Keyboard Prompt)
    DRAFT --> PENDING_PAYMENT : All Slots Validated & Stock Reserved
    DRAFT --> CANCELLED : User Cancels or Aborts

    PENDING_PAYMENT --> PAID : Exact Settlement Received Within TTL Window
    PENDING_PAYMENT --> EXPIRED : TTL Timer Elapses Without Matching Payment
    PENDING_PAYMENT --> CANCELLED : Customer Explicitly Cancels Order

    PAID --> DELIVERED : Generate PDF & Dispatch to Telegram / Email
    EXPIRED --> RELEASED : Restore Soft Stock Reservation
    CANCELLED --> RELEASED : Restore Soft Stock Reservation

    DELIVERED --> [*]
    RELEASED --> [*]
    FAQ_CONSULT --> [*] : Provide Grounded Advisory & Recommend Active SKU
```

1. **State Persistence**: The conversational session **MUST** maintain context across turns using a scoped memory buffer keyed by `channel_user_id` with a sliding window of at least $K=4$ turns.
2. **Soft Stock Reservation**:
   - When transitioning from `DRAFT` to `PENDING_PAYMENT`, the system **MUST** atomically decrement `stock_available` in `[Table_Inventory]` by the order quantity.
   - If the order transitions to `EXPIRED` or `CANCELLED`, the system **MUST** immediately increment `stock_available` by the identical quantity.
3. **Expiry Daemon**: A scheduled background process **MUST** run at least once every 60 seconds, querying all orders where:
   $$\text{order\_status} == \text{'PENDING\_PAYMENT'} \quad \text{AND} \quad \text{expires\_at} \le \text{NOW()}$$
   The daemon **MUST** transition matching orders to `EXPIRED`, execute stock rollback, and dispatch an expiry notice to the customer.

#### 5.2.2 LLM Structured Output & Slot Extraction Guardrails
1. **Schema Enforcement**: All calls to the language model for intent classification and parameter extraction **MUST** enforce structured outputs via native JSON Schema constraints (e.g., `response_mime_type: "application/json"`).
2. **Deterministic Extraction**: The temperature parameter **MUST** be fixed to `0.0`.
3. **Mandatory Slot Tuple**: The extractor **MUST** evaluate the mandatory slot tuple:
   $$\mathcal{S} = \{ \text{sku\_or\_name}, \text{variant\_options}, \text{quantity} \}$$
4. **Anti-Hallucination & Domain Confinement Rules**:
   - The system prompt **MUST** inject the list of active catalog items from `[Table_Inventory]`.
   - The model **MUST NOT** confirm, quote, or accept orders for products, origins, or SKUs not present in the injected catalog.
   - If an unlisted product or external origin is requested, the model **MUST** politely decline the request and redirect the user exclusively to available in-stock catalog items.
   - If user input is ambiguous or missing mandatory slots, the model **MUST NOT** assume default values for first-time customers; it **MUST** generate clarification questions or interactive option buttons.

### 5.3 External Edge Worker Interfaces & Cryptographic Transformation

#### 5.3.1 Dynamic QRIS (EMVCo) Edge Worker Specification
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
      "unique_code": { "type": "integer", "minimum": 1 },
      "expiry_minutes": { "type": "integer", "default": 30 }
    }
  }
  ```
- **Response Payload Schema**:
  ```json
  {
    "order_id": "string",
    "total_bill_idr": 125042,
    "qris_string": "000201010212...6304ABCD",
    "qr_image_data_uri": "data:image/png;base64,...",
    "expires_at": "2026-11-13T12:30:00Z"
  }
  ```

#### 5.3.2 EMVCo QR Code Payload Transformation Protocol
Dynamic QRIS generation **MUST** strictly adhere to the EMVCo Merchant-Presented Mode (MPM) standard:

1. **Tag 01 Mutation**: Tag `01` (Point of Initiation Method) **MUST** be mutated from `11` (Static QR) to `12` (Dynamic QR).
2. **Total Bill Calculation**: The total payable nominal is calculated as:
   $$\text{total\_bill\_idr} = \text{subtotal\_idr} + k$$
3. **Tag 54 Injection**:
   - Tag `54` (Transaction Amount) **MUST** be injected into the TLV (Type-Length-Value) sequence.
   - The value **MUST** be the exact string representation of `total_bill_idr` with no decimals, currency symbols, or whitespace.
   - The length subfield of Tag `54` **MUST** equal the exact character length of the amount string (e.g., `125042` -> length `06` -> `5406125042`).
4. **Tag 58 Check**: Tag `58` (Country Code) **MUST** equal `ID`. Tag `53` (Currency Code) **MUST** equal `360` (Indonesian Rupiah).
5. **CRC16-CCITT Recomputation**:
   - Tag `63` (Checksum) **MUST** be the final tag in the payload.
   - Tag `63` header **MUST** be initialized as `6304`.
   - The worker **MUST** compute the CRC16-CCITT over the entire byte string up to and including `6304`, utilizing polynomial `0x1021`, initial value `0xFFFF`, with no reflection and final XOR of `0x0000`.
   - The resulting 4-character uppercase hexadecimal string **MUST** be appended as the value of Tag `63`.

#### 5.3.3 Collision-Aware Unique Code Allocation Algorithm
To allow automated matching of flat merchant QRIS settlement notifications without API webhooks from the payment gateway, a disambiguation unique code $k$ is allocated:

1. **Primary Allocation Window**: By default, the unique code $k$ **MUST** be selected from a 2-digit integer range:
   $$k \in [10, 99]$$
2. **Collision Check**:
   Before confirming an order, the system **MUST** query the active orders ledger for any existing order where:
   $$\text{order\_status} == \text{'PENDING\_PAYMENT'} \quad \text{AND} \quad \text{total\_bill\_idr} == (\text{subtotal\_idr} + k)$$
3. **Dynamic Escalation on Concurrency**:
   If all 90 two-digit codes ($10 \le k \le 99$) for a given `subtotal_idr` are currently occupied by concurrent active orders within the 30-minute TTL, the allocation engine **MUST** escalate to a 3-digit range:
   $$k \in [100, 999]$$
4. **Exhaustion Guardrail**: If both 2-digit and 3-digit spaces are saturated for that exact subtotal (over 990 concurrent identical orders), the checkout **MUST** gracefully defer the user with an instructional delay prompt rather than colliding or corrupting payment state.

### 5.4 Settlement Reconciliation & Anomaly Pipelines

#### 5.4.1 Ingestion Flow
1. An incoming settlement event (e.g., email notification, push forward, or banking webhook) **MUST** be forwarded to the ingestion worker.
2. The worker **MUST** extract:
   - `amount_paid`: Clean integer nominal in IDR.
   - `settlement_ref_id`: Unique banking / gateway transaction reference.
   - `settlement_timestamp`: ISO 8601 timestamp.
3. The worker **MUST** dispatch an HTTP POST request to the orchestrator webhook over the secure tunnel, including the authorization header `X-Settlement-Secret`.

#### 5.4.2 Reconciliation Logic & Silent Drop Boundary
1. **Secret Validation**: The orchestrator **MUST** validate `X-Settlement-Secret`. If invalid, it **MUST** return `HTTP 403 Forbidden` and abort.
2. **Exact Matching**: The reconciliation engine **MUST** query `[Table_Orders]` for a record matching:
   $$\text{order\_status} == \text{'PENDING\_PAYMENT'} \quad \text{AND} \quad \text{total\_bill\_idr} == \text{amount\_paid}$$
3. **State Mutation**:
   - If a match is found:
     - Update `order_status` to `PAID`.
     - Record `paid_at = NOW()` and `settlement_ref_id`.
     - Trigger outbound invoice generation.
4. **Silent Drop Policy**:
   - If no matching active `PENDING_PAYMENT` order is found (e.g., the customer paid after the 30-minute TTL expired, or transferred an arbitrary inaccurate amount), the system **MUST** record the unmatched settlement in an audit security log and silently drop the transaction without crashing the webhook or corrupting ledger rows.
   - In accordance with enterprise policy, unsolicited payments outside active orders SHALL NOT cause state rollbacks on unrelated orders.

### 5.5 Multi-Channel Invoice Generation & Delivery Protocol

#### 5.5.1 Serverless PDF Generator Specification
1. Invoices **MUST** be rendered serverless using a lightweight engine (e.g., Cloudflare Worker utilizing `pdf-lib`) to protect compute host memory from headless browser bloat.
2. The endpoint `POST /invoice/generate` **MUST** require `Authorization: Bearer <TOKEN>`.
3. The worker **MUST** generate a standard A4 PDF document containing:
   - Enterprise header, logo, registered address, and commercial contact coordinates.
   - Order metadata: Order ID, payment timestamp, payment method (Dynamic QRIS), and transaction reference ID.
   - Customer details: Customer name and optional email address.
   - Itemized line items table: Product SKU, variant/grind specifications, quantity, unit price, and subtotal.
   - Payment summary: Base subtotal, unique payment code, and total amount paid (marked `PAID / LUNAS`).
4. The worker **MUST** return `Content-Type: application/pdf` with latency $< 200\text{ ms}$.

#### 5.5.2 Delivery Dispatch Protocol
1. **Messaging Platform Dispatch**: Immediately upon PDF generation, the system **MUST** send the invoice document to the customer's chat via the messaging platform API (e.g., Telegram `sendDocument`), accompanied by an order confirmation notice.
2. **Email Delivery**:
   - If `customer_email` is provided, the system **MUST** dispatch the invoice PDF as an attachment via an authenticated transactional SMTP service (Resend, Brevo, or AWS SES).
   - The email sender domain **MUST** pass strict SPF, DKIM, and DMARC alignment (`p=reject` or `p=quarantine`).
   - If `customer_email` is null, the SMTP dispatch step **SHALL** be bypassed without throwing an error.

---

## 6. Security, Resilience, & Concurrency

<!-- GUIDE: SECTION 6 - SECURITY, RESILIENCE, & CONCURRENCY
WHAT BELONGS:
- Zero-Trust credential management: token secrecy, prohibition of secrets in git, secret rotation intervals.
- Network security boundaries: Host-level firewall dropping unsolicited traffic; Cloudflare Tunnel host-header filtering.
- Fault tolerance for non-deterministic LLM behavior: JSON parsing failure handling, schema validation try/catch blocks, fallback conversational recovery.
- External API quota governance: Rate limits, QPS limits, burst limits (e.g., Google Sheets 60 write req/min, Telegram 30 msg/sec).
- Exponential backoff retry policies: Base delay, multiplier, maximum retries, and jitter equations.
- Idempotency & race condition prevention: Concurrency locks, transaction isolation, deduplication caches.

WHAT MUST NOT BE INCLUDED:
- Real API tokens, actual private keys, or passwords.
- Generic security phrases like "standard security measures will be applied" without specific technical controls.
- Unbounded retry loops that could trigger cascading failures.
-->

### 6.1 Token Secrecy & Credential Management
1. **Environment Isolation**: All cryptographic secrets, API tokens (`TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `INTERNAL_SETTLEMENT_SECRET`, `INVOICE_API_SECRET`, `SMTP_API_KEY`), and database credentials **MUST NOT** be stored in version control repositories.
2. **Runtime Injection**: Secrets **MUST** be injected into runtime containers and edge workers via encrypted environment variables or secure secret managers.
3. **Tunnel Host Verification**: The tunnel connector **MUST** validate the incoming HTTP `Host` header to ensure requests strictly originate from authorized enterprise domains.

### 6.2 Fault Tolerance & Non-Deterministic LLM Fallbacks
1. **JSON Parsing Safeguards**: The output from the LLM extractor **MUST** be processed within an isolated parser wrapped in a `try...catch` construct.
2. **Malformed Payload Recovery**:
   - If the LLM generates syntactically invalid JSON or violates the required JSON Schema, the parser **MUST NOT** throw an unhandled exception.
   - The state machine **MUST** catch the parsing failure, increment an internal retry counter, and fall back to a deterministic, rule-based clarification prompt asking the customer to re-enter the required parameters.
3. **Model Timeout Thresholds**: All LLM API calls **MUST** enforce a strict timeout of 8,000 milliseconds. If the model fails to return within this window, the orchestrator **MUST** trigger a graceful service degradation message to the user.

### 6.3 Concurrency, Rate Limiting, & Exponential Backoff

#### 6.3.1 Rate Limit Thresholds
The system orchestrator **MUST** respect the hard rate limits of all downstream services:

| Downstream Service | Quota / Concurrency Limit | Mitigation & Enforcement Mechanism |
| :--- | :--- | :--- |
| **Google Sheets API** | 60 write requests / minute / project | In-memory queue with 250ms batching delay between successive row appends. |
| **Telegram Bot API** | 30 messages / second across chats; 1 msg / sec per chat | Outbound queue dispatcher with token bucket rate-limiting. |
| **Gemini API** | Quota tiers based on API plan (e.g., 15 RPM free tier) | Graceful queueing, caching active catalog tokens in system prompt. |
| **Edge Workers** | 100,000 requests / day (Free tier) | Sub-millisecond compute execution, edge caching for static assets. |

#### 6.3.2 Exponential Backoff Retry Formula
When a downstream API responds with `HTTP 429 Too Many Requests` or `HTTP 503 Service Unavailable`, client calls **MUST** execute an exponential backoff with full jitter:

$$t_{\text{wait}} = \min\left(t_{\max}, \; t_{\text{base}} \times 2^{\text{attempt}}\right) + \text{random}(0, \text{jitter})$$

- $t_{\text{base}} = 2.0\text{ seconds}$
- Multiplier $= 2$
- Maximum attempts $= 3$ (Intervals: ~2s, ~4s, ~8s)
- $t_{\max} = 15.0\text{ seconds}$

If an operation fails after 3 consecutive retry attempts, the orchestrator **MUST** abort the transaction, record an error event in the administrative logs, and notify the user with a standardized retry message.

---

## 7. Traceability Matrix & Acceptance Criteria

<!-- GUIDE: SECTION 7 - TRACEABILITY MATRIX & ACCEPTANCE CRITERIA
WHAT BELONGS:
- A formal verification matrix mapping every core requirement (`REQ-[DOMAIN]-[NUM]`) to an exact BCP 14 requirement level and concrete, automated verification method.
- Concrete test methods: Unit tests, integration tests, contract tests, security scans, load tests, or static analysis checks.
- Quantifiable Acceptance Criteria / Definition of Done (DoD) required before merging or deploying to production.

WHAT MUST NOT BE INCLUDED:
- Vague verification methods such as "manual testing", "reviewed by dev", or "checked by eye".
- Untracked requirements: Every requirement stated in Sections 4, 5, and 6 SHOULD have a corresponding entry in this matrix.
-->

### 7.1 Formal Requirement Verification Matrix

| Requirement ID | Standard Level | Core Technical Contract | Concrete Automated Verification Method |
| :--- | :--- | :--- | :--- |
| `REQ-SEC-01` | **MUST** | Host drops 100% unsolicited inbound traffic on ports 80, 443, 5678; ingress solely via Cloudflare Tunnel. | Automated `nmap -sS -p 80,443,5678 <host-ip>` scan verifying all ports `filtered` / closed; tunnel daemon active. |
| `REQ-SEC-02` | **MUST NOT** | Secrets, keys, and tokens committed to version control. | Automated pre-commit hook & CI pipeline running `gitleaks` or `trufflehog` scanning 100% of commits. |
| `REQ-ING-01` | **MUST** | Ingress webhook returns HTTP 200 OK within 1,000ms; duplicate `update_id` discarded via 15-min cache. | Mock webhook test: dispatch identical `update_id` twice within 10s; assert first returns 200 OK, second is dropped. |
| `REQ-DST-01` | **MUST** | Missing required order slots trigger interactive selection buttons; no unconfirmed defaults for first-time users. | Automated conversation runner: emit incomplete text `Pesan Kopi 1kg`; assert response contains interactive options. |
| `REQ-RAG-01` | **MUST NOT** | Advisory model recommends unlisted products, out-of-stock SKUs, or hallucinates external origins. | Evaluation test suite: submit 50 out-of-domain / out-of-stock prompts; assert 100% polite refusal & catalog redirection. |
| `REQ-QRIS-01` | **MUST** | Dynamic QRIS worker mutates Tag 01 to `12`, injects Tag 54 amount, and correctly recomputes CRC16-CCITT. | Unit test suite: validate 100 sample amounts against EMVCo MPM specification; verify CRC16 hex match. |
| `REQ-PAY-01` | **MUST** | Allocate 2-digit unique code ($10 \le k \le 99$) with dynamic fallback to 3 digits ($100 \le k \le 999$) upon collision. | Concurrency integration test: simulate 95 simultaneous orders for same subtotal; assert codes 1-90 are 2-digit, 91-95 are 3-digit. |
| `REQ-REC-01` | **MUST** | Match exact nominal against active `PENDING_PAYMENT` orders; mutate to `PAID` and record timestamp. | End-to-end integration test: trigger settlement webhook with exact nominal; assert datastore status transitions to `PAID`. |
| `REQ-REC-02` | **MUST** | Unmatched settlement payments or payments outside 30-min TTL are silently dropped without state corruption. | Anomaly test: send settlement with unknown nominal and expired order; assert HTTP 200, no state corruption. |
| `REQ-PDF-01` | **MUST** | Cloudflare Worker renders binary PDF invoice using `pdf-lib` in $< 200\text{ ms}$ without host memory load. | Performance benchmark: execute 50 concurrent `POST /invoice/generate` requests; assert P99 latency $< 200\text{ ms}$ & `%PDF-1.7` magic bytes. |
| `REQ-OUT-01` | **MUST** | Deliver PDF invoice via Telegram `sendDocument` and transactional SMTP (when email provided). | Integration test: verify Telegram document dispatch and SMTP test server receiving valid MIME attachment. |

### 7.2 Definition of Done (DoD) & Release Criteria
An implementation of this specification SHALL NOT be approved for production deployment until all of the following criteria are satisfied:

1. **100% Pass on MUST Requirements**: All `MUST` and `MUST NOT` requirements in Section 7.1 pass their designated automated test suites.
2. **Zero Inbound Attack Surface**: External port scan confirms zero open listening ports on the compute host.
3. **Sub-Second Edge Latency**: P95 latency for edge QRIS generation and webhook acknowledgment is $< 500\text{ ms}$.
4. **Idempotency Verification**: Stress test confirms zero duplicate orders or double-settlements under artificial webhook replay conditions.
5. **Decoupled Business Context**: Technical codebase and documentation contain zero hardcoded promotional marketing copy; all commercial metadata references the companion business dossier.

---

## 8. Non-Normative Appendices

<!-- GUIDE: SECTION 8 - NON-NORMATIVE APPENDICES
WHAT BELONGS:
- Illustrative reference materials, seed data fixtures, mock payloads, wire format samples, and external bibliographic citations.
- Appendix A: Seed data fixtures (sample rows for catalog items, mock transactions).
- Appendix B: Sample wire format payloads (Telegram webhook JSON, EMVCo QR string, settlement event JSON, PDF worker request/response).
- Appendix C: References & authoritative standards (IETF RFCs, EMVCo specifications, vendor documentation, academic papers).

WHAT MUST NOT BE INCLUDED:
- New normative requirements (any rule governing system behavior MUST reside in Sections 4, 5, or 6).
- Unverifiable citations or broken URLs.
-->

### Appendix A: Seed Data Fixtures & Reference Schemas

#### A.1 Sample Inventory Seed Fixture (`[Table_Inventory]`)
```json
[
  {
    "sku": "PROD-ARGO-TAPAI-01",
    "product_name": "Arabika Argopuro Tapai Moka",
    "category": "Beans",
    "process_method": "SIAF Anaerobic Fermentation",
    "tasting_notes": "Fermented Tapai, Dark Chocolate, Ripe Banana, Moka Finish",
    "cupping_score": 85.5,
    "unit_price_idr": 110000,
    "stock_available": 25.0,
    "is_active": true
  },
  {
    "sku": "PROD-ARGO-WASH-02",
    "product_name": "Arabika Argopuro Fullwash Classic",
    "category": "Beans",
    "process_method": "Full Wash Dry Hulled",
    "tasting_notes": "Citrus Blossom, Cane Sugar, Black Tea, Crisp Apple",
    "cupping_score": 84.0,
    "unit_price_idr": 95000,
    "stock_available": 40.0,
    "is_active": true
  }
]
```

#### A.2 Sample Transaction Ledger Row (`[Table_Orders]`)
```json
{
  "order_id": "ORD-20261113-A8F2",
  "channel_user_id": "987654321",
  "customer_name": "Budi Santoso",
  "customer_email": "budi.santoso@example.com",
  "order_items_json": "[{\"sku\":\"PROD-ARGO-TAPAI-01\",\"name\":\"Arabika Argopuro Tapai Moka\",\"grind\":\"Filter / V60\",\"qty_kg\":1.0,\"unit_price\":110000,\"subtotal\":110000}]",
  "subtotal_idr": 110000,
  "unique_code": 42,
  "total_bill_idr": 110042,
  "order_status": "PAID",
  "created_at": "2026-11-13T10:15:30Z",
  "expires_at": "2026-11-13T10:45:30Z",
  "paid_at": "2026-11-13T10:22:15Z",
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
    "text": "Halo, saya mau pesan kopi Tapai Moka 1 kg giling filter ya"
  }
}
```

#### B.2 Sample Dynamic QRIS EMVCo String
```text
00020101021226670016ID.CO.SHOPEE.WWW01189360091800000123450215ID10200000123450303UME51440014ID.CO.QRIS.WWW0215ID10200000123450303UME52045499530336054061100425802ID5912RKB ROASTERY6006JEMBER61056812362070703A0163048D2E
```
*Breakdown of Key Tags*:
- `010212`: Tag 01, Length 02, Value `12` (Dynamic QR Code).
- `5303360`: Tag 53, Length 03, Value `360` (IDR Currency).
- `5406110042`: Tag 54, Length 06, Value `110042` (Total Amount Rp110.042).
- `5802ID`: Tag 58, Length 02, Value `ID` (Country Code Indonesia).
- `63048D2E`: Tag 63, Length 04, Value `8D2E` (Calculated CRC16-CCITT).

#### B.3 Sample Settlement Webhook Payload (Worker to Orchestrator)
```json
{
  "event": "SETTLEMENT_PAYMENT_CONFIRMED",
  "amount_paid": 110042,
  "settlement_ref_id": "AIRPAY-20261113-998877",
  "timestamp": "2026-11-13T10:22:15Z",
  "source_channel": "AIRPAY_SHOPEE_PARTNER_EMAIL"
}
```

#### B.4 Sample PDF Generation Worker Payload
```json
{
  "order_id": "ORD-20261113-A8F2",
  "customer_name": "Budi Santoso",
  "customer_email": "budi.santoso@example.com",
  "payment_date": "13 November 2026, 10:22 WIB",
  "payment_method": "QRIS Dynamic (Airpay Settlement)",
  "settlement_ref": "AIRPAY-20261113-998877",
  "items": [
    {
      "sku": "PROD-ARGO-TAPAI-01",
      "name": "Arabika Argopuro Tapai Moka",
      "variant": "Filter / V60 (Sedang)",
      "qty": 1.0,
      "unit_price": 110000,
      "subtotal": 110000
    }
  ],
  "subtotal_idr": 110000,
  "unique_code": 42,
  "total_paid_idr": 110042
}
```

### Appendix C: References & Standards
1. **Bradner, S.** (1997). *Key words for use in RFCs to Indicate Requirement Levels*. BCP 14, RFC 2119. DOI: 10.17487/RFC2119.
2. **Leiba, B.** (2017). *Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words*. BCP 14, RFC 8174. DOI: 10.17487/RFC8174.
3. **EMVCo, LLC.** (2020). *EMV® QR Code Specification for Payment Systems: Merchant-Presented Mode (MPM)*, Version 1.3.
4. **Bank Indonesia.** (2019). *Standar Nasional Quick Response Code untuk Pembayaran (QRIS)*. PADG No. 21/18/PADG/2019.
5. **Stripe Engineering.** (2020). *Designing APIs for humans: Object discipline and idempotent mutations*. Stripe Engineering Blog.
6. **Uber Engineering.** (2019). *Scaling Architecture Reviews: The RFC Process at Uber*. Uber Technologies Inc.
7. **Cloudflare, Inc.** (2026). *Cloudflare Zero Trust & Cloudflare Tunnel Documentation*. Cloudflare Docs.
8. **Telegram Messenger Inc.** (2026). *Telegram Bot API: Webhooks & Inline Keyboards Specification*. Core Telegram API.
