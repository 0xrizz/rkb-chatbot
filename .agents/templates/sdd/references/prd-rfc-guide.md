---
title: "PRD & RFC Authoring Reference Guide (rkb-chatbot)"
target: rkb-chatbot
status: active
companion_template: ".agents/templates/sdd/prd.template.md"
reference_rfc: "RFC-RKB-BOT-2026-V1"
---

# PRD & RFC Authoring Guide (`rkb-chatbot`)

Reference patterns aligned with `RFC-RKB-BOT-2026-V1`
for authoring PRDs via `.agents/templates/sdd/prd.template.md`.

---

## 1. Architectural Paradigm Comparison

### 1.1 Pola A (Approved) vs. Pattern B (Rejected)

- **Pola A: n8n Ingress & Gateway Master (APPROVED)**
  - n8n (`:5678`) terminates all public webhooks.
  - n8n returns `HTTP 200 OK` in `< 50 ms`.
  - Hermes (`:8642`) runs strictly as an internal
    cognitive co-processor on `rkb_internal`.
  - n8n owns Redis Redlock, Sheets writes, and crons.

- **Pattern B: Hermes Ingress & Orchestrator (REJECTED)**
  - Hermes terminates Telegram webhooks directly.
  - Hermes executes autonomous multi-turn ReAct loops.
  - n8n is demoted to a passive MCP/webhook tool.

### 1.2 Explicit Rejection Rationale for Pattern B

1. **Split-Brain Ingress Defect**:
   - Production ingests three distinct event streams:
     - Synchronous Telegram chat webhooks
     - Async Shopee/Airpay settlement email POSTs
     - 60-second QRIS TTL expiry cron sweeps
   - Hermes only speaks chat protocols and cannot
     ingest settlement webhooks or cron sweeps.
   - Settlement updates in n8n leave Hermes `SessionDB`
     stale, causing false `PENDING` replies.

2. **Telegram Webhook SLA Violation (`< 1,000 ms`)**:
   - Pattern B holds HTTP connections open during
     `4,000–12,000 ms` LLM ReAct loops.
   - Telegram times out and floods duplicate retries.
   - Pola A ACKs in `< 50 ms` and sends `typing`.

3. **Non-Deterministic Financial Mutexes**:
   - Seasonal Argopuro micro-lots have finite stock.
   - Unique codes $k \in [10, 99]$ require atomic CAS.
   - LLMs cannot guarantee mutex isolation; Redis
     Redlock in Pola A enforces deterministic locks.

---

## 2. ZTNA & Container Topology (`flowchart TD`)

Use this boundary model when updating Section 4
of a product PRD:

```mermaid
flowchart TD
    subgraph WAN ["Public Internet & External APIs"]
        TG["Telegram Bot API"]
        MIME["ShopeePay / Airpay Email"]
        Router["Cloud Router (9router / ClassAI)"]
        Sheets["Google Sheets (Katalog / Pesanan)"]
        SMTP["SMTP Relay (Resend / Brevo)"]
    end

    subgraph Edge ["Cloudflare Global Network (Edge ZTNA)"]
        CFT["Cloudflare Tunnel (UDP/7844 QUIC)"]
        CFER["Cloudflare Email Routing"]
        WQRIS["Worker: QRIS (/qris/generate)"]
        WEmail["Worker: Email Ingest"]
        WPDF["Worker: PDF (/invoice/generate)"]
    end

    subgraph VPS ["Ubuntu 24.04 VPS (0 Inbound Ports)"]
        subgraph Bridge ["rkb_internal (172.28.10.0/24)"]
            CFDaemon["cloudflared Daemon"]
            N8N["n8n Gateway (:5678)"]
            REDIS["Redis 7.2 (:6379)"]
            Hermes["Hermes Agent (:8642)"]
        end
    end

    TG -->|"HTTPS Webhook"| CFT
    MIME --> CFER --> WEmail
    WEmail -->|"X-Settlement-Secret"| CFT
    CFT --> CFDaemon --> N8N
    N8N -.->|"HTTP 200 (< 50ms)"| TG
    N8N <-->|"Redlock & Cache"| REDIS
    N8N -->|"http://hermes:8642"| Hermes
    Hermes <-->|"OpenAI Wire"| Router
    N8N -->|"Tag 01/54/63"| WQRIS
    N8N -->|"Single Write"| Sheets
    N8N -->|"pdf-lib"| WPDF
    N8N -->|"sendDocument"| TG
    N8N -->|"DKIM/SPF"| SMTP
```

### 2.1 Trust Boundary Rules
- **WAN -> Edge**: Only Cloudflare terminates TLS.
- **Edge -> VPS**: Outbound `cloudflared` QUIC only.
- **VPS Internal**: `rkb_internal` isolates `:5678`,
  `:6379`, and `:8642` from `0.0.0.0`.

---

## 3. Redis 7.2 Concurrency & Zero-Write Buffering

### 3.1 Authoritative Keyspaces (`noeviction`)

- **`lock:order:{order_id}`**
  - Structure: `String`
  - TTL: `10s` (`PX 10000`)
  - Role: Redlock mutex guarding stock & code $k$

- **`cache:katalog_kopi`**
  - Structure: `String` (Serialized JSON)
  - TTL: `300s` (5 minutes)
  - Role: Zero-read catalog snapshot for chat turns

- **`active_codes:{subtotal_idr}`**
  - Structure: `Hash` / `Bitset`
  - TTL: `1800s` (30 minutes)
  - Role: Tracks active codes $k \in [10, 99]$ (+`[100, 999]`)

- **`session:{telegram_chat_id}`**
  - Structure: `Hash`
  - TTL: `86400s` (24 hours)
  - Role: Maps chat ID to `order_id`, mode, `thread_id`

### 3.2 Redlock Acquisition & Safe Release

```redis
-- Acquire mutex (500ms timeout, 50-100ms jitter)
SET lock:order:{order_id} {token_uuid} NX PX 10000
```

```lua
-- Safe release: delete only if token matches
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
```

### 3.3 Atomic Unique Code Allocation (Lua)

```lua
-- KEYS[1]: active_codes:{subtotal_idr}
-- ARGV[1]: order_id, ARGV[2]: ttl_seconds (1800)
for k = 10, 99 do
    if redis.call("HEXISTS", KEYS[1], k) == 0 then
        redis.call("HSET", KEYS[1], k, ARGV[1])
        redis.call("EXPIRE", KEYS[1], ARGV[2])
        return k
    end
end
for k = 100, 999 do
    if redis.call("HEXISTS", KEYS[1], k) == 0 then
        redis.call("HSET", KEYS[1], k, ARGV[1])
        redis.call("EXPIRE", KEYS[1], ARGV[2])
        return k
    end
end
return -1
```

### 3.4 Zero-Write Ephemeral Buffering
- **Quota Constraint**: Google Sheets allows `60`
  write requests/minute per project.
- **Problem**: 4–7 chat turns per order would hit
  `HTTP 429` at just 9 concurrent customers.
- **Zero-Write Rule**:
  1. Buffer `INIT`, `FAQ_CONSULT`, and `DRAFT` turns
     in Hermes `SessionDB` + Redis `session:*`.
  2. Serve all catalog queries from `cache:katalog_kopi`
     (`0` Sheets reads during chat).
  3. Write `Pesanan_B2B` strictly once on explicit
     `commit_order_reservation`.

---

## 4. SLA, VPS Sizing, & Circuit Breaker Matrices

### 4.1 End-to-End SLA & Latency Budget

| Operation / Seam | Target SLA | Hard Deadline | Failure Mitigation |
| :--- | :--- | :--- | :--- |
| Telegram Webhook ACK | `< 50 ms` | `< 1,000 ms` | Immediate `200 OK` + async |
| Hermes Barista Turn | `< 2,500 ms` | `4,000 ms` | Trip to Tier 2 / Tier 3 |
| EMVCo QRIS Worker | `< 100 ms` (P95) | `< 1,500 ms` | V8 isolate, pure JS CRC16 |
| Settlement Match | `< 3,000 ms` | `< 5,000 ms` | Silent drop if unmatched |
| PDF Worker (`pdf-lib`) | `< 200 ms` (P99) | `< 1,000 ms` | Zero headless browser |
| TTL Expiry Sweep | `<= 60 s` | `<= 60 s` | 4-step atomic rollback |

### 4.2 VPS Memory Budget (`2 vCPU / 4 GB RAM`)

Host: Ubuntu 24.04 LTS Minimal + `4 GB` NVMe swap
(`vm.swappiness = 10`).

| Daemon / Container | Idle RAM | Peak RAM | Hard Limit |
| :--- | :--- | :--- | :--- |
| Linux Host OS | `380 MB` | `450 MB` | Kernel |
| Docker + `containerd` | `110 MB` | `130 MB` | System |
| `cloudflared` | `25 MB` | `40 MB` | `128M` |
| `redis:7.2-alpine` | `15 MB` | `30 MB` | `128M` |
| `n8nio/n8n` | `280 MB` | `650 MB` | `1280M` |
| `hermes-agent` | `210 MB` | `460 MB` | `1024M` |
| **Total Stack** | **`1,020 MB`** | **`1,760 MB`** | **`2,560M`** |

- **Headroom**: `2,336 MB` (`57%` free) at peak.
- **Local LLM Fallacy**: Running 8B Q4 Ollama locally
  needs `~8,945 MB` RAM (`-4,849 MB` deficit), causing
  immediate OOM kills and `50s` webhook timeouts.

### 4.3 Three-Tier Multi-Provider Circuit Breaker

```yaml
tier_1:
  provider: "Hermes Agent (http://hermes:8642)"
  deadline_ms: 4000
  on_timeout: "trip_to_tier_2"
tier_2:
  provider: "n8n AI Agent (Gemini 3.8 Flash)"
  deadline_ms: 4000
  on_timeout: "trip_to_tier_3"
tier_3:
  provider: "Deterministic Telegram Inline Keyboards"
  llm_dependency: false
  guarantee: "100% checkout availability"
```

---

## 5. STRIDE & ZTNA Security Checklist

Use this checklist when auditing Section 6 of a PRD:

### 5.1 Spoofing
- [ ] Verify `X-Telegram-Bot-Api-Secret-Token` header.
- [ ] Verify `X-Settlement-Secret` on email worker POST.
- [ ] Reject requests missing valid tunnel provenance.

### 5.2 Tampering
- [ ] Enforce Redlock token check on mutex release.
- [ ] Recompute EMVCo Tag 63 CRC16 (`0x1021`) on edge.
- [ ] Validate `update_id` deduplication (`15 min` TTL).

### 5.3 Repudiation
- [ ] Log `order_id`, `chat_id`, and timestamps in
  `Pesanan_B2B` upon `commit_order_reservation`.
- [ ] Retain DKIM/SPF/DMARC headers on SMTP receipts.

### 5.4 Information Disclosure
- [ ] Zero secrets in Git (enforce `gitleaks` hooks).
- [ ] Escape user strings in Telegram HTML & PDFs.
- [ ] Bind containers to `rkb_internal` (`172.28.10.0/24`)
  to prevent Docker `iptables` public exposure.

### 5.5 Denial of Service
- [ ] `ufw` drops 100% inbound on `80,443,5678,6379,8642`.
- [ ] Zero-Write buffering shields Sheets `60 req/min`.
- [ ] `cache:katalog_kopi` shields Sheets reads (`0` reads).
- [ ] Prohibit Puppeteer/Chromium and local LLM weights.

### 5.6 Elevation of Privilege
- [ ] Enforce **Two-Tier State Separation**: Hermes
  MUST NOT hold tools to write `PAID` or `DELIVERED`.
- [ ] Enforce **Three-Layer Terroir Defense** (Regex +
  Prompt + Pydantic `Katalog_Kopi` whitelist).

---

## 6. Full Traceability Matrix (`US-01`..`US-07`)

Model Section 7 of your PRD after this complete
`rkb-chatbot` traceability example:

| US | Bounded Context | Slug | Dossier | Ticket | Verification Gate |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `US-01` | `Cognitive Barista` | `hermes-barista` | `TECH-001` | `RKB-01` | `pytest hermes/tests/test_slots.py` |
| `US-02` | `Edge Payment & PDF` | `edge-qris-pdf` | `TECH-002` | `RKB-02` | `bun test workers/tests/qris.test.ts` |
| `US-03` | `Cognitive Barista` | `hermes-barista` | `TECH-001` | `RKB-03` | `pytest hermes/tests/test_terroir.py` |
| `US-04` | `Edge Payment & PDF` | `edge-qris-pdf` | `TECH-004` | `RKB-04` | `bun test workers/tests/pdf.test.ts` |
| `US-05` | `Cognitive Barista` | `hermes-barista` | `TECH-001` | `RKB-05` | `pytest hermes/tests/test_brew_rag.py` |
| `US-06` | `Concurrency & Buffer` | `redis-concurrency` | `TECH-003` | `RKB-06` | `bun test workflows/tests/expiry.test.ts` |
| `US-07` | `Ingress & Gateway` | `n8n-gateway` | `TECH-005` | `RKB-07` | `bun test workflows/tests/catalog.test.ts` |

### 6.1 SDD CLI Verification Commands

Run these commands before graduating any PRD or
feature specification:

```bash
# Validate feature workspace & INV-SDD-06 gates
bun run .agents/scripts/sdd/cli.ts validate \
  --feature <feature-slug> --json

# Verify Phase 1 issues resolved before Phase 2
bun run .agents/scripts/sdd/cli.ts frontier \
  --feature <feature-slug> --json

# Graduate product PRD to docs/PRD.md
bun run .agents/scripts/sdd/cli.ts prd graduate
```

---

## 7. RFC-Aligned Worked Reference Patterns

### 7.1 Supervised Two-Tier State Machine & Expiry

```yaml
tier_1_ephemeral:
  owner: "Hermes SessionDB + Redis session:{chat_id}"
  states:
    - INIT
    - FAQ_CONSULT
    - DRAFT
  sheets_writes: 0

tier_2_financial:
  owner: "n8n Deterministic Orchestrator"
  states:
    - PENDING_PAYMENT
    - PAID
    - EXPIRED
  hermes_write_access: false
```

#### 4-Step 30-Minute TTL Expiry Rollback (`US-06`)
When the 60-second n8n cron sweep finds
`waktu_kedaluwarsa <= NOW()` on `PENDING_PAYMENT`:

1. **Mutate Ledger**:
   - Set status to `EXPIRED` in `Pesanan_B2B`.
2. **Restore Stock**:
   - Atomically increment reserved qty in Redis
     and Google Sheets `Katalog_Kopi`.
3. **Release Unique Code**:
   - Delete code $k$ from `active_codes:{subtotal_idr}`.
4. **Notify Customer**:
   - Send Telegram message with inline button:
     `[🔄 Pesan Ulang / Refresh QRIS]`.

### 7.2 EMVCo Dynamic QRIS Mutation (`US-02`)

```yaml
endpoint: "POST /qris/generate"
runtime: "Cloudflare Worker (V8 Isolate)"
sla_p95_ms: 100
steps:
  - tag: "01"
    action: "Mutate static '11' -> dynamic '12'"
    result: "010212"
  - tag: "54"
    action: "Inject exact integer nominal + length"
    example_nominal: 110042
    result: "5406110042"
  - tag: "63"
    action: "Append '6304' + recompute CRC16-CCITT"
    polynomial: "0x1021"
    init: "0xFFFF"
```

### 7.3 Model Router Environment Stratification

```yaml
development:
  ROUTER_BASE_URL: "http://host.docker.internal:20128/v1"
  ROUTER_MODEL: "<local-9router-alias>"
  wire_format: "POST /v1/chat/completions"

production:
  ROUTER_BASE_URL: "https://router.classai.id/v1"
  ROUTER_MODEL: "<classai-prod-model>"
  wire_format: "POST /v1/chat/completions"
```

### 7.4 Docker Compose `rkb_internal` & Memory Bounds

```yaml
networks:
  rkb_internal:
    driver: bridge
    internal: true
    ipam:
      config:
        - subnet: 172.28.10.0/24

services:
  cloudflared:
    image: cloudflare/cloudflared:latest
    mem_limit: 128m
    networks:
      - rkb_internal

  redis:
    image: redis:7.2-alpine
    command: ["redis-server", "--maxmemory-policy", "noeviction"]
    mem_limit: 128m
    networks:
      - rkb_internal

  n8n:
    image: n8nio/n8n:latest
    mem_limit: 1280m
    environment:
      NODE_OPTIONS: "--max-old-space-size=1024"
    networks:
      - rkb_internal

  hermes-agent:
    image: rkb/hermes-agent:latest
    mem_limit: 1024m
    networks:
      - rkb_internal
```

### 7.5 Three-Layer Argopuro Terroir Defense (`US-03`, `US-05`)

```yaml
layer_1_regex_prehook:
  trigger: "(?i)(gayo|toraja|kintamani|mandailing)"
  action: "Flag external origin before LLM turn"

layer_2_prompt_confinement:
  rule: "Polite refusal + redirect to Mount Argopuro"
  allowed_origins:
    - "Arabika Argopuro Cikasur SIAF"
    - "Arabika Argopuro Tapai Moka"
    - "Arabika Argopuro Honey"
    - "Arabika Argopuro Winey"

layer_3_pydantic_whitelist:
  check: "sku in cached Katalog_Kopi (status_aktif == true)"
  on_invalid: "Reject with ORIGIN_REJECTED"
```

### 7.6 Grinding Irreversibility Gate (`US-01`)

```yaml
mandatory_4_slot_tuple:
  - sku
  - packaging_tier   # 100g | 200g | 1kg | 25kg
  - grind_size       # whole_bean | fine | medium | coarse
  - quantity

grinding_gate:
  condition: "grind_size != 'whole_bean'"
  require: "brewing_method_confirmed == true"
  advisory: "Warn that grinding is irreversible"
```

### 7.7 Settlement Reconciliation & PDF Dispatch (`US-02`, `US-04`)

```yaml
settlement_ingest:
  source: "Cloudflare Email Routing -> Worker"
  header: "X-Settlement-Secret"
  match_rule: "exact nominal + status == PENDING_PAYMENT"
  unmatched_action: "HTTP 200 OK silent drop (no corruption)"
  sla_ms: 3000

pdf_invoice_worker:
  endpoint: "POST /invoice/generate"
  engine: "pdf-lib (pure JS, no Chromium)"
  sla_p99_ms: 200
  channels:
    - "Telegram sendDocument"
    - "Transactional SMTP (SPF/DKIM/DMARC)"
```

---

## 8. Quick-Reference Anti-Patterns

- **Anti-Pattern 1: Direct Sheets Writes Per Turn**
  - *Symptom*: `HTTP 429 RESOURCE_EXHAUSTED` at 9 users.
  - *Fix*: Zero-Write buffering in `SessionDB` + Redis.

- **Anti-Pattern 2: LLM-Generated Unique Codes**
  - *Symptom*: Duplicate `nominal_unik` collisions.
  - *Fix*: Atomic Redis Lua script (`k in 10..99`).

- **Anti-Pattern 3: Hermes Writing `PAID` Status**
  - *Symptom*: Prompt-injected or hallucinated payment.
  - *Fix*: Two-Tier State Separation; n8n owns `PAID`.

- **Anti-Pattern 4: Headless Browser PDF Rendering**
  - *Symptom*: VPS OOM kill under concurrent invoices.
  - *Fix*: Serverless Cloudflare Worker with `pdf-lib`.

- **Anti-Pattern 5: Hardcoded Product Copy in PRD**
  - *Symptom*: Spec re-certification on price changes.
  - *Fix*: Reference `docs/business-context/rkb-roastery.md`.

---

## 9. PRD Pre-Graduation Review Checklist

Use this final gate before running `prd graduate`:

### 9.1 Structural & Governance Checks
- [ ] All 8 RFC sections present in order.
- [ ] `status: draft` until graduation.
- [ ] `Spec ID` matches `RFC-RKB-<ID>-<YYYY>-V1`.
- [ ] `docs/business-context/rkb-roastery.md` linked.
- [ ] Zero `RSH-*.md` or `GRILL-*.md` references.

### 9.2 Architecture & Security Checks
- [ ] Pola A (n8n master) vs. Pattern B documented.
- [ ] Mermaid `flowchart TD` shows trust boundaries.
- [ ] Redis 7.2 `noeviction` & TTLs defined.
- [ ] Zero-Write Sheets buffering enforced.
- [ ] `ufw` drops `80, 443, 5678, 6379, 8642`.
- [ ] `rkb_internal` isolates container IPC.
- [ ] Peak VPS RAM `< 50%` (`~1,760 MB / 4,096 MB`).
- [ ] 3-Tier Circuit Breaker deadlines set.
- [ ] 3-Layer Terroir Defense specified.

### 9.3 Traceability & CLI Checks
- [ ] Every `US-NN` maps to a Bounded Context.
- [ ] Every `US-NN` maps to `TECH-XXX` + `RKB-XXX`.
- [ ] Every `RKB-XXX` has an automated test command.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate` passes.
- [ ] `bun run .agents/scripts/sdd/cli.ts frontier` passes.
- [ ] `.agents/templates/sdd/prd.template.md` synced.

### 9.4 Graduation Sign-Off Block

```yaml
sign_off:
  spec_id: "RFC-RKB-<ID>-<YYYY>-V1"
  status: "ready_for_graduation"
  checks:
    - "us_nn_mapped: true"
    - "tech_dossiers_accepted: true"
    - "rkb_tickets_verified: true"
    - "ztna_ufw_locked: true"
    - "ram_under_50_pct: true"
    - "zero_write_sheets: true"
  commands:
    - "bun run .agents/scripts/sdd/cli.ts validate"
    - "bun run .agents/scripts/sdd/cli.ts prd graduate"
```
