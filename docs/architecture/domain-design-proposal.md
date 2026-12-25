> [!NOTE]
> **Historical Proposal:** This document is a historical DDD baseline proposal. Its `n8n`-only ingress, `Gemini 3.8 Flash` Tier 2 circuit breaker, and `HINCRBYFLOAT` references are superseded by the live `bot/` gateway, `cb:state:hermes` circuit breaker, and integer-gram Redis Lua CAS scripts. See the living specs under [`docs/specs/`](../specs/bot-telegram/spec.md) (including [`bot-telegram`](../specs/bot-telegram/spec.md), [`hermes-nousresearch`](../specs/hermes-nousresearch/spec.md), [`settlement-matching`](../specs/settlement-matching/spec.md), and [`pdf-compilation`](../specs/pdf-compilation/spec.md)) alongside [`docs/architecture/README.md`](README.md).

# Domain Design Proposal: Bounded Context Topology, Tactical Models, and SDD Blueprint for RKB Roastery

**Document Identifier**: `ARCH-RKB-DDD-2026-V1`  
**Target Enterprise**: Rumah Kopi Banjarsengon (*RKB Roastery* / *RKB Jember*)  
**Baseline Specification**: `RFC-RKB-BOT-2026-V1` ([docs/PRD.md](../PRD.md))  
**Companion Business Dossier**: `BIZ-RKB-DOSSIER-2026-V1` ([docs/business-context/rkb-roastery.md](../business-context/rkb-roastery.md))  
**Authors**: Principal Systems Architect (DDD & SDD Council)  
**Publication Date**: November 2026  
**Status**: Historical Domain Proposal (Superseded by `docs/PRD.md` and `docs/specs/`)  

---

## 1. Executive Architectural Decision & Tree-of-Thought Synthesis

### 1.1 Context and Problem Statement
Rumah Kopi Banjarsengon operates as an artisanal coffee producer and micro-roastery processing single-origin coffees exclusively from the southern slopes of Mount Argopuro (*Java Rengganis*), Jember Regency. The business handles high-demand seasonal micro-lots (Arabika Cikasur SIAF, Tapai Moka, Winey, Honey, and Fullwash) while running on a constrained compute budget (an unmanaged Linux VPS with 2 vCPUs and 4GB RAM) without expensive enterprise Open Banking payment gateways.

The locked system architecture, designated **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State (`n8n` Gateway-Master Ingress)** in `RFC.md` (Version `0.4.0`), establishes:
- A containerized n8n workflow engine as the single authoritative public ingress gateway and transactional coordinator.
- An internal Nous Research Hermes Agent microservice (`http://hermes:8642`) inside the private Docker network (`rkb_internal`) serving strictly as an internal Cognitive Co-Processor.
- A Supervised Two-Tier State Machine enforcing Zero-Write Ephemeral Buffering to shield Google Sheets API write quotas (60 writes/minute) by capturing conversational turns in Redis 7.2 and SQLite `SessionDB`.
- Concurrency controls via Redis Redlock and Lua scripts for atomic stock decrement and collision-aware unique payment code allocation ($10 \le k \le 99$).
- A Three-Layer Argopuro Terroir Defense, Stratified Model Routing (`9router` in development, `ClassAI Router` in production), and a Three-Tier Multi-Provider Circuit Breaker (Hermes Agent $\to$ Gemini 3.8 Flash $\to$ Telegram Inline Keyboards).

Before creating feature specifications under `docs/specs/` or writing execution tickets, we must establish a rigorous Domain-Driven Design (DDD) model. This model must preserve the locked Gateway-Master Ingress infrastructure, maintain zero split-brain risk, and provide an ergonomic structure for vertical tracer-bullet delivery in Spec-Driven Development (SDD).

### 1.2 Tree-of-Thought Architectural Exploration
We evaluate three distinct domain decomposition strategies using a Tree-of-Thought (ToT) exploration. Each branch partitions bounded contexts along a different structural axis.

```
                                  Tree-of-Thought Exploration
                                                |
            +-----------------------------------+-----------------------------------+
            |                                   |                                   |
         Branch 1                            Branch 2                            Branch 3
   State-Tier & Execution             Business-Capability &                Consistency & Mutex
     Plane Partitioning                Subdomain Partitioning              Boundary Partitioning
```

#### 1.2.1 Branch 1: State-Tier & Execution-Plane Aligned Bounded Contexts
Branch 1 partitions domains directly along the execution runtimes and the Supervised Two-Tier State boundary defined in Section 4.5 of `RFC.md`:
1. `ConversationalAdvisoryContext` (Tier 1 Execution Plane): Governs natural language understanding, virtual barista persona, terroir recommendations, and slot extraction. Runs entirely inside Hermes Agent (`SessionDB`) and Redis ephemeral session keys.
2. `TransactionalLedgerContext` (Tier 2 Execution Plane): Governs order persistence, inventory reservation commits, Google Sheets ledger mutations, and the 60-second cron sweep daemon. Runs in n8n.
3. `PaymentSettlementContext` (Edge & Async Worker Plane): Governs unique code assignment, Cloudflare QRIS generation, ShopeePay/Airpay MIME email ingestion, and bank reference reconciliation.
4. `DocumentFulfillmentContext` (Serverless Edge Plane): Governs PDF compilation on Cloudflare Workers and multi-channel document dispatch via Telegram and SMTP.

- **Strengths**: Matches physical deployment boundaries. Guarantees Zero-Write Ephemeral Buffering because Tier 1 cannot access Tier 2 datastores by design.
- **Trade-offs and Risks**: High domain fragmentation. An "Order" is split across three contexts based on where code runs rather than business meaning. The Ubiquitous Language becomes fragmented because `DRAFT` lives in one context while `PENDING_PAYMENT` lives in another. Feature specifications under `docs/specs/` would reflect infrastructure boundaries rather than user-facing capabilities, increasing cross-context coupling during routine commercial changes.

#### 1.2.2 Branch 2: Business-Capability & Subdomain Aligned Bounded Contexts
Branch 2 partitions domains around commercial business capabilities and roastery operations, independent of underlying software containers:
1. `TerroirAdvisoryCatalogContext` (Core Domain): Governs Mount Argopuro agro-ecological heritage, farmer partnerships, post-harvest fermentation profiles (Artaloka Jember), active catalog discovery, brewing extraction protocols, and the Three-Layer Terroir Defense.
2. `OrderLifecycleContext` (Core Domain): Governs natural language order intake, packaging and grind specification, grinding irreversibility verification, stock reservation, the two-tier order state machine, and the 4-step 30-minute expiry rollback.
3. `SettlementReconciliationContext` (Supporting Domain): Governs nominal disambiguation via unique codes ($k \in [10, 999]$), EMVCo dynamic QRIS transformation, settlement email ingestion, nominal matching, and silent drop anomaly policies.
4. `DocumentFulfillmentContext` (Generic Domain): Governs serverless A4 PDF invoice generation, Telegram document dispatch, and authenticated transactional SMTP relay.

- **Strengths**: High functional cohesion. Ubiquitous Language aligns directly with roastery operations and the business dossier (`rkb-roastery.md`). Feature folders map directly to commercial outcomes.
- **Trade-offs and Risks**: Must enforce the Supervised Two-Tier State separation and Zero-Write Ephemeral Buffering within `OrderLifecycleContext` using internal architectural ports rather than physical context boundaries.

#### 1.2.3 Branch 3: Consistency & Concurrency-Boundary Aligned Bounded Contexts
Branch 3 partitions domains along atomic consistency requirements, distributed lock boundaries, and persistence semantics:
1. `EphemeralDialogueContext`: Eventual consistency, high churn, in-memory session mapping (`session:{telegram_chat_id}`) and SQLite FTS5 dialogue storage.
2. `AtomicReservationMutexContext`: Immediate consistency, Redis Redlock distributed mutexes (`lock:order:{order_id}` and SKU stock locks), atomic Lua scripts for unique codes, and inventory decrement.
3. `PersistentLedgerAuditContext`: Append-only, rate-limited persistence (`Pesanan_B2B` and `Katalog_Kopi` in Google Sheets) governed by a 60 writes/minute quota shield.
4. `EdgeTransformationContext`: Stateless, high-throughput cryptographic and document transformations on Cloudflare Workers (CRC16-CCITT calculation, PDF generation).

- **Strengths**: Optimizes concurrency and quota protection. Isolates distributed locking mechanics from business workflows.
- **Trade-offs and Risks**: Artificial domain boundaries. Domain entities are split across consistency tiers. Business rules such as grinding verification or barista advice become secondary to lock acquisition, making feature delivery disjointed and difficult to trace.

### 1.3 Prioritized Evaluation Matrix
We score each branch on a 1-5 scale against the three prioritized architectural criteria:

| Evaluation Criterion | Weight | Branch 1 (State-Tier) | Branch 2 (Capability) | Branch 3 (Consistency) |
| :--- | :---: | :---: | :---: | :---: |
| **1. State Separation & Invariant Protection** | 40% | 4.8 | 4.6 | 4.7 |
| **2. Clean DDD Isolation & Explicit Adapters** | 30% | 3.5 | 4.8 | 3.2 |
| **3. Ergonomic SDD Folder & Tracer Mapping** | 30% | 3.4 | 4.9 | 2.8 |
| **Weighted Total** | **100%** | **3.99** | **4.75** | **3.68** |

### 1.4 Architectural Decision: Synthesized Hybrid Topology
We adopt **Branch 2 (Business-Capability & Subdomain Alignment)** as the foundational bounded context topology, reinforced with explicit tactical ports from Branch 1 and Branch 3 to govern state tiers and distributed mutex lifecycles.

The ecosystem comprises four Bounded Contexts:
1. `TerroirAdvisoryCatalog` (Core Domain): Governs coffee discovery, flavor profiling, SCA brewing recipes, and origin protection.
2. `OrderLifecycle` (Core Domain): Governs conversational intake, grinding verification, two-tier state progression, and stock reservation.
3. `SettlementReconciliation` (Supporting Domain): Governs unique code allocation, dynamic QRIS generation, and settlement email matching.
4. `DocumentFulfillment` (Generic Domain): Governs PDF invoice rendering and multi-channel transmission.

<img src="../assets/diagrams/proposal-ddd-01-context-map.svg" alt="Proposal DDD 01 Context MAP" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-01-context-map.json`_

```mermaid
flowchart LR
    subgraph CoreDomains ["Core Commercial Domains"]
        TAC["TerroirAdvisoryCatalog<br/>(Core Subdomain)"]
        OLC["OrderLifecycle<br/>(Core Subdomain)"]
    end

    subgraph SupportingDomains ["Supporting & Generic Domains"]
        SRC["SettlementReconciliation<br/>(Supporting Subdomain)"]
        DFC["DocumentFulfillment<br/>(Generic Subdomain)"]
    end

    TAC -->|"Catalog Data"| OLC
    OLC -->|"Request QRIS"| SRC
    SRC -->|"Paid Event"| OLC
    OLC -->|"Send Invoice"| DFC
```

</details>

---

## 2. Independent RFC v0.4.0 Audit & Proposed Minor Amendments

An unguided architectural audit of `RFC.md` (Version `0.4.0`) reveals five subtle discrepancies and concurrency edge cases. We propose concrete, backward-compatible amendments.

### 2.1 Audit Findings Summary

```
+---------------------------------------------------------------------------------------------------+
|                                  RFC v0.4.0 AUDIT FINDINGS                                        |
+-----+-------------------------+-------------------------------------------------------------------+
| Ref | Category                | Identified Anomaly / Latent Edge Case                             |
+-----+-------------------------+-------------------------------------------------------------------+
| A-1 | Concurrency Granularity | Redlock key `lock:order:{order_id}` fails to protect stock races  |
| A-2 | Datastore Sync          | Deserializing JSON blob `cache:katalog_kopi` risks lost updates   |
| A-3 | Schema Contract         | `OrderDraftPayload` is single-SKU; email missing from slot tuple  |
| A-4 | State Machine Enum      | `DELIVERED` & `RELEASED` in table 5.2.1.2 diverge from 5.1.2 enum |
| A-5 | Redundant Read Query    | Section 5.5.3 queries Sheets for collisions, violating Zero-Read  |
+-----+-------------------------+-------------------------------------------------------------------+
```

### 2.2 Detailed Findings & Proposed Amendments

#### 2.2.1 Finding A-1: Distributed Mutex Scope on Inventory Reservation
- **Location**: `RFC.md` Section 3.3.1 and Section 6.5.2.
- **Defect**: The specification states:
  > *"Before evaluating stock availability, decrementing available bean kilograms, or assigning unique code $k$ for `order_id`, the orchestrator MUST acquire a distributed lock in Redis: `SET lock:order:{order_id} {token_uuid} NX PX 10000`"*
  
  Acquiring a lock scoped strictly to `{order_id}` prevents duplicate submissions of the *same* order. However, it does not prevent inventory race conditions across *different* concurrent orders. If Customer A (order `RKB-01`) and Customer B (order `RKB-02`) simultaneously order the last 2 kg of `RKB-ARG-CIKAS`, both acquire their respective order locks concurrently. Both read sufficient stock from cache and both decrement stock, causing overselling of physical micro-lot coffee.
- **Proposed Amendment**: Refine the lock contract to acquire a composite or SKU-level lock during inventory evaluation and decrement:
  ```redis
  SET lock:inventory:{sku} {token_uuid} NX PX 5000
  ```
  The order commit pipeline acquires `lock:inventory:{sku}` before verifying and decrementing stock in Redis, releasing it immediately after the atomic decrement.

#### 2.2.2 Finding A-2: Atomic Inventory Accounting vs. Serialized Cache Overwrite
- **Location**: `RFC.md` Section 3.3, Section 5.1.1, and Section 5.2.1.4 (Step 2).
- **Defect**: Section 3.3 defines `cache:katalog_kopi` as a serialized JSON string with TTL 300s. Section 5.2.1.4 Step 2 instructs the expiry daemon to "atomically increment `stok_tersedia_kg` in both Redis (`cache:katalog_kopi`) and Google Sheets (`Katalog_Kopi`)". Mutating a numeric field inside a serialized JSON string in Redis requires read-modify-write, which is not atomic and introduces lost updates under concurrent checkouts or expiry sweeps.
- **Proposed Amendment**: Maintain real-time stock balances in dedicated Redis numeric keys:
  ```redis
  stock:{sku} -> Decimal String (e.g., "48.50")
  ```
  Inventory reservations and rollbacks execute atomic `HINCRBYFLOAT` or Lua commands against `stock:{sku}`. The serialized catalog JSON blob `cache:katalog_kopi` serves read-only catalog discovery. When an order commits or expires, `stock:{sku}` is updated atomically, and the new balance is synced to Google Sheets during the transactional write.

#### 2.2.3 Finding A-3: Schema Contract Parity (Multi-Item Array & Customer Email)
- **Location**: `RFC.md` Section 5.1.2 vs Section 5.2.2.1.
- **Defect**:
  1. `Pesanan_B2B` column `order_items_json` specifies an array of line items (`[{"sku": ..., "packaging_grams": ...}]`). In contrast, `OrderDraftPayload` in Section 5.2.2.1 defines top-level scalar fields (`sku`, `packaging_grams`, `grind_size`, `quantity`), restricting drafts to a single line item.
  2. Column `customer_email` in `Pesanan_B2B` is marked optional for invoice delivery (US-04), but `ShippingAddress` and `OrderDraftPayload` in Section 5.2.2.1 do not include an email field. The slot extraction tuple $\mathcal{S}$ omits customer email.
- **Proposed Amendment**:
  1. Define `OrderItemPayload` for individual coffee selections and nest an array of `items: list[OrderItemPayload]` inside `OrderDraftPayload`. For single-item retail purchases, the list contains exactly one element.
  2. Add an optional `customer_email: Optional[EmailStr] = None` field to `OrderDraftPayload`, allowing Barista RKB to capture email when the customer requests an email invoice.

#### 2.2.4 Finding A-4: Harmonization of State Machine Transitions and Ledger Enums
- **Location**: `RFC.md` Section 5.1.2 vs Table 5.2.1.2.
- **Defect**: Table 5.2.1.2 defines transition `T-07` as `PAID` $\to$ `DELIVERED` (triggered when PDF is compiled) and `T-10` as `EXPIRED/CANCELLED` $\to$ `RELEASED`. However, Section 5.1.2 lists the allowed enumeration for `Pesanan_B2B.status_pesanan` as strictly:
  `DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`.
  `DELIVERED` and `RELEASED` are not in the datastore schema. Furthermore, physical fulfillment is manual (Non-Goal 2), so marking an order `DELIVERED` upon PDF generation confuses document delivery with bean delivery.
- **Proposed Amendment**:
  1. Keep `status_pesanan` in `Pesanan_B2B` to the five canonical states: `DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, and `EXPIRED`.
  2. Treat `INVOICE_DELIVERED` and `STOCK_RELEASED` as internal Domain Events rather than row-level status values in `Pesanan_B2B`. Add an optional column `invoice_pdf_url` or `waktu_invoice_dikirim` to `Pesanan_B2B` to track digital document dispatch.

#### 2.2.5 Finding A-5: Deprecation of Google Sheets Read for Unique Code Collision Check
- **Location**: `RFC.md` Section 5.5.3 (Collision Check).
- **Defect**: Section 5.5.3 states: "the system MUST query `Pesanan_B2B` for any existing order where: `status_pesanan == 'PENDING_PAYMENT' AND total_tagihan_idr == (subtotal_idr + k)`". This directly contradicts Section 3.4 (Zero-Read Quota Shield and Zero-Write Ephemeral Buffering), which prohibits querying Google Sheets during conversational checkout.
- **Proposed Amendment**: Formally designate the Redis Hash `active_codes:{subtotal_idr}` (populated via the atomic Lua script in Section 3.3.1) as the single source of truth for active unique codes. The Google Sheets read query in Section 5.5.3 is deprecated.

---

## 3. Ubiquitous Language Glossary

This glossary binds agro-ecological terms from `docs/business-context/rkb-roastery.md` with technical concepts from `RFC-RKB-BOT-2026-V1` (`.scratch/prd.md`). Terms are classified by their owning Bounded Context.

```
+---------------------------------------------------------------------------------------------------+
|                                  UBIQUITOUS LANGUAGE DOMAIN MAP                                   |
+---------------------------------+-----------------------------------------------------------------+
| Bounded Context                 | Primary Domain Vocabulary Terms                                 |
+---------------------------------+-----------------------------------------------------------------+
| TerroirAdvisoryCatalog (TAC)    | Java Rengganis, Artaloka, SIAF, Tapai Moka, Brix, SCA Cupping,   |
|                                 | Micro-Lot, Terroir Defense, Out-of-Region Redirection           |
| OrderLifecycle (OLC)            | Order Draft, 4-Slot Tuple, Grinding Irreversibility Advisory,     |
|                                 | Two-Tier State, Zero-Write Buffering, Redlock Mutex, Expiry Sweep |
| SettlementReconciliation (SRC)  | Unique Code Nominal, EMVCo Dynamic QRIS, Tag 01/54/63, CRC16,    |
|                                 | Airpay Settlement MIME, Nominal Reconciliation, Silent Drop     |
| DocumentFulfillment (DFC)       | Serverless Invoice, Zero-Headless PDF, Multi-Channel Relay       |
+---------------------------------+-----------------------------------------------------------------+
```

### 3.1 Agro-Ecological and Terroir Heritage Terms (`TerroirAdvisoryCatalog`)
- **Pegunungan Argopuro Lereng Selatan (*Java Rengganis*)**: The geographic coffee-growing terroir in northern Jember Regency (elevation 1,100–1,400 masl for Arabica; 600–800 masl for Robusta and Liberica) characterized by volcanic andisols and cool night drafts from the Yang Plateau.
- **Artaloka Jember (*Amerta Sangkhara Loka*)**: The in-house experimental post-harvest research division of RKB Roastery. Operates a strict three-part quality code: selective harvesting ($\ge 95\%$ red ripe cherries, $\ge 19^\circ\text{ Brix}$), zero-defect water floatation, and logged anaerobic batch fermentations.
- **Self-Induced Anaerobic Fermentation (SIAF)**: A signature processing protocol where whole cherries or pulped beans ferment in airtight stainless or HDPE tanks equipped with one-way valves for 72–120 hours until pH declines to 3.8–4.2. Produces silky body and stone-fruit acidity (exemplified in SKU `RKB-ARG-CIKAS`).
- **Tapai Moka Fermentation**: An indigenous solid-state fermentation protocol inoculating cherry mucilage with traditional cassava tapai cultures (*Saccharomyces cerevisiae* and *Amylomyces rouxii*). Produces warm fermented sweetness and cocoa notes without unpalatable acetic acidity (exemplified in SKU `RKB-ARG-TAPAI` and `RKB-ROB-TAPAI`).
- **Micro-Lot**: Single-origin coffees traceable to specific farmer community clusters: Batuampar (crisp malic acidity), Tunjungangin (extended mucilage honey), Nonggilap (high Brix sugars for natural/winey), Sumberkembang (mineral-rich herbal/floral), and Slakek (citric heritage Arabica).
- **Three-Layer Terroir Defense**: An architectural guardrail enforcing zero sales of external non-Argopuro beans (Gayo, Toraja, Kintamani, Mandailing) across three computational boundaries: regex pre-hook, prompt invariant, and Pydantic tool schema gating.
- **Mandatory Redirection**: A courteous, educational response structure redirecting customer inquiries for out-of-region coffees toward an Argopuro sensory equivalent.

### 3.2 Commercial & Order Lifecycle Terms (`OrderLifecycle`)
- **Order Draft**: An ephemeral collection of customer purchasing preferences maintained in Tier 1 storage (`SessionDB` and Redis) during natural language dialogue.
- **Mandatory Slot Tuple ($\mathcal{S}$)**: The four required attributes for a valid order: packaging format, calibrated grind size, quantity, and validated delivery address.
- **Grinding Irreversibility Advisory**: A mandatory conversational gate. Because mechanical grinding fractures bean cells and accelerates oxidation, the bot must confirm the customer's intended brewing device before locking an order for ground coffee (`brewing_method_confirmed = true`).
- **Zero-Write Ephemeral Buffering**: The architectural invariant protecting Google Sheets from API quota exhaustion (60 writes/min). Intermediate conversational turns remain in Tier 1 storage; Google Sheets is touched strictly once upon final checkout.
- **Supervised Two-Tier State**: The division separating conversational negotiation (Tier 1: `INIT`, `FAQ_CONSULT`, `DRAFT`) from the authoritative financial ledger (Tier 2: `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`).
- **Redlock Distributed Mutex**: An in-memory distributed lock mechanism in Redis 7.2 preventing race conditions during inventory decrement and checkout.
- **4-Step 30-Minute Expiry Rollback**: A deterministic background routine running every 60 seconds that identifies expired `PENDING_PAYMENT` orders, marks them `EXPIRED`, restores stock to Redis and Google Sheets, releases the unique nominal code, and sends a Telegram re-order prompt.

### 3.3 Financial & Settlement Terms (`SettlementReconciliation`)
- **Unique Code Disambiguation ($k$)**: A 2-digit integer ($10 \le k \le 99$) added to an order subtotal. Allows automated matching of flat merchant QRIS payments without expensive banking webhooks. Dynamically escalates to 3 digits ($100 \le k \le 999$) under high concurrency.
- **Dynamic QRIS (EMVCo MPM)**: Merchant-Presented Mode QR code generated by transforming a static merchant base QR payload: mutating Tag 01 from static (`11`) to dynamic (`12`), injecting Tag 54 with the exact payable amount ($\text{subtotal} + k$), and recomputing Tag 63 CRC16-CCITT with polynomial `0x1021`.
- **Settlement Ingestion Worker**: A serverless edge function receiving ShopeePay/Airpay settlement notification emails via Cloudflare Email Routing, extracting paid nominals and bank reference IDs.
- **Silent Drop Policy**: The security rule requiring unmatched or expired payment notifications to be recorded in audit logs and dropped without altering active order states.

### 3.4 Invoicing & Fulfillment Terms (`DocumentFulfillment`)
- **Serverless PDF Invoice**: A commercial receipt rendered on Cloudflare Workers using `pdf-lib` in under 200 ms, avoiding headless browser memory bloat on the VPS.
- **Multi-Channel Dispatch**: Simultaneous transmission of the invoice PDF to the customer via Telegram `sendDocument` and optional transactional SMTP email with verified SPF/DKIM/DMARC records.

---

## 4. Bounded Context Canvases

### 4.1 Bounded Context 1: Terroir Advisory & Catalog (`TerroirAdvisoryCatalog`)

```
+---------------------------------------------------------------------------------------------------+
| BOUNDED CONTEXT CANVAS: TerroirAdvisoryCatalog                                                    |
+-----------------------------------+---------------------------------------------------------------+
| Strategic Classification          | Core Domain                                                   |
| State Tier Ownership              | Tier 1 (Ephemeral Read & Session Storage)                     |
| Primary Runtime                   | Hermes Agent (:8642) + Redis (cache:katalog_kopi)            |
+-----------------------------------+---------------------------------------------------------------+
| Core Responsibilities:                                                                           |
| 1. Deliver grounded barista consultation adhering to Barista RKB persona.                        |
| 2. Provide SCA manual brewing recipes (V60, Aeropress, Tubruk) based on active catalog items.   |
| 3. Enforce Three-Layer Argopuro Terroir Defense against non-Jember origin requests.               |
| 4. Maintain read-only catalog cache in Redis (TTL: 300s) to shield Google Sheets read quotas.     |
+---------------------------------------------------------------------------------------------------+
| Non-Negotiable Domain Invariants:                                                                 |
| - INV-TAC-01: Zero non-Argopuro coffee SKUs may be offered, recommended, or accepted.             |
| - INV-TAC-02: Recommendations must only reference products with status_aktif == TRUE.             |
| - INV-TAC-03: Catalog inquiries during dialogue must read from Redis, never Google Sheets.        |
+---------------------------------------------------------------------------------------------------+
| Inbound Commands & Queries:       | Published Domain Events:                                      |
| - QueryCatalogProducts            | - TerroirConsultationProvided                                 |
| - GetBrewingRecommendation        | - OutOfRegionOriginAttemptBlocked                             |
| - InvalidateCatalogCache          | - CatalogCacheRefreshed                                       |
+-----------------------------------+---------------------------------------------------------------+
```

### 4.2 Bounded Context 2: Order Lifecycle (`OrderLifecycle`)

```
+---------------------------------------------------------------------------------------------------+
| BOUNDED CONTEXT CANVAS: OrderLifecycle                                                            |
+-----------------------------------+---------------------------------------------------------------+
| Strategic Classification          | Core Domain                                                   |
| State Tier Ownership              | Supervised Hybrid: Tier 1 (Draft) -> Tier 2 (Ledger)          |
| Primary Runtime                   | Hermes Agent (Slot Extraction) + n8n (State Supervision)      |
+-----------------------------------+---------------------------------------------------------------+
| Core Responsibilities:                                                                           |
| 1. Extract and validate mandatory slot tuple S via Pydantic gating.                              |
| 2. Enforce Grinding Irreversibility Advisory gate before checkout.                               |
| 3. Transition order state deterministically from Tier 1 DRAFT to Tier 2 PENDING_PAYMENT.        |
| 4. Atomically commit and release inventory reservations using Redlock.                            |
| 5. Execute 60-second cron sweeps and the 4-step rollback for expired orders.                      |
+---------------------------------------------------------------------------------------------------+
| Non-Negotiable Domain Invariants:                                                                 |
| - INV-OLC-01: Zero-Write Ephemeral Buffering: Google Sheets is written only upon checkout.        |
| - INV-OLC-02: Ground coffee orders require brewing_method_confirmed == true.                      |
| - INV-OLC-03: Stock reservations require Redlock lock:inventory:{sku} acquisition.               |
| - INV-OLC-04: Hermes Agent has zero privilege to mark orders PAID or DELIVERED.                   |
+---------------------------------------------------------------------------------------------------+
| Inbound Commands & Queries:       | Published Domain Events:                                      |
| - UpdateOrderDraftSlot            | - OrderDraftUpdated                                           |
| - ConfirmBrewingMethod            | - OrderSlotsValidated                                         |
| - CommitOrderReservation          | - OrderReservationCreated (PENDING_PAYMENT)                   |
| - SweepExpiredOrders              | - OrderExpired                                                |
| - CancelOrder                     | - StockRestored                                               |
+-----------------------------------+---------------------------------------------------------------+
```

### 4.3 Bounded Context 3: Settlement Reconciliation (`SettlementReconciliation`)

```
+---------------------------------------------------------------------------------------------------+
| BOUNDED CONTEXT CANVAS: SettlementReconciliation                                                  |
+-----------------------------------+---------------------------------------------------------------+
| Strategic Classification          | Supporting Domain                                             |
| State Tier Ownership              | Tier 2 (Deterministic Concurrency & Settlement Ledger)        |
| Primary Runtime                   | Cloudflare Workers (QRIS & Email) + n8n + Redis               |
+-----------------------------------+---------------------------------------------------------------+
| Core Responsibilities:                                                                           |
| 1. Allocate unique nominal code k in [10, 99] (fallback to [100, 999]) via Redis Lua.            |
| 2. Mutate EMVCo QRIS payload (Tag 01, 54, CRC16) via serverless edge worker.                     |
| 3. Ingest ShopeePay/Airpay settlement emails over authenticated Cloudflare Tunnel.                |
| 4. Match exact payment nominals against active PENDING_PAYMENT orders.                            |
| 5. Enforce Silent Drop Policy for unmatched or late payment notifications.                        |
+---------------------------------------------------------------------------------------------------+
| Non-Negotiable Domain Invariants:                                                                 |
| - INV-SRC-01: Unique codes must be allocated via atomic Lua script, never probabilistic LLMs.     |
| - INV-SRC-02: QRIS payloads must conform to EMVCo MPM specifications with valid CRC16.            |
| - INV-SRC-03: Settlement webhooks must carry authenticated X-Settlement-Secret header.           |
| - INV-SRC-04: Only exact nominal matches within 30-minute TTL transition an order to PAID.        |
+---------------------------------------------------------------------------------------------------+
| Inbound Commands & Queries:       | Published Domain Events:                                      |
| - AllocateUniqueCode              | - UniqueCodeAllocated                                         |
| - GenerateDynamicQRIS             | - DynamicQRISGenerated                                        |
| - IngestSettlementEmail           | - SettlementMatched (Transitions Order to PAID)               |
| - ReleaseUniqueCode               | - UnmatchedSettlementDropped                                  |
+-----------------------------------+---------------------------------------------------------------+
```

### 4.4 Bounded Context 4: Document Fulfillment (`DocumentFulfillment`)

```
+---------------------------------------------------------------------------------------------------+
| BOUNDED CONTEXT CANVAS: DocumentFulfillment                                                       |
+-----------------------------------+---------------------------------------------------------------+
| Strategic Classification          | Generic Domain                                                |
| State Tier Ownership              | Tier 2 (Post-Settlement Delivery Plane)                       |
| Primary Runtime                   | Cloudflare Worker (pdf-lib) + Telegram API + SMTP Relay       |
+-----------------------------------+---------------------------------------------------------------+
| Core Responsibilities:                                                                           |
| 1. Compile commercial A4 PDF invoices using pdf-lib in under 200 ms.                              |
| 2. Dispatch invoice documents to Telegram chat via sendDocument.                                 |
| 3. Relay invoice emails to customer email addresses via authenticated SMTP (SPF/DKIM/DMARC).     |
| 4. Protect compute host memory by offloading PDF compilation to serverless edge workers.          |
+---------------------------------------------------------------------------------------------------+
| Non-Negotiable Domain Invariants:                                                                 |
| - INV-DFC-01: Invoices must only be compiled for orders verified as PAID.                         |
| - INV-DFC-02: PDF generation must not invoke headless browser processes on the VPS.              |
| - INV-DFC-03: Email delivery requires strict SPF/DKIM/DMARC alignment.                            |
+---------------------------------------------------------------------------------------------------+
| Inbound Commands & Queries:       | Published Domain Events:                                      |
| - RenderInvoicePDF                | - InvoiceCompiled                                             |
| - DispatchInvoiceTelegram         | - InvoiceTelegramDelivered                                    |
| - DispatchInvoiceEmail            | - InvoiceEmailDelivered                                       |
+-----------------------------------+---------------------------------------------------------------+
```

---

## 5. Tactical Domain Models

### 5.1 Tactical Model: `TerroirAdvisoryCatalog`

<img src="../assets/diagrams/proposal-ddd-02-catalog-aggregate.svg" alt="Proposal DDD 02 Catalog Aggregate" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-02-catalog-aggregate.json`_

```mermaid
classDiagram
    class TerroirProduct {
        +SKU sku
        +String nama_produk
        +CoffeeCategory kategori
        +ProcessMethod proses_pasca_panen
        +Decimal cupping_score
        +List~String~ tasting_notes
        +List~BrewMethod~ rekomendasi_seduh
        +PriceSchedule harga
        +Decimal stok_tersedia_kg
        +Boolean status_aktif
        +isAvailable() Boolean
    }

    class TerroirOrigin {
        +String region_name
        +String elevation_range
        +MicroLot micro_lot
        +String soil_type
    }

    class BrewingRecipe {
        +BrewMethod method
        +Integer coffee_grams
        +Integer water_ml
        +Integer temp_celsius
        +String ratio
        +String grind_profile
        +List~PourScheduleItem~ pouring_schedule
    }

    TerroirProduct "1" *-- "1" TerroirOrigin
    TerroirProduct "1" ..> "0..*" BrewingRecipe
```

</details>

#### 5.1.1 Aggregates and Entities
- **`TerroirProduct` (Aggregate Root)**: Represents an active Mount Argopuro coffee item in the catalog.
  - Entities & Value Objects: `SKU`, `ProductName`, `CoffeeCategory` (`Arabika`, `Robusta`, `Blend`, `Assorted`), `ProcessMethod` (`SIAF Anaerobic`, `Tapai Moka`, `Winey`, `Honey`, `Fullwash`), `CuppingScore` ($0.0 \le s \le 100.0$), `PriceSchedule` (100g, 200g, 1kg IDR), `StockKg`, `ActiveStatus`.
- **`BrewingRecipe` (Entity)**: Calibrated brewing guidelines for specific devices (V60 Pour Over, Aeropress Inverted, Kopi Tubruk Tradisional).

#### 5.1.2 Value Objects & Pydantic Contracts
```python
from typing import Literal, Optional
from pydantic import BaseModel, Field

class TerroirProductVO(BaseModel):
    sku: str = Field(..., pattern=r"^RKB-[A-Z0-9]{3,5}-[A-Z0-9]{3,6}$")
    nama_produk: str
    kategori: Literal["Arabika", "Robusta", "Blend", "Assorted"]
    proses_pasca_panen: str
    cupping_score: Optional[float] = Field(None, ge=0.0, le=100.0)
    tasting_notes: list[str]
    rekomendasi_seduh: list[str]
    harga_100g_idr: int = Field(..., gt=0)
    harga_200g_idr: int = Field(..., gt=0)
    harga_1kg_idr: int = Field(..., gt=0)
    stok_tersedia_kg: float = Field(..., ge=0.0)
    status_aktif: bool

class OutOfRegionQuery(BaseModel):
    raw_query: str
    detected_token: str
    target_argopuro_sku: str
    redirection_narrative: str
```

#### 5.1.3 Domain Services
- **`TerroirDefenseService`**: Executes the Three-Layer Terroir Defense:
  - Layer 1: Evaluates inbound text against external origin tokens (`\b(gayo|toraja|kintamani|mandailing|...)\b`).
  - Layer 2: Applies sensory mapping rules to recommend Argopuro equivalents.
  - Layer 3: Rejects tool calls attempting to pass prohibited origin tokens to order drafts.
- **`CatalogCacheService`**: Manages the Redis in-memory cache `cache:katalog_kopi` (TTL: 300s) and handles invalidation hooks.

---

### 5.2 Tactical Model: `OrderLifecycle`

<img src="../assets/diagrams/proposal-ddd-03-order-aggregate.svg" alt="Proposal DDD 03 Order Aggregate" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-03-order-aggregate.json`_

```mermaid
classDiagram
    class OrderReservation {
        +OrderID order_id
        +TelegramChatID telegram_chat_id
        +CustomerContact customer
        +List~OrderItem~ items
        +Decimal total_kuantitas_kg
        +Integer subtotal_idr
        +Integer kode_unik
        +Integer total_tagihan_idr
        +OrderStatus status_pesanan
        +DateTime waktu_dibuat
        +DateTime waktu_kedaluwarsa
        +DateTime waktu_dibayar
        +commit()
        +cancel()
        +expire()
    }

    class OrderItem {
        +SKU sku
        +PackagingFormat packaging_grams
        +GrindSize grind_size
        +Integer quantity
        +Integer unit_price_idr
        +Boolean brewing_method_confirmed
    }

    class CustomerContact {
        +String customer_name
        +String customer_phone
        +String customer_email
        +ShippingAddress shipping_address
    }

    OrderReservation "1" *-- "1..*" OrderItem
    OrderReservation "1" *-- "1" CustomerContact
```

</details>

#### 5.2.1 Aggregates and Entities
- **`OrderDraft` (Tier 1 Aggregate Root)**: Ephemeral conversational aggregate stored in Hermes `SessionDB` and Redis `session:{telegram_chat_id}`.
- **`OrderReservation` (Tier 2 Aggregate Root)**: Authoritative commercial order record stored in Google Sheets `Pesanan_B2B`.
  - Invariants: Must possess valid `order_id`, non-empty line items, positive total quantity, matching unique code, and expiration timestamp ($\text{waktu\_dibuat} + 30\text{ min}$).
- **`OrderItem` (Entity)**: Individual product selection with SKU, packaging tier, grind size, quantity, and brewing confirmation.

#### 5.2.2 Value Objects & Pydantic Contracts
```python
from typing import Optional, Literal
from pydantic import BaseModel, Field, EmailStr, field_validator, ValidationInfo

class ShippingAddressVO(BaseModel):
    recipient_name: str = Field(..., min_length=2, max_length=60)
    phone_number: str = Field(..., pattern=r"^(?:\+62|62|08)[0-9]{8,13}$")
    address_text: str = Field(..., min_length=10, max_length=250)
    city: str = Field(..., min_length=3, max_length=50)
    postal_code: str = Field(..., pattern=r"^[0-9]{5}$")

class OrderItemPayload(BaseModel):
    sku: Literal[
        "RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY",
        "RKB-ARG-HONEY", "RKB-ARG-FWASH", "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG", "RKB-DRP-ASSORT"
    ]
    packaging_grams: Literal["100g", "200g", "1kg"]
    grind_size: Literal["Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"]
    quantity: int = Field(..., gt=0, le=50)
    brewing_method_confirmed: bool = Field(False)

    @field_validator("brewing_method_confirmed")
    def verify_grind_irreversibility(cls, v: bool, info: ValidationInfo) -> bool:
        grind = info.data.get("grind_size")
        if grind and grind != "Biji Utuh" and not v:
            raise ValueError(
                "Pemesanan kopi bubuk wajib menyertakan konfirmasi metode seduh "
                "(brewing_method_confirmed=True)."
            )
        return v

class OrderDraftPayload(BaseModel):
    items: list[OrderItemPayload] = Field(..., min_length=1)
    customer_email: Optional[EmailStr] = None
    shipping_address: Optional[ShippingAddressVO] = None
```

#### 5.2.3 Order Lifecycle State Machine (`T-01` to `T-10`)

<img src="../assets/diagrams/proposal-ddd-04-order-state-machine.svg" alt="Proposal DDD 04 Order State Machine" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-04-order-state-machine.json`_

```mermaid
stateDiagram-v2
    [*] --> INIT

    state "Tier 1: Ephemeral" as Tier1 {
        INIT --> FAQ_CONSULT : T-01 Consult
        INIT --> DRAFT : T-02 Order
        FAQ_CONSULT --> DRAFT : T-03 Pick SKU
        DRAFT --> DRAFT : T-04 Edit Slot
    }

    state "Tier 2: Ledger" as Tier2 {
        DRAFT --> PENDING_PAYMENT : T-05 Reserve
        PENDING_PAYMENT --> PAID : T-06 Settled
        PAID --> PAID : T-07 Invoiced
        PENDING_PAYMENT --> EXPIRED : T-08 Timeout
        PENDING_PAYMENT --> CANCELLED : T-09 Cancel
        EXPIRED --> [*] : T-10 Rollback
        CANCELLED --> [*] : T-10 Rollback
    }
```

</details>

##### State Transition Execution Matrix

| Trans ID | Current State | Target State | Triggering Event | Guard Condition | Executing Actor | Datastore Location |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **T-01** | `INIT` | `FAQ_CONSULT` | Customer chat | Intent = `CONSULTATION` / `TERROIR_INQUIRY` | Hermes Agent | `SessionDB` |
| **T-02** | `INIT` | `DRAFT` | Customer chat | Intent = `ORDER_COFFEE` | Hermes Agent | `SessionDB` |
| **T-03** | `FAQ_CONSULT` | `DRAFT` | Customer chat | Customer selects recommended SKU | Hermes Agent | `SessionDB` |
| **T-04** | `DRAFT` | `DRAFT` | Incomplete slots | Missing slot or unconfirmed grind | Hermes Agent | `SessionDB` & Redis |
| **T-05** | `DRAFT` | `PENDING_PAYMENT` | Checkout confirm | All slots valid, grind confirmed, Redlock acquired | Orchestrator (n8n) | Google Sheets & Redis |
| **T-06** | `PENDING_PAYMENT` | `PAID` | Settlement email | Valid `X-Settlement-Secret`, exact nominal match | Email Worker $\to$ n8n | Google Sheets (`Pesanan_B2B`) |
| **T-07** | `PAID` | `PAID` (Invoiced) | PDF compiled | Invoice rendered; dispatches Telegram & SMTP | Orchestrator (n8n) | Google Sheets (Record timestamp) |
| **T-08** | `PENDING_PAYMENT` | `EXPIRED` | 60s cron sweep | `waktu_kedaluwarsa <= NOW()` | Expiry Daemon (n8n) | Google Sheets & Redis |
| **T-09** | `PENDING_PAYMENT` | `CANCELLED` | User abort | Button callback `btn_cancel_order` | Orchestrator (n8n) | Google Sheets & Redis |
| **T-10** | `EXPIRED` / `CANCEL` | Finalized | Expiry/Cancel | Stock restored (+qty), unique code deleted | Orchestrator (n8n) | Google Sheets & Redis |

---

### 5.3 Tactical Model: `SettlementReconciliation`

<img src="../assets/diagrams/proposal-ddd-05-settlement-aggregate.svg" alt="Proposal DDD 05 Settlement Aggregate" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-05-settlement-aggregate.json`_

```mermaid
classDiagram
    class SettlementTransaction {
        +String settlement_ref_id
        +Integer amount_paid
        +DateTime settlement_timestamp
        +SettlementStatus status
        +matchOrder(OrderReservation order) Boolean
    }

    class DynamicQRIS {
        +OrderID order_id
        +Integer total_bill_idr
        +String emvco_string
        +String qr_image_data_uri
        +DateTime expires_at
    }

    SettlementTransaction ..> DynamicQRIS : matches nominal
```

</details>

#### 5.3.1 Aggregates and Domain Services
- **`DynamicQRIS` (Aggregate Root)**: The mutated EMVCo merchant payload containing Tag 01 mutation (`12`), Tag 54 injection (`total_bill_idr`), and Tag 63 CRC16 calculation (`0x1021`).
- **`SettlementTransaction` (Entity)**: Ingested Airpay payment notification.
- **`UniqueCodeAllocationService`**: Executes atomic Redis Lua script against `active_codes:{subtotal_idr}` to claim the lowest available code $k \in [10, 99]$ (escalating to $[100, 999]$).
- **`SettlementReconciliationService`**: Compares inbound settlement amounts against open `PENDING_PAYMENT` orders. Executes the Silent Drop Policy when payments do not match active orders.

---

### 5.4 Tactical Model: `DocumentFulfillment`

<img src="../assets/diagrams/proposal-ddd-06-invoice-aggregate.svg" alt="Proposal DDD 06 Invoice Aggregate" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-06-invoice-aggregate.json`_

```mermaid
classDiagram
    class CommercialInvoice {
        +String invoice_number
        +OrderID order_id
        +DateTime payment_timestamp
        +String settlement_ref_id
        +CustomerDetails customer
        +List~InvoiceLineItem~ line_items
        +Integer subtotal_idr
        +Integer unique_code
        +Integer total_paid_idr
        +renderPDF() BinaryStream
    }

    class InvoiceLineItem {
        +String sku
        +String product_name
        +String packaging
        +String grind_size
        +Integer quantity
        +Integer unit_price
        +Integer line_total
    }

    CommercialInvoice "1" *-- "1..*" InvoiceLineItem
```

</details>

#### 5.4.1 Aggregates and Domain Services
- **`CommercialInvoice` (Aggregate Root)**: The structured billing document compiled into an A4 PDF via `pdf-lib`.
- **`MultiChannelDeliveryService`**: Dispatches the rendered PDF to Telegram (`sendDocument`) and executes transactional SMTP transmission (via Resend or Brevo) when customer email is provided.

---

## 6. Context Map & Integration Topology

### 6.1 Strategic Relationship Classifications

<img src="../assets/diagrams/proposal-ddd-07-two-tier-sequence.svg" alt="Proposal DDD 07 TWO Tier Sequence" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-07-two-tier-sequence.json`_

```mermaid
flowchart LR
    subgraph ExternalIngress ["External Ingress"]
        TG["Telegram Bot API"]
        Shopee["Shopee Settlement"]
    end

    subgraph OrchestrationBoundary ["n8n Orchestrator"]
        N8N["n8n Engine"]
        Redis["Redis 7.2"]
    end

    subgraph CognitiveBoundary ["Cognitive Co-Processor"]
        Hermes["Hermes Agent (:8642)"]
    end

    subgraph EdgeServices ["Cloudflare Workers & SSOT"]
        CFWorkers["CF Workers<br/>(QRIS / Email / PDF)"]
        GSheets["Google Sheets<br/>(SSOT)"]
    end

    TG -->|"Conformist"| N8N
    Shopee -->|"Cust-Supplier"| CFWorkers
    CFWorkers -->|"ACL Secret"| N8N

    N8N <-->|"Open Host/ACL"| Hermes
    N8N <-->|"Shared Redis"| Redis
    N8N -->|"Cust-Supplier"| CFWorkers
    N8N -->|"Pub Language"| GSheets
```

</details>

### 6.2 Explicit Integration Patterns

1. **Telegram Bot API $\to$ `OrderLifecycle` (Conformist)**:
   n8n conforms to the Telegram Bot API webhook structure, verifying incoming `update_id` against a 15-minute deduplication cache in Redis.
2. **Hermes Agent $\leftrightarrow$ `OrderLifecycle` (Anti-Corruption Layer & Open Host Service)**:
   Hermes Agent acts as an internal co-processor. The interface uses standard OpenAI Chat Completions wire format (`POST /v1/chat/completions`). The Pydantic schema validator operates as an Anti-Corruption Layer (ACL), ensuring probabilistic LLM outputs conform to domain slot types before updating drafts.
3. **`OrderLifecycle` $\to$ `SettlementReconciliation` (Customer-Supplier)**:
   `OrderLifecycle` requests a dynamic QRIS payload from `SettlementReconciliation` upon checkout confirmation. `SettlementReconciliation` publishes the `SettlementMatched` event to trigger order payment completion.
4. **`SettlementReconciliation` $\to$ Cloudflare Email Worker (Anti-Corruption Layer)**:
   The Cloudflare Email Worker transforms raw MIME email streams into structured JSON (`amount_paid`, `settlement_ref_id`), authenticated at n8n via the shared secret `X-Settlement-Secret`.
5. **`OrderLifecycle` $\to$ `DocumentFulfillment` (Customer-Supplier)**:
   Once an order transitions to `PAID`, `OrderLifecycle` supplies order attributes to `DocumentFulfillment` to trigger PDF compilation and multi-channel dispatch.
6. **`OrderLifecycle` $\to$ Google Sheets (`Pesanan_B2B`) (Published Language & Quota Shield)**:
   Google Sheets serves as an external persistence adapter. Zero-Write Ephemeral Buffering acts as an egress rate-limit shield, restricting write mutations to a single commit per finalized checkout.

---

## 7. SDD Directory Blueprint & Full Requirement Traceability Matrix

### 7.1 Two-Phase SDD Hierarchical Directory Blueprint

To support vertical tracer-bullet delivery while preventing documentation pollution, specifications and implementation tasks progress through two decoupled lifecycle environments, as governed by `.agents/rules/sdd-lifecycle-governance.md` (`zerog-kit` + `sdd/cli.ts`):

```text
===================================================================================
Phase 1: In-Flight & Ongoing Staging (.scratch/<feature-slug>/)
Active development workspace for autonomous subagents and task coordination
(Note: RSH-*.md and GRILL-*.md stay quarantined in Session Brain only)
===================================================================================
.scratch/
├── prd.md                             # Product PRD (RFC-RKB-BOT-2026-V1, status: draft)
├── <feature-slug>/
│   ├── spec.draft.md                  # Working draft using delta requirement grammar
│   ├── dossiers/                      # Context-shielding architectural schemas
│   │   └── TECH-<feature-slug>.md     # Wire contracts, schemas & state machine
│   └── issues/                        # Atomic DAG tickets (numbered BOT-01, BOT-02, ...)
│       ├── BOT-01-<task-slug>.md      # Atomic ticket with Blocked by: dependencies
│       └── BOT-02-<task-slug>.md      # Evaluated by `sdd/cli.ts frontier`

                                  |
                                  | ./bin/zerog graduate <slug> <bounded-context>
                                  | (Enforces 100% resolved tickets, green test suite,
                                  |  and Scenario Loss Guard against regression)
                                  v

===================================================================================
Phase 2: Graduated Living Specifications (docs/specs/<bounded-context>/<feature-slug>/)
Permanent, version-controlled Single Source of Truth for verified capabilities
===================================================================================
docs/specs/
├── terroir-advisory-catalog/
│   ├── catalog-discovery/
│   │   ├── spec.md                    # Living specification (status: living, v1.0.0+)
│   │   └── dossiers/                  # Relocated reference schemas (TECH-*)
│   ├── brewing-consultation/
│   └── terroir-defense/
├── order-lifecycle/
│   ├── conversational-intake/
│   ├── inventory-reservation/
│   └── expiry-rollback/
├── settlement-reconciliation/
│   ├── unique-code-allocation/
│   ├── dynamic-qris/
│   └── settlement-matching/
└── document-fulfillment/
    ├── pdf-compilation/
    └── multi-channel-delivery/

* Note: The .scratch/<feature-slug>/ directory and its ephemeral tickets are permanently
  pruned upon successful graduation, eliminating context bloat.
```

### 7.2 Full User Story Traceability Matrix (100% Coverage)

| User Story ID | Title & Summary | Owning Bounded Context | Target Feature Slug | Permanent Living Spec Path |
| :---: | :--- | :--- | :--- | :--- |
| **US-01** | Conversational Ordering with Packaging & Grind Disambiguation | `OrderLifecycle` | `conversational-intake` | `docs/specs/order-lifecycle/conversational-intake/spec.md` |
| **US-02** | Instant Dynamic QRIS Generation & Automated Settlement | `SettlementReconciliation` | `dynamic-qris` | `docs/specs/settlement-reconciliation/dynamic-qris/spec.md` |
| **US-03** | Terroir-Grounded Virtual Barista Consultation | `TerroirAdvisoryCatalog` | `brewing-consultation` | `docs/specs/terroir-advisory-catalog/brewing-consultation/spec.md` |
| **US-04** | Serverless Multi-Channel Digital Invoicing | `DocumentFulfillment` | `multi-channel-delivery` | `docs/specs/document-fulfillment/multi-channel-delivery/spec.md` |
| **US-05** | Konsultasi Seduh & Karakteristik Rasa Multi-Turn | `TerroirAdvisoryCatalog` | `brewing-consultation` | `docs/specs/terroir-advisory-catalog/brewing-consultation/spec.md` |
| **US-06** | Notifikasi Proaktif Kedaluwarsa & One-Click Re-Order | `OrderLifecycle` | `expiry-rollback` | `docs/specs/order-lifecycle/expiry-rollback/spec.md` |
| **US-07** | Real-Time Operational Inventory Management | `OrderLifecycle` | `inventory-reservation` | `docs/specs/order-lifecycle/inventory-reservation/spec.md` |

### 7.3 Full Normative Requirement Traceability Matrix (100% Coverage)

| Requirement ID | Standard Level | Core Technical Contract | Owning Bounded Context | Target Feature Slug |
| :---: | :---: | :--- | :--- | :--- |
| `REQ-SEC-01` | **MUST** | Host drops 100% unsolicited inbound traffic; ingress solely via Cloudflare Tunnel. | `OrderLifecycle` (Ingress Edge) | `conversational-intake` |
| `REQ-SEC-02` | **MUST NOT** | Secrets, keys, and tokens committed to version control. | *Cross-Cutting Security* | All context folders (CI/Pre-commit) |
| `REQ-ING-01` | **MUST** | Ingress webhook returns HTTP 200 OK $< 1,000\text{ ms}$; drops duplicate `update_id`. | `OrderLifecycle` | `conversational-intake` |
| `REQ-DST-01` | **MUST** | Missing required slots trigger interactive buttons; no unconfirmed defaults. | `OrderLifecycle` | `conversational-intake` |
| `REQ-DST-02` | **MUST** | Grinding irreversibility verification advisory prior to order lock. | `OrderLifecycle` | `conversational-intake` |
| `REQ-RAG-01` | **MUST** | Advisory model strictly grounded in active catalog items (`status_aktif == TRUE`). | `TerroirAdvisoryCatalog` | `catalog-discovery` |
| `REQ-RAG-02` | **MUST NOT** | Advisory model recommends non-RKB origins (Gayo, Toraja, Kintamani, etc.). | `TerroirAdvisoryCatalog` | `terroir-defense` |
| `REQ-QRIS-01` | **MUST** | Dynamic QRIS worker mutates Tag 01 from `11` to `12` in compliance with EMVCo MPM. | `SettlementReconciliation` | `dynamic-qris` |
| `REQ-QRIS-02` | **MUST** | Tag 54 transaction amount formatting and exact character length subfield calculation. | `SettlementReconciliation` | `dynamic-qris` |
| `REQ-QRIS-03` | **MUST** | Tag 63 CRC16-CCITT polynomial `0x1021` checksum recomputation. | `SettlementReconciliation` | `dynamic-qris` |
| `REQ-QRIS-04` | **MUST** | Dynamic QRIS Cloudflare Worker API interface (`POST /qris/generate`) enforces auth & SLA. | `SettlementReconciliation` | `dynamic-qris` |
| `REQ-QRIS-05` | **MUST** | Allocate 2-digit unique code ($10 \le k \le 99$) with dynamic fallback to 3 digits. | `SettlementReconciliation` | `unique-code-allocation` |
| `REQ-QRIS-06` | **MUST** | Soft stock reservation commits on `PENDING_PAYMENT` and releases upon 30-min expiry. | `OrderLifecycle` | `inventory-reservation` |
| `REQ-QRIS-07` | **MUST** | Match exact nominal against active `PENDING_PAYMENT` orders; mutate state to `PAID`. | `SettlementReconciliation` | `settlement-matching` |
| `REQ-QRIS-08` | **MUST** | Unmatched settlement payments or payments outside 30-min TTL are silently dropped. | `SettlementReconciliation` | `settlement-matching` |
| `REQ-QRIS-09` | **MUST** | Serverless PDF invoice rendering via `pdf-lib` in $< 200\text{ ms}$ and multi-channel delivery. | `DocumentFulfillment` | `pdf-compilation` |
| `REQ-AGENT-01` | **MUST** | Deploy Hermes Agent strictly as internal cognitive co-processor (`http://hermes:8642`). | `TerroirAdvisoryCatalog` | `brewing-consultation` |
| `REQ-AGENT-02` | **MUST** | Enforce Supervised Two-Tier State Separation & Zero-Write Ephemeral Buffering. | `OrderLifecycle` | `conversational-intake` |
| `REQ-FAILOVER-01` | **MUST** | Enforce Three-Tier Multi-Provider Circuit Breaker (Hermes $\to$ Gemini $\to$ Keyboards). | `OrderLifecycle` | `conversational-intake` |
| `REQ-ROUTER-01` | **MUST** | Enforce uniform OpenAI Chat Completions wire format (`POST /v1/chat/completions`). | `TerroirAdvisoryCatalog` | `brewing-consultation` |
| `REQ-ORIGIN-01` | **MUST** | Enforce Three-Layer Mount Argopuro Terroir Defense with 100% rejection rate. | `TerroirAdvisoryCatalog` | `terroir-defense` |
| `REQ-EXPIRY-01` | **MUST** | Scheduled 60s cron sweep detects expired orders and executes 4-step rollback. | `OrderLifecycle` | `expiry-rollback` |

---

## 8. Recommended Tracer-Bullet Execution Roadmap

In Spec-Driven Development, a "tracer bullet" is a complete, minimal, end-to-end slice cutting vertically through all architectural layers. It validates integration plumbing before horizontal feature elaboration begins.

<img src="../assets/diagrams/proposal-ddd-08-sdd-lifecycle.svg" alt="Proposal DDD 08 SDD Lifecycle" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/proposal-ddd-08-sdd-lifecycle.json`_

```mermaid
flowchart LR
    TB1["Tracer Bullet #1<br/>E2E Spine"]
    TB2["Tracer Bullet #2<br/>Terroir Defense"]
    TB3["Tracer Bullet #3<br/>Expiry Rollback"]
    TB4["Tracer Bullet #4<br/>Circuit Breaker"]
    TB5["Tracer Bullet #5<br/>PDF & SMTP"]

    TB1 --> TB2
    TB1 --> TB3
    TB1 --> TB4
    TB1 --> TB5
```

</details>

### 8.1 Tracer Bullet #1: The Thin-Slice Checkout & Settlement Plumbing (Core Milestone)
The initial tracer bullet implements the thinnest viable path through all four Bounded Contexts. It establishes and verifies the core infrastructure plumbing:

1. **Ingress Slice (`OrderLifecycle`)**:
   - Ingest Telegram message `"Pesan 1 bungkus Arabika Cikasur 200g giling sedang ke Jl. Sriti 138 Jember"` via Cloudflare Tunnel into n8n.
   - Return immediate `HTTP 200 OK` ($< 50\text{ ms}$) and dispatch Telegram typing action.
2. **Cognitive Co-Processing Slice (`TerroirAdvisoryCatalog`)**:
   - Delegate turn to Hermes Agent (`http://hermes:8642/v1/chat/completions`).
   - Extract `OrderDraftPayload` with `brewing_method_confirmed = true`.
3. **Reservation & Concurrency Slice (`OrderLifecycle`)**:
   - Acquire Redlock mutex `lock:inventory:RKB-ARG-CIKAS` and verify stock in Redis.
   - Allocate unique code $k \in [10, 99]$ via Redis Lua script.
   - Append order row to Google Sheets `Pesanan_B2B` with status `PENDING_PAYMENT` (executing the single write allowed under Zero-Write Ephemeral Buffering).
4. **Dynamic Settlement Slice (`SettlementReconciliation`)**:
   - Invoke Cloudflare QRIS Edge Worker (`POST /qris/generate`).
   - Deliver dynamic QRIS image and nominal summary to customer's Telegram chat.
5. **Reconciliation & Invoicing Slice (`SettlementReconciliation` & `DocumentFulfillment`)**:
   - Ingest mock settlement webhook with matching paid nominal.
   - Transition order status in `Pesanan_B2B` to `PAID`.
   - Compile PDF invoice via Cloudflare Worker (`POST /invoice/generate`) and deliver via Telegram `sendDocument`.

*Exit Criteria for Tracer Bullet #1*: An automated test script executes this entire cycle from simulated webhook to PDF receipt in under 4 seconds with zero manual database or container interventions.

### 8.2 Subsequent Vertical Tracer Bullets
Once the plumbing is proven in Tracer Bullet #1, development proceeds to vertical feature slices in dependency order:

- **Tracer Bullet #2: Three-Layer Terroir Defense & Barista Advisory**:
  - Focus: Feature `terroir-defense` and `brewing-consultation` under `terroir-advisory-catalog`.
  - Implements the regex pre-hook interceptor, system prompt flavor redirection matrix, and Pydantic tool-gating rejection.
- **Tracer Bullet #3: 4-Step 30-Minute Expiry Rollback & Interactive Re-Order UX**:
  - Focus: Feature `expiry-rollback` under `order-lifecycle`.
  - Implements the 60-second cron daemon in n8n, atomic inventory restoration (+qty) in Redis and Google Sheets, unique code deallocation, and Telegram one-click re-order keyboard.
- **Tracer Bullet #4: High-Availability Three-Tier Circuit Breaker**:
  - Focus: Feature `conversational-intake` under `order-lifecycle`.
  - Implements failure counter $C_{\text{fail}}$ in Redis, warm failover to Google Gemini 3.8 Flash, and deterministic cold fallback to Telegram inline keyboards.
- **Tracer Bullet #5: Multi-Channel Document Fulfillment & Authenticated SMTP Relay**:
  - Focus: Feature `multi-channel-delivery` under `document-fulfillment`.
  - Implements transactional SMTP dispatch with DKIM/SPF verification and delivery error handling.

### 8.3 Operational Hand-off to Spec-Driven Development via `./bin/zerog` & `sdd/cli.ts`

Autonomous agents and engineering contributors must execute feature delivery strictly using `./bin/zerog` and `bun run .agents/scripts/sdd/cli.ts` (`bin/rkb`, `tools/rkb-cli/`, and `dossiers/RSH-*.md` are retired per `AGENTS.md`):

1. **Feature Scaffolding**:
   Initialize in-flight staging under `.scratch/<feature-slug>/`:
   ```bash
   ./bin/zerog feature new <feature-slug> --context=<bounded-context>
   ```
2. **Context-Shielding Dossier Creation**:
   Scaffold technical wire schemas (`TECH-XXX`); keep `RSH-*.md` and `GRILL-*.md` strictly in Session Brain:
   ```bash
   ./bin/zerog dossier new tech <feature-slug> "<Title>"
   ```
3. **Atomic Task Ticket Decomposition**:
   Create granular, DAG-linked tickets with canonical triage labels:
   ```bash
   ./bin/zerog ticket new <feature-slug> 1 "<Title>" --status=ready-for-agent
   ./bin/zerog ticket new <feature-slug> 2 "<Title>" --blocked-by=BOT-01 --status=ready-for-agent
   ```
4. **Autonomous Implementer Dispatch & Leases**:
   Validate the workspace, query the unblocked ticket frontier, and manage execution leases:
   ```bash
   bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json
   bun run .agents/scripts/sdd/cli.ts frontier --feature <feature-slug> --json
   bun run .agents/scripts/sdd/cli.ts lease grant --ticket BOT-01 --scope <paths>
   ```
5. **Implementation, Verification, & Mutation**:
   Execute TDD, run unit test suites, revoke the lease, and resolve tickets:
   ```bash
   bun run .agents/scripts/sdd/cli.ts lease revoke --ticket BOT-01
   ./bin/zerog ticket resolve <feature-slug> BOT-01-<task-slug>
   ```
6. **Feature Graduation to Living Documentation**:
   Once all tickets are resolved and test suites pass, graduate the feature:
   ```bash
   ./bin/zerog graduate <feature-slug> <bounded-context>
   ```
   The graduation engine validates zero open tickets, enforces the Scenario Loss Guard against regression, updates frontmatter to `status: living`, increments version metadata, moves `TECH-*` dossiers, and prunes `.scratch/<feature-slug>/`.

---
*End of Domain Design Proposal.*
