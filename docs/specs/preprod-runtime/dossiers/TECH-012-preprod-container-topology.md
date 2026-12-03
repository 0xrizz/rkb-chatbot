---
id: TECH-012
title: "Pre-Production Container Topology, Hermes Env Wiring, and Secret Hygiene"
category: technical-spec
status: accepted
domain: "preprod-runtime"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-12"]
supersedes: []
---

# TECH-012: Pre-Production Container Topology, Hermes Env Wiring, and Secret Hygiene

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Pre-production container orchestration (`docker-compose.preprod.yml`), Hermes runtime packaging (`hermes/Dockerfile`), Hermes environment wiring (`hermes/src/api/app.py`), and repository secret hygiene (`.gitignore`, `.env.example`, `.env.preprod.example`) originating from `BOT-12`.
  - Constraint classification: **Brownfield + Strict One-Way Door**. Changes touch `docker-compose*.yml` and `hermes/**`, both governed by `ONE_WAY_DOOR_GLOBS`. Existing `docker-compose.dev.yml` local L3 tests (`tg-mock`, `redis` on `rkb_dev_net`) and `hermes/pyproject.toml` dependency boundaries (`requires-python = ">=3.12"`, zero agent tooling) MUST remain intact.
- **Explicit Non-Goals (with Rationale):**
  - **n8n Workflow JSON Parameterization:** Modifying `workflows/wf01-ingress.json` through `wf06-expiry-rollback.json` is excluded — *Rationale:* Governed separately by `TECH-013` (`BOT-13`).
  - **Cloudflare Worker `env.preprod` Configs:** Modifying `workers/src/*/wrangler.jsonc` is excluded — *Rationale:* Governed by `TECH-014` (`BOT-14`) and `BOT-15`.
  - **Live Telegram E2E & `k6` Benchmarking:** Executing pre-production SLA load tests is excluded — *Rationale:* Governed by `TECH-013` (`BOT-13`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / MacroDroid POS"]
        CF_EDGE["Cloudflare Zero Trust Edge"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway & Egress Bridge"]
        CLOUDFLARED["cloudflared (Tunnel Daemon)"]
        N8N["n8n Ingress (:5678, N8N_PROXY_HOPS=1)"]
        ROUTER["Host 9router (:20128 via host-gateway)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, internal: true)"]
        REDIS[("Redis 7.2 (alias: rkb-redis, noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642, python:3.12-slim)"]
        SQLITE[("SQLite FTS5 SessionDB")]
        SA_MOUNT[("Google SA JSON (:ro /run/secrets/google-sa.json)")]
    end

    TG --> CF_EDGE --> CLOUDFLARED --> N8N
    N8N -->|"SET idemp:tg:{id} NX EX 900 + XADD"| REDIS
    N8N -->|"HTTP POST /v1/chat/completions"| HERMES
    N8N -->|"Read-Only Credential Mount"| SA_MOUNT
    HERMES -->|"REDIS_URL (cache:katalog_kopi, stock:{sku})"| REDIS
    HERMES -->|"host.docker.internal:20128/v1 + Bearer ROUTER_API_KEY"| ROUTER
    HERMES -->|"Local Read/Write"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `rkb_internal` (`172.28.10.0/24`, `internal: true`) network isolation: `hermes` and `redis` MUST attach exclusively to `rkb_internal` with zero published host ports or direct public ingress.
  2. Zero credential leakage: `secrets/` and Service Account JSON files MUST be excluded by `.gitignore` and mounted read-only (`:ro`) inside `n8n`.
  3. Hermes startup determinism: `create_app()` MUST honor `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` in container runtime while preserving `create_app(redis_client=...)` injection for `pytest` unit tests.
  4. Minimal runtime footprint: `hermes/Dockerfile` MUST install production dependencies from `hermes/uv.lock` without dev or agent tooling.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `docker-compose.dev.yml` only; leave `app.py` and `.gitignore` unchanged | Zero migration effort | Breaches isolation, secret hygiene, and Hermes Redis wiring | **Rejected** — fails all hard drivers |
| **Option 1: Dedicated `docker-compose.preprod.yml` + `uv` Container + Env Factory** | Separate `docker-compose.preprod.yml`, `hermes/Dockerfile` (`uv.lock`), `app.py` env defaults, `.gitignore` + `.env*` parity | Satisfies all 4 drivers; isolates preprod from `tg-mock` | Requires maintaining `rkb-redis` alias parity with `dev.yml` | **Accepted** — minimal blast radius |
| **Option 2: Compose Profiles in `docker-compose.dev.yml`** | Add `--profile preprod` overrides inside `docker-compose.dev.yml` | Single Compose file | Couples `tg-mock` with preprod `cloudflared` and `:ro` secrets | **Rejected** — risks booting `tg-mock` in preprod |

- **Decision Outcome & Consequences:**
  - *Positive:* Reproducible pre-production stack (`n8n`, `hermes`, `redis`, `cloudflared`), deterministic `uv.lock` builds, strict `.gitignore` secret exclusion, and resolved open questions (`Q-01` through `Q-04` of `BOT-12`).
  - *Negative / Debt:* `hermes/uv.lock` must be generated and committed (`uv lock --project hermes`) before `docker build` succeeds with `uv sync --frozen --no-dev`.
  - *Open Question Resolutions (`BOT-12`):*
    - **`Q-01` (Redis startup behavior):** `create_app()` initializes `redis.Redis.from_url(REDIS_URL)` when `redis_client is None` and `REDIS_URL` is non-empty, executing `ping()` at startup to fail fast on misconfiguration. When `REDIS_URL` is unset (unit tests), `redis_client` remains `None` for graceful degradation.
    - **`Q-02` (Google SA mount path):** Host path `${GOOGLE_SERVICE_ACCOUNT_FILE:-./secrets/google-sa-staging.json}` mounts read-only to `/run/secrets/google-sa.json:ro` inside `n8n`.
    - **`Q-03` (Canonical `ROUTER_MODEL`):** Standardize on `gemini 4 hydrogen low` across both `.env.example` and `.env.preprod.example` to match 9router pre-production model IDs.
    - **`Q-04` (n8n env access):** Set `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` on the `n8n` service so `$env.*` expressions resolve in pre-production workflows.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Generate `hermes/uv.lock` via `uv lock --project hermes`.
  2. Update `.gitignore` (`secrets/`, `*-sa*.json`, `*service-account*.json`, `google-sa*.json`) and align `.env.example` / `.env.preprod.example` (`ADMIN_CHAT_ID`, `QRIS_WORKER_URL`, `PDF_WORKER_URL`, `ROUTER_MODEL`).
  3. Wire `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` in `hermes/src/api/app.py` with L1 unit tests.
  4. Add `hermes/Dockerfile` and `docker-compose.preprod.yml` and validate with `mise run lint:containers`.
- **Rollback Path:**
  - `git restore .gitignore .env.example .env.preprod.example hermes/src/api/app.py`, remove `hermes/Dockerfile`, `hermes/uv.lock`, and `docker-compose.preprod.yml`, and run `docker compose -f docker-compose.preprod.yml down`.

### 2.2 [One-Way Door] Human Approval & Blast Radius

> [!IMPORTANT]
> **`[One-Way Door]` Approval Required:** This dossier governs changes under `docker-compose*.yml` and `hermes/**` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT start until a human reviewer records `approved_one_way_doors` on the active `ExecutionLease` (`sdd/cli.ts lease grant`).

- **Container & Network Blast Radius:** `hermes` and `redis` run exclusively on `rkb_internal` (`internal: true`, `172.28.10.0/24`). `n8n` and `cloudflared` share `rkb_internal` for internal RPC and attach to an explicit egress network (`rkb_preprod_egress`) only for Cloudflare Tunnel, Telegram Bot API, Cloudflare Workers, and Google Sheets API calls.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `cloudflared -> n8n:5678` | Inbound Tunnel | HTTP (`N8N_PROXY_HOPS=1`) | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` |
| `n8n -> hermes:8642/v1/chat/completions` | Internal (`rkb_internal`) | HTTP + `X-Trace-Id` | `15 s` | `traceId` |
| `hermes -> rkb-redis:6379` | Internal (`rkb_internal`) | Redis RESP3 (`REDIS_URL`) | `250 ms` | `cache:katalog_kopi` |
| `hermes -> host.docker.internal:20128/v1` | Host Gateway Egress | HTTP + `Authorization: Bearer <ROUTER_API_KEY>` | `15 s` | `X-Trace-Id` |

- **Contract Stability:** Breaking changes to container environment variables or `hermes/Dockerfile` entrypoint (`PYTHONPATH=/app/src`, `uvicorn api.app:app --port 8642`) MUST increment contract version or set `supersedes: [TECH-012]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Redis Configuration (`rkb-redis`):**
  - Image: `redis:7.2-alpine` with command `redis-server --save "" --appendonly yes --maxmemory 128mb --maxmemory-policy noeviction`.
  - Network alias: `rkb-redis` on `rkb_internal` so both `REDIS_URL=redis://rkb-redis:6379` (or `redis://redis:6379`) and `workflows/*.json` (`host: 'rkb-redis'`) resolve deterministically.
  - Persistent volume: `rkb_preprod_redis_data:/data`.
- **n8n Execution Pruning & Proxy Trust:**
  - `N8N_PROXY_HOPS=1` (trusts single `cloudflared` proxy headers `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`).
  - `N8N_WEBHOOK_URL=${N8N_WEBHOOK_URL}` (replaces deprecated `WEBHOOK_URL`).
  - `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` (exact string `false` required by n8n `security.md` for `$env.*` resolution).
  - `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=336`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`.
- **Hermes Runtime & SQLite Persistence:**
  - Base image: `python:3.12-slim` with `uv` (`0.6.2`), `PYTHONPATH=/app/src`, `PYTHONDONTWRITEBYTECODE=1`, `PYTHONUNBUFFERED=1`.
  - Entrypoint: `uvicorn api.app:app --host 0.0.0.0 --port 8642`.
  - SQLite volume: `rkb_preprod_hermes_data:/app/data` with `HERMES_DB_PATH=/app/data/state.db`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Booting: docker compose up
    state StartupChecks {
        [*] --> EnvValidated: Required Env Vars Present
        EnvValidated --> RedisConnected: REDIS_URL ping() OK
        EnvValidated --> DegradedNoRedis: REDIS_URL Unset (Unit Test)
    }
    Booting --> StartupChecks: create_app()
    StartupChecks --> Ready: uvicorn :8642 Listening
    StartupChecks --> Failed: REDIS_URL Unreachable / Missing Secret
    Ready --> Ready: Serve /v1/chat/completions
    Failed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Booting` | `CONTAINER_START` | `hermes/uv.lock` built & `PYTHONPATH=/app/src` | `StartupChecks` | Emit structured startup log |
| `EnvValidated -> RedisConnected` | `REDIS_PING` | `REDIS_URL` set and `ping()` returns `True` | `Ready` | Enable `load_active_catalog(redis_client)` |
| `EnvValidated -> DegradedNoRedis` | `UNIT_TEST_MODE` | `REDIS_URL` unset and `redis_client is None` | `Ready` | Skip Redis catalog load |
| `StartupChecks -> Failed` | `REDIS_UNREACHABLE` | `REDIS_URL` set and `ping()` raises error | `Failed` | Exit non-zero; fail container healthcheck |
| `Ready -> Ready` | `LLM_UPSTREAM_CALL` | `ROUTER_API_KEY` non-empty | `Ready` | Attach `Authorization: Bearer` + `ROUTER_MODEL` |

### 3.4 JSON Schema (Draft 2020-12), TypeScript & Pydantic Contracts

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-012-preprod-env.json",
  "title": "PreprodRuntimeEnvContract",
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
    "REDIS_URL": { "type": "string", "pattern": "^redis://" },
    "ROUTER_BASE_URL": { "type": "string", "format": "uri" },
    "ROUTER_API_KEY": { "type": "string", "minLength": 1 },
    "ROUTER_MODEL": { "type": "string", "minLength": 1 },
    "HERMES_DB_PATH": { "type": "string", "minLength": 1 },
    "ADMIN_CHAT_ID": { "type": "string", "pattern": "^-?[0-9]+$" },
    "QRIS_WORKER_URL": { "type": "string", "format": "uri" },
    "PDF_WORKER_URL": { "type": "string", "format": "uri" },
    "GOOGLE_SERVICE_ACCOUNT_FILE": { "type": "string", "minLength": 1 },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": [
    "REDIS_URL",
    "ROUTER_BASE_URL",
    "ROUTER_API_KEY",
    "ROUTER_MODEL",
    "ADMIN_CHAT_ID",
    "QRIS_WORKER_URL",
    "PDF_WORKER_URL"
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

export interface PreprodRuntimeEnvContract {
  readonly REDIS_URL: `redis://${string}`;
  readonly ROUTER_BASE_URL: string;
  readonly ROUTER_API_KEY: string;
  readonly ROUTER_MODEL: string;
  readonly HERMES_DB_PATH?: string;
  readonly ADMIN_CHAT_ID: string;
  readonly QRIS_WORKER_URL: string;
  readonly PDF_WORKER_URL: string;
  readonly GOOGLE_SERVICE_ACCOUNT_FILE?: string;
  readonly error?: ProblemDetails;
}
```

```python
from pydantic import BaseModel, ConfigDict, Field


class HermesRuntimeSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    redis_url: str | None = Field(default=None)
    router_base_url: str = Field(default="http://host.docker.internal:20128/v1")
    router_api_key: str | None = Field(default=None)
    router_model: str = Field(default="gemini 4 hydrogen low")
    hermes_db_path: str = Field(default="state.db")
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `hermes` Startup | `REDIS_URL` unreachable | Catalog load fails silently if unchecked | `redis_client.ping()` raises `ConnectionError` | Fail fast at `create_app()` startup when `REDIS_URL` is set |
| `hermes` LLM Egress | Missing `ROUTER_API_KEY` or `401` | 9router rejects inference | HTTP `401` from `host.docker.internal:20128` | Non-retryable `4xx` fail closed; return RFC 9457 error |
| `hermes` Docker Build | Missing `hermes/uv.lock` | `uv sync --frozen` aborts | Docker build exit code `!= 0` | Enforce `uv lock --project hermes` committed in git |
| `n8n` Env Resolution | `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` | `$env.*` expressions evaluate empty | Workflow HTTP call fails with literal `undefined` | Lock `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in Compose |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ENV_MISSING` | `400` | No (`4xx`) | Safe; no state mutated | Supply missing env var in `.env.preprod` |
| `RKB_ROUTER_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Verify `ROUTER_API_KEY` matches 9router config |
| `RKB_ROUTER_RATE_LIMITED` | `429` | Yes (`429`) | Safe to retry with same `X-Trace-Id` | Retry after `Retry-After` backoff |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; no stock or order state mutated | Wait for `rkb-redis` healthcheck recovery |
| `RKB_ROUTER_TIMEOUT` | `504` | Yes (`5xx`) | Reconcile `SessionDB` turn before re-issuing | Exponential backoff with jitter (max 3 attempts) |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | `cloudflared` Tunnel | Forward HTTPS ingress to `n8n:5678` | Direct routing to `hermes:8642` or `rkb-redis:6379` |
| `TZ_EDGE -> TZ_INTERNAL` | `n8n` Container | `rkb_internal` RPC to `hermes` and `rkb-redis`; `:ro` SA read | Write access to `/run/secrets/google-sa.json` |
| `TZ_INTERNAL -> Host` | `hermes` Container | `POST host.docker.internal:20128/v1` with `ROUTER_API_KEY` | Public internet egress, Google Sheets access |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthenticated LLM router calls on host | Inject `Authorization: Bearer <ROUTER_API_KEY>` from env | L1 `pytest` (`hermes/tests/`) |
| **Tampering** | Container modifies mounted Google SA JSON | Mount `secrets/google-sa-staging.json` with `:ro` flag | `lint:containers` / Compose audit |
| **Repudiation** | Unattributed container or LLM failure | Structured JSON logs with `traceId` and `state` | L1 `pytest` |
| **Info Disclosure** | Service Account JSON or `.env.preprod` committed to git | `.gitignore` excludes `secrets/`, `*-sa*.json`, `.env.*` | `L0` `git status` / `lint:security` |
| **Denial of Service** | Unbounded n8n execution history exhausts disk | `EXECUTIONS_DATA_PRUNE=true` + Redis `128mb` `noeviction` | L2 Compose config check |
| **Elevation of Privilege** | Compromised `hermes` reaches external endpoints | `hermes` attached strictly to `rkb_internal` (`internal: true`) | `docker network inspect rkb_internal` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Every startup and boundary transition MUST emit single-line JSON containing `traceId`, `ticketOrOrderId`, `state`, and `latencyMs`.
  - Never log `ROUTER_API_KEY`, `CLOUDFLARE_TUNNEL_TOKEN`, `N8N_ENCRYPTION_KEY`, or Service Account private keys.
- **Rollback Triggers:**
  - Halt rollout and revert if `hermes` healthcheck fails, `rkb-redis` fails `noeviction` / AOF check, or `git ls-files` detects any tracked file under `secrets/`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Static lint, `.gitignore`, container config | In-memory / CLI | `tdd/cli.ts verify --layer L0` + `lint:containers` |
| `L1` | `create_app()` env wiring (`REDIS_URL`, `ROUTER_API_KEY`, `ROUTER_MODEL`) | `pytest` (`hermes/tests/`) | `tdd/cli.ts verify --layer L1` |
| `L2` | `docker-compose.preprod.yml` network isolation (`rkb_internal`) | Docker bridge (`172.28.10.0/24`) | `tdd/cli.ts verify --layer L2` |
| `L3` | Ephemeral Redis catalog load via `REDIS_URL` | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end preprod stack verification | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-012-01** | `hermes` and `redis` MUST attach exclusively to `rkb_internal` (`internal: true`, `172.28.10.0/24`) with zero published host ports. | `L0` `lint:containers` + `L2` Compose inspect | `BOT-12` |
| **INV-012-02** | `hermes/Dockerfile` MUST use Python `>= 3.12`, `PYTHONPATH=/app/src`, `uvicorn api.app:app --port 8642`, and frozen `uv.lock` without dev/agent packages. | `L0` Dockerfile audit + `L2` container boot | `BOT-12` |
| **INV-012-03** | `create_app()` MUST wire `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` from env while preserving `redis_client` unit-test injection. | `L1` `pytest` (`hermes/tests/`) | `BOT-12` |
| **INV-012-04** | `.gitignore` MUST exclude `secrets/` and Service Account JSON patterns, and `.env.example` / `.env.preprod.example` MUST define `ADMIN_CHAT_ID`, `QRIS_WORKER_URL`, and `PDF_WORKER_URL`. | `L0` `lint:security` + schema check | `BOT-12` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-runtime --json
mise run lint:containers
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
```
