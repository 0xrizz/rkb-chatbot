---
id: TECH-048
title: "Production Container Topology, Environment Contract, and Lifecycle Runner"
category: technical-spec
status: accepted
domain: "prod-runtime"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001"]
supersedes: []
---

# TECH-048: Production Container Topology, Environment Contract, and Lifecycle Runner

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Production container orchestration (`docker-compose.prod.yml`), production environment contract (`.env.prod.example` / `.env.prod` separation), and production lifecycle runner (`scripts/prod.sh`), originating from `ISS-001`.
  - Constraint classification: **Brownfield + Strict One-Way Door**. Changes touch `docker-compose*.yml` and `scripts/**` (`ONE_WAY_DOOR_GLOBS`). Existing `docker-compose.dev.yml`, `docker-compose.preprod.yml`, `hermes/**`, and `workflows/wf01..wf08` business logic MUST remain intact.
- **Explicit Non-Goals (with Rationale):**
  - **n8n PostgreSQL Migration:** Migrating `n8n` from SQLite to PostgreSQL is excluded — *Rationale:* `Q4` settled on SQLite with pinned `n8nio/n8n` tag, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, and scheduled backups.
  - **Cloudflare Tunnel & Worker Routing:** Updating `rkb-production` ingress or `wrangler.jsonc` routes is excluded — *Rationale:* Governed by `TECH-049` (`ISS-002`).
  - **EC2 OS Hardening & Backup Cron:** Host `ufw`, swap, backup scripts, and smoke gate are excluded — *Rationale:* Governed by `TECH-050` (`ISS-003`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / MacroDroid POS"]
        CF_EDGE["Cloudflare Zero Trust Edge"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway & Egress Bridge"]
        CLOUDFLARED["cloudflared (rkb-production Tunnel)"]
        BOT["bot (:3000, NODE_ENV=production, BOT_MODE=webhook)"]
        N8N["n8n (:5678, pinned image, SQLite, N8N_PROXY_HOPS=1)"]
        CLASSAI["ClassAI Router (https://router.classai.id/v1) + Exa"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, internal: true)"]
        REDIS[("Redis 7.2 (alias: rkb-redis, noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642, UID 10000)"]
        SQLITE[("SQLite FTS5 SessionDB (/opt/data/memory)")]
        SA_MOUNT[("Prod Google SA JSON (:ro /run/secrets/google-sa.json)")]
    end

    TG --> CF_EDGE --> CLOUDFLARED
    CLOUDFLARED -->|"bot.rkb-chatbot-hobby.my.id"| BOT
    CLOUDFLARED -->|"n8n.rkb-chatbot-hobby.my.id"| N8N
    BOT -->|"SET idemp:tg:{id} NX EX 900 + cb:state:hermes"| REDIS
    BOT -->|"HTTP POST :8642"| HERMES
    N8N -->|"Lua CAS / Streams"| REDIS
    N8N -->|"Read-Only Prod SA"| SA_MOUNT
    HERMES -->|"REDIS_URL"| REDIS
    HERMES -->|"HTTPS Bearer ROUTER_API_KEY (rkb_prod_egress)"| CLASSAI
    HERMES -->|"Local Read/Write"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `rkb_internal` (`172.28.10.0/24`, `internal: true`) network isolation: `redis` attaches exclusively to `rkb_internal`; zero host ports are published across all 5 services.
  2. Zero staging/prod cross-contamination: `.env.prod` MUST use dedicated `google-sa-prod.json` (`/opt/rkb/secrets/google-sa-prod.json:ro`) and dedicated production Google Sheets (`KATALOG_KOPI_DOC_ID`, `PESANAN_B2B_DOC_ID`).
  3. Production deterministic runtime: `BOT_MODE=webhook`, `NODE_ENV=production`, pinned `n8nio/n8n` tag, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `ROUTER_BASE_URL=https://router.classai.id/v1`, `ROUTER_MODEL=coding-china-auto`, and `EXA_API_KEY` enabled.
  4. Operational parity with `preprod.sh`: `scripts/prod.sh` provides fail-closed preflight checks without probing local `host.docker.internal:20128`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Reuse `docker-compose.preprod.yml` and `scripts/preprod.sh` on EC2 | Zero new files | Defaults to `NODE_ENV=staging`, `n8n:latest`, and local `9router` probe | **Rejected** — violates prod isolation and runtime drivers |
| **Option 1: Dedicated `docker-compose.prod.yml` + `.env.prod.example` + `scripts/prod.sh`** | Separate prod compose, env template, and fail-closed lifecycle script | Satisfies all 4 drivers; clean separation from `preprod` | Small manifest duplication with `preprod` | **Accepted** — minimal blast radius and explicit prod defaults |
| **Option 2: Parameterize `docker-compose.preprod.yml` via env overrides** | Single compose file with `ENV_FILE` switching | Single file to maintain | Risks accidental `staging` defaults or `host.docker.internal` leakage | **Rejected** — fails fail-closed separation driver |

- **Decision Outcome & Consequences:**
  - *Positive:* Clean separation between preprod and prod topologies, pinned `n8n` version, healthchecks on all 5 services (`redis`, `hermes`, `n8n`, `bot`, `cloudflared`), and automated preflight validation.
  - *Negative / Debt:* Compose updates affecting shared service topology must be mirrored deliberately between `preprod` and `prod`.
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`docker-compose*.yml`, `scripts/**`). Requires `approved_one_way_doors` on the Stage 4 `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Author `.env.prod.example` covering all required keys (`preprod` parity + prod-specific `ROUTER_MODEL=coding-china-auto`, `BOT_MODE=webhook`, `NODE_ENV=production`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`).
  2. Author `docker-compose.prod.yml` with pinned `n8nio/n8n:1.85.4` (or current verified pinned tag), `rkb_internal` + `rkb_prod_egress`, healthchecks on all 5 services, and `:ro` `/opt/rkb/secrets/google-sa-prod.json` mount.
  3. Author `scripts/prod.sh` (`up`, `rebuild`, `down`, `status`, `logs`, `shell`, `preflight`) enforcing strict key presence, SA file existence, non-staging SA path check, and `ROUTER_BASE_URL` reachability.
- **Rollback Path:**
  - `docker compose -f docker-compose.prod.yml down` and `git restore docker-compose.prod.yml .env.prod.example scripts/prod.sh`.

### 2.2 [One-Way Door] Human Approval & Blast Radius

> [!IMPORTANT]
> **`[One-Way Door]` Approval Required:** This dossier governs `docker-compose.prod.yml` and `scripts/prod.sh` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT start until a human reviewer records `approved_one_way_doors` on the active `ExecutionLease`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `scripts/prod.sh preflight` | Operator CLI | Local Shell (`set -euo pipefail`) | `< 5 s` | Deterministic read-only check |
| `cloudflared -> bot:3000` | Inbound Tunnel | HTTP (`X-Telegram-Bot-Api-Secret-Token`) | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` |
| `cloudflared -> n8n:5678` | Inbound Tunnel | HTTP (`N8N_PROXY_HOPS=1`) | `< 2 s` (Fast-ACK) | `X-Settlement-Secret` / workflow key |
| `hermes -> router.classai.id/v1` | Egress (`rkb_prod_egress`) | HTTPS + `Authorization: Bearer <ROUTER_API_KEY>` | `20 s` req / `38 s` budget | `X-Trace-Id` |

### 3.2 Persistence, Cache & Lock Contracts

- **Redis (`rkb-redis-prod`):** `redis:7.2-alpine`, `--save "" --appendonly yes --maxmemory 128mb --maxmemory-policy noeviction --protected-mode no`, volume `rkb_prod_redis_data:/data`, attached exclusively to `rkb_internal` with alias `rkb-redis`.
- **Hermes (`rkb-hermes-prod`):** `HERMES_HOME=/opt/rkb-hermes`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on `rkb_prod_hermes_data`, attached to `rkb_internal` + `rkb_prod_egress`, memory limit `1024M`.
- **n8n (`rkb-n8n-prod`):** Pinned `n8nio/n8n` tag, SQLite on `rkb_prod_n8n_data:/home/node/.n8n`, `N8N_PROXY_HOPS=1`, `N8N_RUNNERS_ENABLED=true`, `N8N_RUNNERS_MAX_CONCURRENCY=5`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=336`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`, memory limit `1024M`.
- **Bot (`rkb-bot-prod`):** `NODE_ENV=production`, `BOT_MODE=webhook`, memory limit `256M`, attached to `rkb_internal` + `rkb_prod_egress`.
- **Cloudflared (`rkb-cloudflared-prod`):** `cloudflare/cloudflared:2026.11.0`, `tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN}`, memory limit `128M`, healthcheck enabled.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Preflight: scripts/prod.sh up
    Preflight --> Rejected: Missing Key / Staging SA Leak
    Preflight --> Booting: All Prod Env & SA Checks Pass
    Booting --> Healthy: All 5 Service Healthchecks Pass
    Booting --> Degraded: Healthcheck Timeout
    Healthy --> [*]
    Rejected --> [*]
    Degraded --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Preflight` | `PROD_UP_INVOKED` | `.env.prod` exists | `Preflight` | Validate keys and SA file |
| `Preflight -> Rejected` | `PREFLIGHT_FAILED` | Missing key, missing SA, or staging path | `Rejected` | Exit non-zero; zero containers started |
| `Preflight -> Booting` | `PREFLIGHT_PASSED` | All required keys + `:ro` prod SA verified | `Booting` | `docker compose -f docker-compose.prod.yml up -d` |
| `Booting -> Healthy` | `HEALTHCHECKS_OK` | `redis`, `hermes`, `n8n`, `bot`, `cloudflared` healthy | `Healthy` | Emit structured ready status |
| `Booting -> Degraded` | `HEALTHCHECK_TIMEOUT` | Any service fails healthcheck within timeout | `Degraded` | Exit non-zero; surface failing service logs |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-048-prod-env.json",
  "title": "ProdRuntimeEnvContract",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^PROD_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "NODE_ENV": { "const": "production" },
    "BOT_MODE": { "const": "webhook" },
    "TELEGRAM_WEBHOOK_URL": { "type": "string", "pattern": "^https://bot\\.rkb-chatbot-hobby\\.my\\.id/webhook/tg$" },
    "N8N_WEBHOOK_URL": { "type": "string", "pattern": "^https://n8n\\.rkb-chatbot-hobby\\.my\\.id$" },
    "ROUTER_BASE_URL": { "type": "string", "const": "https://router.classai.id/v1" },
    "ROUTER_MODEL": { "type": "string", "const": "coding-china-auto" },
    "ROUTER_API_KEY": { "type": "string", "minLength": 1 },
    "EXA_API_KEY": { "type": "string", "minLength": 1 },
    "HERMES_API_SERVER_KEY": { "type": "string", "minLength": 16 },
    "INTERNAL_WEBHOOK_SECRET": { "type": "string", "minLength": 16 },
    "GOOGLE_SERVICE_ACCOUNT_FILE": { "type": "string", "pattern": "^/opt/rkb/secrets/google-sa-prod\\.json$" },
    "KATALOG_KOPI_DOC_ID": { "type": "string", "minLength": 1 },
    "PESANAN_B2B_DOC_ID": { "type": "string", "minLength": 1 },
    "EXECUTIONS_DATA_SAVE_ON_SUCCESS": { "const": "none" },
    "ADMIN_CHAT_ID": { "type": "string", "pattern": "^-?[0-9]+$" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": [
    "NODE_ENV",
    "BOT_MODE",
    "TELEGRAM_WEBHOOK_URL",
    "N8N_WEBHOOK_URL",
    "ROUTER_BASE_URL",
    "ROUTER_MODEL",
    "ROUTER_API_KEY",
    "EXA_API_KEY",
    "HERMES_API_SERVER_KEY",
    "INTERNAL_WEBHOOK_SECRET",
    "GOOGLE_SERVICE_ACCOUNT_FILE",
    "KATALOG_KOPI_DOC_ID",
    "PESANAN_B2B_DOC_ID",
    "EXECUTIONS_DATA_SAVE_ON_SUCCESS",
    "ADMIN_CHAT_ID"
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
  readonly code: `PROD_${string}`;
  readonly traceId: string;
}

export interface ProdRuntimeEnvContract {
  readonly NODE_ENV: "production";
  readonly BOT_MODE: "webhook";
  readonly TELEGRAM_WEBHOOK_URL: "https://bot.rkb-chatbot-hobby.my.id/webhook/tg";
  readonly N8N_WEBHOOK_URL: "https://n8n.rkb-chatbot-hobby.my.id";
  readonly ROUTER_BASE_URL: "https://router.classai.id/v1";
  readonly ROUTER_MODEL: "coding-china-auto";
  readonly ROUTER_API_KEY: string;
  readonly EXA_API_KEY: string;
  readonly HERMES_API_SERVER_KEY: string;
  readonly INTERNAL_WEBHOOK_SECRET: string;
  readonly GOOGLE_SERVICE_ACCOUNT_FILE: "/opt/rkb/secrets/google-sa-prod.json";
  readonly KATALOG_KOPI_DOC_ID: string;
  readonly PESANAN_B2B_DOC_ID: string;
  readonly EXECUTIONS_DATA_SAVE_ON_SUCCESS: "none";
  readonly ADMIN_CHAT_ID: string;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `scripts/prod.sh` | Missing required key in `.env.prod` | Stack boots with broken webhook/LLM | Preflight key check fails | Fail closed (`exit 1`) before `docker compose up` |
| `scripts/prod.sh` | Staging SA path in `.env.prod` | Prod writes/reads staging sheets | Path regex mismatch | Fail closed (`PROD_STAGING_LEAK_DETECTED`) |
| `n8n` SQLite | Execution history fills `30 GiB` disk | Container crashes on `ENOSPC` | `EXECUTIONS_DATA_SAVE_ON_SUCCESS` check | Enforce `none` + 14d/10k pruning |
| `classai` Router | `429` / `504` upstream timeout | Delayed Hermes reply | HTTP status / `run_budget_seconds` | `bot` `cb:state:hermes` circuit breaker isolates Telegram Fast-ACK |

### 4.2 Deterministic Error-Code Matrix

| Code | Exit / HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `PROD_ENV_MISSING_KEY` | `1` / `400` | No | Safe; no container started | Populate missing key in `.env.prod` |
| `PROD_SA_FILE_NOT_FOUND` | `1` / `400` | No | Safe; no container started | Provision `/opt/rkb/secrets/google-sa-prod.json` |
| `PROD_STAGING_LEAK_DETECTED` | `1` / `403` | No | Safe; no container started | Replace staging SA/sheet IDs with prod values |
| `PROD_ROUTER_CONFIG_INVALID` | `1` / `400` | No | Safe; no container started | Set `ROUTER_BASE_URL` and `ROUTER_MODEL=coding-china-auto` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | `cloudflared` | Route `bot.*` and `n8n.*` over QUIC outbound tunnel | Direct host port exposure (`80`/`443`/`3000`/`5678`) |
| `TZ_EDGE -> TZ_INTERNAL` | `bot` / `n8n` | `rkb_internal` Redis & Hermes RPC; `:ro` prod SA read | Writing to `/run/secrets/google-sa.json` |
| `TZ_INTERNAL -> External` | `hermes` | HTTPS to `router.classai.id` and `mcp.exa.ai` | Local `host.docker.internal` or Google Sheets writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged Telegram webhook to `bot:3000` | `X-Telegram-Bot-Api-Secret-Token` SHA-256 `timingSafeEqual` | L1 `bot` server test |
| **Tampering** | Container mutates Google SA JSON | Mount `/opt/rkb/secrets/google-sa-prod.json` with `:ro` | `lint:containers` / Compose audit |
| **Repudiation** | Unattributed preflight or startup failure | Structured preflight diagnostics without secrets | `scripts/prod.sh` preflight test |
| **Info Disclosure** | `.env.prod` or SA JSON committed to git | `.gitignore` excludes `.env.prod`, `secrets/`, `google-sa*.json` | `L0` `lint:security` |
| **Denial of Service** | n8n SQLite bloat exhausts EBS | `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` + pruning + `128mb` Redis cap | Compose config validation |
| **Elevation of Privilege** | Staging credentials reused in prod | Preflight rejects non-prod SA path | `scripts/prod.sh` preflight test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Never echo `ROUTER_API_KEY`, `EXA_API_KEY`, `HERMES_API_SERVER_KEY`, `INTERNAL_WEBHOOK_SECRET`, `CLOUDFLARE_TUNNEL_TOKEN`, or `TELEGRAM_BOT_TOKEN` in preflight or container startup logs.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `docker-compose.prod.yml` & `.env.prod.example` lint | CLI / in-memory | `lint:containers` + `lint:security` |
| `L1` | `scripts/prod.sh` preflight validation & schema | Bun test with temp `.env` fixtures | `tdd/cli.ts verify --layer L1` |
| `L2` | Compose topology & `rkb_internal` isolation check | `docker compose config` | `tdd/cli.ts verify --layer L2` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-048-01** | `docker-compose.prod.yml` MUST attach `redis` exclusively to `rkb_internal` (`noeviction` + AOF), publish zero host ports, pin `n8n`, and define healthchecks on all 5 services. | `L0` `lint:containers` + `L2` Compose config | `ISS-001` |
| **INV-048-02** | `bot` MUST run with `NODE_ENV=production` and `BOT_MODE=webhook`; `hermes` MUST target `https://router.classai.id/v1` with `ROUTER_MODEL=coding-china-auto` and zero `host.docker.internal`. | `L1` env schema + `L2` Compose config | `ISS-001` |
| **INV-048-03** | `scripts/prod.sh` MUST fail closed on missing required keys, missing `/opt/rkb/secrets/google-sa-prod.json`, or staging credential leakage. | `L1` preflight test | `ISS-001` |
