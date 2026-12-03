---
id: TECH-019
title: "WF-05 Multi-Channel Delivery Pre-Production Parameterization"
category: technical-spec
status: accepted
domain: "multi-channel-delivery"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-19"]
supersedes: []
---

# TECH-019: WF-05 Multi-Channel Delivery Pre-Production Parameterization

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - `workflows/wf05-delivery.json` (20 nodes, `active: false`, 5-node headroom under the 25-node budget) fetches a stateless A4 PDF invoice from `rkb-pdf-worker` and delivers it over Telegram (`sendDocument`) and email (Resend HTTP API) using Redis delivery claim locks.
  - Currently, `wf05-fetch-pdf` hardcodes `http://rkb-pdf-worker:8787/invoice/generate` and `'RKB_INVOICE_API_SECRET'`; `wf05-send-tg` hardcodes `http://tg-mock:8081/botRKB_TELEGRAM_BOT_TOKEN/sendDocument`; `wf05-send-resend` hardcodes `'RKB_SMTP_API_KEY'`; and four Redis Code nodes (`wf05-init-claim-tg`, `wf05-release-tg-err`, `wf05-record-tg-claim-smtp`, `wf05-handle-smtp-err`) hardcode `net.createConnection({ host: 'rkb-redis', port: 6379 })`.
  - Meanwhile, `.env.preprod.example` defines `INVOICE_API_SECRET`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `SMTP_HOST`, `SMTP_PORT`, and `SMTP_API_KEY`, but omits `PDF_WORKER_URL`.
  - This is a brownfield **One-Way Door** change touching `workflows/**` (`workflows/wf05-delivery.json`) and coordinating with `.env.preprod.example`.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `workers/src/pdf/index.ts` PDF Rendering:** Excluded because `rkb-pdf-worker` already enforces `< 50 ms` CPU stateless `pdf-lib` rendering and Bearer auth.
  - **Replacing Resend HTTP API with Raw TCP SMTP (`emailSend`):** Excluded to preserve the 20-node budget, avoid TCP socket pool stalls inside n8n, and keep L2/L3 HTTP mock parity.

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        WF04["Caller / Settlement Trigger"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n :5678)"]
        N8N["WF-05 Delivery (20 nodes, active: false)"]
    end

    subgraph TZ_EXTERNAL["Trust Zone: External / Edge Services (HTTPS)"]
        PDF["rkb-pdf-worker ($env.PDF_WORKER_URL)"]
        TG["Telegram Bot API ($env.TELEGRAM_API_BASE)"]
        MAIL["Resend HTTP API ($env.SMTP_API_URL)"]
    end

    WF04 -->|"executeWorkflow (PAID order)"| N8N
    N8N <-->|"Claim/Release TG & SMTP Locks"| REDIS
    N8N -->|"POST + Bearer $env.INVOICE_API_SECRET"| PDF
    N8N -->|"POST sendDocument ($env.TELEGRAM_BOT_TOKEN)"| TG
    N8N -->|"POST + Bearer $env.SMTP_API_KEY"| MAIL
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Node Budget Preservation:** `WF-05` sits at 20/25 nodes; parameterization must add zero new nodes.
  2. **Secret Hygiene & Env Alignment:** Replace `'RKB_INVOICE_API_SECRET'` and `'RKB_SMTP_API_KEY'` with canonical `.env.preprod.example` names (`INVOICE_API_SECRET`, `SMTP_API_KEY`), and add `PDF_WORKER_URL`.
  3. **Idempotent Delivery Locks:** TG and SMTP Redis claim keys must remain atomic across retries and release cleanly on transport errors.
  4. **HTTPS Edge Authentication:** `wf05-fetch-pdf` must authenticate to `rkb-pdf-worker` over HTTPS in `env.preprod` while retaining `http://rkb-pdf-worker:8787/invoice/generate` as local dev fallback.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `http://rkb-pdf-worker:8787/...`, `http://tg-mock:8081/...`, literal secrets, and `'rkb-redis'` | Zero edits to `workflows/**` | 100% delivery failure in `env.preprod` | **Rejected** — fails preprod delivery |
| **Option 1: `$env.*` Parameterization Aligned with `.env.preprod.example` (HTTP Resend)** | Parameterize `PDF_WORKER_URL`, `INVOICE_API_SECRET`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `SMTP_API_KEY`, `SMTP_API_URL` (default `https://api.resend.com/emails`), and `REDIS_HOST`/`REDIS_PORT` with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | 0 new nodes (stays 20/25), aligns 1:1 with `.env.preprod.example`, preserves HTTP mock parity | `SMTP_HOST`/`SMTP_PORT` in `.env.preprod.example` remain informational for Resend HTTP mode | **Accepted** — minimal blast radius, zero node growth |
| **Option 2: Switch to `emailSend` TCP Node + n8n Credentials** | Replace `wf05-send-resend` with `n8n-nodes-base.emailSend` using `SMTP_HOST`/`SMTP_PORT` | Directly uses `SMTP_HOST`/`SMTP_PORT` | Breaks L2/L3 HTTP mock tests, adds TCP timeout risk, requires n8n credential seeding | **Rejected** — higher latency and test churn |

- **Decision Outcome & Consequences:**
  - *Positive:* Preserves the 20-node DAG and `active: false`, eliminates all hardcoded hosts and secret literals, and supports both local `tg-mock`/`rkb-pdf-worker` and preprod HTTPS endpoints from one workflow file.
  - *Negative / Debt:* `.env.preprod.example` must add `PDF_WORKER_URL` (and document `SMTP_API_URL` optional override) alongside `SMTP_HOST`/`SMTP_PORT`.
  - *Reversibility / One-Way Door Classification:* **[One-Way Door]** — modifies `workflows/wf05-delivery.json` (`workflows/**` is in `ONE_WAY_DOOR_GLOBS`). Requires explicit human approval (`approved_one_way_doors: ["workflows/**"]`) on `ExecutionLease` before Stage 4 execution.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Add `PDF_WORKER_URL` (and `TELEGRAM_API_BASE`, `REDIS_HOST`, `REDIS_PORT`) to `.env.preprod.example`.
  2. Update `workflows/wf05-delivery.json` HTTP nodes (`wf05-fetch-pdf`, `wf05-send-tg`, `wf05-send-resend`) and the 4 Redis Code nodes (`wf05-init-claim-tg`, `wf05-release-tg-err`, `wf05-record-tg-claim-smtp`, `wf05-handle-smtp-err`) to read `$env.*` with local dev fallbacks.
  3. Verify `rkb-pdf-worker` `env.staging` accepts `Authorization: Bearer $env.INVOICE_API_SECRET`.
- **Rollback Path:**
  - Revert `workflows/wf05-delivery.json` and `.env.preprod.example` via `git restore`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Lock Key |
| :--- | :--- | :--- | :--- | :--- |
| `wf05-trigger` (`executeWorkflow`) | Inbound | n8n internal call (`status === "PAID"`) | `< 15 s` end-to-end | `delivery:tg:{order_id}`, `delivery:smtp:{order_id}` |
| `wf05-fetch-pdf` (`httpRequest`) | Egress | HTTPS `POST` `$env.PDF_WORKER_URL` + `Bearer $env.INVOICE_API_SECRET` | `5000 ms` (`< 50 ms` Worker CPU) | Stateless PDF render per `order_id` |
| `wf05-send-tg` (`httpRequest`) | Egress | HTTPS `POST` `$env.TELEGRAM_API_BASE/bot$env.TELEGRAM_BOT_TOKEN/sendDocument` | `8000 ms` | `delivery:tg:{order_id}` claim lock |
| `wf05-send-resend` (`httpRequest`) | Egress | HTTPS `POST` `$env.SMTP_API_URL \|\| 'https://api.resend.com/emails'` + `Bearer $env.SMTP_API_KEY` | `8000 ms` | `delivery:smtp:{order_id}` claim lock |
| Redis Code Nodes (4 nodes) | Internal | Redis RESP3 TCP (`$env.REDIS_HOST \|\| 'rkb-redis'`, `Number($env.REDIS_PORT \|\| 6379)`) | `1500 ms` socket timeout | `delivery:{tg,smtp}:{order_id}` |

- **Contract Stability:** Breaking changes to `WF-05` input payload or env var names must increment contract version or set `supersedes: [TECH-019]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & Env Var Policy:**
  - `delivery:tg:{order_id}` -> Claimed atomically in `wf05-init-claim-tg` (`SET ... NX EX`); released on Telegram failure in `wf05-release-tg-err` so retries can re-attempt delivery.
  - `delivery:smtp:{order_id}` -> Claimed in `wf05-record-tg-claim-smtp`; audited/released on failure in `wf05-handle-smtp-err`.
  - Canonical env vars:
    - `PDF_WORKER_URL` (e.g., `https://rkb-pdf-worker-staging.<domain>/invoice/generate`; dev fallback `http://rkb-pdf-worker:8787/invoice/generate`)
    - `INVOICE_API_SECRET` (replaces `'RKB_INVOICE_API_SECRET'`)
    - `TELEGRAM_API_BASE` (e.g., `https://api.telegram.org`; dev fallback `http://tg-mock:8081`)
    - `TELEGRAM_BOT_TOKEN` (replaces `RKB_TELEGRAM_BOT_TOKEN`)
    - `SMTP_API_KEY` (replaces `'RKB_SMTP_API_KEY'`)
    - `SMTP_API_URL` (optional; defaults to `https://api.resend.com/emails`)
    - `REDIS_HOST` (default `rkb-redis`), `REDIS_PORT` (default `6379`)

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> PaidGuard: WF-05 Triggered
    PaidGuard --> RejectedNonPaid: status != PAID
    PaidGuard --> ClaimTG: status == PAID
    ClaimTG --> SkippedDuplicate: TG & SMTP already claimed
    ClaimTG --> FetchPDF: Lock Acquired
    FetchPDF --> ReleaseTGOnErr: PDF Worker 4xx/5xx/Timeout
    FetchPDF --> SendTG: A4 PDF Binary Ready
    SendTG --> ReleaseTGOnErr: Telegram 4xx/5xx/Timeout
    SendTG --> ClaimSMTP: Telegram Sent
    ClaimSMTP --> SendEmail: SMTP Lock Acquired & email present
    ClaimSMTP --> Delivered: No customer email
    SendEmail --> HandleSMTPErr: Resend 4xx/5xx/Timeout
    SendEmail --> Delivered: Email Sent
    Delivered --> [*]
    SkippedDuplicate --> [*]
    RejectedNonPaid --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> PaidGuard` | `DELIVERY_INVOKED` | Trigger payload received | `PaidGuard` | Check `status === "PAID"` |
| `PaidGuard -> RejectedNonPaid` | `NON_PAID_ORDER` | `status !== "PAID"` | `RejectedNonPaid` | Abort without fetching PDF (`wf05-reject-non-paid`) |
| `PaidGuard -> ClaimTG` | `PAID_VERIFIED` | `status === "PAID"` | `ClaimTG` | `SET delivery:tg:{order_id} NX` |
| `ClaimTG -> FetchPDF` | `TG_CLAIMED` | Lock acquired | `FetchPDF` | `POST $env.PDF_WORKER_URL` with `Bearer $env.INVOICE_API_SECRET` |
| `FetchPDF -> SendTG` | `PDF_READY` | HTTP `200` binary PDF | `SendTG` | `POST $env.TELEGRAM_API_BASE/bot$env.TELEGRAM_BOT_TOKEN/sendDocument` |
| `SendTG -> ReleaseTGOnErr` | `TG_FAILED` | Non-2xx or timeout | `ReleaseTGOnErr` | Release `delivery:tg:{order_id}` + audit log |
| `SendTG -> ClaimSMTP` | `TG_SENT` | Telegram `ok: true` | `ClaimSMTP` | `SET delivery:smtp:{order_id} NX` |
| `SendEmail -> HandleSMTPErr` | `SMTP_FAILED` | Resend `4xx`/`5xx`/timeout | `HandleSMTPErr` | Record SMTP audit fallback without reverting TG delivery |
| `SendEmail -> Delivered` | `EMAIL_SENT` | Resend `200`/`202` | `Delivered` | Emit `wf05-emit-delivered` summary |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-019-wf05-preprod-env.json",
  "title": "Wf05PreprodEnvContract",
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
    "PDF_WORKER_URL": { "type": "string", "format": "uri" },
    "INVOICE_API_SECRET": { "type": "string", "minLength": 16 },
    "TELEGRAM_API_BASE": { "type": "string", "format": "uri" },
    "TELEGRAM_BOT_TOKEN": { "type": "string", "minLength": 10 },
    "SMTP_API_KEY": { "type": "string", "minLength": 10 },
    "SMTP_API_URL": { "type": "string", "format": "uri", "default": "https://api.resend.com/emails" },
    "REDIS_HOST": { "type": "string", "minLength": 1, "default": "rkb-redis" },
    "REDIS_PORT": { "type": "integer", "minimum": 1, "maximum": 65535, "default": 6379 },
    "N8N_BLOCK_ENV_ACCESS_IN_NODE": { "type": "string", "const": "false" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": [
    "PDF_WORKER_URL",
    "INVOICE_API_SECRET",
    "TELEGRAM_API_BASE",
    "TELEGRAM_BOT_TOKEN",
    "SMTP_API_KEY",
    "N8N_BLOCK_ENV_ACCESS_IN_NODE"
  ],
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

export interface Wf05PreprodEnvContract {
  readonly PDF_WORKER_URL: string;
  readonly INVOICE_API_SECRET: string;
  readonly TELEGRAM_API_BASE: string;
  readonly TELEGRAM_BOT_TOKEN: string;
  readonly SMTP_API_KEY: string;
  readonly SMTP_API_URL?: string;
  readonly REDIS_HOST?: string;
  readonly REDIS_PORT?: number;
  readonly N8N_BLOCK_ENV_ACCESS_IN_NODE: "false";
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `wf05-fetch-pdf` | `INVOICE_API_SECRET` mismatch (`401`) or Worker `5xx`/timeout | PDF not generated | HTTP `401`/`5xx` | Release `delivery:tg:{order_id}` via `wf05-release-tg-err`; emit audit log |
| `wf05-send-tg` | Telegram `429` (`retry_after`) or `5xx` | Customer misses TG invoice | HTTP `429`/`5xx` | Release TG claim lock for safe retry; fall through to `wf05-tg-audit-fallback` |
| `wf05-send-resend` | Resend `401` (`SMTP_API_KEY` invalid) or `429`/`5xx` | Email invoice not sent | HTTP `4xx`/`5xx` | Route to `wf05-handle-smtp-err` and `wf05-smtp-audit-fallback`; do not fail TG |
| Redis Claim Nodes | Redis TCP timeout (`> 1500 ms`) | Cannot acquire/release claim | Socket timeout | Fail closed via `wf05-redis-init-err` without sending duplicate invoices |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_DELIVERY_NON_PAID` | `409` | No (`4xx`) | Safe; no PDF fetched or lock acquired | Do not invoke `WF-05` before `PAID` |
| `RKB_PDF_UNAUTHORIZED` | `401` | No (`4xx`) | TG lock released; verify `INVOICE_API_SECRET` parity | Align n8n env with `wrangler secret` |
| `RKB_DELIVERY_RATE_LIMITED` | `429` | Yes (`429`) | TG/SMTP lock released on failure | Retry after `Retry-After` seconds |
| `RKB_DELIVERY_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Check `delivery:tg:{id}` / `delivery:smtp:{id}` before retry | Reconcile channel claim state first |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_EDGE` | `WF-04` / n8n | Invoke `WF-05` only with `PAID` order context | Unauthenticated public HTTP trigger |
| `TZ_EDGE -> TZ_EXTERNAL` (`PDF`) | n8n `WF-05` | `POST` to `$env.PDF_WORKER_URL` with `Bearer $env.INVOICE_API_SECRET` | Calling Worker without Bearer token or over plaintext HTTP in preprod |
| `TZ_EDGE -> TZ_EXTERNAL` (`TG`/`Mail`) | n8n `WF-05` | `sendDocument` and Resend `POST /emails` | Logging `TELEGRAM_BOT_TOKEN` or `SMTP_API_KEY` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged request to `rkb-pdf-worker` staging URL | Require `Authorization: Bearer $env.INVOICE_API_SECRET` verified in Worker | `L2` Worker auth test |
| **Tampering** | Invoice PDF altered in transit | HTTPS TLS (`$env.PDF_WORKER_URL`) end-to-end in `env.preprod` | Staging HTTPS probe |
| **Repudiation** | Silent drop of Telegram or email failure | `wf05-tg-audit-fallback` and `wf05-smtp-audit-fallback` log `traceId` + `order_id` | `L2` / `L3` delivery test |
| **Info Disclosure** | Literal `RKB_INVOICE_API_SECRET` or `RKB_SMTP_API_KEY` in git | Replace all literals with `$env.*`; scan with `lint:security` | `mise run lint:security` |
| **Denial of Service** | Retry storm sends duplicate PDFs/emails | Redis `delivery:tg:{order_id}` and `delivery:smtp:{order_id}` `SET NX` locks | `L3` Redis `16379` + `tg-mock` |
| **Elevation of Privilege** | `WF-05` modifies stock or settlement state | `WF-05` Redis nodes touch only `delivery:*` keys, never `stock:*` or `order:*` | `L0` workflow audit |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `WF-05` must log `traceId`, `order_id`, `channel` (`tg` | `smtp`), `outcome`, and `latencyMs`. Never log `INVOICE_API_SECRET`, `TELEGRAM_BOT_TOKEN`, `SMTP_API_KEY`, or PDF binary buffers.
- **Rollback Triggers:**
  - Halt rollout and revert `workflows/wf05-delivery.json` if node count exceeds 25, `lint:security` detects any hardcoded token/host, or `wf05-fetch-pdf` returns `401` in staging.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON schema, node count (`20 <= 25`), `active: false`, secret scan | Static (`lint:workflows`, `lint:security`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Env contract validation (`PDF_WORKER_URL`, `INVOICE_API_SECRET`, `SMTP_API_KEY`) | Bun unit test | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-05` -> Miniflare PDF Worker + `tg-mock` + Resend mock | Local containers / Miniflare | `tdd/cli.ts verify --layer L2` |
| `L3` | Real Redis 7.2 `delivery:tg:*` / `delivery:smtp:*` lock release on error | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end invoice delivery evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `workflows/wf05-delivery.json` MUST preserve `<= 25` nodes (currently `20`) and `active: false` in git. | `L0` (`validate:workflows:deep`) | `BOT-19` |
| **INV-02** | All endpoints and secrets (`PDF_WORKER_URL`, `INVOICE_API_SECRET`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `SMTP_API_KEY`, `REDIS_HOST`, `REDIS_PORT`) MUST resolve via `$env.*` with zero literal secret placeholders. | `L0` (`lint:security`) | `BOT-19` |
| **INV-03** | `.env.preprod.example` MUST declare `PDF_WORKER_URL` alongside `INVOICE_API_SECRET`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, and `SMTP_API_KEY`. | `L0` env diff check | `BOT-19` |
| **INV-04** | `delivery:tg:{order_id}` and `delivery:smtp:{order_id}` claim locks MUST prevent duplicate sends on success and release cleanly on upstream transport failure. | `L3` Redis (`16379`) + `tg-mock` | `BOT-19` |

## 7. One-Way Door Approval

- **[One-Way Door] `workflows/**` (`workflows/wf05-delivery.json`):** Modifying `WF-05` HTTP and Redis nodes touches a One-Way Door path. Stage 4 `ExecutionLease` MUST carry explicit human approval (`approved_one_way_doors: ["workflows/**"]`) before editing `workflows/wf05-delivery.json`.
