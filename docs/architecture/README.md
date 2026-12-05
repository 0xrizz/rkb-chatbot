# Software Architecture (`arc42` Overview)

This directory is the canonical architecture reference for **Rumah Kopi Banjarsengon (`rkb-chatbot`)**, structured after the **arc42** template and **C4 Model**.

- **Building Block & C4 Views (arc42 Sec 5):** [`c4-context-container.md`](c4-context-container.md), [`c4-components.md`](c4-components.md)
- **Runtime / Dynamic Views (arc42 Sec 6):** [`data-flows.md`](data-flows.md)
- **Deployment View (arc42 Sec 7):** [`deployment-topology.md`](deployment-topology.md)
- **Architecture Decisions (arc42 Sec 9):** [`docs/adr/`](../adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) (`ADR-0001`..`ADR-0003`)
- **Glossary (arc42 Sec 12):** [`GLOSSARY.md`](../../GLOSSARY.md)

---

## 1. Introduction & Quality Goals (arc42 Sec 1)

`rkb-chatbot` automates 24/7 Telegram coffee ordering, Mount Argopuro (*Java Rengganis*) barista consultation, EMVCo dynamic QRIS payment generation, real-time MacroDroid POS settlement reconciliation, and serverless A4 PDF invoicing for RKB Roastery.

### Top 5 Quality Goals

| Priority | Quality Goal | Target Metric / Mechanism |
| :---: | :--- | :--- |
| **1** | **Responsiveness (Ingress SLA)** | `< 50 ms` Telegram webhook ACK (`< 1,000 ms` hard limit) via Asynchronous Fast-Acknowledge handoff (`WF-01` → `WF-02`). |
| **2** | **Stock & Financial Integrity** | Zero overselling on seasonal micro-lots via atomic Redis Lua integer-gram CAS (`reserve_stock.lua`) and `ZSET` payment codes (`alloc_paycode.lua`). |
| **3** | **Domain Grounding (Terroir Defense)** | 100% refusal/redirection of non-Argopuro origins (`Gayo`, `Toraja`, `Kintamani`) and zero hallucinated SKUs via `rkb_terroir` + `rkb_catalog`. |
| **4** | **Resilience & Graceful Degradation** | 3-Tier Circuit Breaker (`hermes` `4s` → `WF-02` Gemini Flash `4s` → deterministic Telegram inline keyboards) + `ADMIN_CHAT_ID` manual settlement fallback. |
| **5** | **Resource Efficiency** | Runs full VPS stack in `< 50%` of `4 GB RAM` (`2 vCPU / 4 GB` target) and `< 128 MB` Cloudflare V8 isolates (`< 200 ms` P99 PDF generation). |

---

## 2. Architecture Constraints (arc42 Sec 2)

- **Compute & Memory:** Target VPS is `2 vCPU / 4 GB RAM` + `4 GB` swap; local 8B LLM weights and headless Chromium (Puppeteer/Playwright) are prohibited. Container limits in `docker-compose.preprod.yml`: `redis` (`128M`), `cloudflared` (`128M`), `n8n` (`1024M`), `hermes` (`1024M`).
- **Cloudflare V8 Isolates:** Workers (`qris`, `pdf`, `email-ingest`) execute inside `128 MB` V8 isolates with zero Node.js filesystem/Chromium dependencies.
- **Datastore Eviction & Quota:** Redis 7.2 MUST run with `--maxmemory-policy noeviction`. Google Sheets API (`60 writes/min` quota) is strictly read-only during chat turns; `Pesanan_B2B` writes occur only on Tier 2 state commits (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`).
- **Zero Public Inbound Ports:** Host `ufw` drops `80`, `443`, `5678`, `6379`, `8642`; ingress enters exclusively via outbound `cloudflared` QUIC (`UDP/7844`).
- **Offline / Runtime Isolation:** `hermes/` and `workers/` must remain free of coding-agent harness dependencies (`.agents/`).

---

## 3. Context & Scope (arc42 Sec 3)

- **Business Context:** See [`docs/business-context/rkb-roastery.md`](../business-context/rkb-roastery.md) and [`c4-context-container.md`](c4-context-container.md) (Level 1).
- **Technical Context:** Public ingress (`Telegram Bot API`, `MacroDroid Android POS`), Cloudflare Edge (`cloudflared`, `rkb-qris-worker`, `rkb-pdf-worker`, deferred `rkb-email-ingest-worker`), and internal VPS containers (`n8n`, `hermes-agent`, `Redis 7.2`).

---

## 4. Solution Strategy (arc42 Sec 4)

1. **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State (`ADR-0001`):** `n8n` terminates all public webhooks (`< 50 ms` ACK), enforces idempotency (`idemp:tg:*`), and owns all Tier 2 ledger writes (`Pesanan_B2B`).
2. **Locked-Down Cognitive Co-Processor (`ADR-0003`):** `NousResearch/hermes-agent:v0.23.6` runs internally on `rkb_internal:8642`, exposes `POST /v1/chat/completions`, disables 11 host/external toolsets, and operates solely via 4 scoped plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`).
3. **Real-Time MacroDroid Settlement (`ADR-0002`):** Android POS forwards Shopee Partner push notifications directly to `WF-04` (`POST /webhook/settlement-matching` with `X-Settlement-Secret`), backed by `ADMIN_CHAT_ID` manual confirmation; `email-ingest` is deferred to EOD reconciliation.
4. **Two-Tier State & Atomic Lua CAS:** Ephemeral chat turns stay in Redis (`session:*`) and SQLite WAL (`rkb_memory.db`); stock and payment codes mutate atomically via 5 Redis Lua scripts (`scripts/lua/`).

---

## 5. Crosscutting Concepts (arc42 Sec 8)

- **Idempotency:** `WF-01` deduplicates Telegram `update_id` (`idemp:tg:*`); `WF-04` deduplicates `settlement_ref_id` (`sp-{trx_id}`) and rejects duplicate `PAID` transitions via `rollback_order.lua` / status guards.
- **Session Isolation:** `WF-02` passes `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` to `hermes:8642`. `/reset_preferensi` increments `session_epoch:<chat_id>` in Redis, cleanly isolating `rkb_memory.db` FTS5 history without deleting audit rows.
- **Security & Auth:** Constant-time `crypto.subtle.timingSafeEqual` on `X-Settlement-Secret`; `X-Telegram-Bot-Api-Secret-Token` on `/webhook/tg`; `Authorization: Bearer <INVOICE_API_SECRET>` on `/invoice/generate`; WinAnsi sanitization in `rkb-pdf-worker` and HTML escaping in Telegram messages.
- **Observability:** Structured JSON logs on Cloudflare Workers (`observability.logs.enabled: true`), `k6` SLA benchmarks (`scripts/k6/preprod-sla.js`), and `EXECUTIONS_DATA_PRUNE=true` in `n8n`.

---

## 6. Quality Requirements & Scenarios (arc42 Sec 10)

| Scenario ID | Stimulus | Expected Response | Verification |
| :--- | :--- | :--- | :--- |
| **QS-01** | Concurrent orders for last `0.2 kg` of `RKB-ARG-CIKAS` | Exactly 1 order succeeds; competing order fails atomically with `INSUFFICIENT_STOCK` | `mise run test:redis:lua` (`reserve_stock.lua`) |
| **QS-02** | Customer asks for *Kopi Aceh Gayo* or *Toraja* | `rkb_terroir` `pre_llm_call` blocks/flags forbidden origin (`ORIGIN_REJECTED`) and redirects to Argopuro | `hermes/tests/test_rkb_terroir.py` |
| **QS-03** | LLM router (`9router` / `ClassAI`) stalls `> 4,000 ms` | `WF-02` trips Tier 1 circuit breaker to Gemini Flash (`4s`) and then deterministic inline keyboards | `WF-02` + `tests/e2e/` |
| **QS-04** | Unpaid QRIS reaches `1800 s` TTL | `WF-06` 60 s cron executes `rollback_order.lua`, marks `EXPIRED`, restores `stock:{sku}`, releases `ZSET` code, and notifies user | `scripts/test-redis-lua.sh` + `WF-06` |

---

## 7. Technical Risks & Debt (arc42 Sec 11)

| Risk / Debt Item | Impact | Mitigation / Status |
| :--- | :--- | :--- |
| **6 Delta-Overwritten `docs/specs/*/spec.md` Files** | Per-feature SDD specs (`brewing-consultation`, `conversational-intake`, `dynamic-qris`, `multi-channel-delivery`, `terroir-defense`, `unique-code-allocation`) contain delta headers rather than full merged prose | Documented canonically in `docs/architecture/` and `docs/reference/`; spec consolidation tracked as separate SDD remediation |
| **Single Android POS Device for MacroDroid** | Phone battery optimization or offline network delays real-time `WF-04` webhook | Battery optimization disabled; `ADMIN_CHAT_ID` manual confirmation fallback + EOD `email-ingest` audit (`ADR-0002`) |
| **`agent-style` `0.9.0` CLI Mismatch** | `mise run lint:style` invokes deprecated `agent-style lint` subcommand | Tracked in `.mise.toml`; use `mise run lint:code` and `mise run validate:sdd` |
