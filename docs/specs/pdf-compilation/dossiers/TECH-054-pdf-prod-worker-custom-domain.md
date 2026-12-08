---
id: TECH-054
title: "Production PDF Worker Cutover & Custom Domain Contract"
category: technical-spec
status: accepted
domain: "pdf-compilation"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-054: Production PDF Worker Cutover & Custom Domain Contract

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Extends `pdf-compilation` (`DocumentFulfillment`, `PRD.md#us-04`) from pre-production (`rkb-pdf-worker-preprod`, `TECH-015`, `TECH-043`, `TECH-047`) to production (`rkb-pdf-worker`) on custom domain `pdf.rkb-chatbot-hobby.my.id` with `workers_dev: false`.
  - Origin issue: `ISS-001`. Touches `ONE_WAY_DOOR_GLOBS` (`workers/**`, specifically `workers/src/pdf/wrangler.jsonc`), requiring `approved_one_way_doors: ["workers/**"]` on any `ExecutionLease` modifying `workers/**`.
- **Explicit Non-Goals (with Rationale):**
  - **Re-opening or mutating `TECH-015`:** `TECH-015` is accepted and archived with `unevaluatedProperties: false` scoped to `env.preprod` (`rkb-pdf-worker-preprod`); keeping `TECH-015` immutable preserves preprod audit history.
  - **Object storage / Redis persistence of compiled PDFs:** Invoices remain stateless on-demand `Uint8Array` responses; zero R2, KV, or Redis persistence is introduced.
  - **Modifying `WF-05` workflow topology:** `WF-05` already propagates `shipping_address` and `grind_size` (`TECH-043`, `TECH-047`) and switches target URL via `PDF_WORKER_URL=https://pdf.rkb-chatbot-hobby.my.id` in `.env.prod`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        CLIENT["External / Unauthenticated Probe"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Edge (pdf.rkb-chatbot-hobby.my.id)"]
        CF_DNS["Cloudflare Custom Domain Route (workers_dev: false)"]
        WORKER["rkb-pdf-worker (workers/src/pdf/index.ts)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal / Out-of-Band Secrets"]
        WF05["WF-05 Delivery (Bearer INVOICE_API_SECRET)"]
        SECRET["Wrangler Secret Store (INVOICE_API_SECRET)"]
    end

    CLIENT -->|"HTTPS POST /invoice/generate (no/bad auth)"| CF_DNS
    WF05 -->|"HTTPS POST /invoice/generate (Bearer)"| CF_DNS
    CF_DNS --> WORKER
    SECRET -.->|"Runtime env binding"| WORKER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Disable public `*.workers.dev` exposure in production (`workers_dev: false`) and bind `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`).
  2. Enforce fail-closed Bearer authentication (`INVOICE_API_SECRET` via `wrangler secret put`, zero plaintext secrets in `wrangler.jsonc` or git).
  3. Preserve `env.preprod` (`rkb-pdf-worker-preprod`, `workers_dev: true`) and full `shipping_address` + `grind_size` payload parity.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `docs/specs/pdf-compilation/spec.md` scoped only to `env.preprod` | Zero doc effort | Production `rkb-pdf-worker` and `pdf.rkb-chatbot-hobby.my.id` remain undocumented and unverified in `pdf-compilation` | **Rejected** — fails production parity |
| **Option 1: New `TECH-054` Production Cutover Contract** | Author `TECH-054` defining `PdfProdEnv`, top-level `rkb-pdf-worker` config, `workers_dev: false`, custom domain, and live smoke contract | Cleanly extends `TECH-010`/`015`/`043`/`047`; preserves `env.preprod`; minimal blast radius | Requires one new dossier + `TKT-001` verification | **Accepted** — satisfies all drivers |
| **Option 2: Re-open `TECH-015` Dossier** | Edit archived `TECH-015-pdf-env-preprod.md` schema | Fewer dossier files | Violates immutability of archived preprod contract and `unevaluatedProperties: false` | **Rejected** — breaks archived contract boundary |

- **Decision Outcome & Consequences:**
  - *Positive:* Deterministic separation between `rkb-pdf-worker` (production, `workers_dev: false`, `pdf.rkb-chatbot-hobby.my.id`) and `rkb-pdf-worker-preprod` (`env.preprod`, `workers_dev: true`), with explicit `401` fail-closed and `200 application/pdf` smoke parity.
  - *Negative / Debt:* `INVOICE_API_SECRET` must be provisioned out-of-band via `wrangler secret put` before production smoke verification can return `200`.
  - *Reversibility / One-Way Door Classification:* One-Way Door (`workers/**`) for `workers/src/pdf/wrangler.jsonc` and `workers/tests/prod-wrangler-config.test.ts`; requires `approved_one_way_doors: ["workers/**"]` on `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Verify `workers/src/pdf/wrangler.jsonc` top-level `rkb-pdf-worker` (`workers_dev: false`, `custom_domain: true`), bind `INVOICE_API_SECRET` via `wrangler secret put INVOICE_API_SECRET --config src/pdf/wrangler.jsonc`, deploy `wrangler deploy --config src/pdf/wrangler.jsonc`, and execute live smoke probes (`401` unauthenticated, `200 application/pdf` authenticated with `shipping_address` + `grind_size`).
- **Rollback Path:** Revert `workers/src/pdf/wrangler.jsonc` via `git restore` or re-deploy prior version via `wrangler rollback --config src/pdf/wrangler.jsonc`; `env.preprod` remains unaffected.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST https://pdf.rkb-chatbot-hobby.my.id/invoice/generate` | Inbound | HTTPS + Bearer `INVOICE_API_SECRET` | `< 200 ms` P99 (`< 50 ms` CPU) | Stateless (`invoiceNumber`) |
| `wrangler deploy --dry-run --config src/pdf/wrangler.jsonc` | Internal CLI | Wrangler CLI (offline dry-run) | `< 10 s` | Deterministic bundle |
| `bun test tests/prod-wrangler-config.test.ts` | Internal Test | Bun test runner (`L1`) | `< 2 s` | Pure config assertion |

- **Contract Stability:** Breaking changes to `PdfProdWranglerConfig` or `POST /invoice/generate` MUST increment contract version or set `supersedes: ["TECH-054"]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Stateless Execution:** `rkb-pdf-worker` stores zero state in R2, KV, Durable Objects, or Redis.
- **Secret Binding:** `INVOICE_API_SECRET` is injected exclusively via Cloudflare Wrangler encrypted secrets (`wrangler secret put`) and MUST NOT appear in `vars` or `env.preprod.vars` inside `workers/src/pdf/wrangler.jsonc`.
- **Host Isolation:** `workers_dev: false` disables `rkb-pdf-worker.*.workers.dev`, restricting ingress to `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Configured: wrangler.jsonc validated
    state PdfProdEnv {
        [*] --> SecretBound: INVOICE_API_SECRET set
        SecretBound --> Deployed: wrangler deploy succeeds
        Deployed --> Verified: 401 & 200 smoke pass
    }
    Configured --> PdfProdEnv: Out-of-band secret put
    PdfProdEnv --> Failed: Missing secret or 5xx/4xx parity mismatch
    Failed --> [*]
    Verified --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Configured` | `CONFIG_VALIDATED` | `workers_dev === false` & custom domain set & 0 secrets in git | `Configured` | `prod-wrangler-config.test.ts` passes |
| `Configured -> SecretBound` | `SECRET_PROVISIONED` | `INVOICE_API_SECRET` bound out-of-band | `SecretBound` | Secret encrypted in Cloudflare |
| `SecretBound -> Deployed` | `WORKER_DEPLOYED` | `wrangler deploy --config src/pdf/wrangler.jsonc` exits `0` | `Deployed` | Custom domain route active |
| `Deployed -> Verified` | `SMOKE_PASSED` | Unauth `401 RKB_UNAUTHORIZED` & Auth `200 %PDF-` (`shipping_address` + `grind_size`) | `Verified` | Production cutover complete |
| `Any -> Failed` | `PARITY_OR_AUTH_ERROR` | Missing secret, `workers_dev: true`, or schema drift | `Failed` | Emit RFC 9457 error / halt cutover |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-054-pdf-prod-config.json",
  "title": "PdfProdWranglerConfig",
  "$defs": {
    "CustomDomainRoute": {
      "type": "object",
      "properties": {
        "pattern": { "const": "pdf.rkb-chatbot-hobby.my.id" },
        "custom_domain": { "const": true }
      },
      "required": ["pattern", "custom_domain"],
      "unevaluatedProperties": false
    },
    "PreprodEnvConfig": {
      "type": "object",
      "properties": {
        "name": { "const": "rkb-pdf-worker-preprod" },
        "workers_dev": { "const": true }
      },
      "required": ["name", "workers_dev"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "name": { "const": "rkb-pdf-worker" },
    "main": { "const": "index.ts" },
    "compatibility_date": { "type": "string", "minLength": 10 },
    "workers_dev": { "const": false },
    "routes": {
      "type": "array",
      "minItems": 1,
      "contains": { "$ref": "#/$defs/CustomDomainRoute" }
    },
    "env": {
      "type": "object",
      "properties": {
        "preprod": { "$ref": "#/$defs/PreprodEnvConfig" }
      },
      "required": ["preprod"],
      "unevaluatedProperties": false
    }
  },
  "required": ["name", "main", "compatibility_date", "workers_dev", "routes", "env"],
  "unevaluatedProperties": false
}
```

```typescript
export interface CustomDomainRoute {
  readonly pattern: "pdf.rkb-chatbot-hobby.my.id";
  readonly custom_domain: true;
}

export interface PdfProdWranglerConfig {
  readonly name: "rkb-pdf-worker";
  readonly main: "index.ts";
  readonly compatibility_date: string;
  readonly workers_dev: false;
  readonly routes: readonly CustomDomainRoute[];
  readonly env: {
    readonly preprod: {
      readonly name: "rkb-pdf-worker-preprod";
      readonly workers_dev: true;
    };
  };
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `INVOICE_API_SECRET` binding | Secret unset in prod | All `POST /invoice/generate` return `401` | Live smoke probe | Fail closed (`401 RKB_UNAUTHORIZED`); provision via `wrangler secret put` |
| `wrangler.jsonc` `workers_dev` | Accidentally `true` | Exposes `*.workers.dev` bypass URL | `prod-wrangler-config.test.ts` | Assert `workers_dev === false` in `L1` test |
| Stale Worker deployment | Rejects `shipping_address` or `grind_size` | `WF-05` fails fast with `400` | Live smoke probe | Deploy `workers/src/pdf/` before switching `PDF_WORKER_URL` |
| Body stream > 64 KB | Oversized payload | V8 isolate memory pressure | Header / chunked byte counter | Reject immediately with `413 RKB_PAYLOAD_TOO_LARGE` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Verify Bearer `INVOICE_API_SECRET`; do not retry |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no state mutated | Fix request schema (`WF-05` fails fast in 1 attempt) |
| `RKB_NOT_FOUND` | `404` | No (`4xx`) | Safe; no state mutated | Use `POST /invoice/generate` |
| `RKB_METHOD_NOT_ALLOWED` | `405` | No (`4xx`) | Safe; no state mutated | Use HTTP `POST` |
| `RKB_PAYLOAD_TOO_LARGE` | `413` | No (`4xx`) | Safe; no state mutated | Reduce payload below `64 KB` |
| `RKB_RATE_LIMITED` | `429` | Yes (`429`) | Safe to retry (stateless PDF render) | Retry after `Retry-After` |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Safe to retry (stateless PDF render) | Retry with exponential backoff (max 3 attempts) |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Unauthenticated client | Rejected with `401` / `404` / `405` | Accessing `*.workers.dev`, compiling PDFs without secret |
| `TZ_INTERNAL -> TZ_EDGE` | `WF-05 Delivery` | Authenticated `POST /invoice/generate` over HTTPS | Modifying Worker secrets or reading env vars |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `WF-05` call to `pdf.rkb-chatbot-hobby.my.id` | SHA-256 `crypto.subtle.timingSafeEqual` Bearer check | `workers/tests/pdf.test.ts` & live `401` probe |
| **Tampering** | Plaintext `INVOICE_API_SECRET` committed in `wrangler.jsonc` | `FORBIDDEN_SECRET_KEYS` assertion in `prod-wrangler-config.test.ts` | `L1` config test |
| **Repudiation** | Unattributed production errors | Cloudflare `observability` (`logs` + `traces` enabled) + RFC 9457 `instance` | `wrangler.jsonc` & live logs |
| **Info Disclosure** | Public `*.workers.dev` URL leaks or stack traces returned | `workers_dev: false` + RFC 9457 error envelopes omit stack traces | `prod-wrangler-config.test.ts` |
| **Denial of Service** | Oversized body exhausts 128 MB V8 isolate | `64 KB` header + chunked stream limit (`413`) | `workers/tests/pdf.test.ts` |
| **Elevation of Privilege** | Disallowed Node/V8 APIs in Worker bundle | `edge/cli.ts check` AST scan | `L0` edge audit |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `wrangler.jsonc` enables `observability.logs` (`head_sampling_rate: 1`) and `observability.traces` (`head_sampling_rate: 0.1`).
  - Never log `Authorization` headers or `INVOICE_API_SECRET`.
- **Rollback Triggers:**
  - Halt production cutover if `prod-wrangler-config.test.ts` fails, `wrangler deploy --dry-run` exits non-zero, unauthenticated probe does not return `401`, or authenticated `shipping_address` + `grind_size` probe does not return `200 application/pdf`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `workers/src/pdf/wrangler.jsonc` MUST set `workers_dev: false`, bind `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), and preserve `env.preprod` (`workers_dev: true`). | `L1` (`prod-wrangler-config.test.ts`) | `TKT-001` |
| **INV-02** | `wrangler.jsonc` MUST NOT contain plaintext `INVOICE_API_SECRET`, `SETTLEMENT_SECRET`, or `STATIC_QRIS_PAYLOAD`. | `L1` (`prod-wrangler-config.test.ts`) | `TKT-001` |
| **INV-03** | Production `rkb-pdf-worker` MUST fail closed (`401 RKB_UNAUTHORIZED`) when unauthenticated and return `200 application/pdf` (`%PDF-`) for `shipping_address` + `grind_size` payloads when authenticated. | `L1` (`pdf.test.ts`) + live smoke | `TKT-001` |

```bash
# Phase 1 & Phase 2 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
(cd workers && bun test tests/prod-wrangler-config.test.ts && bunx wrangler deploy --dry-run --config src/pdf/wrangler.jsonc)
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | AST banned-API & schema validation | In-memory (`< 100 ms`) | `edge/cli.ts check` |
| `L1` | Production `wrangler.jsonc` & Worker unit tests | Bun test runner / Miniflare | `bun test tests/prod-wrangler-config.test.ts` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |
