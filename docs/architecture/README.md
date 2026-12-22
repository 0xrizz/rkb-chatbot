# Software Architecture (`arc42` Overview)

This directory is the canonical architecture reference for **Rumah Kopi Banjarsengon (`rkb-chatbot`)**, structured after the **arc42** template and **C4 Model**.

- **Building Block & C4 Views (arc42 Sec 5):** [`c4-context-container.md`](c4-context-container.md), [`c4-components.md`](c4-components.md)
- **Runtime / Dynamic Views (arc42 Sec 6):** [`data-flows.md`](data-flows.md)
- **Deployment View (arc42 Sec 7):** [`deployment-topology.md`](deployment-topology.md)
- **Architecture Decisions (arc42 Sec 9):** [`docs/adr/`](../adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) (`ADR-0001`..`ADR-0003`)
- **Living Specs:** [`bot-telegram`](../specs/bot-telegram/spec.md), [`automated-qa-bot`](../specs/automated-qa-bot/spec.md), [`hermes-nousresearch`](../specs/hermes-nousresearch/spec.md), [`settlement-matching`](../specs/settlement-matching/spec.md), [`pdf-compilation`](../specs/pdf-compilation/spec.md), [`preprod-runtime`](../specs/preprod-runtime/spec.md), [`prod-runtime`](../specs/prod-runtime/spec.md)
- **Glossary (arc42 Sec 12):** [`GLOSSARY.md`](../../GLOSSARY.md)

---

## 1. Introduction & Quality Goals (arc42 Sec 1)

`rkb-chatbot` automates 24/7 Telegram coffee ordering, Mount Argopuro (*Java Rengganis*) barista consultation, EMVCo dynamic QRIS payment generation, real-time MacroDroid POS settlement reconciliation, and serverless A4 PDF invoicing for RKB Roastery.

### Top 5 Quality Goals

| Priority | Quality Goal | Target Metric / Mechanism |
| :---: | :--- | :--- |
| **1** | **Responsiveness (Ingress SLA)** | `< 50 ms` Telegram webhook ACK (`< 1,000 ms` hard limit) via `bot/` (`POST /webhook/tg` on `:3000`, `idemp:tg:{update_id}`), supporting `BOT_MODE=polling\|webhook`. |
| **2** | **Stock & Financial Integrity** | Zero overselling on seasonal micro-lots via atomic Redis Lua integer-gram CAS (`reserve_stock.lua`) and `ZSET` payment codes (`alloc_paycode.lua`). |
| **3** | **Domain Grounding (Terroir Defense)** | 100% refusal or redirection of non-Argopuro origins (`Gayo`, `Toraja`, `Kintamani`) and zero hallucinated SKUs via `rkb_terroir` + `rkb_catalog`. |
| **4** | **Resilience & Graceful Degradation** | Redis circuit breaker (`cb:state:hermes`, `cb:failures:hermes` 300s TTL, `HERMES_TIMEOUT_MS=90000` in Compose / `60000` `bot/` default) falling back to deterministic `/menu` inline keyboards, plus `ADMIN_CHAT_ID` `/settle` manual confirmation. |
| **5** | **Resource Efficiency** | Runs the full VPS stack in `< 60%` of `4 GB RAM` (`2 vCPU / 4 GB` target) and `< 128 MB` Cloudflare V8 isolates (`< 200 ms` P99 PDF generation). |

---

## 2. Architecture Constraints (arc42 Sec 2)

- **Compute & Memory:** The target VPS is `2 vCPU / 4 GB RAM` + `4 GB` swap; local 8B LLM weights and headless Chromium (Puppeteer/Playwright) are prohibited. Container limits in `docker-compose.preprod.yml`: `redis` (`128M`), `cloudflared` (`128M`), `bot` (`256M`), `n8n` (`1024M`), `n8n-runners` (`512M`), `hermes` (`1024M`).
- **Cloudflare V8 Isolates:** Workers (`qris`, `pdf`, `email-ingest`) execute inside `128 MB` V8 isolates with zero Node.js filesystem or Chromium dependencies.
- **Datastore Eviction & Quota:** Redis 7.2 MUST run with `--maxmemory-policy noeviction`. Google Sheets API (`60 writes/min` quota) is strictly read-only during chat turns; `Pesanan_B2B` writes happen only on Tier 2 state commits (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`).
- **Zero Public Inbound Ports:** Host `ufw` drops `80`, `443`, `5678`, `6379`, `8642`; public ingress enters exclusively via outbound `cloudflared` QUIC (`UDP/7844`).
- **Offline & Runtime Isolation:** `bot/`, `hermes/`, and `workers/` must stay free of coding-agent harness dependencies (`.agents/`).

---

## 3. Context & Scope (arc42 Sec 3)

- **Business Context:** See [`docs/business-context/rkb-roastery.md`](../business-context/rkb-roastery.md) and [`c4-context-container.md`](c4-context-container.md) (Level 1).
- **Technical Context:** Public ingress (`Telegram Bot API`, `MacroDroid Android POS`), Cloudflare Edge (`cloudflared`, `rkb-qris-worker`, `rkb-pdf-worker`, `rkb-email-ingest-worker`), internal VPS containers (`bot` `:3000`, `n8n` `:5678`, `hermes-agent` `:8642`, `Redis 7.2`), and live QA automation (`scripts/qa-live/`, `automated-qa-bot`).

---

## 4. Solution Strategy (arc42 Sec 4)

1. **Dual-Mode Telegram Gateway & Supervised Two-Tier State (`bot-telegram`, `ADR-0001`):** `bot/` (`services.bot`, grammY + Bun on `:3000`) owns Telegram ingress (`BOT_MODE=polling|webhook`), `idemp:tg:*` deduplication, centralised HTML templates (`bot/src/templates.ts`), and interactive callbacks. It delegates free-text consultation to `hermes:8642` and transactional state commits to `n8n:5678` (`/webhook/checkout`, `/webhook/settlement-matching`, `/webhook/cancel-order`), which owns all Tier 2 `Pesanan_B2B` writes.
2. **Locked-Down Cognitive Co-Processor (`ADR-0003`):** `NousResearch/hermes-agent:v0.23.6` runs internally on `rkb_internal:8642` (`HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes`, `max_turns: 5`, `run_budget_seconds: 28`), exposes `POST /v1/chat/completions`, disables 11 host/external toolsets, re-enables `skills` (`skill_view`, `skills_list`, with `skill_manage` blocked in customer sessions by `rkb_terroir`), and operates via 4 scoped plugins (`rkb_terroir`, `rkb_wiki` with meta-file exclusion, `rkb_catalog`, `rkb_memory` including `rkb_memory_update_profile`).
3. **Real-Time MacroDroid Settlement (`ADR-0002`):** Android POS forwards Shopee Partner push notifications directly to `WF-04` (`POST /webhook/settlement-matching` with `X-Settlement-Secret`). `WF-04` returns a parallel `< 2,000 ms` Fast-ACK `200 OK` before updating `Pesanan_B2B` and triggering `WF-05` asynchronously, backed by `ADMIN_CHAT_ID` `/settle` manual confirmation and `rkb-email-ingest-worker` for EOD reconciliation.
4. **Two-Tier State & Atomic Lua CAS:** Ephemeral chat turns and drafts stay in Redis (`session:*`, `draft:{chatId}`) and SQLite WAL (`rkb_memory.db`); stock and payment codes mutate atomically via 5 Redis Lua scripts (`scripts/lua/`).

---

## 5. Crosscutting Concepts (arc42 Sec 8)

- **Idempotency:** `bot/` (`bot/src/redis.ts`, `idemp:tg:{update_id}` `NX EX 900`) deduplicates Telegram updates; `WF-04` deduplicates `settlement_ref_id` (`sp-{trx_id}`, `idemp:settle:{refId}`) and rejects duplicate `PAID` transitions via Lua CAS; `WF-05` guards Telegram delivery with `idemp:fulfill:tg:{orderId}`.
- **Session Isolation:** `bot/` and `WF-02` pass `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` to `hermes:8642`. `/reset_preferensi` and 24h idle rotation (`rkb:last_active:{chatId}`, `604800s` TTL) increment `rkb:epoch:{chatId}` in Redis, isolating `rkb_memory.db` FTS5 history without deleting audit rows.
- **Security & Auth:** Constant-time SHA-256 `crypto.subtle.timingSafeEqual` on `X-Settlement-Secret`; `X-Telegram-Bot-Api-Secret-Token` on `/webhook/tg`; `X-Internal-Secret` on internal `n8n` routes (`/webhook/checkout`, `/webhook/delivery`, `/webhook/cancel-order`); `Authorization: Bearer <INVOICE_API_SECRET>` on `/invoice/generate`; WinAnsi sanitisation in `rkb-pdf-worker`; HTML escaping in `bot/src/html.ts`.
- **Observability & Live QA:** Structured JSON logs on Cloudflare Workers (`observability.logs.enabled: true`), redacted OTel GenAI stdout telemetry in `hermes/`, `k6` SLA benchmarks (`scripts/k6/preprod-sla.js`), `EXECUTIONS_DATA_PRUNE=true` in `n8n`, automated `UF1`–`UF6` live QA via `scripts/qa-live/` (`QA_LIVE_RUN=1`, [`automated-qa-bot`](../specs/automated-qa-bot/spec.md)), and the `EVAL_LIVE=1` DeepEval/Promptfoo gate ([`eval-hermes`](../specs/eval-hermes/spec.md), [`docs/runbooks/hermes-edd-eval-gate.md`](../runbooks/hermes-edd-eval-gate.md)).

---

## 6. Quality Requirements & Scenarios (arc42 Sec 10)

| Scenario ID | Stimulus | Expected Response | Verification |
| :--- | :--- | :--- | :--- |
| **QS-01** | Concurrent orders for last `0.2 kg` of `RKB-ARG-CIKAS` | Exactly 1 order succeeds; competing order fails atomically with `INSUFFICIENT_STOCK` | `mise run test:redis:lua` (`reserve_stock.lua`) |
| **QS-02** | Customer asks for *Kopi Aceh Gayo* or *Toraja* | `rkb_terroir` `pre_llm_call` blocks or flags forbidden origin (`ORIGIN_REJECTED`) and redirects to Argopuro | `hermes/tests/test_rkb_terroir.py` |
| **QS-03** | LLM router (`9router` / `ClassAI`) or `hermes` stalls `> 90000 ms` (`HERMES_TIMEOUT_MS` in Compose; `60000 ms` `bot/` default) | `bot/` increments `cb:failures:hermes` (`300s` TTL), trips `cb:state:hermes` in Redis, and falls back to deterministic `/menu` inline keyboards without blocking webhook ACK | `(cd bot && bun test)` + `tests/e2e/` |
| **QS-04** | Unpaid QRIS reaches `1800 s` TTL | `WF-06` `60s` cron executes `rollback_order.lua`, marks `EXPIRED`, restores `stock:{sku}`, releases `ZSET` code, and notifies user | `scripts/test-redis-lua.sh` + `WF-06` |

---

## 7. Technical Risks & Debt (arc42 Sec 11)

| Risk / Debt Item | Impact | Mitigation / Status |
| :--- | :--- | :--- |
| **Delta-Header Feature Specs (`docs/specs/*/spec.md`)** | Older per-feature specs (`brewing-consultation`, `dynamic-qris`, `multi-channel-delivery`, `terroir-defense`, `unique-code-allocation`) use delta headers; `conversational-intake` was retired and replaced by [`bot-telegram`](../specs/bot-telegram/spec.md) alongside [`automated-qa-bot`](../specs/automated-qa-bot/spec.md) | Documented canonically across `docs/architecture/` and `docs/reference/`; remaining spec consolidation tracked as separate SDD remediation |
| **Single Android POS Device for MacroDroid** | Phone battery optimisation or offline network delays real-time `WF-04` webhook | Battery optimisation disabled; `ADMIN_CHAT_ID` `/settle` manual confirmation fallback + EOD `rkb-email-ingest-worker` audit (`ADR-0002`) |
| **`agent-style` `0.9.0` CLI Mismatch** | `mise run lint:style` invokes deprecated `agent-style lint` subcommand | Tracked in `.mise.toml`; use `mise run lint:code` and `mise run validate:sdd` |
