---
id: TECH-014
title: "QRIS Worker env.preprod Block, SETTLEMENT_SECRET Binding, and Root wrangler.jsonc Cleanup"
category: technical-spec
status: accepted
domain: "dynamic-qris"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-14"]
supersedes: []
---

# TECH-014: QRIS Worker `env.preprod` Block, `SETTLEMENT_SECRET` Binding, and Root `wrangler.jsonc` Cleanup

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Cloudflare Worker pre-production environment configuration for `workers/src/qris/wrangler.jsonc` and cleanup of the dangling root `workers/wrangler.jsonc` originating from `BOT-14`.
  - Constraint classification: **Brownfield + Strict One-Way Door**. Changes touch `workers/**` (`ONE_WAY_DOOR_GLOBS`). `workers/package.json` pins `wrangler` at `3.111.0` and `miniflare` at `3.20250214.0`, and MUST remain free of agent tooling. All QRIS Worker code MUST respect the 128 MB V8 isolate, `< 10 ms` CPU budget, and zero disallowed V8 APIs (`.agents/scripts/edge/cli.ts check`).
- **Explicit Non-Goals (with Rationale):**
  - **EMVCo QRIS Mutation Logic:** Modifying Tag 01/54/63 CRC-16/CCITT-FALSE logic in `workers/src/qris/handler.ts` is excluded — *Rationale:* `handler.ts` already implements `SETTLEMENT_SECRET` verification and EMVCo mutation.
  - **PDF or Email-Ingest Worker Configs:** Configuring `workers/src/pdf/wrangler.jsonc` or `workers/src/email-ingest/` is excluded — *Rationale:* Governed by `BOT-15` and `BOT-16` (`ADR-0002`).
  - **Custom Cloudflare Domains / DNS Routes:** Binding custom `rkb.internal` or `*.classai.id` routes is excluded — *Rationale:* Pre-production uses `workers_dev: true` (`rkb-qris-worker-preprod.<subdomain>.workers.dev`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Caller Ingress"]
        N8N["n8n Pre-Prod (WF-02 via QRIS_WORKER_URL)"]
        CLI["Operator / CI (wrangler@3.111.0)"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Workers Edge (env.preprod)"]
        QRIS_W["rkb-qris-worker-preprod (workers_dev: true, < 10 ms CPU)"]
        AUTH["X-Settlement-Secret Guard (SHA-256 + timingSafeEqual)"]
        MUTATOR["EMVCo QRIS Mutator (Tag 01/54/63 CRC-16)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: Cloudflare Secret Store (Non-Inheritable)"]
        SECRET[("SETTLEMENT_SECRET (wrangler secret put --env preprod)")]
    end

    N8N -->|"HTTPS POST + X-Settlement-Secret"| QRIS_W
    CLI -->|"wrangler deploy --env preprod --config src/qris/wrangler.jsonc"| QRIS_W
    CLI -->|"wrangler secret put SETTLEMENT_SECRET --env preprod"| SECRET
    QRIS_W --> AUTH
    AUTH -->|"Read env.SETTLEMENT_SECRET"| SECRET
    AUTH -->|"Authenticated"| MUTATOR
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Environment isolation: `env.preprod` MUST deploy to a distinct Worker name (`rkb-qris-worker-preprod`) with its own `SETTLEMENT_SECRET`.
  2. Zero plaintext secrets in git: `SETTLEMENT_SECRET` MUST never appear in `vars` inside `wrangler.jsonc`; it MUST be provisioned via `wrangler secret put`.
  3. Valid Worker entrypoints: Zero dangling `main` paths may exist under `workers/`.
  4. Accurate schema & secret naming: Configuration MUST align with `QrisEnv` (`SETTLEMENT_SECRET`) and `wrangler@3.111.0` inheritance semantics.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `qris/wrangler.jsonc` without `env.preprod` and keep broken root `workers/wrangler.jsonc` | Zero config edits | Cannot deploy `env.preprod`; root config fails | **Rejected** — fails drivers 1 and 3 |
| **Option 1: Per-Worker `env.preprod` + Remove Root `workers/wrangler.jsonc`** | Add `env.preprod` (`rkb-qris-worker-preprod`, `workers_dev: true`) to `src/qris/wrangler.jsonc`; delete unused root `workers/wrangler.jsonc` | Clean isolation; matches 3-Worker layout (`qris`, `pdf`, `email-ingest`) | Requires `-c src/qris/wrangler.jsonc` CLI flag | **Accepted** — minimal blast radius |
| **Option 2: Unified Root Router Worker** | Create `workers/src/index.ts` dispatching to `qris`, `pdf`, `email-ingest` | Single deploy command | Breaks independent Worker CPU/Email isolation | **Rejected** — high blast radius across all Workers |

- **Decision Outcome & Consequences:**
  - *Positive:* Enables isolated `wrangler deploy --env preprod --config workers/src/qris/wrangler.jsonc`, preserves `observability` via Wrangler's inheritable top-level configuration, and eliminates the broken `workers/wrangler.jsonc` entrypoint.
  - *Negative / Debt:* Operators must pass `--config src/qris/wrangler.jsonc` (or run from `workers/src/qris/`) when invoking `wrangler`.
  - *Open Question & Audit Resolutions (`BOT-14`):*
    - **`Q-01` (`SETTLEMENT_SECRET` vs `QRIS_API_SECRET`):** `workers/src/qris/handler.ts` (`QrisEnv`) defines `SETTLEMENT_SECRET: string` and verifies `X-Settlement-Secret` via SHA-256 + `crypto.subtle.timingSafeEqual`. `QRIS_API_SECRET` does **not** exist in `QrisEnv` or anywhere in `workers/`, `workflows/`, `.agents/`, `scripts/`, or `.mise.toml`. `TECH-014` standardizes strictly on `SETTLEMENT_SECRET`.
    - **`Q-02` (Root `workers/wrangler.jsonc` removal):** `workers/wrangler.jsonc` defines `"main": "src/index.ts"`, which does not exist, and has zero references in CI, scripts, or workflows. Deleting `workers/wrangler.jsonc` has zero regression impact.
    - **`observability` & `workers_dev` (`wrangler@3.111.0`):** `observability` is an `inheritable` key in Wrangler config validation: omitting `observability` inside `env.preprod` automatically inherits top-level `observability` (`logs` `1`, `traces` `0.1`). `workers_dev: true` is valid inside `env.preprod` to expose the pre-production `workers.dev` endpoint.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Add `"env": { "preprod": { "name": "rkb-qris-worker-preprod", "workers_dev": true } }` to `workers/src/qris/wrangler.jsonc`.
  2. Delete `workers/wrangler.jsonc`.
  3. Verify `wrangler deploy --dry-run --env preprod --config workers/src/qris/wrangler.jsonc`, `edge/cli.ts check`, and `bun test`.
  4. Provision `SETTLEMENT_SECRET` via `wrangler secret put SETTLEMENT_SECRET --env preprod --config src/qris/wrangler.jsonc`.
- **Rollback Path:**
  - `git restore workers/src/qris/wrangler.jsonc workers/wrangler.jsonc` and delete the `rkb-qris-worker-preprod` Worker from Cloudflare if deployed.

### 2.2 [One-Way Door] Human Approval & Blast Radius

> [!IMPORTANT]
> **`[One-Way Door]` Approval Required:** This dossier governs changes under `workers/**` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT start until a human reviewer records `approved_one_way_doors` on the active `ExecutionLease` (`sdd/cli.ts lease grant`).

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /qris/generate` | Inbound (`WF-02`) | HTTPS + `X-Settlement-Secret` (`timingSafeEqual`) | `< 10 ms` V8 CPU | `order_id` (stateless pure transform) |
| `wrangler deploy --dry-run --env preprod -c workers/src/qris/wrangler.jsonc` | Build / Verify | Wrangler `3.111.0` CLI | `< 5 s` | `env.preprod` |
| `wrangler secret put SETTLEMENT_SECRET --env preprod -c src/qris/wrangler.jsonc` | Provisioning | Cloudflare API Token | `< 5 s` | `SETTLEMENT_SECRET` |

- **Contract Stability:** `QrisEnv.SETTLEMENT_SECRET` MUST remain the sole authentication secret for `rkb-qris-worker-preprod` unless `supersedes: [TECH-014]` is declared.

### 3.2 Persistence, Cache & Lock Contracts

- **Stateless Isolate:** `rkb-qris-worker-preprod` holds zero persistent storage (no KV, D1, or Durable Objects). EMVCo QRIS Tag 01/54/63 CRC-16 mutation is deterministic and stateless.
- **Secret Inheritance Rule:** `vars`, bindings, and secrets are **non-inheritable** across Wrangler environments. `SETTLEMENT_SECRET` MUST be provisioned per environment (`--env preprod`) and MUST NOT appear in `vars`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Configured: env.preprod Added + Root Removed
    state PreprodDeploy {
        [*] --> DryRunValidated: wrangler deploy --dry-run OK
        DryRunValidated --> SecretBound: wrangler secret put SETTLEMENT_SECRET
        SecretBound --> LiveReady: wrangler deploy --env preprod
    }
    Configured --> PreprodDeploy: L0/L1/Edge Checks Pass
    LiveReady --> RequestAuthenticated: X-Settlement-Secret timingSafeEqual
    RequestAuthenticated --> LiveReady: 200 Dynamic QRIS Payload (< 10 ms CPU)
    LiveReady --> Failed: 401/403 Auth Fail or Config Drift
    Failed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Configured` | `CONFIG_UPDATED` | `workers/wrangler.jsonc` deleted; `env.preprod` valid | `Configured` | `edge/cli.ts check` passes |
| `Configured -> DryRunValidated` | `WRANGLER_DRY_RUN` | `main: "index.ts"` resolves; zero `vars` secrets | `DryRunValidated` | Emit bundle check output |
| `DryRunValidated -> SecretBound` | `SECRET_PUT` | `SETTLEMENT_SECRET` non-empty via CLI | `SecretBound` | Bind secret to `rkb-qris-worker-preprod` |
| `SecretBound -> LiveReady` | `DEPLOY_PREPROD` | `workers_dev: true` & inherited `observability` | `LiveReady` | Expose preprod `workers.dev` URL |
| `LiveReady -> RequestAuthenticated` | `POST_QRIS` | `X-Settlement-Secret` matches `env.SETTLEMENT_SECRET` | `LiveReady` | Return EMVCo Tag 01/54/63 payload |
| `LiveReady -> Failed` | `AUTH_OR_SCHEMA_ERR` | Missing secret or invalid `amount` | `Failed` | Return `401`/`400` without mutating state |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-014-qris-wrangler-preprod.json",
  "title": "QrisWranglerPreprodConfig",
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
    },
    "PreprodEnvBlock": {
      "type": "object",
      "properties": {
        "name": { "const": "rkb-qris-worker-preprod" },
        "workers_dev": { "type": "boolean" },
        "vars": {
          "type": "object",
          "not": {
            "anyOf": [
              { "required": ["SETTLEMENT_SECRET"] },
              { "required": ["QRIS_API_SECRET"] }
            ]
          }
        }
      },
      "required": ["name", "workers_dev"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "$schema": { "type": "string" },
    "name": { "const": "rkb-qris-worker" },
    "main": { "const": "index.ts" },
    "compatibility_date": { "type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
    "observability": { "type": "object" },
    "env": {
      "type": "object",
      "properties": {
        "preprod": { "$ref": "#/$defs/PreprodEnvBlock" }
      },
      "required": ["preprod"],
      "unevaluatedProperties": false
    },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["name", "main", "compatibility_date", "env"],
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

export interface QrisEnv {
  readonly SETTLEMENT_SECRET: string;
}

export interface QrisWranglerPreprodConfig {
  readonly $schema?: string;
  readonly name: "rkb-qris-worker";
  readonly main: "index.ts";
  readonly compatibility_date: string;
  readonly observability?: Readonly<Record<string, unknown>>;
  readonly env: {
    readonly preprod: {
      readonly name: "rkb-qris-worker-preprod";
      readonly workers_dev: boolean;
    };
  };
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `rkb-qris-worker-preprod` | `SETTLEMENT_SECRET` unbound in `env.preprod` | Every `POST` fails `timingSafeEqual` | HTTP `401` / `500` on preprod smoke check | Fail closed; run `wrangler secret put SETTLEMENT_SECRET --env preprod` |
| `wrangler.jsonc` | `SETTLEMENT_SECRET` placed in `vars` | Secret committed to git | `L0` config review / `lint:security` | Reject in PR/L0; rotate secret immediately |
| Root `workers/` | Stale `workers/wrangler.jsonc` left behind | `wrangler` fails looking for `src/index.ts` | `Missing entry-point` CLI error | Delete `workers/wrangler.jsonc` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_QRIS_BAD_REQUEST` | `400` | No (`4xx`) | Safe; stateless transform | Fix EMVCo/amount payload; do not retry |
| `RKB_QRIS_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; stateless transform | Verify `X-Settlement-Secret` matches `SETTLEMENT_SECRET` |
| `RKB_QRIS_RATE_LIMITED` | `429` | Yes (`429`) | Safe; pure stateless transform | Retry after `Retry-After` header |
| `RKB_QRIS_EDGE_TIMEOUT` | `504` | Yes (`5xx`) | Safe to retry; no state mutated | Retry with exponential backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | `n8n` (`WF-02`) | `POST` with valid `X-Settlement-Secret` | Unauthenticated QRIS generation, secret enumeration |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-qris-worker-preprod` | Read `env.SETTLEMENT_SECRET` at runtime | Access to `INVOICE_API_SECRET`, Redis, or SQLite |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Attacker calls `rkb-qris-worker-preprod` directly | Verify `X-Settlement-Secret` via SHA-256 + `timingSafeEqual` | L1/L3 Miniflare `bun test` |
| **Tampering** | Timing side-channel on secret comparison | Constant-time `crypto.subtle.timingSafeEqual` | L1 `workers/src/qris/` tests |
| **Repudiation** | Unlogged preprod QRIS generation errors | Inherited `observability` (`logs: 1`, `traces: 0.1`) | `wrangler deploy --dry-run` |
| **Info Disclosure** | `SETTLEMENT_SECRET` leaked in `wrangler.jsonc` | Secrets bound via `wrangler secret put`, absent from `vars` | `L0` `lint:security` + JSON Schema |
| **Denial of Service** | Heavy payload stalls V8 isolate | `< 10 ms` CPU budget + zero external I/O | L1 `bun test` + `edge/cli.ts check` |
| **Elevation of Privilege** | Disallowed Node/V8 APIs in Worker bundle | Zero disallowed V8 APIs enforced by AST scan | `L0` `.agents/scripts/edge/cli.ts check` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Inherited `observability` logs Worker invocations (`logs.head_sampling_rate: 1`, `traces.head_sampling_rate: 0.1`).
  - Never log `X-Settlement-Secret` or `env.SETTLEMENT_SECRET`.
- **Rollback Triggers:**
  - Revert immediately if `wrangler deploy --dry-run --env preprod --config workers/src/qris/wrangler.jsonc` fails, `edge/cli.ts check` flags disallowed APIs, or `bun test` fails in `workers/`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | AST banned-API scan + `wrangler.jsonc` secret check | In-memory / CLI | `edge/cli.ts check` + `tdd/cli.ts verify --layer L0` |
| `L1` | QRIS handler unit tests (`SETTLEMENT_SECRET` auth + CRC-16) | `bun test` (`workers/`) | `tdd/cli.ts verify --layer L1` |
| `L2` | `wrangler deploy --dry-run --env preprod` bundle validation | Wrangler `3.111.0` CLI | `wrangler deploy --dry-run --env preprod -c workers/src/qris/wrangler.jsonc` |
| `L3` | Local Miniflare Worker execution with `SETTLEMENT_SECRET` | Miniflare (`3.20250214.0`) | `tdd/cli.ts verify --layer L3` |
| `L4` | Preprod E2E QRIS generation via `QRIS_WORKER_URL` | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-014-01** | `workers/src/qris/wrangler.jsonc` MUST declare `env.preprod` with `"name": "rkb-qris-worker-preprod"` and `"workers_dev": true`, inheriting top-level `observability`. | `L2` `wrangler deploy --dry-run --env preprod` | `BOT-14` |
| **INV-014-02** | `SETTLEMENT_SECRET` MUST be provisioned via `wrangler secret put --env preprod` and MUST NOT appear in `vars` or `QRIS_API_SECRET` aliases. | `L0` `lint:security` + JSON Schema | `BOT-14` |
| **INV-014-03** | Unused root `workers/wrangler.jsonc` (referencing missing `src/index.ts`) MUST be removed so zero dangling `main` entrypoints exist in `workers/`. | `L0` file check + `L2` Wrangler CLI | `BOT-14` |
| **INV-014-04** | `workers/src/qris/` MUST pass `edge/cli.ts check` and `bun test` within the `< 10 ms` V8 CPU budget. | `L0` `edge/cli.ts check` + `L1` `bun test` | `BOT-14` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature dynamic-qris --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
(cd workers && bun test)
```
