# Hermes Agent & n8n Hybrid Topology RFC Amendment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Formally amend `docs/RFC.md` to integrate the Nous Research Hermes Agent runtime as an internal cognitive co-processor within an n8n-orchestrated hybrid topology, enforcing two-tier state separation, Redis-backed concurrency, stratified model routing (9router vs classai.id), and 3-layer Argopuro terroir confinement.

**Architecture:** A containerized hybrid architecture standardizing on Pattern A (n8n Ingress & Gateway Master) with Hermes Agent operating strictly as an internal microservice over an isolated Docker bridge network. The system separates conversational state (Hermes SessionDB) from the transactional ledger (Google Sheets + Redis), guarded by a 3-tier multi-provider circuit breaker and an automated 4-step 30-minute TTL expiry rollback daemon.

**Tech Stack:** IETF RFC 2119/8174 Markdown, Nous Research Hermes Agent runtime (`hermes-agent`), n8n Workflow Automation Platform, Redis 7.2 Alpine, Cloudflare Tunnel (`cloudflared`), Cloudflare Workers (EMVCo QRIS & Email Ingestion), Google Sheets API, Google Gemini Flash via 9router & ClassAI Router.

**Spec & Primary Research Dossiers:**
Implementers MUST read the companion research dossiers before implementing each task:
1. **Master Synthesis**: [`hermes-agent-n8n-synthesis.md`](file:///home/rizz/.gemini/antigravity/brain/92db148c-86ae-4f5a-92de-3925204892ed/hermes-agent-n8n-synthesis.md) — Comprehensive technical consensus and topological diagrams.
2. **Grilling Shared Understanding**: [`grilling-shared-understanding.md`](file:///home/rizz/.gemini/antigravity/brain/92db148c-86ae-4f5a-92de-3925204892ed/grilling-shared-understanding.md) — Final locked decisions across 8 architectural pillars.
3. **Track 1 Dossier**: [`dossier-track-1-hermes-agent-framework.md`](file:///home/rizz/.gemini/antigravity/brain/92db148c-86ae-4f5a-92de-3925204892ed/dossier-track-1-hermes-agent-framework.md) — Nous Research Hermes Agent runtime, memory system, and Hermes 3 function calling.
4. **Track 2 Dossier**: [`dossier-track-2-hermes-n8n-composition.md`](file:///home/rizz/.gemini/antigravity/brain/92db148c-86ae-4f5a-92de-3925204892ed/dossier-track-2-hermes-n8n-composition.md) — Pattern A vs Pattern B analysis, Telegram webhook SLA, and Circuit Breaker logic.
5. **Track 3 Dossier**: [`dossier-track-3-rfc-guardrails-impact.md`](file:///home/rizz/.gemini/antigravity/brain/92db148c-86ae-4f5a-92de-3925204892ed/dossier-track-3-rfc-guardrails-impact.md) — Two-Tier State Machine, Pydantic contracts, Google Sheets 60 req/min quota shield, and Argopuro 3-layer defense.
6. **Track 4 Dossier**: [`dossier-track-4-vps-ztna-infrastructure.md`](file:///home/rizz/.gemini/antigravity/brain/92db148c-86ae-4f5a-92de-3925204892ed/dossier-track-4-vps-ztna-infrastructure.md) — Ubuntu VPS sizing, Docker Compose stack, and Cloudflare Tunnel ZTNA rules.
7. **Business Context**: [`docs/business-context/rkb-roastery.md`](file:///home/rizz/dev/rkb-chatbot/docs/business-context/rkb-roastery.md) — RKB Roastery domain SSOT and coffee catalog seed.
8. **Canonical Template**: [`docs/template/RFC.template.md`](file:///home/rizz/dev/rkb-chatbot/docs/template/RFC.template.md) — Structural standard for RFC sections.

## Global Constraints

- Scope is strictly restricted to modifying `docs/RFC.md`. No other documentation or artifact files are modified in this plan.
- Technical specification must strictly standardize on Pattern A (n8n Ingress & Gateway Master); Pattern B is strictly prohibited.
- Hermes Agent must operate exclusively as an internal Docker microservice (`http://hermes:8642`) within the private `rkb_internal` bridge network (`172.28.10.0/24`) and must never be exposed directly to the public internet.
- Hermes Agent possesses zero privilege to write or transition order states to `PAID` or `DELIVERED` in `Pesanan_B2B`.
- State mutation to `PAID` is exclusively driven by verified Cloudflare Email Worker callbacks carrying a valid `X-Settlement-Secret` header.
- Multi-turn conversational drafting must be buffered ephemerally in Hermes local storage and Redis; Google Sheets is written strictly once per completed order reservation to protect the 60 write req/min quota.
- Model router configuration must use standard OpenAI Chat Completions wire format: Development via `http://host.docker.internal:20128/v1` (9router), Production via `https://router.classai.id/v1` (ClassAI Router).
- Public inbound ports 80, 443, 5678, 8000, and 8642 on the Ubuntu VPS must remain 100% blocked from WAN, routed solely via outbound Cloudflare Tunnel (`cloudflared` UDP/7844).
- Legal enterprise entity must strictly remain `RKB Roastery` (unincorporated UMKM, Banjarsengon, Jember) with single coffee origin exclusivity to Mount Argopuro (*Java Rengganis*).

## Review Focus

1. **Split-Brain Ingress Drift**: An asynchronous Airpay settlement email webhook or 60s cron TTL sweep modifies order status without updating active conversational context, or vice-versa. (Expected: All ingress routes through n8n to synchronize state across Redis and Google Sheets before notifying Telegram).
2. **Google Sheets Quota Saturation**: A customer modifying items across 8 conversational turns triggers 8 intermediate sheet row writes, starving other users. (Expected: Zero intermediate writes during `DRAFT`; writes occur strictly once upon `commit_order_reservation`).
3. **Terroir Origin Hallucination**: A customer prompts for external beans (e.g., Gayo Winey) and the LLM approves the order. (Expected: 3-layer defense intercepts keywords, politely refuses, suggests Argopuro flavor equivalents, and Pydantic tool blocks the checkout).
4. **Unique Code Concurrency Collision**: Two customers checkout identical Rp75,000 orders simultaneously and receive the same 2-digit unique code $k$. (Expected: Redis Redlock mutex and atomic bitsets allocate unique $k \in [10, 99]$ without race conditions).
5. **Grinding Irreversibility Dispute**: Customer orders ground coffee without confirming brewing apparatus, resulting in an unreturnable mis-ground delivery. (Expected: Mandatory `brewing_method_confirmed` gate halts checkout until explicit customer consent is captured).

---

### Task 1: Refactor RFC System Overview, Ingress Topology, & PRD Scope (Sections 1 & 2)

**Files:**
- Modify: `docs/RFC.md:1-125`
- Test: `docs/superpowers/plans/verify-task-1.sh`

**Interfaces:**
- Consumes:
  - `grilling-shared-understanding.md:Section 2.1` (Pola A Ingress Master & Gateway)
  - `hermes-agent-n8n-synthesis.md:Section 1 & 2` (Topological baseline & Ingress flow)
  - `dossier-track-2-hermes-n8n-composition.md:Section 2 & 3` (Pattern A vs Pattern B rationale & Telegram SLA $< 1000\text{ ms}$)
- Produces: Updated Sections 1 and 2 of `docs/RFC.md` incorporating the Hermes-n8n hybrid topology, internal cognitive microservice placement, and new PRD user stories.

- [x] **Step 1: Write verification script to assert required topology sections and user stories**

Create verification script in `docs/superpowers/plans/verify-task-1.sh`:
```bash
#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "Pola A (n8n Ingress & Gateway Master)" "$RFC" || { echo "FAIL: Pattern A missing in RFC Section 1"; exit 1; }
grep -q "Hermes Agent" "$RFC" || { echo "FAIL: Hermes Agent missing in RFC Section 1"; exit 1; }
grep -q "Cognitive Co-Processor" "$RFC" || { echo "FAIL: Cognitive Co-Processor designation missing"; exit 1; }
grep -q "User Story 5" "$RFC" || { echo "FAIL: User Story 5 missing in RFC Section 2"; exit 1; }
grep -q "User Story 6" "$RFC" || { echo "FAIL: User Story 6 missing in RFC Section 2"; exit 1; }
grep -q "Split-Brain Ingress" "$RFC" || { echo "FAIL: Split-Brain Ingress defect rationale missing"; exit 1; }
echo "PASS: Task 1 verification passed"
```

- [x] **Step 2: Run verification script to confirm it fails**

Run: `bash docs/superpowers/plans/verify-task-1.sh`  
Expected: FAIL

- [x] **Step 3: Update `docs/RFC.md` Sections 1 & 2 based on Dossier Track 2 and Synthesis**

Amend `docs/RFC.md`:
- **Section 1.1 & 1.3**: Update system overview to state that conversational intelligence is powered by Nous Research Hermes Agent running as an internal cognitive co-processor (`http://hermes:8642`), orchestrated exclusively by n8n.
- **Section 1.3.1 (Architectural Paradigm)**: Explicitly formalize **Pola A (n8n Ingress & Gateway Master)**. Document the explicit rejection of Pattern B, citing the *Split-Brain Ingress* vulnerability where external settlement email webhooks and 60-second cron sweeps cannot be ingested by Hermes Gateway without state divergence.
- **Section 1.4**: Update the system topology Mermaid diagram in RFC.md to show:
  `Telegram -> Cloudflare Tunnel -> n8n -> [Hermes Agent microservice on port 8642, Redis 7.2, Cloudflare Workers, Google Sheets]`.
- **Section 2.2**: Add PRD User Story 5 (*Konsultasi Seduh & Karakteristik Rasa Multi-Turn oleh Barista RKB*) and User Story 6 (*Notifikasi Proaktif Kedaluwarsa Pesanan & One-Click Re-Order*).

- [x] **Step 4: Run verification script to confirm it passes**

Run: `bash docs/superpowers/plans/verify-task-1.sh`  
Expected: PASS

- [x] **Step 5: Commit changes**

```bash
git add docs/RFC.md docs/superpowers/plans/verify-task-1.sh
git commit -m "docs(rfc): update system overview, topology, and PRD scope for Hermes-n8n hybrid pattern"
```

---

### Task 2: Formalize In-Memory Redis Data Schema & Concurrency Contracts (Section 3)

**Files:**
- Modify: `docs/RFC.md:126-240`
- Test: `docs/superpowers/plans/verify-task-2.sh`

**Interfaces:**
- Consumes:
  - `grilling-shared-understanding.md:Section 2.5` (In-Memory Concurrency & Redis Key Schema)
  - `dossier-track-2-hermes-n8n-composition.md:Section 4` (Redis Lua scripts, atomic code allocation, and Redlock mutex)
  - `dossier-track-3-rfc-guardrails-impact.md:Section 3.4` (Google Sheets 60 req/min quota shield via Redis caching)
- Produces: Section 3.1 & 3.3 in `docs/RFC.md` defining Redis key namespaces, TTLs, and Redlock distributed locking contracts.

- [x] **Step 1: Write verification script to assert Redis schema contracts**

Create verification script in `docs/superpowers/plans/verify-task-2.sh`:
```bash
#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "lock:order:{order_id}" "$RFC" || { echo "FAIL: lock:order namespace missing in Section 3"; exit 1; }
grep -q "cache:katalog_kopi" "$RFC" || { echo "FAIL: cache:katalog_kopi namespace missing in Section 3"; exit 1; }
grep -q "active_codes:{subtotal_idr}" "$RFC" || { echo "FAIL: active_codes namespace missing in Section 3"; exit 1; }
grep -q "session:{telegram_chat_id}" "$RFC" || { echo "FAIL: session namespace missing in Section 3"; exit 1; }
grep -q "Redlock" "$RFC" || { echo "FAIL: Redlock algorithm missing in Section 3"; exit 1; }
grep -q "Zero-Write Ephemeral Buffering" "$RFC" || { echo "FAIL: Zero-Write Buffering missing in Section 3"; exit 1; }
echo "PASS: Task 2 verification passed"
```

- [x] **Step 2: Run verification script to confirm it fails**

Run: `bash docs/superpowers/plans/verify-task-2.sh`  
Expected: FAIL

- [x] **Step 3: Update `docs/RFC.md` Section 3 based on Dossier Track 2 and Track 3**

Amend `docs/RFC.md`:
- **Section 3.1**: Introduce the Redis In-Memory Data Store specification:
  - Add table defining the 4 key namespaces, Redis data structures (String, Bitset, Hash), and strict TTL policies:
    1. `lock:order:{order_id}` (String, TTL: 10s) — Distributed mutex lock via Redlock.
    2. `cache:katalog_kopi` (String/JSON, TTL: 300s) — In-memory snapshot of active bean inventory, reducing Google Sheets read quota to 0 during chat turns.
    3. `active_codes:{subtotal_idr}` (Bitset/Set, TTL: 1800s) — Atomic tracker for allocated unique codes $k \in [10, 99]$.
    4. `session:{telegram_chat_id}` (Hash, TTL: 86400s) — Session state binding Telegram Chat ID to active Order ID and Hermes Agent conversation thread.
- **Section 3.2 & 3.3**: Update Google Sheets contracts to formally mandate **Zero-Write Ephemeral Buffering**: intermediate conversational slot-filling turns are buffered strictly in Hermes `SessionDB` and Redis; `Pesanan_B2B` is written strictly once upon `commit_order_reservation`.

- [x] **Step 4: Run verification script to confirm it passes**

Run: `bash docs/superpowers/plans/verify-task-2.sh`  
Expected: PASS

- [x] **Step 5: Commit changes**

```bash
git add docs/RFC.md docs/superpowers/plans/verify-task-2.sh
git commit -m "docs(rfc): formalize Redis in-memory schema, key namespaces, and Redlock concurrency"
```

---

### Task 3: Specify Supervised Two-Tier State Machine, Pydantic Gating & Argopuro Terroir Defense (Section 4)

**Files:**
- Modify: `docs/RFC.md:241-380`
- Test: `docs/superpowers/plans/verify-task-3.sh`

**Interfaces:**
- Consumes:
  - `grilling-shared-understanding.md:Section 2.2, 2.6, 2.7` (Two-Tier State Machine, Terroir Defense, Expiry)
  - `dossier-track-3-rfc-guardrails-impact.md:Section 2.1, 2.2, 2.3` (Formal State Definitions, Pydantic Schema Contracts, and Origin Interceptor)
  - `docs/business-context/rkb-roastery.md` (Argopuro Java Rengganis terroir & processing profiles)
- Produces: Updated Section 4 in `docs/RFC.md` detailing the decoupled Two-Tier state machine, tool boundaries, and 3-layer origin defense.

- [x] **Step 1: Write verification script to assert state machine and guardrail specifications**

Create verification script in `docs/superpowers/plans/verify-task-3.sh`:
```bash
#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "Supervised Two-Tier State Architecture" "$RFC" || { echo "FAIL: Two-Tier State Architecture missing in Section 4"; exit 1; }
grep -q "Three-Layer Origin Defense" "$RFC" || { echo "FAIL: Three-Layer Origin Defense missing in Section 4"; exit 1; }
grep -q "brewing_method_confirmed" "$RFC" || { echo "FAIL: brewing_method_confirmed gate missing in Section 4"; exit 1; }
grep -q "ORIGIN_REJECTED" "$RFC" || { echo "FAIL: ORIGIN_REJECTED error code missing in Section 4"; exit 1; }
grep -q "commit_order_reservation" "$RFC" || { echo "FAIL: commit_order_reservation tool contract missing in Section 4"; exit 1; }
echo "PASS: Task 3 verification passed"
```

- [x] **Step 2: Run verification script to confirm it fails**

Run: `bash docs/superpowers/plans/verify-task-3.sh`  
Expected: FAIL

- [x] **Step 3: Update `docs/RFC.md` Section 4 based on Dossier Track 3**

Amend `docs/RFC.md`:
- **Section 4.1**: Formalize the **Supervised Two-Tier State Machine**:
  - *Tier 1 (Conversational/Negotiation Tier)*: States `INIT`, `FAQ_CONSULT`, and `DRAFT` managed ephemerally within Hermes Agent `SessionDB` (SQLite+FTS5).
  - *Tier 2 (Transactional Ledger Tier)*: States `PENDING_PAYMENT`, `PAID`, `DELIVERED`, `EXPIRED`, and `CANCELLED` managed deterministically by n8n in Google Sheets.
  - *Non-Negotiable Invariant*: Hermes Agent has zero privilege to write or transition orders to `PAID` or `DELIVERED`. `PAID` is triggered exclusively by verified Cloudflare Email Worker settlement callbacks with `X-Settlement-Secret`.
  - *Automated 4-Step 30-Min TTL Expiry Workflow*: 60-second cron sweep detects `waktu_kedaluwarsa <= NOW()` $\to$ (1) mutate `Pesanan_B2B` status to `EXPIRED`, (2) atomically restore stock in Redis and Sheets, (3) clear unique code $k$ in Redis, (4) send proactive Telegram re-order prompt.
- **Section 4.2**: Detail Pydantic Schema Contracts and Domain Guardrails:
  - Formalize 4 mandatory slot parameters (`packaging_grams`, `grind_size`, `quantity`, `shipping_address`).
  - Add **Grinding Irreversibility Advisory**: Ground coffee orders mandate explicit verification of brewing method (`brewing_method_confirmed: true`) before checkout can be committed.
  - Formalize **Three-Layer Mount Argopuro Terroir Defense**:
    1. *Layer 1*: Pre-hook regex interceptor catches external origin tokens (Gayo, Toraja, Mandailing, Kintamani, Sidikalang).
    2. *Layer 2*: System prompt mandates polite refusal and flavor mapping to Argopuro beans (e.g. Gayo/fruity $\to$ Argopuro Winey SIAF).
    3. *Layer 3*: Pydantic tool handler throws `ORIGIN_REJECTED` if external SKU is passed to `update_order_draft`.

- [x] **Step 4: Run verification script to confirm it passes**

Run: `bash docs/superpowers/plans/verify-task-3.sh`  
Expected: PASS

- [x] **Step 5: Commit changes**

```bash
git add docs/RFC.md docs/superpowers/plans/verify-task-3.sh
git commit -m "docs(rfc): formalize two-tier state machine, Pydantic gating, and Argopuro terroir defense"
```

---

### Task 4: Specify Three-Tier Multi-Provider Circuit Breaker & Router Environment Stratification (Section 5)

**Files:**
- Modify: `docs/RFC.md:381-500`
- Test: `docs/superpowers/plans/verify-task-4.sh`

**Interfaces:**
- Consumes:
  - `grilling-shared-understanding.md:Section 2.3 & 2.4` (Router Stratification & Circuit Breaker)
  - `dossier-track-2-hermes-n8n-composition.md:Section 3.3` (3-Tier Failover Architecture)
  - `dossier-track-1-hermes-agent-framework.md:Section 2.2` (Hermes API Server wire format)
- Produces: Section 5.3 in `docs/RFC.md` detailing multi-provider failover, timeout thresholds, and router environment variables.

- [ ] **Step 1: Write verification script to assert circuit breaker and router configuration**

Create verification script in `docs/superpowers/plans/verify-task-4.sh`:
```bash
#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "Three-Tier Multi-Provider Circuit Breaker" "$RFC" || { echo "FAIL: Circuit Breaker missing in Section 5"; exit 1; }
grep -q "ROUTER_BASE_URL" "$RFC" || { echo "FAIL: ROUTER_BASE_URL missing in Section 5"; exit 1; }
grep -q "9router" "$RFC" || { echo "FAIL: 9router missing in Section 5"; exit 1; }
grep -q "router.classai.id" "$RFC" || { echo "FAIL: router.classai.id missing in Section 5"; exit 1; }
grep -q "Telegram Inline Keyboards" "$RFC" || { echo "FAIL: Telegram Keyboards fallback missing in Section 5"; exit 1; }
echo "PASS: Task 4 verification passed"
```

- [ ] **Step 2: Run verification script to confirm it fails**

Run: `bash docs/superpowers/plans/verify-task-4.sh`  
Expected: FAIL

- [ ] **Step 3: Update `docs/RFC.md` Section 5 based on Dossier Track 1 and Track 2**

Amend `docs/RFC.md`:
- **Section 5.3**: Specify the High Availability & Multi-Provider Circuit Breaker:
  - *Tier 1 (Primary)*: Hermes Agent API Server (`POST http://hermes:8642/v1/chat/completions`) utilizing Router backend.
  - *Tier 2 (Warm Failover)*: Native n8n AI Agent with Google Gemini 3.8 Flash structured JSON output. Trigger condition: 3 consecutive timeouts $> 4\text{s}$ or HTTP 5xx/429 responses from Tier 1.
  - *Tier 3 (Cold Fallback)*: Deterministic Telegram Inline Keyboards ("Pilih Biji", "Pilih Ukuran", "Pilih Gilingan") guaranteeing 100% order intake availability during total LLM/network failure.
- **Section 5.4**: Detail Router Environment Variable Stratification:
  - Define uniform OpenAI wire format across environments.
  - *Development*: `ROUTER_BASE_URL="http://host.docker.internal:20128/v1"`, `ROUTER_MODEL="gemini-3.8-flash"` via local 9router (enabling headroom, token saving, and caching).
  - *Production*: `ROUTER_BASE_URL="https://router.classai.id/v1"`, `ROUTER_MODEL="gemini-3.8-flash"`, `ROUTER_API_KEY="sk-..."` via ClassAI Router.

- [ ] **Step 4: Run verification script to confirm it passes**

Run: `bash docs/superpowers/plans/verify-task-4.sh`  
Expected: PASS

- [ ] **Step 5: Commit changes**

```bash
git add docs/RFC.md docs/superpowers/plans/verify-task-4.sh
git commit -m "docs(rfc): specify three-tier circuit breaker and router environment stratification"
```

---

### Task 5: Specify Production Docker Compose Stack, ZTNA Rules, & VPS Sizing (Section 6)

**Files:**
- Modify: `docs/RFC.md:501-630`
- Test: `docs/superpowers/plans/verify-task-5.sh`

**Interfaces:**
- Consumes:
  - `grilling-shared-understanding.md:Section 2.8` (Zero-Trust Infrastructure & Resource Sizing)
  - `dossier-track-4-vps-ztna-infrastructure.md:Section 2, 3, 4` (Docker Compose file, UFW rules, and Sizing Table)
- Produces: Updated Section 6 in `docs/RFC.md` with production `docker-compose.yml`, internal DNS networking, and resource allocation tables.

- [ ] **Step 1: Write verification script to assert infrastructure and Docker compose contracts**

Create verification script in `docs/superpowers/plans/verify-task-5.sh`:
```bash
#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "rkb_internal" "$RFC" || { echo "FAIL: rkb_internal bridge missing in Section 6"; exit 1; }
grep -q "hermes-agent" "$RFC" || { echo "FAIL: hermes-agent container missing in Section 6"; exit 1; }
grep -q "redis:" "$RFC" || { echo "FAIL: redis container missing in Section 6"; exit 1; }
grep -q "cloudflared" "$RFC" || { echo "FAIL: cloudflared missing in Section 6"; exit 1; }
grep -q "1,760 MB" "$RFC" || { echo "FAIL: VPS peak memory specification missing in Section 6"; exit 1; }
echo "PASS: Task 5 verification passed"
```

- [ ] **Step 2: Run verification script to confirm it fails**

Run: `bash docs/superpowers/plans/verify-task-5.sh`  
Expected: FAIL

- [ ] **Step 3: Update `docs/RFC.md` Section 6 based on Dossier Track 4**

Amend `docs/RFC.md`:
- **Section 6.1**: Incorporate the Ubuntu VPS Resource Sizing Table:
  - Sizing for budget VPS (2 vCPU / 4 GB RAM): peak utilization of 1,760 MB (44.0%), leaving > 2.2 GB buffer with zero OOM risk.
  - Document the *Local LLM Fallacy* explaining why running Hermes 3 8B locally on CPU is mathematically unfeasible (50s latency, OOM swap thrash), and justifying the remote router offload ($4.15/month).
- **Section 6.2**: Provide the complete production `docker-compose.yml` defining:
  - Service `n8n` (`n8nio/n8n:latest`, port 5678 internal only).
  - Service `hermes-agent` (`ghcr.io/nousresearch/hermes-agent:latest`, port 8642 internal only).
  - Service `redis` (`redis:7.2-alpine`, memory limit 128MB, internal only).
  - Service `cloudflared` (`cloudflare/cloudflared:latest`, outbound QUIC 7844).
  - Network `rkb_internal` (`172.28.10.0/24`) with strict internal DNS (`http://hermes:8642`, `http://n8n:5678`, `redis:6379`).
- **Section 6.3**: Reaffirm Zero-Trust Network Access (ZTNA) policies: public ports 80, 443, 5678, 8000, 8642 are 100% blocked via UFW default deny; ingress exclusively traverses Cloudflare Tunnel.

- [ ] **Step 4: Run verification script to confirm it passes**

Run: `bash docs/superpowers/plans/verify-task-5.sh`  
Expected: PASS

- [ ] **Step 5: Commit changes**

```bash
git add docs/RFC.md docs/superpowers/plans/verify-task-5.sh
git commit -m "docs(rfc): update production docker compose stack, ZTNA topology, and VPS sizing"
```

---

### Task 6: Update Traceability Matrix, Appendices, & Full Conformance Audit (Sections 8 & 9)

**Files:**
- Modify: `docs/RFC.md:631-end`
- Test: `docs/superpowers/plans/verify-task-6.sh`

**Interfaces:**
- Consumes:
  - `grilling-shared-understanding.md:Section 3` (RFC Amendment Target Sections)
  - `hermes-agent-n8n-synthesis.md:Section 7 & 8` (Traceability delta & academic citations)
  - `docs/template/RFC.template.md` (Canonical 8-section template)
- Produces: Finalized Traceability Matrix (Section 8) with new requirement clauses, updated wire payloads (Section 9), and 100% structural conformance against `docs/template/RFC.template.md`.

- [ ] **Step 1: Write verification script to assert traceability matrix and template conformance**

Create verification script in `docs/superpowers/plans/verify-task-6.sh`:
```bash
#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"
TEMPLATE="docs/template/RFC.template.md"

grep -q "REQ-AGENT-01" "$RFC" || { echo "FAIL: REQ-AGENT-01 missing in Section 8"; exit 1; }
grep -q "REQ-AGENT-02" "$RFC" || { echo "FAIL: REQ-AGENT-02 missing in Section 8"; exit 1; }
grep -q "REQ-FAILOVER-01" "$RFC" || { echo "FAIL: REQ-FAILOVER-01 missing in Section 8"; exit 1; }
grep -q "REQ-ROUTER-01" "$RFC" || { echo "FAIL: REQ-ROUTER-01 missing in Section 8"; exit 1; }
grep -q "REQ-ORIGIN-01" "$RFC" || { echo "FAIL: REQ-ORIGIN-01 missing in Section 8"; exit 1; }
grep -q "REQ-EXPIRY-01" "$RFC" || { echo "FAIL: REQ-EXPIRY-01 missing in Section 8"; exit 1; }
python3 -c "
with open('$RFC') as f, open('$TEMPLATE') as t:
    rfc_content, tmpl_content = f.read(), t.read()
import re
t_headers = re.findall(r'^##\s+[0-9]+\.\s+.*$', tmpl_content, re.M)
r_headers = re.findall(r'^##\s+[0-9]+\.\s+.*$', rfc_content, re.M)
assert len(t_headers) == len(r_headers), f'Header count mismatch: {len(t_headers)} vs {len(r_headers)}'
" || { echo "FAIL: Section structure does not match RFC.template.md"; exit 1; }
echo "PASS: Task 6 verification passed"
```

- [ ] **Step 2: Run verification script to confirm it fails**

Run: `bash docs/superpowers/plans/verify-task-6.sh`  
Expected: FAIL

- [ ] **Step 3: Update `docs/RFC.md` Sections 8 & 9 based on Synthesis Dossier**

Amend `docs/RFC.md`:
- **Section 8 (Traceability Matrix)**: Add the 6 normative compliance clauses:
  - `REQ-AGENT-01`: Hermes Agent integration as internal cognitive co-processor (`http://hermes:8642`).
  - `REQ-AGENT-02`: Two-Tier State Separation & Zero-Write Ephemeral Buffering.
  - `REQ-FAILOVER-01`: Three-Tier Multi-Provider Circuit Breaker (Hermes $\to$ Gemini $\to$ Keyboards).
  - `REQ-ROUTER-01`: Uniform OpenAI Wire Format & Router Environment Stratification (9router vs classai.id).
  - `REQ-ORIGIN-01`: Three-Layer Mount Argopuro Terroir Defense.
  - `REQ-EXPIRY-01`: 4-step automated 30-min TTL expiry rollback and proactive customer Telegram prompt.
- **Section 9 (Non-Normative Appendices)**:
  - Appendix B: Add sample JSON payload for Hermes Agent API call (`/v1/chat/completions`) and tool execution payload for `commit_order_reservation`.
  - Appendix C: Add academic citations (Malik 2026, Zhu et al. 2026, Li et al. 2026, Nous Research 2024).

- [ ] **Step 4: Run verification script to confirm it passes**

Run: `bash docs/superpowers/plans/verify-task-6.sh`  
Expected: PASS

- [ ] **Step 5: Run full repository audit and commit**

```bash
git add docs/RFC.md docs/superpowers/plans/verify-task-6.sh
git commit -m "docs(rfc): update traceability matrix, appendices, and complete full conformance audit"
```

---

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-11-14-hermes-agent-n8n-rfc-amendment.md`.
Execute this plan task-by-task using `superpowers:subagent-driven-development` or `superpowers:executing-plans`.
