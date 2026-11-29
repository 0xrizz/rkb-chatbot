---
target: rkb-chatbot
status: draft
version: 0.1.0
last_updated: "<YYYY-MM-DD>"
verified_commit: pending
---

# PRD: `<Title>` (`RFC-RKB-<ID>-<YYYY>-V1`)

- **Spec ID**: `RFC-RKB-<ID>-<YYYY>-V1`
- **Organization**: `<Org / Owner>`
- **Authors**: `<Team / Role>`
- **Created**: `<YYYY-MM-DD>`
- **Updated**: `<YYYY-MM-DD>`
- **Status**: `Draft` (`docs/PRD.md` on graduation)
- **Milestone**: `<Sprint / Quarter>`
- **Companion**: `docs/business-context/rkb-roastery.md`
- **Guide**: `.agents/templates/sdd/references/prd-rfc-guide.md`

> [!NOTE]
> **Lifecycle: DRAFT**  
> Defines product scope, user stories, boundaries,
> and traceability. Put per-feature schemas in
> `dossiers/TECH-XXX-*.md`.

---

## 1. Document Metadata & Status Block

### 1.1 Executive Summary & Environment

- **Capability**: `[What the system automates]`
- **Outcome**: `[Measurable business gain]`
- **Topology**:
  - Ingress: `[Gateway / webhook]`
  - Cognitive: `[Internal AI service]`
  - State: `[Cache / mutex layer]`
  - Edge: `[Serverless workers / SMTP]`

#### Mini-Example (`rkb-chatbot`)

- **Capability**: Telegram ordering & dynamic QRIS
- **Outcome**: 24/7 intake, `< 3s` settlement, PDF
- **Topology**:
  - Ingress: n8n Pola A + `cloudflared` (`< 50 ms`)
  - Cognitive: Hermes (`http://hermes:8642`)
  - State: Redis 7.2 + Google Sheets SSOT
  - Edge: Workers (QRIS, email, `pdf-lib`)

### 1.2 Enterprise Domain Cross-Reference

- **Dossier**: `docs/business-context/rkb-roastery.md`
- **Rule**: Prices, varietals, and brand voice stay
  in the dossier and Sheets SSOT.
- **Invariant**: Commercial edits MUST NOT require
  re-certifying this PRD.

### 1.3 Document Revision History

| Ver | Date | Author | Summary | Status |
| :--- | :--- | :--- | :--- | :--- |
| `0.1.0` | `<Date>` | `<Role>` | Initial SDD draft | Draft |
| `0.2.0` | `<Date>` | `<Role>` | `<Amendment>` | Draft |

### 1.4 Architectural Paradigm Selection

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

- **Approved**: `<Pola A: n8n Ingress Master>`
- **Rejected**: `<Pattern B: Agent Ingress>`
- **Rejection Reasons**:
  1. `<Split-Brain Ingress (chat/email/cron)>`
  2. `<Webhook SLA > 1,000 ms in ReAct loops>`
  3. `<No deterministic Redlock mutexes>`

### 1.5 Section 1 Guardrails

- **DO**:
  - Use `RFC-RKB-<ID>-<YYYY>-V1` everywhere.
  - Link `docs/business-context/rkb-roastery.md`.
  - Record why rejected paradigms fail.
- **DON'T**:
  - Hardcode prices or promo copy here.
  - Inline full JSON payloads in Section 1.

---

## 2. Product Scope, User Stories, & Non-Goals

### 2.1 Problem Statement & Background

1. **Ingress**:
   - `[Manual chat intake delay]`
2. **Settlement**:
   - `[Manual transfer/QRIS checks]`
3. **Concurrency**:
   - `[Stock race conditions on micro-lots]`
4. **Compute**:
   - `[Low-RAM VPS; no headless browsers]`

### 2.2 Product Scope & User Personas

- **P-01 (`Retail`)**:
  - Orders `100g` / `200g` beans on Telegram
  - Needs 24/7 checkout & brew advice
- **P-02 (`B2B / Cafe`)**:
  - Orders `1kg` / `25kg` bags
  - Needs PDF invoice via Telegram + SMTP
- **P-03 (`Barista / Ops`)**:
  - Edits `Katalog_Kopi` in Google Sheets
  - Needs zero-deploy stock control
- **P-04 (`Admin / Auditor`)**:
  - Monitors SLA, latency, and ZTNA

### 2.3 Core User Stories (`US-NN`)

```yaml
id: US-01
title: "<Concise Story Title>"
as_a: "<persona P-01..P-04>"
i_want: "<capability>"
so_that: "<measurable benefit>"
acceptance_criteria:
  - "<Observable behavior + SLA>"
  - "<Fallback / boundary condition>"
```

```yaml
# Copy this stub for each additional story
id: US-02
title: "<Story Title>"
as_a: "<persona P-01..P-04>"
i_want: "<capability>"
so_that: "<measurable outcome>"
sla: "<latency / turn / % target>"
fallback: "<boundary / error path>"
```

#### Mini-Example (`rkb-chatbot` `US-01`..`US-02`)

- **US-01: Conversational Ordering**
  - **As a**: Retail/B2B Customer (`P-01`/`P-02`)
  - **I want to**: Order in Indonesian (pack + grind)
  - **So that**: Checkout runs 24/7 without wait
  - **Acceptance Criteria**:
    1. Extracts SKU, pack, grind, qty in `<= 2` turns.
    2. Missing slots show inline buttons.
    3. Ground orders confirm brew method first.

- **US-02: Dynamic QRIS & Auto-Settlement**
  - **As a**: Customer at checkout
  - **I want to**: Scan a pre-filled dynamic QRIS
  - **So that**: No manual amount entry is needed
  - **Acceptance Criteria**:
    1. EMVCo QR (`010212`, Tag 54) in `< 1,500 ms`.
    2. Marks order `PAID` within `3 s` of email.

### 2.4 Explicit Non-Goals

1. **No General Ledger ERP**:
   - Sheets logs orders, not double-entry books.
2. **No Courier Dispatch APIs**:
   - Shipping stays manual after `PAID`.
3. **No Web Storefront / App**:
   - Telegram Bot API is the only customer UI.
4. **No Outbound Marketing Blasts**:
   - Customer-initiated chat & alerts only.

### 2.5 Section 2 Guardrails

- **DO**:
  - Quantify every `US-NN` criterion (ms, turns, %).
  - Define fallbacks for missing slots.
- **DON'T**:
  - Add features without a `P-01`..`P-04` persona.
  - Leave Non-Goals unstated.

---

## 3. Normative Conventions & Bounded Context Map

### 3.1 RFC 2119 & RFC 8174 Terminology

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL",
"SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED",
"NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document
are to be interpreted as described in BCP 14
(RFC 2119, RFC 8174) when, and only when,
they appear in all capitals, as shown here.

### 3.2 Normative vs. Non-Normative

- **Normative**: Sections 3, 4, 5, 6, and 7.
- **Non-Normative**: Mini-examples and Section 8.

### 3.3 Bounded Context & Feature Map

Stage features under `.scratch/<feature-slug>/`
using `.agents/templates/sdd/`:

| Context | Slug | Scope | Goal | Status |
| :--- | :--- | :--- | :--- | :--- |
| `<Name>` | `<slug>` | `<dirs>` | `<outcome>` | Planned |

#### Mini-Example (`rkb-chatbot` Contexts)

| Context | Slug | Scope | Goal | Status |
| :--- | :--- | :--- | :--- | :--- |
| `Gateway` | `n8n-gateway` | `workflows/` | Fast-ACK | Planned |
| `Barista` | `hermes-barista` | `hermes/` | RAG, slots | Planned |
| `Buffer` | `redis-concurrency` | `workflows/` | Redlock | Planned |
| `Edge` | `edge-qris-pdf` | `workers/` | QRIS, PDF | Planned |

### 3.4 Concurrency & Datastore Protection

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

- **Redis 7.2 Keyspaces (`noeviction`)**:
  - `lock:order:{order_id}`
    - Type: `String`
    - TTL: `10s`
    - Role: Redlock mutex for stock & code
  - `cache:katalog_kopi`
    - Type: `String` (JSON)
    - TTL: `300s`
    - Role: Zero-read catalog snapshot
  - `active_codes:{subtotal_idr}`
    - Type: `Hash`
    - TTL: `1800s`
    - Role: Unique code $k \in [10, 99]$ (`[100, 999]`)
  - `session:{telegram_chat_id}`
    - Type: `Hash`
    - TTL: `86400s`
    - Role: Ephemeral Zero-Write turn buffer

- **Zero-Write Rule**:
  - Chat turns MUST NOT write Google Sheets.
  - `Pesanan_B2B` writes once at reservation commit.

### 3.5 Section 3 Guardrails

- **DO**:
  - Map every `US-NN` to a `feature-slug`.
  - Set explicit TTLs for all Redis keys.
- **DON'T**:
  - Compute unique codes via LLM reasoning.
  - Query Google Sheets on every chat turn.

---

## 4. System Architecture & Ingress Boundaries

### 4.1 Ingress & Execution Layers

- **Ingress Gateway**:
  - n8n Pola A via `cloudflared`
  - Immediate `HTTP 200 OK` (`< 50 ms` target)
- **Cognitive Co-Processor**:
  - Hermes Agent on `rkb_internal` (`:8642`)
  - `/v1/chat/completions` internal REST
- **Concurrency & State**:
  - Redis 7.2 (`:6379`)
  - Redlock + Lua CAS + `SessionDB`
- **Edge & Fulfillment**:
  - Cloudflare Workers (QRIS, Email, `pdf-lib`)
  - Telegram Bot API + DKIM/SPF SMTP

### 4.2 Architecture Topology (`flowchart TD`)

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

```mermaid
flowchart TD
    subgraph WAN ["Public Internet"]
        TG["Telegram Bot API"]
        EmailIn["Settlement Emails"]
        Router["Cloud LLM Router"]
        Sheets["Google Sheets API"]
    end

    subgraph Edge ["Cloudflare Edge ZTNA"]
        Tunnel["Cloudflare Tunnel"]
        WQRIS["Worker: QRIS"]
        WEmail["Worker: Email"]
        WPDF["Worker: PDF"]
    end

    subgraph VPS ["VPS (rkb_internal)"]
        N8N["n8n (:5678)"]
        REDIS["Redis 7.2 (:6379)"]
        Hermes["Hermes (:8642)"]
    end

    TG -->|"Webhook"| Tunnel
    EmailIn --> WEmail
    WEmail -->|"Secret"| Tunnel
    Tunnel --> N8N
    N8N -.->|"200 OK"| TG
    N8N <-->|"Mutex"| REDIS
    N8N -->|"Chat API"| Hermes
    Hermes <--> Router
    N8N --> WQRIS
    N8N --> WPDF
    N8N -->|"1x Write"| Sheets
```

### 4.3 Idempotency & Two-Tier State

- **Webhook Idempotency**:
  - Deduplicate `update_id` (`15 min` TTL).
  - Return `200 OK` in `< 1,000 ms` (`< 50 ms` target).
- **Two-Tier State Separation**:
  - **Tier 1 (Ephemeral)**: `INIT`, `FAQ_CONSULT`, `DRAFT`
    - Owned by `SessionDB` + Redis `session:*`
  - **Tier 2 (Financial)**: `PENDING_PAYMENT`, `PAID`, `EXPIRED`
    - Mutated ONLY by n8n workflows
  - Hermes MUST NOT hold tools to write `PAID`.

### 4.4 Section 4 Guardrails

- **DO**:
  - Quote Mermaid labels with colons or parens.
  - Mark trust boundaries (`WAN`, `Edge`, `VPS`).
- **DON'T**:
  - Expose `5678`, `6379`, or `8642` on `0.0.0.0`.
  - Let Hermes terminate Telegram webhooks.

---

## 5. Product-Wide Technical & Governance Standards

### 5.1 SDD Lifecycle & CLI Validation

Run validation and frontier before implementation
and before graduation:

```bash
bun run .agents/scripts/sdd/cli.ts validate \
  --feature <feature-slug> --json

bun run .agents/scripts/sdd/cli.ts frontier \
  --feature <feature-slug> --json
```

- **Session Brain Quarantine**:
  - `RSH-*.md` and `GRILL-*.md` MUST NOT be committed
    in `.scratch/**`, `dossiers/**`, or `docs/specs/**`.
- **Dependency Isolation**:
  - Harness deps stay in `.agents/package.json`.
  - `workers/package.json` and `hermes/pyproject.toml`
    MUST NOT import agent packages.

### 5.2 Model Router & Circuit Breaker

- **Wire Format**:
  - `POST /v1/chat/completions` via `ROUTER_BASE_URL`
  - Dev: `9router` (`host.docker.internal:20128/v1`)
  - Prod: `ClassAI Router` (`router.classai.id/v1`)
- **Three-Tier Circuit Breaker**:
  1. **Tier 1**: Hermes Agent (`4,000 ms` deadline)
  2. **Tier 2**: n8n native LLM (`4,000 ms` deadline)
  3. **Tier 3**: Telegram inline keyboards (zero LLM)

### 5.3 Three-Layer Domain Defense

1. **Layer 1 (Regex Pre-Hook)**:
   - Blocks external origins (`Gayo`, `Toraja`).
2. **Layer 2 (Prompt Confinement)**:
   - Redirects to Mount Argopuro equivalents.
3. **Layer 3 (Pydantic Whitelist)**:
   - Checks SKU against cached `Katalog_Kopi`.

### 5.4 SLA & Latency Budget Summary

See `.agents/templates/sdd/references/prd-rfc-guide.md`.

| Seam | Target | Deadline | Fallback |
| :--- | :--- | :--- | :--- |
| Webhook ACK | `< 50 ms` | `< 1,000 ms` | Async |
| QRIS Worker | `< 100 ms` | `< 1,500 ms` | Edge V8 |
| PDF Worker | `< 200 ms` | `< 1,000 ms` | `pdf-lib` |
| Hermes Turn | `< 2,500 ms` | `4,000 ms` | Tier 2/3 |

### 5.5 Section 5 Guardrails

- **DO**:
  - Use `bun run .agents/scripts/sdd/cli.ts ...`.
  - Set hard timeouts on all LLM calls.
- **DON'T**:
  - Mix harness tooling into runtime manifests.
  - Trust prompt rules without Pydantic gating.

---

## 6. Infrastructure Sizing, Runtime, & Zero-Trust Security

### 6.1 Network & Zero-Trust Ingress (ZTNA)

- **Firewall (`ufw`)**:
  - Drop 100% inbound on `80`, `443`, `5678`,
    `6379`, and `8642`.
- **Cloudflare Tunnel**:
  - Outbound `UDP/7844` (QUIC) via `cloudflared`.
- **Docker `iptables` Mitigation**:
  - Bind to `rkb_internal` (`172.28.10.0/24`)
    or `127.0.0.1`, never `0.0.0.0`.

### 6.2 Secrets & Data Protection

- **Webhook Auth**:
  - Verify `X-Telegram-Bot-Api-Secret-Token`.
  - Verify `X-Settlement-Secret`.
- **Secret Hygiene**:
  - Zero tokens in Git; run secret-scan hooks.
- **Output Escaping**:
  - Escape user strings in Telegram HTML & PDF.

### 6.3 VPS Sizing & Cost Constraints

- **Host**: `2 vCPU / 4 GB RAM` Ubuntu 24.04 LTS
- **Swap**: `4 GB` `/swapfile` (`vm.swappiness = 10`)
- **Container Limits**:
  - `cloudflared`: `128M` (`~40 MB` peak)
  - `redis:7.2-alpine`: `128M` (`~30 MB` peak)
  - `n8n`: `1280M` (`~650 MB` peak)
  - `hermes-agent`: `1024M` (`~460 MB` peak)
- **Peak Stack**: `~1,760 MB` (`~43%` of `4,096 MB`)
- **Prohibited**:
  - Local LLM weights (8B Q4 needs `~8.9 GB`)
  - Headless browsers (Puppeteer / Chromium)

### 6.4 Section 6 Guardrails

- **DO**:
  - Keep peak RAM `< 50%` of host capacity.
  - Verify header secrets on every ingress.
- **DON'T**:
  - Publish internal ports to `0.0.0.0`.
  - Run local CPU LLM inference on the VPS.

---

## 7. Traceability Matrix & Acceptance Criteria

### 7.1 `US-NN` -> `TECH-XXX` -> `RKB-XXX` Matrix

| US | Context | Slug | Dossier | Ticket | Gate |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `US-01` | `<Ctx>` | `<slug>` | `TECH-001` | `RKB-01` | `<cmd>` |

#### Mini-Example (`rkb-chatbot` Rows)

| US | Context | Slug | Dossier | Ticket | Gate |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `US-01` | `Barista` | `hermes-barista` | `TECH-001` | `RKB-01` | `pytest` |
| `US-02` | `Edge` | `edge-qris-pdf` | `TECH-002` | `RKB-02` | `bun test` |
| `US-06` | `Buffer` | `redis-concurrency` | `TECH-003` | `RKB-03` | `bun test` |

### 7.2 Pre-Graduation & DoD Checklist

Before graduating `.scratch/prd.md` to `docs/PRD.md`:

- [ ] **Stories Mapped**: Every `US-NN` has a Context
  and Traceability row.
- [ ] **No Inline Schemas**: JSON schemas & Lua live
  in `dossiers/TECH-XXX-*.md`.
- [ ] **RFC 2119**: Normative rules use uppercase
  BCP 14 keywords (`MUST`, `MUST NOT`).
- [ ] **Zero-Trust**: Zero public inbound ports;
  peak RAM `< 50%`.
- [ ] **SDD CLI**:
  - `bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json`
  - `bun run .agents/scripts/sdd/cli.ts frontier --feature <slug> --json`
- [ ] **Guide Linked**: Deep patterns live in
  `.agents/templates/sdd/references/prd-rfc-guide.md`.

### 7.3 Section 7 Guardrails

- **DO**:
  - Require a runnable test command per row.
  - Run `cli.ts validate` before graduation.
- **DON'T**:
  - Graduate a PRD with unmapped `US-NN` stories.

---

## 8. Out of Scope & Companion References

### 8.1 Out of Scope Summary

- Double-entry ERP bookkeeping or tax ledgers
- Automated courier logistics APIs
- Standalone web storefront or native app
- Unsolicited outbound marketing broadcasts

### 8.2 Companion References

- **Deep PRD & RFC Guide**:
  - `.agents/templates/sdd/references/prd-rfc-guide.md`
- **Business Context Dossier**:
  - `docs/business-context/rkb-roastery.md`
- **Living Feature Specs**:
  - `docs/specs/<feature-slug>/spec.md`
- **SDD Templates (`.agents/templates/sdd/`)**:
  - `spec.draft.template.md`
  - `spec.living.template.md`
  - `technical-design.template.md`
  - `issue.deliberate.template.md`
  - `ticket.implement.template.md`

---

## Appendix A: Authoring Quick-Check

```bash
# 1. Validate active feature workspaces
bun run .agents/scripts/sdd/cli.ts validate \
  --feature <feature-slug> --json

# 2. Check two-phase DAG frontier
bun run .agents/scripts/sdd/cli.ts frontier \
  --feature <feature-slug> --json

# 3. Graduate PRD when all checks pass
bun run .agents/scripts/sdd/cli.ts prd graduate
```

### Quick-Check Rules
- Keep Sections 1–8 in exact order.
- Keep `status: draft` until graduation.
- Update `last_updated` on every edit.
- Use `bun run .agents/scripts/sdd/cli.ts` only.
- Verify all `US-NN` trace to `TECH-XXX`.
- Verify all `TECH-XXX` trace to `RKB-XXX`.
- Verify all `RKB-XXX` have test commands.
- Verify `prd.template.md` links to:
  - `.agents/templates/sdd/references/prd-rfc-guide.md`
  - `docs/business-context/rkb-roastery.md`
- Verify `ufw` drops ports:
  - `80`
  - `443`
  - `5678`
  - `6379`
  - `8642`
- Verify VPS peak RAM stays `< 50%` (`~1,760 MB`).
- Verify `workers/` and `hermes/` exclude `.agents/`.
- Verify `Spec ID` format:
  - `RFC-RKB-<ID>-<YYYY>-V1`
- Verify `status` transitions:
  - `draft` -> `living` on graduation
- Verify `Mermaid` syntax:
  - `flowchart TD`
  - Quote labels with `:` or `()`
- Verify `Three-Layer Domain Defense`:
  - Regex Pre-Hook
  - Prompt Confinement
  - Pydantic Catalog Whitelist
