---
id: TECH-049
title: "Production Cloudflare Tunnel Ingress Split, Workers, and Email Routing"
category: technical-spec
status: accepted
domain: "prod-runtime"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-002"]
supersedes: []
---

# TECH-049: Production Cloudflare Tunnel Ingress Split, Workers, and Email Routing

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Cloudflare Zero Trust Tunnel `rkb-production` (`61534479-0290-4656-89fa-aeb2c8b18ada`) in account `e3f6d986f048a3dd3e416d69e31e661f` on zone `rkb-chatbot-hobby.my.id`, production Cloudflare Workers (`rkb-qris-worker`, `rkb-pdf-worker`, `rkb-email-ingest-worker`), DNS CNAMEs, and Cloudflare Email Routing (`settlement@rkb-chatbot-hobby.my.id`), originating from `ISS-002`.
  - Constraint classification: **Brownfield + Strict One-Way Door**. Changes touch `workers/**` (`ONE_WAY_DOOR_GLOBS`). Existing `env.preprod` blocks in `workers/src/*/wrangler.jsonc` and Worker runtime business logic MUST remain intact.
- **Explicit Non-Goals (with Rationale):**
  - **Worker Business Logic Changes:** Modifying EMVCo QRIS CRC-16, `pdf-lib` A4 invoice layout, or `postal-mime` parsing is excluded — *Rationale:* Out of scope per `Q13` and governed by `dynamic-qris`, `pdf-compilation`, and `settlement-matching`.
  - **Resend DKIM/SPF Setup:** Re-provisioning Resend MX/DKIM DNS records is excluded — *Rationale:* `RSH` confirmed Resend DKIM/SPF and Email Routing MX records are already present on `rkb-chatbot-hobby.my.id`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Internet (Untrusted)"]
        TG["Telegram Bot API"]
        POS["MacroDroid / Customer"]
        SHOPEE["ShopeePay Settlement Email"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Edge (rkb-chatbot-hobby.my.id)"]
        TUNNEL["Tunnel: rkb-production (61534479-0290-4656-89fa-aeb2c8b18ada)"]
        QRIS_W["rkb-qris-worker (qris.rkb-chatbot-hobby.my.id)"]
        PDF_W["rkb-pdf-worker (pdf.rkb-chatbot-hobby.my.id)"]
        EMAIL_W["rkb-email-ingest-worker (settlement@rkb-chatbot-hobby.my.id)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: EC2 Docker Runtime (rkb_internal)"]
        BOT["bot:3000 (/webhook/tg)"]
        N8N["n8n:5678 (/webhook/*)"]
    end

    TG -->|"HTTPS POST bot.rkb-chatbot-hobby.my.id"| TUNNEL
    TUNNEL -->|"http://bot:3000"| BOT
    POS -->|"HTTPS POST n8n.rkb-chatbot-hobby.my.id"| TUNNEL
    TUNNEL -->|"http://n8n:5678"| N8N
    N8N -->|"HTTPS + Bearer/Secret"| QRIS_W
    N8N -->|"HTTPS + X-Invoice-Secret"| PDF_W
    SHOPEE -->|"Cloudflare Email Routing"| EMAIL_W
    EMAIL_W -->|"POST + X-Settlement-Secret"| TUNNEL
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero open HTTP/HTTPS ports on EC2: All inbound traffic to `bot:3000` and `n8n:5678` MUST traverse the `rkb-production` Zero Trust Tunnel.
  2. Hostname-level ingress separation: `bot.rkb-chatbot-hobby.my.id` routes to `http://bot:3000` and `n8n.rkb-chatbot-hobby.my.id` routes to `http://n8n:5678` with catch-all `http_status:404`.
  3. Custom-domain production Workers: `rkb-qris-worker` (`qris.rkb-chatbot-hobby.my.id`) and `rkb-pdf-worker` (`pdf.rkb-chatbot-hobby.my.id`) use explicit custom domain routes with `workers_dev: false` in top-level production config while keeping `env.preprod` untouched.
  4. Fail-closed Worker secrets: Production secrets (`SETTLEMENT_SECRET`, `INVOICE_API_SECRET`, `STATIC_QRIS_PAYLOAD`, `SETTLEMENT_WEBHOOK_URL`) are bound exclusively via Wrangler secrets, never committed to `wrangler.jsonc`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `workers.dev` defaults and single-origin tunnel | Zero Wrangler config changes | Lacks `n8n.*` ingress split and custom prod domains | **Rejected** — fails `Q7` and `Q8` drivers |
| **Option 1: Hostname-Split Tunnel + Top-Level Prod Custom Routes** | Update `rkb-production` ingress for `bot.*`/`n8n.*`; add top-level `routes` (`custom_domain: true`) + `workers_dev: false` in `wrangler.jsonc` | Satisfies all 4 drivers; preserves `env.preprod` | Requires DNS CNAME for `n8n` and `wrangler secret put` | **Accepted** — clean prod/preprod isolation |
| **Option 2: Path-Based Routing on Single Hostname** | Route `/webhook/tg` and `/webhook/*` on one domain | Single CNAME | Couples Telegram and n8n webhook paths; collides on `/webhook/*` | **Rejected** — higher collision risk |

- **Decision Outcome & Consequences:**
  - *Positive:* Clean subdomain isolation (`bot.*`, `n8n.*`, `qris.*`, `pdf.*`), disabled `workers.dev` exposure in production, and deterministic Email Routing from `settlement@rkb-chatbot-hobby.my.id` to `n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`.
  - *Negative / Debt:* Production deployment requires `wrangler secret put` and Cloudflare API/dashboard tunnel ingress + Email Routing rule binding during cutover.
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`workers/**`). Requires `approved_one_way_doors` on the Stage 4 `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Update top-level production configuration in `workers/src/qris/wrangler.jsonc`, `workers/src/pdf/wrangler.jsonc`, and `workers/src/email-ingest/wrangler.jsonc` (`workers_dev: false`, custom domain routes for `qris` and `pdf`, keeping `env.preprod` intact).
  2. Validate Worker bundles and Miniflare tests offline (`bun test` + `edge/cli.ts check`).
  3. During cutover: bind production Wrangler secrets, deploy all 3 Workers, update `rkb-production` tunnel ingress + `n8n` CNAME, and bind `settlement@rkb-chatbot-hobby.my.id` Email Routing rule.
- **Rollback Path:**
  - `git restore workers/src/*/wrangler.jsonc` and revert Cloudflare Tunnel ingress / Email Routing rule in Cloudflare Zero Trust.

### 2.2 [One-Way Door] Human Approval & Blast Radius

> [!IMPORTANT]
> **`[One-Way Door]` Approval Required:** This dossier governs `workers/src/*/wrangler.jsonc` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT start until a human reviewer records `approved_one_way_doors` on the active `ExecutionLease`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `bot.rkb-chatbot-hobby.my.id/webhook/tg` | Inbound Tunnel | HTTPS -> `http://bot:3000` (`X-Telegram-Bot-Api-Secret-Token`) | `< 50 ms` | `idemp:tg:{update_id}` |
| `n8n.rkb-chatbot-hobby.my.id/webhook/*` | Inbound Tunnel | HTTPS -> `http://n8n:5678` (`X-Settlement-Secret` / HMAC) | `< 2 s` | Webhook payload key |
| `qris.rkb-chatbot-hobby.my.id` | Edge Worker | HTTPS + Worker secret | `< 10 ms` CPU | `orderId` |
| `pdf.rkb-chatbot-hobby.my.id` | Edge Worker | HTTPS + `INVOICE_API_SECRET` | `< 50 ms` CPU | `invoiceNumber` |
| `settlement@rkb-chatbot-hobby.my.id` | Email Routing | Cloudflare Email -> `rkb-email-ingest-worker` | `< 10 ms` CPU | `Message-ID` |

### 3.2 Tunnel & Worker Binding Contracts

- **Tunnel `rkb-production` (`61534479-0290-4656-89fa-aeb2c8b18ada`):**
  - `hostname: bot.rkb-chatbot-hobby.my.id` -> `service: http://bot:3000`
  - `hostname: n8n.rkb-chatbot-hobby.my.id` -> `service: http://n8n:5678`
  - Catch-all fallback -> `service: http_status:404`
- **DNS Records (`rkb-chatbot-hobby.my.id`):**
  - Proxied `CNAME` `bot` -> `61534479-0290-4656-89fa-aeb2c8b18ada.cfargotunnel.com`
  - Proxied `CNAME` `n8n` -> `61534479-0290-4656-89fa-aeb2c8b18ada.cfargotunnel.com`
- **Worker Secrets (never in `wrangler.jsonc`):**
  - `rkb-qris-worker`: `STATIC_QRIS_PAYLOAD` (plus auth secret if configured)
  - `rkb-pdf-worker`: `INVOICE_API_SECRET`
  - `rkb-email-ingest-worker`: `SETTLEMENT_SECRET`, `SETTLEMENT_WEBHOOK_URL=https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> EdgeConfigured: Wrangler & Tunnel Config Validated
    EdgeConfigured --> SecretsBound: Production Secrets Bound
    SecretsBound --> Deployed: Workers & Tunnel Ingress Active
    Deployed --> Rejected: Missing / Invalid Secret Header
    Deployed --> Routed: Valid Request Forwarded
    Routed --> [*]
    Rejected --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> EdgeConfigured` | `CONFIG_VALIDATED` | `workers_dev: false` + custom routes valid | `EdgeConfigured` | Pass `edge/cli.ts check` |
| `EdgeConfigured -> SecretsBound` | `SECRETS_BOUND` | All required Wrangler secrets set | `SecretsBound` | Ready for deploy |
| `SecretsBound -> Deployed` | `CUTOVER_DEPLOYED` | Tunnel ingress + Email Routing active | `Deployed` | Public hostnames live |
| `Deployed -> Rejected` | `AUTH_FAILED` | Missing or invalid secret header | `Rejected` | Return `401`/`403`; zero downstream call |
| `Deployed -> Routed` | `AUTH_VALID` | Secret matches + schema valid | `Routed` | Forward to `bot:3000` / `n8n:5678` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-049-edge-routing.json",
  "title": "ProdCloudflareEdgeContract",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^EDGE_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "tunnelId": { "const": "61534479-0290-4656-89fa-aeb2c8b18ada" },
    "zoneName": { "const": "rkb-chatbot-hobby.my.id" },
    "botHostname": { "const": "bot.rkb-chatbot-hobby.my.id" },
    "n8nHostname": { "const": "n8n.rkb-chatbot-hobby.my.id" },
    "qrisHostname": { "const": "qris.rkb-chatbot-hobby.my.id" },
    "pdfHostname": { "const": "pdf.rkb-chatbot-hobby.my.id" },
    "settlementEmail": { "const": "settlement@rkb-chatbot-hobby.my.id" },
    "workersDevEnabled": { "const": false },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": [
    "tunnelId",
    "zoneName",
    "botHostname",
    "n8nHostname",
    "qrisHostname",
    "pdfHostname",
    "settlementEmail",
    "workersDevEnabled"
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
  readonly code: `EDGE_${string}`;
  readonly traceId: string;
}

export interface ProdCloudflareEdgeContract {
  readonly tunnelId: "61534479-0290-4656-89fa-aeb2c8b18ada";
  readonly zoneName: "rkb-chatbot-hobby.my.id";
  readonly botHostname: "bot.rkb-chatbot-hobby.my.id";
  readonly n8nHostname: "n8n.rkb-chatbot-hobby.my.id";
  readonly qrisHostname: "qris.rkb-chatbot-hobby.my.id";
  readonly pdfHostname: "pdf.rkb-chatbot-hobby.my.id";
  readonly settlementEmail: "settlement@rkb-chatbot-hobby.my.id";
  readonly workersDevEnabled: false;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Tunnel Ingress | Catch-all missing or misrouted host | Traffic hits wrong origin | Cloudflare 502/404 | Explicit `bot.*` + `n8n.*` + `http_status:404` catch-all |
| `rkb-email-ingest-worker` | `n8n` tunnel unreachable (`502`) | Settlement email dropped | Non-2xx response from `SETTLEMENT_WEBHOOK_URL` | Throw/reject in Email Worker so Cloudflare retries / logs failure |
| `rkb-pdf-worker` | Missing `INVOICE_API_SECRET` | Unauthenticated PDF generation | `401` check | Fail closed on missing or mismatched secret |

### 4.2 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `EDGE_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Verify secret header |
| `EDGE_FORBIDDEN_SENDER` | `403` | No (`4xx`) | Safe; no state mutated | Reject non-allowlisted email sender |
| `EDGE_UPSTREAM_UNAVAILABLE` | `502` | Yes (`5xx`) | Safe if `Message-ID` / `update_id` idempotent | Retry after tunnel recovery |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Internet / Telegram | HTTPS to `bot.*`, `n8n.*`, `qris.*`, `pdf.*` | Direct `workers.dev` access in prod |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-production` Tunnel | Forward to `bot:3000` and `n8n:5678` | Direct access to `hermes:8642` or `rkb-redis:6379` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Spoofed ShopeePay settlement email | `ALLOWED_SENDER_DOMAINS` + `X-Settlement-Secret` | Worker `bun test` |
| **Tampering** | Secrets committed into `wrangler.jsonc` | Bind secrets via `wrangler secret put` only | `L0` `lint:security` |
| **Repudiation** | Missing edge request observability | `observability.logs.enabled: true` (`head_sampling_rate: 1`) | `wrangler.jsonc` schema check |
| **Info Disclosure** | Unprotected `workers.dev` endpoint | `workers_dev: false` in top-level prod config | `wrangler.jsonc` audit |
| **Denial of Service** | Unbounded CPU in V8 Worker | `< 10 ms` / `< 50 ms` Worker budgets | `edge/cli.ts check` |
| **Elevation of Privilege** | Direct tunnel route to `hermes:8642` | Tunnel ingress allows only `bot:3000` and `n8n:5678` | Tunnel ingress validation |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `wrangler.jsonc` & AST banned-API scan | `edge/cli.ts check` | `tdd/cli.ts verify --layer L0` |
| `L1` | Worker unit & `wrangler.jsonc` contract assertions | `workers/` `bun test` | `tdd/cli.ts verify --layer L1` |
| `L3` | Miniflare local Worker HTTP & auth fail-closed checks | Miniflare | `tdd/cli.ts verify --layer L3` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-049-01** | Top-level production `wrangler.jsonc` for `rkb-qris-worker`, `rkb-pdf-worker`, and `rkb-email-ingest-worker` MUST set `workers_dev: false` and preserve `env.preprod` untouched. | `L0` + `L1` `workers/` `bun test` | `ISS-002` |
| **INV-049-02** | `rkb-qris-worker` and `rkb-pdf-worker` MUST bind custom domains `qris.rkb-chatbot-hobby.my.id` and `pdf.rkb-chatbot-hobby.my.id`, and zero secrets may appear in `wrangler.jsonc`. | `L0` `lint:security` + `L1` contract test | `ISS-002` |
| **INV-049-03** | `rkb-production` tunnel ingress MUST split `bot.rkb-chatbot-hobby.my.id -> http://bot:3000` and `n8n.rkb-chatbot-hobby.my.id -> http://n8n:5678` with `http_status:404` catch-all. | `L1` tunnel ingress contract | `ISS-002` |
