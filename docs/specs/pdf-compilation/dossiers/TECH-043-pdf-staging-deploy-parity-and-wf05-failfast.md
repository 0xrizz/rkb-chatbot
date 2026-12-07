---
id: TECH-043
title: "PDF Staging Deploy Parity, E2E Shipping Address Probe, and WF-05 4xx Fail-Fast"
category: technical-spec
status: accepted
domain: "pdf-compilation"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-008"]
supersedes: []
---

# TECH-043: PDF Staging Deploy Parity, E2E Shipping Address Probe, and WF-05 4xx Fail-Fast

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `pdf-compilation` (`RKB-008`, extending `TECH-010`, `TECH-015`, and `TECH-033`).
  - Live pre-production testing revealed two compounding faults:
    1. **Stale Worker Deployment Drift:** `workers/src/pdf/sanitize.ts:34-49` (`ALLOWED_ROOT_KEYS`) accepts `shipping_address` (added per `TECH-033`), but live `https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate` (`rkb-pdf-worker-preprod`, `workers/src/pdf/wrangler.jsonc`) was running a pre-`d71b473` build that rejected `shipping_address` with HTTP `400 RKB_INVALID_PAYLOAD` (`Unknown request property 'shipping_address'`).
    2. **Wasted `4xx` Retries in `WF-05`:** `workflows/wf05-delivery.json` node `Fetch Invoice PDF` (`wf05-fetch-pdf`, `n8n-nodes-base.httpRequest`) has `retryOnFail: true`, `maxTries: 3`, `waitBetweenTries: 5000`, causing deterministic non-retryable `4xx` errors (`400`, `401`, `413`) to waste ~13.3s across 3 attempts before routing to `Release TG Claim & Log Error` (`wf05-release-tg-err`).
  - `workflows/wf05-delivery.json` is a One-Way Door (`workflows/**`); `tests/e2e/rkb-preprod-e2e.test.ts` is restricted to `planner`/`architect` (`evaluateTestsE2eLock`).
- **Explicit Non-Goals (with Rationale):**
  - **Stripping `shipping_address` from `WF-05`:** Excluded — violates `TECH-033` / `[REQ-027-07]` B2B invoice delivery requirements.
  - **Backfill Script for 7 Historical Preprod `PAID` Orders:** Excluded — pre-production orders are non-production fixtures; re-verification uses fresh E2E orders after `rkb-pdf-worker-preprod` redeploy.
  - **Changing `WF-04` Settlement or `bot/src/`:** Excluded — `WF-04` and `bot/src/` behaved as designed.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Edge Worker"]
        PDF["rkb-pdf-worker-preprod (pdf-staging.rkb-chatbot-hobby.my.id)"]
    end

    subgraph TZ_EDGE["Trust Zone: n8n Fulfillment (WF-05)"]
        CLAIM["Init Context & Claim TG Lock (keeps shipping_address)"]
        FETCH["Fetch Invoice PDF (POST /invoice/generate)"]
        GATE["Status Classification (4xx != 429 -> fail-fast; 429/5xx -> retry <= 3)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (idemp:fulfill:tg + audit:delivery:telegram)")]
        ERR["Release TG Claim & Log Error (wf05-release-tg-err)"]
    end

    CLAIM -->|"pdfPayload + shipping_address"| FETCH
    FETCH --> GATE
    GATE -->|"400/401/413 (attempt 1)"| ERR
    GATE -->|"429/5xx (after 3 tries)"| ERR
    ERR -->|"Lua DEL idemp:fulfill:tg + XADD audit"| REDIS
    FETCH <-->|"HTTPS + Bearer INVOICE_API_SECRET"| PDF
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Contract Parity (`TECH-033`):** `WF-05` MUST continue sending `shipping_address` in `pdfPayload`, and live `pdf-staging` MUST accept it with `200 application/pdf`.
  2. **Deterministic `4xx` Fail-Fast:** Non-retryable `4xx` (`400 <= status < 500 && status !== 429`) MUST terminate in `1` attempt (`attemptCount: 1`, `retryable: false`) without `waitBetweenTries: 5000` retries.
  3. **n8n Node Budget:** `workflows/wf05-delivery.json` MUST stay `<= 25` nodes (currently `22`) and preserve `wf05-fetch-pdf` as `n8n-nodes-base.httpRequest` with `onError: "continueErrorOutput"`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave stale `pdf-staging` & 3x `4xx` retries | Zero diff | 100% `PAID` invoices fail; 13.3s wasted per `4xx` | **Rejected** — blocks preprod fulfillment |
| **Option 1: Redeploy `rkb-pdf-worker-preprod` + E2E Parity Probe + `WF-05` `4xx` Fail-Fast** | Deploy `env.preprod` (`workers/src/pdf/wrangler.jsonc`), add `shipping_address` to E2E Group 4, fail-fast `4xx != 429` in `WF-05` | Preserves `TECH-033`, catches Worker drift in L4, eliminates wasted `4xx` retries | Requires `wrangler deploy --env preprod` + custom route parity check | **Accepted** — minimal blast radius |
| **Option 2: Strip `shipping_address` in `WF-05`** | Omit `shipping_address` from `pdfPayload` | Avoids `400` on stale Worker | Violates `TECH-033` / `[REQ-027-07]` | **Rejected** — regresses B2B invoice contract |

- **Decision Outcome & Consequences:**
  - *Positive:* Live `pdf-staging` matches repo `sanitize.ts`; `PREPROD_E2E=1` immediately flags stale Worker builds; `WF-05` releases `idemp:fulfill:tg:{orderId}` in `< 1s` on `4xx` instead of `~13.3s`.
  - *Negative / Debt:* Out-of-band Cloudflare Worker deploy (`wrangler deploy --env preprod --config src/pdf/wrangler.jsonc`) remains a manual/CI release step verified by L4 E2E.
  - *Reversibility / One-Way Door Classification:* `workflows/wf05-delivery.json` is a One-Way Door (`workflows/**`, requires `approved_one_way_doors: ["workflows/**"]` on `ExecutionLease`). `tests/e2e/rkb-preprod-e2e.test.ts` requires `planner`/`architect` role.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Update `WF-05` `Fetch Invoice PDF` error classification so `4xx != 429` exits on attempt 1 (`attemptCount: 1`, `retryable: false`) while `429`/`5xx` still retry up to `3` times.
  2. Deploy `workers/` via `bunx wrangler deploy --env preprod --config src/pdf/wrangler.jsonc` and verify `https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate` routes to the updated `rkb-pdf-worker-preprod` build.
  3. Update `tests/e2e/rkb-preprod-e2e.test.ts` Group 4 to include `shipping_address` in the `POST /invoice/generate` payload.
- **Rollback Path:** `git restore -- workflows/wf05-delivery.json workflows/tests/delivery.test.ts tests/e2e/rkb-preprod-e2e.test.ts`; roll back Worker deployment via `wrangler rollback --env preprod --config src/pdf/wrangler.jsonc`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /invoice/generate` (`pdf-staging`) | Outbound (`WF-05 -> Worker`) | HTTPS + `Authorization: Bearer <INVOICE_API_SECRET>` | `10 s` | Stateless (`orderId` + `invoiceNumber`) |
| `DEL idemp:fulfill:tg:{orderId}` (Lua) | Internal (`WF-05 -> Redis`) | TCP RESP3 (`rkb_internal`) | `1.5 s` | `tgClaimToken` (`execId:uuid`) |
| `XADD audit:delivery:telegram` | Internal (`WF-05 -> Redis`) | TCP RESP3 (`rkb_internal`) | `1.5 s` | `traceId` + `orderId` |

### 3.2 Persistence, Cache & Lock Contracts

- **`idemp:fulfill:tg:{orderId}`**: Acquired via `SET ... NX EX 120` with `tgClaimToken`. On any `Fetch Invoice PDF` failure (fail-fast `4xx` or exhausted `429`/`5xx`), `Release TG Claim & Log Error` MUST execute token-checked Lua `DEL` so subsequent retries are not blocked by a stale claim.
- **`audit:delivery:telegram`**: Receives JSON `DeliveryAuditRecord` with accurate `attemptCount` (`1` for fail-fast `4xx`, `3` for exhausted `429`/`5xx`) and `retryable` (`false` for `4xx != 429`, `true` for `429`/`5xx`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> ClaimedTG: Init Context & Claim TG Lock
    state FetchPDF {
        [*] --> RequestSent: POST /invoice/generate (with shipping_address)
        RequestSent --> PdfReady: 200 application/pdf (%PDF-)
        RequestSent --> NonRetryable4xx: 400..499 (except 429)
        RequestSent --> RetryWait: 429 / 5xx / Network (attempt < 3)
        RetryWait --> RequestSent: Backoff Elapsed
        RetryWait --> RetryExhausted: attempt == 3
    }
    ClaimedTG --> FetchPDF
    PdfReady --> DeliveryPipeline: Prepare Binary PDF
    NonRetryable4xx --> ReleasedAndAudited: attemptCount=1, retryable=false
    RetryExhausted --> ReleasedAndAudited: attemptCount=3, retryable=true
    ReleasedAndAudited --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `ClaimedTG` | `FETCH_PDF` | `shouldSkipAll === false` | `FetchPDF` | `POST /invoice/generate` with `shipping_address` |
| `RequestSent` | `HTTP_200` | `Content-Type: application/pdf` & `%PDF-` | `DeliveryPipeline` | Proceed to `Send Telegram Document` |
| `RequestSent` | `HTTP_4XX` | `400 <= status < 500 && status !== 429` | `ReleasedAndAudited` | Fail-fast (`attemptCount: 1`, `retryable: false`); Lua `DEL` + `XADD` |
| `RequestSent` | `HTTP_429_OR_5XX` | `status === 429 || status >= 500` & `attempt < 3` | `RetryWait` | Wait `<= 5000 ms`, retry |
| `RetryWait` | `MAX_TRIES_REACHED` | `attempt === 3` | `ReleasedAndAudited` | `attemptCount: 3`, `retryable: true`; Lua `DEL` + `XADD` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-043-pdf-fetch-audit.json",
  "title": "PdfFetchAuditEnvelope",
  "$defs": {
    "PdfErrorCode": {
      "type": "string",
      "enum": [
        "RKB_INVALID_PAYLOAD",
        "RKB_UNAUTHORIZED",
        "RKB_PAYLOAD_TOO_LARGE",
        "RKB_PDF_RENDER_ERROR"
      ]
    }
  },
  "type": "object",
  "properties": {
    "traceId": { "type": "string", "minLength": 1 },
    "orderId": { "type": "string", "minLength": 1 },
    "channel": { "const": "telegram" },
    "attemptCount": { "type": "integer", "minimum": 1, "maximum": 5 },
    "httpStatus": { "type": "integer", "minimum": 100, "maximum": 599 },
    "errorCode": { "$ref": "#/$defs/PdfErrorCode" },
    "retryable": { "type": "boolean" },
    "emailStatus": { "type": "string", "enum": ["failed", "skipped_no_email"] },
    "orderStatus": { "const": "PAID" }
  },
  "required": ["traceId", "orderId", "channel", "attemptCount", "errorCode", "retryable", "emailStatus", "orderStatus"],
  "unevaluatedProperties": false
}
```

```typescript
export type PdfErrorCode =
  | "RKB_INVALID_PAYLOAD"
  | "RKB_UNAUTHORIZED"
  | "RKB_PAYLOAD_TOO_LARGE"
  | "RKB_PDF_RENDER_ERROR";

export interface PdfFetchAuditEnvelope {
  readonly traceId: string;
  readonly orderId: string;
  readonly channel: "telegram";
  readonly attemptCount: number;
  readonly httpStatus?: number;
  readonly errorCode: PdfErrorCode;
  readonly retryable: boolean;
  readonly emailStatus: "failed" | "skipped_no_email";
  readonly orderStatus: "PAID";
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `pdf-staging` Deploy | Stale Worker build rejects `shipping_address` | `400 RKB_INVALID_PAYLOAD` | L4 Group 4 `shipping_address` probe | Fail E2E immediately; redeploy `env.preprod` |
| `WF-05` `Fetch Invoice PDF` | Non-retryable `4xx` (`400`/`401`/`413`) | Wasted retries if retried | HTTP `400..499` (`!= 429`) | Fail-fast at `attemptCount: 1`, `retryable: false` |
| `WF-05` `Fetch Invoice PDF` | Transient `429` / `5xx` | Temporary render failure | HTTP `429` or `>= 500` | Retry up to `3` attempts (`waitBetweenTries <= 5000`) |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; stateless PDF endpoint | Fail-fast (`attemptCount: 1`); release TG lock + audit |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; secret mismatch | Fail-fast (`attemptCount: 1`); check `INVOICE_API_SECRET` |
| `RKB_PAYLOAD_TOO_LARGE` | `413` | No (`4xx`) | Safe; body > 64 KB | Fail-fast (`attemptCount: 1`); truncate payload fields |
| `RKB_PDF_RENDER_ERROR` | `429` / `5xx` | Yes | Safe; stateless PDF endpoint | Retry up to `3` times; then release TG lock + audit |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_PUBLIC` | `WF-05` | `POST /invoice/generate` with Bearer `INVOICE_API_SECRET` | Unauthenticated PDF generation |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-05` | Lua `DEL` on `idemp:fulfill:tg:{orderId}` + `XADD audit:delivery:telegram` | Mutating `order:{id}:status` or `stock:{sku}` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Stale or unauthorized endpoint on `pdf-staging` | `Authorization: Bearer` SHA-256 `timingSafeEqual` + E2E parity probe | L4 Group 4 E2E |
| **Tampering** | Mutating `PAID` order or stock on PDF error | `WF-05` error handler only releases `idemp:fulfill:tg` and writes `audit` | L2 `delivery.test.ts` |
| **Repudiation** | Missing audit on fail-fast `4xx` | `XADD audit:delivery:telegram` with `attemptCount: 1`, `httpStatus`, `traceId` | L2 `delivery.test.ts` |
| **Info Disclosure** | `INVOICE_API_SECRET` leaked in workflow or logs | `$env.INVOICE_API_SECRET` expression; zero literal secrets | L2 `delivery.test.ts` & `edge/cli.ts` |
| **Denial of Service** | `4xx` storm stalls `WF-05` workers for 13.3s each | Fail-fast `4xx != 429` in 1 attempt (`0` retry sleep) | L2 `delivery.test.ts` |
| **Elevation of Privilege** | Implementer alters `tests/e2e/**` | `evaluateTestsE2eLock` restricts `tests/e2e/**` to `planner`/`architect` | `sdd/cli.ts guard` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** `Release TG Claim & Log Error` MUST emit single-line JSON to `audit:delivery:telegram` with `traceId`, `orderId`, `attemptCount`, `httpStatus`, `errorCode`, `retryable`, `orderStatus: "PAID"` and zero `Authorization` headers.
- **Rollback Triggers:** Halt rollout if `L2` `delivery.test.ts` regresses `5xx` 3-attempt retry behavior or `L4` Group 4 `pdf-staging` probe returns `!= 200`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON & edge security lint | In-memory | `tdd/cli.ts verify --layer L0` |
| `L1` | Worker `sanitize.ts` `shipping_address` unit tests | Bun test (`workers/`) | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-05` `4xx` fail-fast vs `5xx` 3x retry | `workflows/tests/delivery.test.ts` | `tdd/cli.ts verify --layer L2` |
| `L4` | Live `pdf-staging` `shipping_address` parity probe | `PREPROD_E2E=1` (`tests/e2e/rkb-preprod-e2e.test.ts`) | `tdd/cli.ts verify --layer L4` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-PDF-PARITY-01** | Live `pdf-staging` (`rkb-pdf-worker-preprod`) MUST accept `shipping_address` in `POST /invoice/generate` and return `200 application/pdf`. | `L4` Group 4 (`tests/e2e/rkb-preprod-e2e.test.ts`) | `RKB-008` |
| **INV-PDF-PARITY-02** | `WF-05` `Init Context & Claim TG Lock` MUST preserve `shipping_address` in `pdfPayload`, and `Fetch Invoice PDF` MUST fail-fast (`attemptCount: 1`, `retryable: false`) on non-retryable `4xx` (`!= 429`). | `L2` (`workflows/tests/delivery.test.ts`) | `RKB-008` |
| **INV-PDF-PARITY-03** | `WF-05` `Fetch Invoice PDF` MUST continue retrying `429` and `5xx` up to `3` attempts (`retryable: true`) and stay `<= 25` workflow nodes. | `L2` (`workflows/tests/delivery.test.ts`) | `RKB-008` |
