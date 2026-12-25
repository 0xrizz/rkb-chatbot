---
id: TECH-025
title: "PDF Worker Deployment Topology (Preprod, Production Custom Domain & Deploy-Order Gate)"
category: technical-spec
status: accepted
feature_slug: pdf-compilation
domain: "pdf-compilation"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect"]
governing_tickets: ["BOT-15", "RKB-008", "RKB-012", "ISS-001", "TKT-001"]
supersedes: ["TECH-015", "TECH-043", "TECH-054"]
---

# TECH-025: PDF Worker Deployment Topology (Preprod, Production Custom Domain & Deploy-Order Gate)

> **[One-Way Door]** Governs `workers/src/pdf/wrangler.jsonc` (`workers/**`). Requires `approved_one_way_doors: ["workers/**"]` before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Unifies `env.preprod` (`rkb-pdf-worker-preprod`, `workers_dev: true`) and production (`rkb-pdf-worker`, `workers_dev: false`, custom domain `pdf.rkb-chatbot-hobby.my.id`).
  - Live `workers/package.json` pins **`"wrangler": "3.114.17"`** (superseding stale `3.111.0` in `TECH-015`).
  - Root `workers/wrangler.jsonc` is **deleted** (confirmed absent on disk); PDF config lives exclusively at `workers/src/pdf/wrangler.jsonc`.
  - Absorbs deploy-parity & deploy-order gates from `TECH-043` and `TECH-047`; **`WF-05` `4xx != 429` fail-fast** and **`grind_size` caption/email formatting** are owned by **`multi-channel-delivery/TECH-028`** (`24 <= 25` live nodes, superseding stale `22` in `TECH-043`).
- **Explicit Non-Goals:**
  - Modifying `pdf-lib` rendering/sanitization (`TECH-024`) or `WF-05` workflow topology (`TECH-028`).
  - Storing compiled PDFs in R2, KV, or Redis.

```mermaid
flowchart TD
    WF05_PROD["WF-05 Prod (PDF_WORKER_URL=https://pdf.rkb-chatbot-hobby.my.id)"] -->|"HTTPS + Bearer INVOICE_API_SECRET"| PROD["rkb-pdf-worker (workers_dev: false, custom_domain: true)"]
    WF05_PRE["WF-05 Preprod (pdf-staging.rkb-chatbot-hobby.my.id)"] -->|"HTTPS + Bearer INVOICE_API_SECRET"| PRE["rkb-pdf-worker-preprod (env.preprod, workers_dev: true)"]
    SECRET[("Wrangler Secret Store (INVOICE_API_SECRET, non-inheritable)")] -.-> PROD
    SECRET -.-> PRE
```

## 2. Architecture Decisions (MADR 4.0)

| Environment | Worker Name | `workers_dev` | Route / Host | Secret Binding |
| :--- | :--- | :---: | :--- | :--- |
| **Production (top-level)** | `rkb-pdf-worker` | `false` | `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`) | `wrangler secret put INVOICE_API_SECRET --config src/pdf/wrangler.jsonc` |
| **Pre-production (`env.preprod`)** | `rkb-pdf-worker-preprod` | `true` | `pdf-staging.rkb-chatbot-hobby.my.id` / `*.workers.dev` | `wrangler secret put INVOICE_API_SECRET --env preprod --config src/pdf/wrangler.jsonc` |

- **Wrangler Inheritance (`wrangler@3.114.17`):**
  - `observability` (`enabled: true`, `logs.head_sampling_rate: 1`, `traces.head_sampling_rate: 0.1`) is inheritable: omitting it in `env.preprod` inherits top-level settings cleanly.
  - `vars` and secrets are **non-inheritable** and MUST be empty/out-of-band (zero plaintext `INVOICE_API_SECRET`, `SETTLEMENT_SECRET`, or `STATIC_QRIS_PAYLOAD` in `wrangler.jsonc`).
- **Strict Deploy-Order Gate:**
  - `workers/src/pdf/` MUST be deployed and smoke-verified on target env **before** `WF-05` (`TECH-028`) is deployed/activated sending new schema keys (`shipping_address`, `grind_size`), because `sanitize.ts` rejects unknown keys with `400 RKB_INVALID_PAYLOAD` and `WF-05` fails fast in `1` attempt.
- **Rollback Path:** `git restore workers/src/pdf/wrangler.jsonc` or `wrangler rollback [--env preprod] --config src/pdf/wrangler.jsonc`.

## 3. JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-025-pdf-wrangler-config.json",
  "title": "PdfWranglerConfig",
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
    "$schema": { "type": "string" },
    "name": { "const": "rkb-pdf-worker" },
    "main": { "const": "index.ts" },
    "compatibility_date": { "type": "string", "minLength": 10 },
    "workers_dev": { "const": false },
    "routes": {
      "type": "array",
      "minItems": 1,
      "contains": { "$ref": "#/$defs/CustomDomainRoute" }
    },
    "observability": { "type": "object" },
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
export interface PdfProdWranglerConfig {
  readonly name: "rkb-pdf-worker";
  readonly main: "index.ts";
  readonly compatibility_date: string;
  readonly workers_dev: false;
  readonly routes: readonly { readonly pattern: "pdf.rkb-chatbot-hobby.my.id"; readonly custom_domain: true }[];
  readonly env: {
    readonly preprod: {
      readonly name: "rkb-pdf-worker-preprod";
      readonly workers_dev: true;
    };
  };
}
```

## 4. Failure Modes & Smoke Verification Contract

| Failure Mode | Detection | Mitigation |
| :--- | :--- | :--- |
| `INVOICE_API_SECRET` unset in prod/preprod | Live smoke returns `401` on valid token | Provision via `wrangler secret put` |
| `workers_dev` accidentally `true` in prod | `prod-wrangler-config.test.ts` fails | Keep top-level `workers_dev: false` |
| Stale Worker rejects `shipping_address` / `grind_size` | `PREPROD_E2E=1` Group 4 or live smoke returns `400` | Deploy `workers/src/pdf/` *before* `WF-05` |

- **Live Smoke Parity Contract:**
  - Unauthenticated `POST /invoice/generate` -> `401 RKB_UNAUTHORIZED`.
  - Authenticated `POST /invoice/generate` with `shipping_address` + `items[0].grind_size` -> `200 application/pdf` (`%PDF-`).

## 5. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-PDF-DEP-01** | `workers/src/pdf/wrangler.jsonc` (`wrangler@3.114.17`) MUST set top-level `name: "rkb-pdf-worker"`, `workers_dev: false`, `routes` binding `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), preserve `env.preprod` (`rkb-pdf-worker-preprod`, `workers_dev: true`), and inherit `observability`. | `bun test workers/tests/prod-wrangler-config.test.ts`, `wrangler deploy --dry-run` (`L1`/`L2`) | `BOT-15`, `TKT-001` |
| **INV-PDF-DEP-02** | `wrangler.jsonc` MUST NOT contain plaintext `INVOICE_API_SECRET`, `SETTLEMENT_SECRET`, or `STATIC_QRIS_PAYLOAD` in `vars`; secrets MUST be bound via `wrangler secret put`. | `prod-wrangler-config.test.ts`, `mise run lint:security` (`L0`/`L1`) | `BOT-15`, `TKT-001` |
| **INV-PDF-DEP-03** | PDF Worker MUST be deployed and smoke-verified (`401` unauth, `200 %PDF-` auth with `shipping_address` + `grind_size`) **before** `WF-05` (`TECH-028`) sends new schema keys. | `PREPROD_E2E=1` Group 4 (`L4`) + live smoke | `RKB-008`, `RKB-012`, `TKT-001` |
