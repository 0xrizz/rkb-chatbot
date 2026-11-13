# RKB Roastery RFC Refactor & Business Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish a canonical, reusable engineering documentation framework for the RKB Roastery Telegram Chatbot by researching and authoring a standardized RFC template (`docs/template/RFC.template.md`), compiling an authentic Business Context Dossier (`docs/business-context/rkb-roastery.md`), and refactoring `docs/RFC.md` to 100% conform to the 8-section PRD + RFC 2119/8174 standard featuring dynamic QRIS (EMVCo) and collision-aware 2-digit unique code allocation.

**Architecture:** A three-tier decoupled documentation architecture:
1. `docs/template/RFC.template.md`: Canonical boilerplate & inline guide for all software RFCs in this project.
2. `docs/business-context/rkb-roastery.md`: Living business domain dossier, brand voice guidelines, and catalog seed SSOT.
3. `docs/RFC.md`: Normative technical system specification specifying Google Sheets schemas, dialogue state machines, Cloudflare Worker EMVCo QRIS generation (`POST /qris/generate`), and Airpay settlement reconciliation.

**Tech Stack:** Markdown (IETF RFC 2119 / RFC 8174 standard conventions), EMVCo QR Code Specification, Telegram Bot API, self-hosted n8n, Cloudflare Workers & Cloudflare Tunnel, Google Sheets API, Google Gemini API (Structured Outputs).

**Spec:** [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md)

## Global Constraints

- Technical RFC must remain strictly decoupled from marketing and commercial narratives; business specifics are governed solely in `docs/business-context/rkb-roastery.md`.
- Legal entity name must strictly be `RKB Roastery` (unincorporated UMKM, no PT or CV suffix).
- All normative keywords (MUST, MUST NOT, REQUIRED, SHALL, SHOULD, MAY) must be capitalized per RFC 2119 and RFC 8174.
- Dynamic QRIS generation must mutate static QRIS via EMVCo standards (Tag 01 -> 12, Tag 54 transaction amount, Tag 63 CRC16-CCITT).
- Unique code allocation must default to 2 digits ($10 \le k \le 99$) with dynamic fallback to 3 digits ($100 \le k \le 999$) upon high concurrency.
- Inbound VPS ports 80, 443, and 5678 must remain 100% blocked from public internet, routing solely through Cloudflare Tunnel.
- `docs/RFC.md` section structure must conform 100% to `docs/template/RFC.template.md`.

## Review Focus

1. **Tag 54 EMVCo String Formatting**: In dynamic QRIS, Tag 54 length must match the exact string length of the integer nominal without decimal points or currency symbols; failure results in rejected scan by banking apps.
2. **2-Digit Unique Code Exhaustion**: When 90 orders share the exact same base subtotal within the 30-minute TTL, the system must gracefully escalate to 3 digits without dropping or deadlocking order creation.
3. **Out-of-Region Hallucination**: When a customer requests non-RKB origins (e.g. Gayo, Toraja, Mandailing), the Virtual Barista must politely decline and redirect solely to Argopuro Java Rengganis varietals.
4. **Silent Drop Boundary**: Unmatched settlement amounts or payments outside the 30-minute window must be logged without crashing the n8n webhook or corrupting ledger rows.
5. **Template Conformance**: Every section, table, and convention defined in `docs/template/RFC.template.md` must be faithfully represented in `docs/RFC.md`.

---

### Task 1: Research External Literature & Author Reusable RFC Template

**Files:**
- Create: `docs/template/RFC.template.md`
- Test: Verification check confirming presence of all 8 modular sections, RFC 2119 keyword definitions, PRD Scope & Non-Goals boilerplate, and inline guidance annotations.

**Step-by-Step Instructions:**
- [x] Dispatch a subagent with `sequential-thinking` to research industry standard RFC templates (IETF RFC 2119/8174, Stripe engineering RFCs, Uber RFCs) using Exa, Context7, and Scrapling.
- [x] Synthesize the 8-section modular standard combining PRD objectives with normative technical specification.
- [x] Create `docs/template/RFC.template.md` containing full boilerplate and rich inline HTML comment annotations (`<!-- GUIDE: ... -->`) explaining:
  1. *Metadata Block*: Identifier, Target Enterprise, Author, Date, Status (Draft, Review, Final).
  2. *Product Scope, User Stories, & Non-Goals*: How to define PRD boundaries and explicitly list what is out of scope.
  3. *Normative Conventions*: Exact RFC 2119 and RFC 8174 keyword definitions.
  4. *System Architecture & Ingress Topology*: Mermaid diagram template and edge routing requirements.
  5. *Normative Technical Specifications*: Data schema tables, conversational state machines, external worker interfaces, and reconciliation pipelines.
  6. *Security, Resilience, & Concurrency*: Token secrecy, backoff retries, and rate-limiting contracts.
  7. *Traceability Matrix & Acceptance Criteria*: Verification table template mapping REQ-xxx to automated test methods.
  8. *Non-Normative Appendices*: Seed data fixtures, wire payloads, and external citations.
- [x] Run structural verification to ensure `docs/template/RFC.template.md` has no missing placeholders or unclosed comment tags.

---

### Task 2: Deep Research & Author RKB Roastery Business Context Dossier

**Files:**
- Create: `docs/business-context/rkb-roastery.md`
- Test: Verification check confirming all 4 pillars with verified factual data (address, owner, terroir, Artaloka SIAF, pricing, barista guidelines).

**Step-by-Step Instructions:**
- [x] Dispatch a subagent to execute multi-tier research on Rumah Kopi Banjarsengon (RKB) using Exa, Scrapling, and search mirrors covering:
  - Enterprise facts: Owner Shidqi Muchtar, address Jl. Sriti 138 Banjarsengon Jember, Instagram `@rkb.roastery`.
  - Academic field data: Universitas Terbuka PKM BIMA 2025/2026 reports, IAAS UNEJ hosting profiles.
  - Coffee terroir & processing: Lereng Selatan Argopuro (Java Rengganis), micro-origins (Batuampar, Tunjungangin, Nonggilap, Sumberkembang), SIAF method, Artaloka team.
  - Commercial catalog: 100g, 200g, 1kg packaging, green beans 25kg, prices.
- [x] Author `docs/business-context/rkb-roastery.md` structured into the 4 agreed pillars:
  1. *Enterprise Profile & Contact Details*.
  2. *Terroir & Artaloka Processing Knowledge Base*.
  3. *Product Catalog & Baseline Pricing Seed*.
  4. *Brand Voice & Hospitality Guidelines (Prompt Engineering SSOT)*.
- [x] Verify that `docs/business-context/rkb-roastery.md` provides complete, non-placeholder domain documentation.

---

### Task 3: Refactor RFC Metadata, Scope PRD, & Non-Goals (Sections 1 & 2)

**Files:**
- Modify: `docs/RFC.md:1-85`
- Test: Structural verification confirming RFC identifier, target enterprise, one-way cross-reference, and strict Non-Goals.

**Step-by-Step Instructions:**
- [x] Update RFC header metadata:
  - Identifier: `RFC-RKB-BOT-2026-V1`
  - Target Enterprise: `RKB Roastery`
  - Status: `Draft (Open for Review / Architecture Unlocked)`
  - Date: November 2026
- [x] Refactor Section 1 (Introduction & Normative Conventions):
  - Add explicit one-way normative cross-reference: *"All enterprise context, product catalog seeds, merchant identity, and barista brand voice guidelines MUST reference the companion document `docs/business-context/rkb-roastery.md`."*
  - Reaffirm RFC 2119 and RFC 8174 normative keyword definitions.
- [x] Author Section 2 (Product Scope, User Stories, & Non-Goals) following the template:
  - Document PRD user stories for Telegram coffee ordering, brewing consultation, dynamic QRIS, and instant invoice delivery.
  - Define strict Non-Goals:
    - Non-Goal 1: Internal financial bookkeeping / ERP inventory accounting.
    - Non-Goal 2: Courier dispatch logistics and tracking.
    - Non-Goal 3: Web-based e-commerce store (Telegram is the exclusive channel).
    - Non-Goal 4: Marketing campaigns / outbound broadcast messaging.
- [x] Update System Architecture Diagram reflecting Cloudflare Tunnel, n8n, Cloudflare Workers, and RKB Roastery datastores.

---

### Task 4: Standardize Normative Datastore Schemas & Conversational State Machine (Sections 3 & 4)

**Files:**
- Modify: `docs/RFC.md:86-235`
- Test: Schema contract verification ensuring pure technical columns and Gemini JSON guardrail definitions.

**Step-by-Step Instructions:**
- [x] Standardize Google Sheets schema contracts (`Katalog_Kopi` and `Pesanan_B2B`):
  - Define generic technical columns without hardcoded marketing bean names.
  - Point to `docs/business-context/rkb-roastery.md` and Appendix A for runtime data.
- [x] Refactor Section 4 (Dialogue State Tracking & LLM Barista Guardrails):
  - Enforce Gemini structured outputs (`response_mime_type: "application/json"`).
  - Specify slot-filling state machine for packaging options (100g, 200g, 1kg) and grind size (`Biji Utuh`, `Kasar`, `Sedang`, `Halus`).
  - Add strict anti-hallucination rule: Prompt MUST immediately refuse non-RKB origins (Gayo, Toraja, etc.).

---

### Task 5: Specify Dynamic QRIS (EMVCo) & Collision-Aware Unique Code Protocol (Section 5)

**Files:**
- Modify: `docs/RFC.md:236-315`
- Test: Verification check confirming EMVCo tag transformation logic and mathematical unique code allocation formula.

**Step-by-Step Instructions:**
- [x] Author Section 5.1: Dynamic QRIS Generation Protocol via EMVCo Standard:
  - Define static-to-dynamic transformation steps:
    1. Read merchant static QRIS payload.
    2. Mutate Tag `01` from `11` (Static) to `12` (Dynamic).
    3. Calculate total charge: $\text{total\_tagihan\_idr} = \text{subtotal\_idr} + k$.
    4. Inject Tag `54` (Transaction Amount) with total charge string.
    5. Recompute Tag `63` (CRC16-CCITT polynomial `0x1021`, initial value `0xFFFF`).
- [x] Define Cloudflare Worker API Interface:
  - Endpoint: `POST /qris/generate`
  - Headers: `X-QRIS-Secret: <token>`, `Content-Type: application/json`
  - Body: `{ "order_id": string, "amount": integer, "expiry_minutes": 30 }`
  - Latency target $< 100\text{ ms}$.
- [x] Author Section 5.2: Collision-Aware Unique Code Allocation Algorithm:
  - Default allocation: $k \in [10, 99]$ (2 digits, charges Rp10 - Rp99).
  - State check: Query active `PENDING_PAYMENT` orders with the same `subtotal_idr` within 30-min TTL.
  - Fallback trigger: If all 90 two-digit codes are concurrently occupied for that subtotal, dynamically escalate to 3 digits: $k \in [100, 999]$.

---

### Task 6: Refactor Settlement Reconciliation, Security, & Invoicing Protocol (Sections 6 & 7)

**Files:**
- Modify: `docs/RFC.md:316-430`
- Test: Verification of webhook authentication, silent drop rules, and invoice PDF branding.

**Step-by-Step Instructions:**
- [x] Refactor Settlement Ingestion Pipeline:
  - Reaffirm `X-Settlement-Secret` validation.
  - Match exact `amount_paid == total_tagihan_idr` on active `PENDING_PAYMENT` orders.
  - Mutate order state to `PAID` and log `waktu_dibayar` and `shopee_ref_id`.
  - Retain Silent Drop Policy for unmatched nominals or expired TTL.
- [x] Refactor Invoicing & Outbound Delivery:
  - Update PDF invoice worker specifications to render RKB Roastery branding (Jl. Sriti 138 Banjarsengon Jember, Instagram `@rkb.roastery`).
  - Delivery via Telegram `sendDocument` and transactional SMTP relay (Resend/Brevo) if `customer_email` present.
- [x] Update Security & Concurrency Requirements:
  - Zero-trust token secrecy, n8n proxy hops (`N8N_PROXY_HOPS=1`), Google Sheets 60 req/min backoff.

---

### Task 7: Update Traceability Matrix, Appendices, & Validate Conformance (Sections 8 & 9)

**Files:**
- Modify: `docs/RFC.md:431-end`
- Test: Automated check comparing `docs/RFC.md` structure against `docs/template/RFC.template.md`.

**Step-by-Step Instructions:**
- [x] Update Traceability Matrix (Section 8):
  - Add `REQ-QRIS-01`: Cloudflare Worker EMVCo mutation & CRC16 recomputation.
  - Add `REQ-PAY-02`: 2-digit unique code allocation with 3-digit fallback under concurrency.
  - Update all `REQ-xxx` entries to reflect RKB Roastery contracts.
- [x] Create Non-Normative Appendices (Section 9):
  - Appendix A: Seed Data Fixtures for RKB Roastery (`Katalog_Kopi` sample rows for Argopuro Tapai Moka, Argopuro Fullwash, Argopuro Honey, Argopuro Winey).
  - Appendix B: Sample Payloads (Telegram webhook update, dynamic QRIS EMVCo string sample, Airpay settlement payload, PDF invoice request body).
  - Appendix C: References (EMVCo QR standard, RFC 2119, RFC 8174).
- [x] Run structural audit comparing headings, sections, and tables of `docs/RFC.md` against `docs/template/RFC.template.md` to ensure 100% compliance.

---

## Execution Handoff
Execute this plan task-by-task using `superpowers:subagent-driven-development` or `superpowers:executing-plans`.
