---
id: TECH-015
title: "PDF Worker env.preprod Block and INVOICE_API_SECRET Binding"
category: technical-spec
status: accepted
domain: "pdf-compilation"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-15"]
supersedes: []
---

# TECH-015: PDF Worker env.preprod Block and INVOICE_API_SECRET Binding

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Pre-production environment isolation and secret binding for the stateless A4 PDF invoice generator (`workers/src/pdf/wrangler.jsonc`), governed by `BOT-15`.
  - Brownfield constraint: `workers/package.json` pins `wrangler` at `3.111.0` and `pdf-lib` at `^1.17.1` in a 128 MB V8 isolate with a `< 50 ms` CPU budget. `workers/src/pdf/index.ts` already implements `verifyBearerSecret` (`Authorization: Bearer <INVOICE_API_SECRET>` via SHA-256 + `crypto.subtle.timingSafeEqual`) matching `workflows/wf05-delivery.json`.
  - Touches `workers/**`, which is a **One-Way Door** path requiring explicit `[One-Way Door]` human approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `pdf-lib` rendering or WinAnsi sanitization:** Excluded because `workers/src/pdf/index.ts` already satisfies the `< 50 ms` CPU budget and Standard 14 font invariants.
  - **Parameterizing `workflows/wf05-delivery.json`:** Excluded because `WF-05` `$env.*` parameterization belongs to the delivery workflow slice (`BOT-13`).
  - **Deleting root `workers/wrangler.jsonc`:** Excluded from `BOT-15`; tracked under `BOT-14` (`dynamic-qris`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Edge Transport"]
        CF_EDGE["Cloudflare Workers Edge (*.workers.dev / Custom Route)"]
    end

    subgraph TZ_EDGE["Trust Zone: PDF Worker Isolate (128 MB V8, < 50 ms CPU)"]
        PDF_PREPROD["rkb-pdf-worker-preprod (env.preprod)"]
        CF_SECRETS["Cloudflare Encrypted Secret Store (INVOICE_API_SECRET)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        N8N_WF05["n8n WF-05 Delivery (Fetch Invoice PDF)"]
    end

    N8N_WF05 -->|"POST /invoice/generate + Authorization: Bearer <INVOICE_API_SECRET>"| CF_EDGE
    CF_EDGE --> PDF_PREPROD
    CF_SECRETS -.->|"Runtime env.INVOICE_API_SECRET"| PDF_PREPROD
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Environment Isolation:** `env.preprod` MUST deploy as `rkb-pdf-worker-preprod` with an independent `INVOICE_API_SECRET` so pre-production traffic never shares credentials or telemetry with production.
  2. **Zero Plaintext Secrets in Git:** `INVOICE_API_SECRET` MUST be provisioned out-of-band via `wrangler secret put` and NEVER appear in `wrangler.jsonc` `vars`.
  3. **Wrangler `3.111.0` Inheritance & Observability:** Configuration MUST conform to `wrangler@3.111.0` schema (`workers/node_modules/wrangler/config-schema.json`) and retain logs/traces observability.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `workers/src/pdf/wrangler.jsonc` without `env.preprod` | Zero config diff | Blocks isolated pre-production deployment | **Rejected** — fails Driver 1 |
| **Option 1: `env.preprod` in `workers/src/pdf/wrangler.jsonc`** | Add `env.preprod` with `name: "rkb-pdf-worker-preprod"`, `workers_dev: true`, inherited `observability`, and `wrangler secret put` | Full isolation, zero plaintext secrets, minimal diff | Requires out-of-band `wrangler secret put` per environment | **Accepted** — satisfies all hard drivers |
| **Option 2: Separate Cloudflare Account Without `env`** | Reuse top-level `rkb-pdf-worker` across accounts | Zero `wrangler.jsonc` changes | High risk of accidental production overwrite on wrong token | **Rejected** — operational blast radius |

- **Decision Outcome & Consequences:**
  - *Resolved `BOT-15` `Q-01` (Blocking):* Confirmed `workers/src/pdf/index.ts` (`handleInvoiceRequest`) authenticates `POST /invoice/generate` via `verifyBearerSecret(request.headers.get("Authorization"), env.INVOICE_API_SECRET)` expecting `Authorization: Bearer <INVOICE_API_SECRET>`, matching `workflows/wf05-delivery.json` (`'Bearer ' + ...`).
  - *Resolved `BOT-15` `Q-02` (Non-Blocking):* Confirmed `workers/package.json` pins `wrangler@3.111.0` (not v4). In `wrangler@3.111.0`, `observability` is an `inheritable` top-level key: omitting `observability` inside `env.preprod` automatically inherits top-level `observability` (`enabled: true`, `logs.head_sampling_rate: 1`, `traces.head_sampling_rate: 0.1`), whereas defining it replaces the top-level object completely. `env.preprod` omits `observability` to inherit cleanly without duplication.
  - *`workers_dev` Setting:* `env.preprod` sets `"workers_dev": true` so `rkb-pdf-worker-preprod.<subdomain>.workers.dev` is reachable by pre-production `WF-05` over HTTPS without requiring a custom DNS zone route prior to cutover; switching to `"workers_dev": false` with `routes` is a one-line config change.
  - *Positive:* Clean environment isolation, zero code changes to `workers/src/pdf/index.ts`, and full observability inheritance.
  - *Negative / Debt:* `INVOICE_API_SECRET` is non-inheritable and MUST be provisioned via `wrangler secret put INVOICE_API_SECRET --env preprod --config src/pdf/wrangler.jsonc` before the first live request.
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`workers/**`).

### 2.1 `[One-Way Door]` Approval & Reversibility Summary

> **[One-Way Door] Explicit Human Approval Required:** Modifying `workers/src/pdf/wrangler.jsonc` touches `workers/**` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT proceed until `approved_one_way_doors` on the active `ExecutionLease` includes `workers/**`.

- **Migration Path:**
  1. Add `env.preprod` to `workers/src/pdf/wrangler.jsonc` (`name: "rkb-pdf-worker-preprod"`, `workers_dev: true`).
  2. Validate config with `wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc` (run from `workers/`).
  3. Provision secret: `wrangler secret put INVOICE_API_SECRET --env preprod --config src/pdf/wrangler.jsonc`.
  4. Deploy: `wrangler deploy --env preprod --config src/pdf/wrangler.jsonc`.
- **Rollback Path:**
  1. Run `git restore workers/src/pdf/wrangler.jsonc`.
  2. Delete the pre-production Worker via `wrangler delete --env preprod --config src/pdf/wrangler.jsonc` if deprovisioning.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /invoice/generate` | Inbound (`WF-05 -> Worker`) | HTTPS + `Authorization: Bearer <INVOICE_API_SECRET>` | `< 50 ms` CPU / `< 200 ms` E2E | Stateless (deterministic per `order_id`) |
| `wrangler secret put INVOICE_API_SECRET --env preprod --config src/pdf/wrangler.jsonc` | Ops CLI | Cloudflare API Token | `< 10 s` | Secret name (`INVOICE_API_SECRET`) |
| `wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc` | Validation CLI | Local bundle check | `< 10 s` | Deterministic bundle |

- **Contract Stability:** `PdfEnv` (`readonly INVOICE_API_SECRET: string`) in `workers/src/pdf/types.ts` remains unchanged.

### 3.2 Persistence, Cache & Lock Contracts

- **Stateless Isolate Policy:** `rkb-pdf-worker-preprod` holds zero KV, R2, D1, or Durable Object bindings.
- **Secret Inheritance Policy:** `vars` and secrets are non-inheritable in Wrangler; `INVOICE_API_SECRET` MUST be bound specifically to `env.preprod` via `wrangler secret put`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Unconfigured: Top-level config only
    state PreprodLifecycle {
        [*] --> ConfigDefined: env.preprod added
        ConfigDefined --> SecretBound: wrangler secret put
        SecretBound --> Deployed: wrangler deploy --env preprod
    }
    Unconfigured --> PreprodLifecycle: Author env.preprod
    Deployed --> Serving: Request with Bearer token
    Serving --> Serving: 200 PDF (< 50 ms CPU) / 401 Unauthorized
    PreprodLifecycle --> RolledBack: Dry-run or Auth Failure
    RolledBack --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Unconfigured -> ConfigDefined` | `ADD_ENV_PREPROD` | Schema valid against `config-schema.json` | `ConfigDefined` | `observability` inherited from top-level |
| `ConfigDefined -> SecretBound` | `PUT_SECRET` | `INVOICE_API_SECRET` non-empty via CLI | `SecretBound` | Secret encrypted in Cloudflare `env.preprod` |
| `SecretBound -> Deployed` | `DEPLOY_PREPROD` | `wrangler deploy --dry-run` succeeds | `Deployed` | Worker live at `rkb-pdf-worker-preprod` |
| `Deployed -> Serving` | `INVOICE_REQUEST` | `Authorization: Bearer` matches `timingSafeEqual` | `Serving` | Returns `application/pdf` (`< 50 ms` CPU) |
| `Any -> RolledBack` | `CONFIG_OR_AUTH_FAIL` | `401` on valid token or schema error | `RolledBack` | Restore `wrangler.jsonc` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-015-pdf-wrangler-preprod.json",
  "title": "PdfWorkerWranglerConfig",
  "$defs": {
    "ObservabilityConfig": {
      "type": "object",
      "properties": {
        "enabled": { "type": "boolean" },
        "logs": {
          "type": "object",
          "properties": {
            "enabled": { "type": "boolean" },
            "head_sampling_rate": { "type": "number", "minimum": 0, "maximum": 1 }
          },
          "required": ["enabled", "head_sampling_rate"],
          "unevaluatedProperties": false
        },
        "traces": {
          "type": "object",
          "properties": {
            "enabled": { "type": "boolean" },
            "head_sampling_rate": { "type": "number", "minimum": 0, "maximum": 1 }
          },
          "required": ["enabled", "head_sampling_rate"],
          "unevaluatedProperties": false
        }
      },
      "required": ["enabled"],
      "unevaluatedProperties": false
    },
    "PreprodEnvConfig": {
      "type": "object",
      "properties": {
        "name": { "const": "rkb-pdf-worker-preprod" },
        "workers_dev": { "type": "boolean" },
        "observability": { "$ref": "#/$defs/ObservabilityConfig" }
      },
      "required": ["name", "workers_dev"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "$schema": { "type": "string" },
    "name": { "const": "rkb-pdf-worker" },
    "main": { "const": "index.ts" },
    "compatibility_date": { "type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}$" },
    "observability": { "$ref": "#/$defs/ObservabilityConfig" },
    "env": {
      "type": "object",
      "properties": {
        "preprod": { "$ref": "#/$defs/PreprodEnvConfig" }
      },
      "required": ["preprod"],
      "unevaluatedProperties": false
    }
  },
  "required": ["name", "main", "compatibility_date", "observability", "env"],
  "unevaluatedProperties": false
}
```

```typescript
export interface PdfObservabilityConfig {
  readonly enabled: boolean;
  readonly logs?: {
    readonly enabled: boolean;
    readonly head_sampling_rate: number;
  };
  readonly traces?: {
    readonly enabled: boolean;
    readonly head_sampling_rate: number;
  };
}

export interface PdfPreprodEnvConfig {
  readonly name: "rkb-pdf-worker-preprod";
  readonly workers_dev: boolean;
  readonly observability?: PdfObservabilityConfig;
}

export interface PdfWorkerWranglerConfig {
  readonly $schema?: string;
  readonly name: "rkb-pdf-worker";
  readonly main: "index.ts";
  readonly compatibility_date: string;
  readonly observability: PdfObservabilityConfig;
  readonly env: {
    readonly preprod: PdfPreprodEnvConfig;
  };
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `env.preprod` Secret | Missing `INVOICE_API_SECRET` binding | All `/invoice/generate` requests return `401` | HTTP `401` on smoke test | Run `wrangler secret put INVOICE_API_SECRET --env preprod --config src/pdf/wrangler.jsonc` |
| `wrangler.jsonc` Schema | Invalid key or `vars` secret leak | `wrangler deploy --dry-run` fails | Exit code `!= 0` / `lint:security` | Validate against `config-schema.json`; never place secrets in `vars` |
| Worker CPU Budget | `pdf-lib` exceeds `50 ms` CPU | Cloudflare Worker `1102` / timeout | Traces `head_sampling_rate: 0.1` | Standard 14 fonts only; no custom font embedding |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_PDF_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Verify `INVOICE_API_SECRET` matches `WF-05` Bearer token |
| `RKB_PDF_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no state mutated | Fix invoice JSON payload; do not retry |
| `RKB_PDF_CPU_EXCEEDED` | `503` | Yes (`5xx`) | Stateless; safe to retry with backoff | Retry with exponential backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_PUBLIC` | `WF-05` n8n Worker | `POST /invoice/generate` with Bearer token | Unauthenticated PDF generation |
| `TZ_PUBLIC -> TZ_EDGE` | `rkb-pdf-worker-preprod` | Read `env.INVOICE_API_SECRET`, compile A4 PDF | Network egress, Redis/Sheets access |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized caller invokes `rkb-pdf-worker-preprod` | `verifyBearerSecret` (SHA-256 + `timingSafeEqual`) | L1/L3 Miniflare `401` test |
| **Tampering** | Plaintext `INVOICE_API_SECRET` committed in `wrangler.jsonc` | Secret bound via `wrangler secret put` only; `vars` empty | `L0` `lint:security` + schema check |
| **Repudiation** | Unlogged pre-production PDF requests | Inherited `observability` (`logs.head_sampling_rate: 1`) | `wrangler deploy --dry-run --env preprod` |
| **Info Disclosure** | Secret or invoice PII leaked in Worker error responses | `401`/`400` responses omit secret values and stack traces | L1 unit test + `edge/cli.ts check` |
| **Denial of Service** | Heavy payload exhausts 128 MB V8 isolate | Stateless `pdf-lib` Standard 14 fonts (`< 50 ms` CPU) | L1 CPU/payload validation test |
| **Elevation of Privilege** | Pre-prod Worker modifies production or binds extra APIs | Separate Worker name `rkb-pdf-worker-preprod` + zero bindings | `wrangler.jsonc` schema review |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Inherited `observability` emits Workers Logs (`head_sampling_rate: 1`) and Traces (`head_sampling_rate: 0.1`).
  - Never log `Authorization` headers or `env.INVOICE_API_SECRET`.
- **Rollback Triggers:**
  - Revert `workers/src/pdf/wrangler.jsonc` if `wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc` fails or `edge/cli.ts check` reports disallowed V8 APIs.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-PDF-PRE-01** | `workers/src/pdf/wrangler.jsonc` MUST define `env.preprod` with `name: "rkb-pdf-worker-preprod"` and MUST NOT contain `INVOICE_API_SECRET` in `vars`. | `L0` config/security lint + `wrangler deploy --dry-run` | `BOT-15` |
| **INV-PDF-PRE-02** | `rkb-pdf-worker-preprod` MUST authenticate `POST /invoice/generate` via `Authorization: Bearer <INVOICE_API_SECRET>` using constant-time comparison. | `L1` / `L3` (`bun test` + Miniflare) | `BOT-15` |
| **INV-PDF-PRE-03** | `env.preprod` MUST retain `observability` (via top-level inheritance in `wrangler@3.111.0`) and pass `edge/cli.ts check`. | `L0` `edge/cli.ts check` | `BOT-15` |

### 6.2 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | AST & config security lint | `edge/cli.ts check`, `lint:security` | `tdd/cli.ts verify --layer L0` |
| `L1` | PDF handler auth & rendering unit tests | `(cd workers && bun test)` | `tdd/cli.ts verify --layer L1` |
| `L2` | N/A for static config | — | — |
| `L3` | Miniflare local Worker binding + `wrangler deploy --dry-run` | Miniflare / `wrangler@3.111.0` | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end invoice delivery | `tests/e2e/**` (`architect` / `planner` only) | `evaluateTestsE2eLock` |
