---
target: rkb-chatbot
status: accepted
version: 1.2.0
last_updated: "2026-12-03"
verified_commit: "e8b73db"
---

# PRD: Automated Telegram Chatbot, Dynamic QRIS Settlement, & Multi-Channel Invoicing Ecosystem (`RFC-RKB-BOT-2026-V1`)

- **Spec ID**: `RFC-RKB-BOT-2026-V1`
- **Organization**: `RKB Roastery` (Rumah Kopi Banjarsengon — UMKM)
- **Authors**: Systems Architecture & Automation Engineering Council
- **Created**: `2026-10-28`
- **Updated**: `2026-12-03`
- **Status**: `Accepted` (Graduated from `.scratch/prd.md`; rollout phases in `docs/architecture/deployment-phases-proposal.md`)
- **Milestone**: `Milestone 1 Complete / Milestone 2 Pre-Production`
- **Companion**: `docs/business-context/rkb-roastery.md`
- **Architecture**: `docs/architecture/domain-design-proposal.md`
- **Guide**: `.agents/templates/sdd/references/prd-rfc-guide.md`

> [!NOTE]
> **Lifecycle: ACCEPTED**  
> Defines product scope, user stories, boundaries, and traceability for `rkb-chatbot`.
> Per-feature schemas, Lua scripts, and wire payloads live in `docs/specs/<feature-slug>/`.

---

## 1. Document Metadata & Status Block

### 1.1 Executive Summary & Environment

- **Capability**: Automated Telegram coffee ordering, terroir-grounded barista consultation, EMVCo dynamic QRIS settlement, and serverless multi-channel PDF invoicing for **RKB Roastery** (Rumah Kopi Banjarsengon).
- **Outcome**: 24/7 retail and B2B order intake, `< 3s` automated payment reconciliation, zero stock overselling on seasonal Mount Argopuro micro-lots, and `< 200 ms` A4 PDF invoice dispatch.
- **Topology**:
  - Ingress: n8n Gateway-Master (`:5678`) + `cloudflared` outbound QUIC (`< 50 ms` fast-acknowledge webhook ACK)
  - Cognitive: Nous Research Hermes Agent (`http://hermes:8642`) on `rkb_internal`
  - State: Redis 7.2 (`noeviction`) + `SessionDB` (SQLite+FTS5) + Google Sheets SSOT
  - Edge: Cloudflare Workers (EMVCo QRIS, `pdf-lib`; Email Ingest deferred for EOD audit) + MacroDroid POS Webhook + DKIM/SPF SMTP

### 1.2 Enterprise Domain Cross-Reference

- **Dossier**: `docs/business-context/rkb-roastery.md`
- **Rule**: Commercial pricing, Mount Argopuro varietals, fermentation notes, and barista brand voice stay in `docs/business-context/rkb-roastery.md` and Google Sheets `Katalog_Kopi`.
- **Invariant**: Commercial catalog edits MUST NOT require re-certifying this PRD.

### 1.3 Document Revision History

| Ver | Date | Author | Summary | Status |
| :--- | :--- | :--- | :--- | :--- |
| `0.1.0` | `2026-10-28` | Senior Automation Team | Initial draft specifying n8n workflows, static QRIS matching, and Telegram webhooks. | Superseded |
| `0.2.0` | `2026-11-04` | Lead Systems Architect | Added Cloudflare Tunnel zero-trust ingress, 15-min idempotency cache, and PDF worker interface. | Superseded |
| `0.3.0` | `2026-11-13` | Architecture Council | Decoupled business context to `rkb-roastery.md`, adopted EMVCo Dynamic QRIS (Tag 01/54/63 CRC16 `0x1021`), and collision-aware unique codes. | Superseded |
| `0.4.0` | `2026-11-14` | Systems Engineering & Architecture Council | Formalized Asynchronous Fast-Acknowledge Ingress (n8n Gateway Master), Hermes Agent (`http://hermes:8642`), Redis 7.2 concurrency, Two-Tier State Machine, 3-Layer Terroir Defense, and `US-05`/`US-06`. | Superseded |
| `0.5.0` | `2026-11-29` | Architecture Council | Aligned PRD to `prd.template.md`, adopted 4 DDD Bounded Contexts (`domain-design-proposal.md`), and incorporated audit amendments `A-1`..`A-5`. | Superseded |
| `1.0.0` | `2026-12-02` | Architect & User Review | Graduated to `docs/PRD.md` after Milestone 1 (`L0`–`L4` verified); linked `deployment-phases-proposal.md` for Pre-Prod/Prod rollout. | Superseded |
| `1.1.0` | `2026-12-02` | Architect & User Review | Adopted MacroDroid direct server settlement (`WF-04`) + Admin fallback and deferred `email-ingest` to EOD audit per `ADR-0002`. | Superseded |
| `1.2.0` | `2026-12-03` | Architect & User Review | Adopted `NousResearch/hermes-agent` locked-down internal runtime (`POST /v1/chat/completions`, strict toolset lockdown) under Asynchronous Fast-Acknowledge Ingress per `ADR-0003`. | Accepted |

### 1.4 Architectural Paradigm Selection

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

- **Approved**: `Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State (n8n Gateway Master)`
- **Rejected**: `Autonomous Agent Ingress (Hermes Agent as Direct Webhook Orchestrator)`
- **Rejection Reasons**:
  1. **Split-Brain Ingress**: Production ingests Telegram webhooks, async MacroDroid Shopee Partner settlement webhooks (plus optional EOD email audit), and 60s expiry crons. Hermes only speaks chat protocols, leaving its local `SessionDB` stale on settlement updates.
  2. **Webhook SLA Violation (`< 1,000 ms`)**: Direct agent ingress holds HTTP connections open during `4,000–12,000 ms` LLM ReAct loops, triggering Telegram timeouts and duplicate retry floods. Asynchronous Fast-Acknowledge Ingress ACKs in `< 50 ms`.
  3. **Non-Deterministic Financial Mutexes**: Seasonal micro-lot stock and unique codes $k \in [10, 99]$ require atomic Redis Redlock + Lua CAS, which probabilistic LLMs cannot guarantee.

### 1.5 Section 1 Guardrails

- **DO**:
  - Use `RFC-RKB-BOT-2026-V1` consistently across specs and dossiers.
  - Link `docs/business-context/rkb-roastery.md` and `docs/architecture/domain-design-proposal.md`.
  - Record why rejected paradigms fail.
- **DON'T**:
  - Hardcode prices, varietals, or promo copy here.
  - Inline full JSON payloads, Lua scripts, or Pydantic models in this PRD.

---

## 2. Product Scope, User Stories, & Non-Goals

### 2.1 Problem Statement & Background

RKB Roastery processes specialty Arabica, fine Robusta, and Liberica from the southern slopes of Mount Argopuro (*Java Rengganis*), northern Jember Regency, scaling to `150–200 kg` weekly output. Four operational bottlenecks block growth:

1. **Ingress Overhead**: Manual Telegram/WhatsApp intake consumes `> 15 min` per order confirming varietal, pack tier, and grind size.
2. **Settlement Friction**: Unincorporated UMKM operations lack enterprise Open Banking APIs, forcing manual mobile-banking checks on transfers and static QRIS.
3. **Concurrency Races**: High demand on `50–100 kg` seasonal micro-lots causes manual over-commitments under concurrent orders.
4. **Compute Budget**: A `2 vCPU / 4 GB RAM` VPS prohibits headless browsers (Puppeteer/Chromium) and local 8B LLM weights.

### 2.2 Product Scope & User Personas

- **P-01 (`Retail`)**:
  - Orders `100g` / `200g` beans on Telegram for domestic manual brewing.
  - Needs 24/7 checkout and SCA-aligned brew advice.
- **P-02 (`B2B / Cafe`)**:
  - Orders `1kg` roasted espresso beans or `25kg` green bean bags.
  - Needs itemized A4 PDF invoices via Telegram and SMTP email.
- **P-03 (`Barista / Ops`)**:
  - Updates `Katalog_Kopi` in Google Sheets.
  - Needs zero-deploy stock, pricing, and active-SKU control.
- **P-04 (`Admin / Auditor`)**:
  - Monitors SLA latency, settlement logs, and ZTNA security posture.

### 2.3 Core User Stories (`US-NN`)

```yaml
id: US-01
title: "Conversational Ordering with Packaging & Grind Disambiguation"
as_a: "P-01 / P-02"
i_want: "Order coffee in natural Indonesian specifying varietal, packaging tier (100g, 200g, 1kg, 25kg), and grind size"
so_that: "I can complete checkout 24/7 without waiting for a manual barista"
sla: "Extracts SKU, pack, grind, qty in <= 2 turns with 100% schema compliance"
fallback: "Missing slots display Telegram inline buttons; ground orders confirm brewing method before lock"
```

```yaml
id: US-02
title: "Instant Dynamic QRIS Generation & Automated Settlement"
as_a: "P-01 / P-02"
i_want: "Receive a dynamic QRIS image pre-filled with exact order nominal plus unique code"
so_that: "I can scan with any Indonesian mobile banking or e-wallet without manual amount entry"
sla: "EMVCo QR (010212, Tag 54, Tag 63 CRC16) in < 1,500 ms; marks PAID within 3 s of MacroDroid settlement webhook"
fallback: "Unmatched or expired settlement webhooks are logged and silently dropped (HTTP 200); ADMIN_CHAT_ID manual fallback handles offline POS"
```

```yaml
id: US-03
title: "Terroir-Grounded Virtual Barista Consultation"
as_a: "P-01"
i_want: "Ask for brewing recommendations, extraction ratios, and flavor notes for Mount Argopuro coffee"
so_that: "I brew beans correctly for my manual brewing device"
sla: "100% grounded in active Katalog_Kopi SKUs; 100% refusal/redirection for non-Argopuro origins"
fallback: "Three-Layer Terroir Defense redirects external origin queries (Gayo, Toraja, Kintamani) to Argopuro equivalents"
```

```yaml
id: US-04
title: "Serverless Multi-Channel Digital Invoicing"
as_a: "P-01 / P-02"
i_want: "Receive an itemized A4 PDF invoice via Telegram and optional transactional email upon payment"
so_that: "I have formal proof of payment for personal records or cafe accounting"
sla: "PDF compiled via pdf-lib edge worker in < 200 ms (P99)"
fallback: "Telegram sendDocument always runs; SMTP dispatch triggers when optional customer_email is provided"
```

```yaml
id: US-05
title: "Multi-Turn Brew & Flavor Consultation by Barista RKB"
as_a: "P-01"
i_want: "Discuss roast profiles, flavor notes, and extraction recipes (V60, Aeropress, French Press, Tubruk) across multiple turns"
so_that: "I receive barista-calibrated advice tailored to my equipment without leaving Telegram"
sla: "P95 turn latency < 2,500 ms; context persisted in SessionDB"
fallback: "Grinding irreversibility warning + brewing_method_confirmed gate enforced before ground-bean lock"
```

```yaml
id: US-06
title: "Proactive Order Expiry Notification & One-Click Re-Order"
as_a: "P-01 / P-02"
i_want: "Receive a Telegram alert when my 30-minute QRIS expires, with a one-click re-order button"
so_that: "My reserved stock is freed cleanly and I can immediately refresh checkout if still interested"
sla: "60 s n8n cron sweep detects waktu_kedaluwarsa <= NOW() and notifies within 60 s of expiry"
fallback: "4-step atomic rollback: mark EXPIRED, restore stock:{sku} + Sheets, release unique code k, send inline keyboard"
```

```yaml
id: US-07
title: "Real-Time Operational Inventory Management"
as_a: "P-03"
i_want: "Update product availability, pricing, and status_aktif directly in Google Sheets Katalog_Kopi"
so_that: "I manage inventory without database tools, terminal commands, or code deployments"
sla: "cache:katalog_kopi refreshes within 300 s TTL or immediately via /refresh_catalog"
fallback: "Atomic soft reservation on stock:{sku} prevents overselling during concurrent checkouts"
```

### 2.4 Explicit Non-Goals

1. **No General Ledger ERP**: Sheets logs transactional orders (`Pesanan_B2B`), not double-entry accounting, tax, or payroll.
2. **No Courier Dispatch APIs**: Shipping labels and courier pickups (GoSend, JNE, J&T) stay manual after `PAID`.
3. **No Web Storefront / Native App**: Customer UI is restricted to Telegram Bot API; no web frontend or marketplace sync.
4. **No Outbound Marketing Blasts**: Customer-initiated ingress and order lifecycle alerts only; unsolicited promos are prohibited.

### 2.5 Section 2 Guardrails

- **DO**:
  - Quantify every `US-NN` criterion (ms, turns, %).
  - Define explicit fallbacks for missing slots and boundary failures.
- **DON'T**:
  - Add features without a `P-01`..`P-04` persona.
  - Leave Non-Goals unstated.

---

## 3. Normative Conventions & Bounded Context Map

### 3.1 RFC 2119 & RFC 8174 Terminology

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174) when, and only when, they appear in all capitals, as shown here.

### 3.2 Normative vs. Non-Normative

- **Normative**: Sections 3, 4, 5, 6, and 7.
- **Non-Normative**: Section 8 and Appendix A.

### 3.3 Bounded Context & Feature Map

Aligned with `docs/architecture/domain-design-proposal.md` (Section 1.4 & Section 7.2). Stage features under `.scratch/<feature-slug>/` and graduate to `docs/specs/<feature-slug>/spec.md`:

| Bounded Context | Feature Slug | Scope | Goal | Status |
| :--- | :--- | :--- | :--- | :--- |
| `TerroirAdvisoryCatalog` | `catalog-discovery` | `hermes/`, `workflows/` | Active SKU cache & discovery | Accepted |
| `TerroirAdvisoryCatalog` | `brewing-consultation` | `hermes/` | Multi-turn Barista RKB & SCA RAG | Accepted |
| `TerroirAdvisoryCatalog` | `terroir-defense` | `hermes/` | 3-Layer Argopuro origin gate | Accepted |
| `OrderLifecycle` | `conversational-intake` | `workflows/`, `hermes/` | Fast-ACK, 4-slot tuple, 3-tier CB | Accepted |
| `OrderLifecycle` | `inventory-reservation` | `workflows/` | `lock:inventory:{sku}` & `stock:{sku}` | Accepted |
| `OrderLifecycle` | `expiry-rollback` | `workflows/` | 60s sweep & 4-step rollback | Accepted |
| `SettlementReconciliation` | `unique-code-allocation` | `workflows/` | Atomic Lua $k \in [10, 999]$ | Accepted |
| `SettlementReconciliation` | `dynamic-qris` | `workers/` | EMVCo Tag 01/54/63 QRIS | Accepted |
| `SettlementReconciliation` | `settlement-matching` | `workflows/`, `workers/` | MacroDroid webhook & `PAID` match (EOD email deferred per `ADR-0002`) | Accepted (`BOT-21`) |
| `DocumentFulfillment` | `pdf-compilation` | `workers/` | Stateless A4 `pdf-lib` invoice | Accepted |
| `DocumentFulfillment` | `multi-channel-delivery` | `workflows/`, `workers/` | Telegram `sendDocument` & SMTP | Accepted |
| `PlatformRuntime` | `hermes-nousresearch` | `hermes/` | Locked-down `NousResearch/hermes-agent:v0.23.6` runtime (`ADR-0003`) | Accepted |
| `PlatformRuntime` | `preprod-runtime` | `docker-compose.preprod.yml`, `workflows/` | Pre-Prod stack (`WF-01`..`WF-08`, `rkb_internal`) | Accepted |

### 3.4 Concurrency & Datastore Protection

Incorporates Audit Amendments `A-1`, `A-2`, and `A-5` from `docs/architecture/domain-design-proposal.md`.

- **Redis 7.2 Keyspaces (`noeviction`)**:
  - `lock:order:{order_id}` (`String`, TTL `10s`): Redlock mutex preventing duplicate submission of the same order.
  - `lock:inventory:{sku}` (`String`, TTL `5s`): SKU-level Redlock mutex preventing cross-order stock races (`A-1`).
  - `stock:{sku}` (`String` decimal `"%.2f"`, no expiry / synced): Dedicated atomic stock balance updated via integer-gram Lua `SET` (`scripts/lua/reserve_stock.lua`, zero `INCRBYFLOAT`).
  - `cache:katalog_kopi` (`String` JSON, TTL `300s`): Read-only catalog snapshot shielding Google Sheets reads.
  - `active_codes:{subtotal_idr}` (`ZSET`, TTL `1800s`): Sole SSOT for active unique codes $k \in [10, 99]$ with `[100, 999]` overflow (`scripts/lua/alloc_paycode.lua` / `release_paycode.lua`).
  - `session:{telegram_chat_id}` (`Hash`, TTL `86400s`): Ephemeral Zero-Write turn buffer binding chat ID, `order_id`, and `thread_id`.

- **Zero-Write & Zero-Read Rules**:
  - Chat turns MUST NOT write Google Sheets (`60 writes/min` quota protection); `Pesanan_B2B` writes strictly once at `commit_order_reservation`.
  - Catalog and unique-code collision checks MUST read Redis (`cache:katalog_kopi` and `active_codes:{subtotal_idr}`), NEVER Google Sheets (`A-5`).

### 3.5 Section 3 Guardrails

- **DO**:
  - Map every `US-NN` to a Bounded Context and `feature-slug`.
  - Enforce explicit TTLs and `noeviction` on all Redis keys.
- **DON'T**:
  - Compute unique codes via LLM reasoning or query Sheets for collisions.
  - Mutate stock inside serialized `cache:katalog_kopi` JSON blobs.

---

## 4. System Architecture & Ingress Boundaries

### 4.1 Ingress & Execution Layers

- **Ingress Gateway**: n8n Gateway-Master (`:5678`) behind `cloudflared`; immediate `HTTP 200 OK` (`< 50 ms` fast-acknowledge target).
- **Cognitive Co-Processor**: Hermes Agent on `rkb_internal` (`:8642`) exposing `/v1/chat/completions` internally.
- **Concurrency & State**: Redis 7.2 (`:6379`) with Redlock + Lua CAS + `SessionDB` (SQLite+FTS5).
- **Edge & Fulfillment**: Cloudflare Workers (QRIS, `pdf-lib`; Email Ingest deferred for EOD audit) + MacroDroid POS Webhook + Telegram Bot API + DKIM/SPF SMTP.

### 4.2 Architecture Topology (`flowchart TD`)

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

<img src="./assets/diagrams/prd-two-tier-architecture.svg" alt="PRD TWO Tier Architecture" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/prd-two-tier-architecture.json`_

```mermaid
flowchart LR
    subgraph WAN ["Public Internet"]
        TG["Telegram &<br/>MacroDroid POS"]
        Router["LLM Router<br/>(9router/ClassAI)"]
        External["Google Sheets &<br/>Resend SMTP"]
    end

    subgraph Edge ["Cloudflare Edge ZTNA"]
        Tunnel["CF Tunnel<br/>(QUIC 7844)"]
        Workers["CF Workers<br/>(QRIS & PDF)"]
    end

    subgraph VPS ["VPS (rkb_internal)"]
        N8N["n8n Gateway<br/>(:5678)"]:::focal
        REDIS["Redis 7.2<br/>(:6379)"]
        Hermes["Hermes Agent<br/>(:8642)"]:::focal
    end

    TG -->|"HTTPS"| Tunnel
    Tunnel -->|"Webhook"| N8N
    N8N -.->|"200 OK <50ms"| TG
    N8N <-->|"Redlock + Lua"| REDIS
    N8N -->|"Chat API"| Hermes
    Hermes <-->|"OpenAI Wire"| Router
    N8N -->|"QRIS / PDF"| Workers
    N8N -->|"Commit / Mail"| External

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

#### Two-Tier Responsibility Summary

| Tier / Plane | Owner | State & Storage | Primary Responsibilities |
| :--- | :--- | :--- | :--- |
| **Tier 1 (Ephemeral)** | `Hermes Agent (:8642)` | `SessionDB` (SQLite FTS5) + Redis `session:*` | Natural language intake, Argopuro terroir defense, slot extraction (`INIT`, `FAQ_CONSULT`, `DRAFT`) |
| **Tier 2 (Financial)** | `n8n Gateway (:5678)` | Redis `stock:*` / `active_codes:*` + Google Sheets `Pesanan_B2B` | `< 50 ms` fast-ack, Redlock + Lua CAS, QRIS/PDF worker calls, `PENDING_PAYMENT` → `PAID`/`EXPIRED` |

### 4.3 Idempotency, Schema Parity, & Two-Tier State

- **Webhook Idempotency**: Deduplicate `update_id` (`15 min` TTL); return `HTTP 200 OK` in `< 1,000 ms` (`< 50 ms` target).
- **Draft Schema Parity (`A-3`)**: `OrderDraftPayload` MUST support multi-item `items: list[OrderItemPayload]` and optional `customer_email` for SMTP invoice delivery.
- **Two-Tier State Separation (`A-4`)**:
  - **Tier 1 (Ephemeral)**: `INIT`, `FAQ_CONSULT`, `DRAFT` — owned by `SessionDB` + Redis `session:*`.
  - **Tier 2 (Financial)**: Canonical `Pesanan_B2B.status_pesanan` states `DRAFT`, `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED` — mutated ONLY by n8n workflows.
  - `INVOICE_DELIVERED` and `STOCK_RELEASED` MUST be modeled as internal Domain Events (tracked via timestamps/URLs), NOT as `status_pesanan` rows.
  - Hermes MUST NOT hold tools to write `PAID` or mutate Tier 2 financial state.

### 4.4 Section 4 Guardrails

- **DO**:
  - Quote Mermaid labels containing colons or parentheses.
  - Mark trust boundaries (`WAN`, `Edge`, `VPS`).
- **DON'T**:
  - Expose `5678`, `6379`, or `8642` on `0.0.0.0`.
  - Let Hermes terminate Telegram webhooks or mutate Tier 2 ledger states.

---

## 5. Product-Wide Technical & Governance Standards

### 5.1 SDD Lifecycle & CLI Validation

Use `bun run .agents/scripts/sdd/cli.ts` for SDD scaffolding, runtime guards, leases, validation, and frontier checks:

```bash
bun run .agents/scripts/sdd/cli.ts validate \
  --feature <feature-slug> --json

bun run .agents/scripts/sdd/cli.ts frontier \
  --feature <feature-slug> --json
```

- **Session Brain Quarantine**: `RSH-*.md` and `GRILL-*.md` MUST stay in Session Brain only and MUST NOT be committed in `.scratch/**`, `dossiers/**`, or `docs/specs/**`.
- **Retired Legacy Paths**: `bin/rkb`, `tools/rkb-cli/`, and `dossiers/RSH-*.md` are retired and MUST NOT be used.
- **Dependency Isolation**: Coding-agent harness deps stay in `.agents/package.json`; `workers/package.json` and `hermes/` MUST NOT import coding-agent harness packages. Per `ADR-0003`, `hermes/` runs `NousResearch/hermes-agent:v0.23.6` in strict cognitive-only lockdown (11 toolsets disabled including `terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`), enabling only 4 plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`).

### 5.2 Model Router & Circuit Breaker

- **Wire Format**: Uniform `POST /v1/chat/completions` via `ROUTER_BASE_URL` (`9router` at `host.docker.internal:20128/v1` in dev; `ClassAI Router` at `router.classai.id/v1` in prod).
- **Three-Tier Circuit Breaker**:
  1. **Tier 1**: Hermes Agent (`4,000 ms` hard deadline)
  2. **Tier 2**: n8n native LLM with Gemini Flash (`4,000 ms` hard deadline)
  3. **Tier 3**: Deterministic Telegram inline keyboards (zero LLM dependency)

### 5.3 Three-Layer Domain Defense

1. **Layer 1 (Regex Pre-Hook)**: Intercepts external origins (`Gayo`, `Toraja`, `Kintamani`, `Mandailing`) before LLM turn.
2. **Layer 2 (Prompt Confinement)**: Polite refusal and sensory redirection to Mount Argopuro equivalents.
3. **Layer 3 (SKU Allowlist Gate)**: Validates SKU in plain Python against `ALLOWED_SKUS` and cached `Katalog_Kopi` (`status_aktif == true`) in `rkb_terroir` / `rkb_catalog` (no `pydantic` dependency).

### 5.4 SLA & Latency Budget Summary

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

| Seam | Target | Deadline | Fallback |
| :--- | :--- | :--- | :--- |
| Webhook ACK | `< 50 ms` | `< 1,000 ms` | Async |
| Hermes Barista Turn | `< 2,500 ms` | `4,000 ms` | Tier 2 / Tier 3 |
| QRIS Worker | `< 100 ms` (P95) | `< 1,500 ms` | Edge V8 CRC16 |
| Settlement Match | `< 3,000 ms` | `< 5,000 ms` | Silent drop |
| PDF Worker (`pdf-lib`) | `< 200 ms` (P99) | `< 1,000 ms` | Zero Chromium |
| TTL Expiry Sweep | `<= 60 s` | `<= 60 s` | 4-step rollback |

### 5.5 Section 5 Guardrails

- **DO**:
  - Use `bun run .agents/scripts/sdd/cli.ts ...`.
  - Enforce hard `4,000 ms` timeouts on all LLM calls.
- **DON'T**:
  - Mix harness tooling into runtime manifests (`workers/`, `hermes/`).
  - Trust prompt confinement without Layer 3 `ALLOWED_SKUS` gating.

---

## 6. Infrastructure Sizing, Runtime, & Zero-Trust Security

### 6.1 Network & Zero-Trust Ingress (ZTNA)

- **Firewall (`ufw`)**: Drop 100% inbound on `80`, `443`, `5678`, `6379`, and `8642`.
- **Cloudflare Tunnel**: Outbound `UDP/7844` (QUIC) via `cloudflared` (`N8N_PROXY_HOPS=1`).
- **Docker `iptables` Mitigation**: Bind containers to `rkb_internal` (`172.28.10.0/24`) or `127.0.0.1`, never `0.0.0.0`.

### 6.2 Secrets & Data Protection

- **Webhook Auth**: Verify `X-Telegram-Bot-Api-Secret-Token` and `X-Settlement-Secret`.
- **Secret Hygiene**: Zero tokens in Git; enforce secret-scan hooks (`gitleaks`).
- **Output Escaping**: Escape user strings in Telegram HTML and `pdf-lib` WinAnsi rendering.

### 6.3 VPS Sizing & Cost Constraints

- **Host**: `2 vCPU / 4 GB RAM` Ubuntu 24.04 LTS Minimal + `4 GB` `/swapfile` (`vm.swappiness = 10`).
- **Container Limits**:
  - `cloudflared`: `128M` (`~40 MB` peak)
  - `redis:7.2-alpine`: `128M` (`~30 MB` peak)
  - `n8nio/n8n`: `1024M` (`~650 MB` peak)
  - `hermes-agent`: `1024M` (`~460 MB` peak)
- **Peak Stack**: `~1,760 MB` (`~43%` of `4,096 MB`, leaving `57%` headroom).
- **Prohibited**: Local LLM weights (8B Q4 requires `~8.9 GB` RAM) and headless browsers (Puppeteer/Chromium).

### 6.4 Section 6 Guardrails

- **DO**:
  - Keep peak stack RAM `< 50%` of host capacity.
  - Verify header secrets on every public/worker ingress.
- **DON'T**:
  - Publish internal ports to `0.0.0.0`.
  - Run local CPU LLM inference or Chromium on the VPS.

---

## 7. Traceability Matrix & Acceptance Criteria

### 7.1 `US-NN` -> `TECH-XXX` -> `RKB-XXX` Matrix

Aligned with `docs/architecture/domain-design-proposal.md` Section 7.2 and `prd-rfc-guide.md` Section 6:

| US | Bounded Context | Feature Slug | Dossier | Phase 1 Issue | Verification Gate |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `US-07` | `TerroirAdvisoryCatalog` | `catalog-discovery` | `TECH-001` | `BOT-01` | `uv run --project hermes pytest hermes/tests/test_rkb_catalog.py` |
| `US-03` | `TerroirAdvisoryCatalog` | `terroir-defense` | `TECH-002` | `BOT-02` | `uv run --project hermes pytest hermes/tests/test_rkb_terroir.py` |
| `US-05` | `TerroirAdvisoryCatalog` | `brewing-consultation` | `TECH-003` | `BOT-03` | `uv run --project hermes pytest hermes/tests/test_rkb_wiki.py` |
| `US-01` | `OrderLifecycle` | `conversational-intake` | `TECH-004` | `BOT-04` | `uv run --project hermes pytest hermes/tests/test_rkb_memory.py` |
| `US-07` | `OrderLifecycle` | `inventory-reservation` | `TECH-005` | `BOT-05` | `bun test workflows/tests/inventory.test.ts` |
| `US-06` | `OrderLifecycle` | `expiry-rollback` | `TECH-006` | `BOT-06` | `bun test workflows/tests/expiry.test.ts` |
| `US-02` | `SettlementReconciliation` | `unique-code-allocation` | `TECH-007` | `BOT-07` | `./scripts/test-redis-lua.sh` |
| `US-02` | `SettlementReconciliation` | `dynamic-qris` | `TECH-008` | `BOT-08` | `bun test workers/tests/qris.test.ts` |
| `US-02` | `SettlementReconciliation` | `settlement-matching` | `TECH-009` | `BOT-09` | `bun test workers/tests/email-ingest.test.ts` (`ADR-0002` MacroDroid + EOD audit) |
| `US-04` | `DocumentFulfillment` | `pdf-compilation` | `TECH-010` | `BOT-10` | `bun test workers/tests/pdf.test.ts` |
| `US-04` | `DocumentFulfillment` | `multi-channel-delivery` | `TECH-011` | `BOT-11` | `bun test workflows/tests/delivery.test.ts` |
| `US-03` | `PlatformRuntime` | `hermes-nousresearch` | `ADR-0003` | — | `uv run --project hermes pytest hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py` |
| `US-01`..`US-07` | `PlatformRuntime` | `preprod-runtime` | `TECH-012` | `BOT-12` | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |

### 7.2 Pre-Graduation & DoD Checklist

Before graduating `.scratch/prd.md` to `docs/PRD.md`:

- [x] **Stories Mapped**: Every `US-NN` (`US-01`..`US-07`) maps to a Bounded Context, feature slug, and Traceability row.
- [x] **No Inline Schemas**: JSON schemas, Lua scripts, and Pydantic models live in `dossiers/TECH-XXX-*.md` (or Git `49fab5b` reference).
- [x] **RFC 2119**: Normative rules use uppercase BCP 14 keywords (`MUST`, `MUST NOT`).
- [x] **Zero-Trust & Sizing**: Zero public inbound ports (`80`, `443`, `5678`, `6379`, `8642` dropped); peak RAM `< 50%`.
- [x] **Audit Amendments**: `A-1`..`A-5` (`lock:inventory:{sku}`, `stock:{sku}`, multi-item `OrderItemPayload`, 5 canonical states, Redis `active_codes` SSOT) verified across feature specs.
- [x] **SDD CLI**:
  - `bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json`
  - `bun run .agents/scripts/sdd/cli.ts frontier --feature <slug> --json`
- [x] **Guide Linked**: Deep patterns live in `.agents/templates/sdd/references/prd-rfc-guide.md`.

### 7.3 Section 7 Guardrails

- **DO**:
  - Require a runnable test command per traceability row.
  - Run `sdd/cli.ts validate` and `frontier` before graduating features.
- **DON'T**:
  - Graduate `.scratch/prd.md` with unmapped `US-NN` stories.

---

## 8. Out of Scope & Companion References

### 8.1 Out of Scope Summary

- Double-entry ERP bookkeeping, tax ledgers, or payroll
- Automated courier logistics APIs (GoSend, GrabExpress, JNE, J&T)
- Standalone web storefront, native mobile app, or marketplace sync
- Unsolicited outbound marketing broadcasts

### 8.2 Companion References

- **Deep PRD & RFC Guide**: `.agents/templates/sdd/references/prd-rfc-guide.md`
- **Domain Design & DDD Blueprint**: `docs/architecture/domain-design-proposal.md`
- **Business Context Dossier**: `docs/business-context/rkb-roastery.md`
- **Living Feature Specs**: `docs/specs/<feature-slug>/spec.md`
- **Legacy Monolithic RFC (Git Reference)**: Commit `49fab5b` (`docs/RFC.md`)
- **SDD Templates (`.agents/templates/sdd/`)**:
  - `prd.template.md`
  - `spec.draft.template.md`
  - `spec.template.md`
  - `TECH-XXX.template.md`
  - `issue.template.md`
  - `ticket.template.md`

---

## Appendix A: Authoring Quick-Check

```bash
# 1. Validate active feature workspaces
bun run .agents/scripts/sdd/cli.ts validate \
  --feature <feature-slug> --json

# 2. Check two-phase DAG frontier
bun run .agents/scripts/sdd/cli.ts frontier \
  --feature <feature-slug> --json
```

### Quick-Check Rules
- Keep Sections 1–8 in exact order.
- Update `last_updated` on every edit.
- Use `bun run .agents/scripts/sdd/cli.ts` only (never retired `bin/rkb`, `./bin/zerog`, or `dossiers/RSH-*.md`).
- Verify all `US-NN` trace to `TECH-XXX` and `RKB-XXX` with runnable test commands.
- Verify `ufw` drops ports `80`, `443`, `5678`, `6379`, `8642` and VPS peak RAM stays `< 50%` (`~1,760 MB`).
- Verify `workers/` and `hermes/` exclude `.agents/`.
