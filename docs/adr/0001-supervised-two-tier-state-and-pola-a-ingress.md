---
id: ADR-0001
title: Supervised Two-Tier State Machine and Asynchronous Fast-Acknowledge Ingress Architecture
date: "2026-11-14"
status: partially_superseded
supersedes: []
superseded_by:
  - ADR-0003
prd_ref: RFC-RKB-BOT-2026-V1
bounded_contexts:
  - OrderLifecycle
  - TerroirAdvisoryCatalog
  - SettlementReconciliation
---

# 1. Supervised Two-Tier State Machine and Asynchronous Fast-Acknowledge Ingress Architecture

Date: 2026-11-14

## Status

Partially Superseded by [ADR-0003](./0003-nousresearch-hermes-agent-cognitive-coprocessor.md) (`2026-12-03`)

> [!NOTE]
> **Superseded Scope (`ADR-0003`)**:
> - The custom minimal FastAPI-only runtime assumption (`hermes/pyproject.toml` prohibition on `NousResearch/hermes-agent`) and the assumption that `hermes/` cannot execute bounded agentic plugin/hook loops inside `rkb_internal` are **superseded** by `ADR-0003`.
>
> **Retained in Full Force**:
> - **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State (`n8n` Gateway-Master Ingress)** and rejection of the Direct Autonomous Agent Gateway pattern (`Hermes` holding public Telegram webhooks).
> - **Supervised Two-Tier State Separation** (Tier 1 Ephemeral vs Tier 2 Authoritative Ledger).
> - **Zero-Write Ephemeral Buffering** (Google Sheets mutated strictly once at checkout transition).
> - **Strict Privileged Settlement Boundaries** (zero settlement authority for Hermes).
> - **Deterministic Concurrency via Redis 7.2** (Redlock + Lua CAS).

## Context

This architectural decision record addresses system engineers, software architects, and autonomous coding agents developing the Rumah Kopi Banjarsengon (RKB Roastery) conversational chatbot. RKB Roastery operates as an artisanal micro-roastery processing single-origin coffees from the southern slopes of Mount Argopuro (*Java Rengganis*). The infrastructure runs on an unmanaged Linux VPS with 2 vCPUs and 4GB RAM without enterprise Open Banking APIs.

During architectural design, the engineering council evaluated two competing ingress paradigms:
1. **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State (`n8n` Gateway-Master Ingress)**: A containerized n8n workflow engine acts as the authoritative public ingress gateway and transactional coordinator, deploying Nous Research Hermes Agent internally as a Cognitive Co-Processor.
2. **Direct Autonomous Agent Gateway (Rejected Alternative)**: Hermes Agent exposes a public Telegram webhook, manages conversational dialogue autonomously, and calls external tools directly.

The council rejected the Direct Autonomous Agent Gateway pattern due to four fatal architectural defects:

First, it causes a **Split-Brain Ingress defect**. The RKB Roastery ecosystem consumes three distinct inbound event vectors:
- Real-time customer chat webhooks from the Telegram Bot API.
- Asynchronous settlement notification email webhooks from ShopeePay/Airpay forwarded through Cloudflare Email Routing.
- Scheduled 60-second cron sweeps detecting expired order reservations.

Hermes Agent only processes conversational chat protocols. It cannot ingest asynchronous MIME email settlement webhooks or schedule reliable cron sweeps natively. Consequently, settlement webhooks must enter n8n, splitting ingress across two separate runtimes. When a payment arrives, n8n reconciles the nominal and mutates Google Sheets (`Pesanan_B2B`). Hermes Agent's private local SQLite session (`SessionDB`) remains oblivious to the settlement event. If the customer subsequently asks whether their payment succeeded, Hermes Agent inspects its local stale session and falsely claims the order remains unpaid, causing user confusion and corrupted order lifecycles.

Second, it breaches the **Telegram Bot API webhook response SLA**. Telegram requires incoming webhook requests to return an HTTP 2xx status code within 1,000 milliseconds. When an autonomous large language model executes multi-turn ReAct reasoning loops (Thought, Action, Observation, Output), execution latency ranges between 4,000 milliseconds and 12,000 milliseconds. Holding the webhook connection open during this reasoning cycle causes webhook timeouts, worker thread pool starvation, and aggressive exponential backoff retries from Telegram servers that flood the VPS with duplicate payloads.

Third, it exhausts the **Google Sheets API quota bottleneck**. RKB Roastery uses Google Sheets as its primary persistent ledger. The Google Sheets API enforces a hard quota limit of 60 write requests per minute per project. Persisting intermediate conversational turns or incremental slot adjustments directly into Google Sheets rapidly triggers HTTP 429 Rate Limit Exceeded errors during concurrent customer sessions.

Fourth, probabilistic large language models cannot guarantee **deterministic concurrency control**. Physical inventory for seasonal micro-lots (Arabika Cikasur SIAF, Tapai Moka) is scarce. Unique payment codes ($10 \le k \le 99$) exist in a constrained numeric space. Allocating codes and decrementing stock requires atomic compare-and-swap operations and distributed mutex locks, which an LLM cannot execute reliably.

## Decision

We standardize on **Asynchronous Fast-Acknowledge Ingress (`n8n` Gateway-Master Ingress)** and implement a **Supervised Two-Tier State Machine** across the ecosystem:

1. **n8n as Single Public Ingress Gateway**:  
   The containerized n8n workflow engine serves as the sole public gateway for Telegram webhooks, settlement email webhooks, and cron sweeps. Upon receiving a Telegram webhook, n8n returns an immediate `HTTP 200 OK` acknowledgment within 50 milliseconds and dispatches a Telegram `sendChatAction: typing` signal. n8n then manages the request asynchronously.

2. **Hermes Agent as Internal Cognitive Co-Processor**:  
   Nous Research Hermes Agent is deployed strictly as an internal microservice at `http://hermes:8642` within the isolated Docker bridge network (`rkb_internal`). It exposes standard OpenAI Chat Completions wire endpoints (`POST /v1/chat/completions`) and handles natural language parsing, virtual barista persona guidance, and structured Pydantic slot extraction. Hermes Agent never receives direct ingress traffic from the public Internet.

3. **Supervised Two-Tier State Separation**:  
   We divide order progression into two distinct state tiers:
   - **Tier 1 (Ephemeral Conversational States)**: Comprises `INIT`, `FAQ_CONSULT`, and `DRAFT`. These states live in Hermes Agent SQLite `SessionDB` and Redis 7.2 ephemeral cache keys (`session:{telegram_chat_id}`). Conversational iterations, recommendations, and slot updates remain in Tier 1.
   - **Tier 2 (Authoritative Ledger States)**: Comprises `PENDING_PAYMENT`, `PAID`, `CANCELLED`, and `EXPIRED`. These states live exclusively in Google Sheets `Pesanan_B2B` and Redis concurrency data structures under n8n supervision.

4. **Zero-Write Ephemeral Buffering**:  
   Google Sheets is shielded from conversational churn. Intermediate chat turns do not write to Google Sheets. The orchestrator mutates Google Sheets strictly once during order progression: when transitioning an order from Tier 1 `DRAFT` to Tier 2 `PENDING_PAYMENT` upon verified checkout confirmation.

5. **Strict Privileged Settlement Boundaries**:  
   Hermes Agent possesses zero authority to transition orders to `PAID` or `CANCELLED`. Only n8n mutates Tier 2 states upon validating cryptographic secrets (`X-Settlement-Secret`) from the Cloudflare settlement email ingestion worker or receiving customer cancellation callbacks.

6. **Deterministic Concurrency via Redis 7.2**:  
   All inventory reservations and unique code allocations execute through Redis Redlock distributed mutexes (`lock:inventory:{sku}` and `lock:order:{order_id}`) and atomic Redis Lua scripts (`active_codes:{subtotal_idr}`).

## Consequences

### Positive Consequences

- **Zero Split-Brain Risk**: All ingress events converge into n8n as the single transactional supervisor, ensuring complete consistency across chat turns, payment settlement, and expiry sweeps.
- **Webhook SLA Compliance**: Telegram webhooks receive HTTP 200 responses within 50 milliseconds, eliminating retry floods and connection pool saturation.
- **Quota Protection**: Zero-Write Ephemeral Buffering limits Google Sheets API write calls to exactly one append per completed checkout, keeping traffic well below the 60 requests per minute ceiling.
- **Deterministic Inventory Protection**: Atomic Redis operations prevent stock overselling and duplicate unique payment code assignments during high-concurrency checkout bursts.
- **Hardened Security Perimeter**: Isolating Hermes Agent inside `rkb_internal` prevents unauthorized public access to the model inference endpoints and private session storage.

### Negative Consequences and Trade-offs

- **Orchestration Overhead**: Managing n8n workflows introduces node configuration maintenance and inter-service HTTP latency (typically 15 to 30 milliseconds over the local Docker network).
- **Schema Validation Responsibility**: n8n must strictly validate JSON payloads received from Hermes Agent before triggering Tier 2 transitions, requiring Pydantic or JSON schema validation at the integration seam.
- **Dual Datastore Maintenance**: Developers must maintain Redis 7.2 for ephemeral session keys and locks alongside Google Sheets for permanent records.
