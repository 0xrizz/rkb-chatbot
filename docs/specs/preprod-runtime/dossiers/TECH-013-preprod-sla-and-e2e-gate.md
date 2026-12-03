---
id: TECH-013
title: "Pre-Production Integration Contract, Staging Sheets SSOT, Live Telegram E2E, and k6 SLA Gate"
category: technical-spec
status: accepted
domain: "preprod-runtime"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-13"]
supersedes: []
---

# TECH-013: Pre-Production Integration Contract, Staging Sheets SSOT, Live Telegram E2E, and k6 SLA Gate

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Pre-production workflow parameterization (`workflows/wf01-ingress.json` through `wf06-expiry-rollback.json`), Staging Google Sheets SSOT credentialing, live Telegram Test Bot E2E verification (`tests/e2e/preprod/`), and `k6` (`0.57.0`) SLA benchmarking (`scripts/k6/`) originating from `BOT-13`.
  - Constraint classification: **Brownfield + Strict One-Way Door**. Changes touch `workflows/**`, `scripts/**`, and `tests/e2e/**`. All six workflows MUST preserve `active: false` in git, `<= 25` nodes per workflow, Pola A `< 50 ms` ACK, and `ADR-0002` real-time MacroDroid `WF-04` settlement with `ADMIN_CHAT_ID` fallback.
- **Explicit Non-Goals (with Rationale):**
  - **Worker `wrangler.jsonc` Edits:** Configuring `env.preprod` inside `workers/src/*` is excluded — *Rationale:* Governed by `TECH-014` (`BOT-14`) and `BOT-15`.
  - **Real-Time `email-ingest` Deployment:** Deploying `workers/src/email-ingest` for pre-production settlement is excluded — *Rationale:* Deferred per `ADR-0002` because Airpay batches settlement emails into an EOD summary.
  - **Production Bot or Production Spreadsheet Access:** Running E2E or `k6` against live customer data is excluded — *Rationale:* Violates Staging SSOT isolation.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG_TEST["Telegram Test Bot (@BotFather)"]
        POS["Android POS (MacroDroid / Shopee Partner)"]
        K6["k6 0.57.0 Load Runner"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway & Workers (env.preprod)"]
        CF_TUNNEL["cloudflared Tunnel"]
        QRIS_W["rkb-qris-worker-preprod (EMVCo Tag 01/54/63)"]
        PDF_W["rkb-pdf-worker-preprod (A4 PDF < 200 ms)"]
        SHEETS[("Staging Google Sheets (Katalog_Kopi :ro, Pesanan_B2B)")]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        N8N["n8n ($env.* Parameterized WF-01..WF-06)"]
        REDIS[("Redis 7.2 (rkb-redis, Lua CAS + ZSET)")]
        HERMES["Hermes (:8642)"]
    end

    TG_TEST -->|"Webhook + Secret Token"| CF_TUNNEL
    POS -->|"WF-04 POST + x-settlement-secret"| CF_TUNNEL
    K6 -->|"Pola A Burst + Unique update_id"| CF_TUNNEL
    CF_TUNNEL --> N8N
    N8N -->|"SET idemp:tg:{id} NX EX 900"| REDIS
    N8N -->|"WF-02 / WF-03"| HERMES
    N8N -->|"WF-02 X-Settlement-Secret"| QRIS_W
    N8N -->|"WF-05 Bearer INVOICE_API_SECRET"| PDF_W
    N8N -->|"Mounted SA JSON (/run/secrets/google-sa.json:ro)"| SHEETS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Pola A Ingress SLA: `WF-01` webhook ACK `p(99) < 50 ms` and error rate `< 1%` under `k6` (`0.57.0`) load.
  2. PDF Compilation SLA: `env.preprod` PDF Worker + `WF-05` fetch `p(95) < 200 ms` (`< 50 ms` Worker CPU).
  3. Workflow Git Parity: Single canonical JSON set (`WF-01`..`WF-06`, `active: false`, `<= 25` nodes) supporting both local `tg-mock` L3 and `env.preprod` via `$env.*`.
  4. Staging SSOT Isolation & `ADR-0002` Settlement: Read-only SA mount for `Katalog_Kopi`, dedicated Staging `Pesanan_B2B`, and MacroDroid `WF-04` + `ADMIN_CHAT_ID` manual fallback.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep hardcoded `tg-mock:8081`, `rkb-pdf-worker:8787`, and literal secret strings | Zero workflow edits | Cannot reach `env.preprod` Workers or live Telegram | **Rejected** — fails all hard drivers |
| **Option 1: `$env.*` Parameterized Workflows + Staging SA + `k6` & Live E2E Gate** | Parameterize URLs/secrets/Sheet IDs via `$env.*`, wire Staging SA `:ro`, add `k6` SLA & L4 E2E | Single canonical JSON set; deterministic L3 & preprod parity | Requires `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | **Accepted** — minimal blast radius |
| **Option 2: Duplicate `workflows/preprod/*.json`** | Maintain separate preprod workflow copies | Avoids `$env.*` expressions | Doubles maintenance; breaks workflow parity | **Rejected** — causes silent dev/preprod drift |

- **Decision Outcome & Consequences:**
  - *Positive:* One canonical workflow set runs in both local L3 (`tg-mock`) and pre-production (`env.preprod`), Staging Google Sheets enforces Zero-Write on `Katalog_Kopi`, and `k6` + L4 E2E provide automated SLA gates.
  - *Negative / Debt:* `k6` Pola A benchmarks require synthetic unique `update_id` generation to measure true Redis write path latency rather than `idemp:tg:{id}` cache hits.
  - *Open Question Resolutions (`BOT-13`):*
    - **`Q-01` (QRIS Worker boundary):** `wf02-intake.json` invokes `{{$env.QRIS_WORKER_URL}}/qris/generate` with `X-Settlement-Secret: {{$env.SETTLEMENT_SECRET}}` after Redis Lua CAS stock reservation and `alloc_paycode.lua`. Hermes holds zero QRIS or settlement authority.
    - **`Q-02` (Staging SA permissions):** Mount a single Staging Service Account JSON read-only (`:ro`) at `/run/secrets/google-sa.json`. Enforce Zero-Write on `Katalog_Kopi` via Google Drive permissions (`Viewer` on Staging `Katalog_Kopi`, `Editor` scoped strictly to Staging `Pesanan_B2B` for `wf04`/`wf06`).
    - **`Q-03` (`k6` Pola A payload):** Sign every `k6` request with `X-Telegram-Bot-Api-Secret-Token` (`TELEGRAM_WEBHOOK_SECRET`) and generate unique `update_id` values (`1000000000 + __VU * 100000 + __ITER`) so Redis `SET NX EX 900` executes a full ingress write.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Replace hardcoded `tg-mock:8081`, `rkb-pdf-worker:8787`, literal secret strings, and uncredentialed Sheet IDs in `wf01`..`wf06` with `$env.*` expressions and Staging SA credential references.
  2. Validate workflow schema and node counts (`mise run validate:workflows:deep`).
  3. Author `scripts/k6/preprod-sla.js` and `tests/e2e/preprod/` live Telegram Test Bot evaluator suite.
- **Rollback Path:**
  - `git restore workflows/ scripts/k6/ tests/e2e/preprod/` and deactivate pre-production workflows in the n8n UI.

### 2.2 [One-Way Door] Human Approval & Blast Radius

> [!IMPORTANT]
> **`[One-Way Door]` Approval Required:** This dossier governs changes under `workflows/**` and `scripts/**` (`ONE_WAY_DOOR_GLOBS`). Additionally, `tests/e2e/**` is protected by `evaluateTestsE2eLock` and MUST be authored exclusively by `architect` or `planner` with no active `implementer` `ExecutionLease`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` (`WF-01`) | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` | `p(99) < 50 ms` | `idemp:tg:{update_id}` |
| `POST /webhook/settlement-matching` (`WF-04`) | Inbound (MacroDroid) | HTTPS + `x-settlement-secret` (`timingSafeEqual`) | `< 3 s` (`US-02`) | `settlement_ref_id` (`sp-{trx_id}`) |
| `POST ${QRIS_WORKER_URL}/qris/generate` (`WF-02`) | Outbound (`TZ_EDGE`) | HTTPS + `X-Settlement-Secret` | `< 100 ms` (`< 10 ms` CPU) | `order_id` |
| `POST ${PDF_WORKER_URL}/invoice/generate` (`WF-05`) | Outbound (`TZ_EDGE`) | HTTPS + `Authorization: Bearer ${INVOICE_API_SECRET}` | `p(95) < 200 ms` (`< 50 ms` CPU) | `order_id` |

- **Contract Stability:** Any new `$env.*` variable introduced in `wf01`..`wf06` MUST be added simultaneously to `.env.example` and `.env.preprod.example`.

### 3.2 Persistence, Cache & Lock Contracts

- **Workflow `$env.*` Parameterization Map:**
  - `TELEGRAM_API_BASE` & `TELEGRAM_BOT_TOKEN`: `wf02:70,332`, `wf05:258`, `wf06:55,358`.
  - `TELEGRAM_WEBHOOK_SECRET`: `wf01:32`.
  - `ADMIN_CHAT_ID`: `wf03:41` and `ADR-0002` manual settlement fallback command.
  - `SETTLEMENT_SECRET`: `wf04:33` and `wf02` QRIS Worker call.
  - `QRIS_WORKER_URL`: `wf02` dynamic QRIS generation endpoint.
  - `PDF_WORKER_URL` & `INVOICE_API_SECRET`: `wf05:166,174`.
  - `SMTP_API_KEY`: `wf05:403`.
  - `KATALOG_KOPI_DOC_ID` (`wf03:143`, read-only) & `PESANAN_B2B_DOC_ID` (`wf04:205`, `wf06:272`).
- **k6 (`0.57.0`) Threshold Contract:**
  - `http_req_duration{endpoint:pola_a_ack}: ['p(99)<50']`
  - `http_req_duration{endpoint:pdf_generate}: ['p(95)<200']`
  - `http_req_failed: ['rate<0.01']`
  - `handleSummary(data)` writes machine-readable JSON output alongside `textSummary`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> IngressAck: WF-01 Pola A (< 50 ms)
    state PreprodOrderCycle {
        [*] --> QrisGenerated: WF-02 Lua CAS + QRIS_WORKER_URL
        QrisGenerated --> PaidMacroDroid: WF-04 MacroDroid POST (sp-{trx_id})
        QrisGenerated --> PaidAdminFallback: ADMIN_CHAT_ID Manual Confirm
        PaidMacroDroid --> PdfDelivered: WF-05 PDF_WORKER_URL (< 200 ms)
        PaidAdminFallback --> PdfDelivered: WF-05 PDF_WORKER_URL (< 200 ms)
    }
    IngressAck --> PreprodOrderCycle: WF-02 Intake
    QrisGenerated --> ExpiredRollback: WF-06 1800 s TTL Sweep
    PreprodOrderCycle --> Failed: SLA Threshold Breach / 4xx
    PdfDelivered --> [*]
    ExpiredRollback --> [*]
    Failed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> IngressAck` | `TG_UPDATE_RX` | Valid `X-Telegram-Bot-Api-Secret-Token` | `IngressAck` | `SET idemp:tg:{id} NX EX 900` + `XADD` |
| `IngressAck -> QrisGenerated` | `ORDER_CONFIRMED` | Lua CAS stock OK + `alloc_paycode.lua` | `QrisGenerated` | Call `QRIS_WORKER_URL`; send QRIS to Test Bot |
| `QrisGenerated -> PaidMacroDroid` | `MACRODROID_POST` | `x-settlement-secret` valid + amount match | `PaidMacroDroid` | Update Staging `Pesanan_B2B` (`sp-{trx_id}`) |
| `QrisGenerated -> PaidAdminFallback` | `ADMIN_CONFIRM` | `chat.id == ADMIN_CHAT_ID` before `1800 s` | `PaidAdminFallback` | Audit manual settlement in `Pesanan_B2B` |
| `Paid -> PdfDelivered` | `INVOICE_REQUEST` | `PDF_WORKER_URL` returns `200` PDF `< 200 ms` | `PdfDelivered` | Stream A4 PDF invoice to Telegram Test Bot |
| `Any -> Failed` | `SLA_OR_AUTH_FAIL` | `p(99) >= 50 ms`, `p(95) >= 200 ms`, or `4xx` | `Failed` | Emit RFC 9457 error + fail CI/E2E gate |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-013-preprod-sla-gate.json",
  "title": "PreprodSlaGateResult",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "runId": { "type": "string", "minLength": 1 },
    "polaAP99Ms": { "type": "number", "minimum": 0, "exclusiveMaximum": 50 },
    "pdfP95Ms": { "type": "number", "minimum": 0, "exclusiveMaximum": 200 },
    "errorRate": { "type": "number", "minimum": 0, "exclusiveMaximum": 0.01 },
    "settlementPath": {
      "type": "string",
      "enum": ["macrodroid_wf04", "admin_chat_fallback"]
    },
    "passed": { "type": "boolean" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["runId", "polaAP99Ms", "pdfP95Ms", "errorRate", "settlementPath", "passed"],
  "unevaluatedProperties": false
}
```

```typescript
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}

export type SettlementPath = "macrodroid_wf04" | "admin_chat_fallback";

export interface PreprodSlaGateResult {
  readonly runId: string;
  readonly polaAP99Ms: number;
  readonly pdfP95Ms: number;
  readonly errorRate: number;
  readonly settlementPath: SettlementPath;
  readonly passed: boolean;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `WF-01` Pola A Ingress | `p(99) >= 50 ms` under `k6` | Telegram webhook retry storm | `k6` threshold `p(99)<50` fails | Reject synchronous calls on `WF-01`; abort gate |
| MacroDroid POS Phone | Device offline / battery killed | Order not auto-settled in `< 3 s` | `WF-04` receives no `POST` | Operator triggers `ADMIN_CHAT_ID` manual fallback (`ADR-0002`) |
| `WF-05` PDF Worker | `p(95) >= 200 ms` or `401` | Customer waits for invoice | `k6` threshold or HTTP `401` | Verify `INVOICE_API_SECRET` parity; retry `5xx` only |
| Staging Google Sheets | Write attempt to `Katalog_Kopi` | Violates Zero-Write SSOT | Google Sheets `403` permission denied | SA holds `Viewer`-only role on `Katalog_Kopi` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_WEBHOOK_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no Redis key written | Fix `TELEGRAM_WEBHOOK_SECRET` header |
| `RKB_SHEETS_WRITE_DENIED` | `403` | No (`4xx`) | Safe; Zero-Write `Katalog_Kopi` enforced | Do not retry; audit workflow node |
| `RKB_SHEETS_RATE_LIMITED` | `429` | Yes (`429`) | Safe on `WF-03` read | Backoff and retry after `Retry-After` |
| `RKB_PDF_SLA_BREACH` | `504` | Yes (`5xx`) | Query `order:{id}:status` before retry | Reconcile delivery state before re-invoking `WF-05` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram / MacroDroid / `k6` | Signed webhook `POST` (`WF-01`, `WF-04`) | Direct Worker calls without secrets, Redis access |
| `TZ_EDGE -> TZ_INTERNAL` | `cloudflared` | Proxy to `n8n:5678` | Direct `hermes:8642` or `rkb-redis:6379` access |
| `TZ_INTERNAL -> Sheets` | `n8n` Staging SA | Read `Katalog_Kopi`; update Staging `Pesanan_B2B` | Write to `Katalog_Kopi`; access production Sheets |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged MacroDroid settlement `POST` to `WF-04` | Verify `x-settlement-secret` via `timingSafeEqual` | L2/L4 `WF-04` test |
| **Tampering** | Unauthorized manual settlement by non-admin user | Restrict fallback command strictly to `ADMIN_CHAT_ID` | L1/L4 Telegram E2E |
| **Repudiation** | Unattributed settlement (`MacroDroid` vs `Admin`) | Log `sender_domain` (`macrodroid.shopeepartner` / `admin`) + `settlement_ref_id` | L4 Staging Sheet audit |
| **Info Disclosure** | Hardcoded secrets committed in `workflows/*.json` | Replace all literal secrets with `$env.*` expressions | `L0` `validate:workflows:deep` |
| **Denial of Service** | `k6` burst exhausts Redis or stalls `WF-01` | Pola A `< 50 ms` `SET NX EX 900` + `EXECUTIONS_DATA_PRUNE=true` | `k6` `p(99)<50` threshold |
| **Elevation of Privilege** | Staging SA mutates `Katalog_Kopi` or Prod Sheets | Dedicated Staging SA with `Viewer` on `Katalog_Kopi` | L4 Staging Sheets check |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Every `WF-01`..`WF-06`, `k6`, and E2E boundary transition MUST emit single-line JSON containing `traceId`, `ticketOrOrderId`, `state`, and `latencyMs`.
  - Redact `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `SETTLEMENT_SECRET`, and `INVOICE_API_SECRET` from all logs and `k6` summaries.
- **Rollback Triggers:**
  - Automatically fail the pre-production gate if `k6` reports `p(99) >= 50 ms` on `WF-01`, `p(95) >= 200 ms` on `PDF_WORKER_URL`, `http_req_failed >= 1%`, or `validate:workflows:deep` detects `active: true` or `> 25` nodes.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON parity (`active: false`, `<= 25` nodes, zero literal secrets) | CLI static audit | `mise run validate:workflows:deep` |
| `L1` | `$env.*` expression & payload contract checks | Bun test runner | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-01`..`WF-06` container integration with `tg-mock` / `env.preprod` | `rkb_internal` (`172.28.10.0/24`) | `tdd/cli.ts verify --layer L2` |
| `L3` | `k6` (`0.57.0`) SLA smoke benchmark (`p(99)<50` ms ACK, `< 200` ms PDF) | Preprod tunnel + Workers | `k6 run scripts/k6/preprod-sla.js` |
| `L4` | Live Telegram Test Bot + MacroDroid `WF-04` / `ADMIN_CHAT_ID` E2E | `tests/e2e/preprod/` (`architect` / `planner` only) | `tdd/cli.ts verify --layer L4` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-013-01** | `workflows/wf01`..`wf06` MUST parameterize all URLs, secrets, and Sheet IDs via `$env.*` while preserving `active: false` and `<= 25` nodes. | `L0` `validate:workflows:deep` | `BOT-13` |
| **INV-013-02** | Staging Google Sheets SSOT MUST use dedicated Staging Sheet IDs with read-only SA mount and `Viewer`-only access on `Katalog_Kopi`. | `L4` Staging Sheets audit | `BOT-13` |
| **INV-013-03** | Live E2E MUST verify Telegram Test Bot -> `QRIS_WORKER_URL` -> MacroDroid `WF-04` (plus `ADMIN_CHAT_ID` fallback per `ADR-0002`) -> `PDF_WORKER_URL`. | `L4` `tests/e2e/preprod/` | `BOT-13` |
| **INV-013-04** | `k6` (`0.57.0`) MUST enforce `p(99)<50` ms for Pola A ACK and `p(95)<200` ms for PDF generation with `< 1%` error rate using unique signed `update_id` payloads. | `L3` `scripts/k6/preprod-sla.js` | `BOT-13` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-runtime --json
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L4 --json
```
