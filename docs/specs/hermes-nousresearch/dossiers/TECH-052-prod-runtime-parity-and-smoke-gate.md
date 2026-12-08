---
id: TECH-052
title: "Production Runtime Parity and Live Smoke Gate"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-052: Production Runtime Parity and Live Smoke Gate

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: `TerroirAdvisoryCatalog` (`hermes-nousresearch`), governing production runtime parity tests (`hermes/tests/test_lockdown_config.py`, `hermes/tests/test_wire_integration.py`) and living spec parity (`docs/specs/hermes-nousresearch/spec.md`) against the production topology defined in `TECH-048` (`docker-compose.prod.yml`, `.env.prod.example`, `scripts/prod.sh`).
  - Constraint classification: Brownfield parity extension touching `hermes/tests/**` (within `ONE_WAY_DOOR_GLOBS` `hermes/**`, requiring `approved_one_way_doors: ["hermes/**"]` on `ExecutionLease`).
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `docker-compose.prod.yml`, `.env.prod.example`, or `scripts/prod.sh`:** These production runtime artifacts are already governed and implemented under `TECH-048` (`prod-runtime`); duplicating ownership would create conflicting contracts.
  - **Re-opening `TECH-004` or `TECH-040`:** Accepted preprod dossiers remain immutable historical contracts for `rkb-hermes-preprod` and `9router` (`gemini-combo`).
  - **Changing `hermes/config.yaml` or `hermes/plugins/` runtime behavior:** Existing `hermes/config.yaml` and `hermes/.hermes/config.yaml` already parameterize `${ROUTER_BASE_URL}`, `${ROUTER_MODEL}`, `${ROUTER_API_KEY}`, and `${EXA_API_KEY}`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (rkb-bot-prod / rkb-n8n-prod)"]
        BOT["rkb-bot-prod (:3000, webhook)"]
        N8N["rkb-n8n-prod (:5678, WF-02 / WF-08)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (Isolated) + rkb_prod_egress"]
        REDIS[("rkb-redis-prod (noeviction + AOF)")]
        HERMES["rkb-hermes-prod (:8642, UID 10000)"]
        SQLITE[("SQLite FTS5 SessionDB & wiki.db")]
        LLM["ClassAI Router (https://router.classai.id/v1, coding-china-auto) + Exa"]
    end

    TG --> CF --> BOT
    BOT -->|"POST /v1/chat/completions (Bearer API_SERVER_KEY)"| HERMES
    N8N -->|"POST /v1/chat/completions (WF-02 / WF-08)"| HERMES
    HERMES -->|"MGET stock:{sku}, GET cache:katalog_kopi"| REDIS
    HERMES -->|"Local Read/Write (UID 10000)"| SQLITE
    HERMES -->|"rkb_prod_egress HTTPS"| LLM
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Preserve `rkb_internal` network isolation and zero published host ports on `rkb-hermes-prod` and `rkb-bot-prod`.
  2. Enforce production LLM router parity (`ROUTER_BASE_URL=https://router.classai.id/v1`, `ROUTER_MODEL=coding-china-auto`, `EXA_API_KEY`, `HERMES_API_TIMEOUT=15`) in `hermes/` lockdown and wire tests.
  3. Keep `pytest` offline by default while providing an opt-in live production container smoke gate (`HERMES_LIVE_DOCKER=1` + `HERMES_LIVE_ENV=prod` or `HERMES_LIVE_CONTAINER=rkb-hermes-prod`).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep preprod-only assertions in `test_lockdown_config.py` and `test_wire_integration.py` | Zero test changes | Leaves `docker-compose.prod.yml`, `.env.prod.example`, and `rkb-hermes-prod` unverified | **Rejected** — fails production parity driver |
| **Option 1: New `TECH-052` + Parameterized Prod Parity & Smoke Gate** | Add `TECH-052` referencing `TECH-048`; extend `test_lockdown_config.py` for prod Compose/env and parameterize `test_wire_integration.py` for `prod` target | Preserves preprod tests; zero prod runtime code edits; clean offline/live gating | Adds test parameterization branch (`preprod` vs `prod`) | **Accepted** — minimal blast radius |
| **Option 2: Re-open `TECH-004` / `TECH-040`** | Mutate accepted preprod dossiers to add prod assertions | Fewer dossier files | Violates immutability of accepted preprod contracts | **Rejected** — breaks SDD audit trail |

- **Decision Outcome & Consequences:**
  - *Positive:* Production Compose, `.env.prod.example`, and `rkb-hermes-prod` live smoke checks are verified under `hermes/tests/` alongside preprod without weakening any preprod assertion.
  - *Negative / Debt:* Live production container smoke tests remain gated on `HERMES_LIVE_DOCKER=1` and `HERMES_LIVE_ENV=prod` so offline CI stays deterministic.
  - *Reversibility / One-Way Door Classification:* Test-only scope under `hermes/tests/**`, classified under `hermes/**` `ONE_WAY_DOOR_GLOBS` (`approved_one_way_doors: ["hermes/**"]` required on `ExecutionLease`).

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Author `TECH-052`, resolve `ISS-001`, implement `TKT-001` in `hermes/tests/test_lockdown_config.py` and `hermes/tests/test_wire_integration.py`, verify offline `pytest`, then graduate `spec.draft.md` to `docs/specs/hermes-nousresearch/spec.md`.
- **Rollback Path:** `git restore -- hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py` and revert `spec.md` `REQ-011` if production topology changes.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` (`rkb-hermes-prod`) | Internal (`rkb_internal`) | HTTP + Bearer `HERMES_API_SERVER_KEY` (`>= 16` chars) | `HERMES_API_TIMEOUT=15` (`bot` `45000 ms`, `WF-08` `20000 ms`) | `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` |
| `GET /health` (`rkb-hermes-prod`, `rkb-bot-prod`) | Internal (`rkb_internal`) | HTTP unauthenticated healthcheck | `3 s` | N/A (read-only) |
| Live Prod Smoke Gate (`test_live_prod_container_smoke_gate`) | Test Probe (`docker exec` UID `10000`) | Env-gated (`HERMES_LIVE_DOCKER=1`, `HERMES_LIVE_ENV=prod`) | `10 s` per probe | Ephemeral test session ID |

- **Contract Stability:** Breaking changes to production container names (`rkb-hermes-prod`, `rkb-bot-prod`, `rkb-redis-prod`) or router defaults (`https://router.classai.id/v1`, `coding-china-auto`) MUST update `TECH-048` and increment or supersede `TECH-052`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & Env Parity Policy:**
  - `docker-compose.prod.yml` `services.hermes`: `container_name: rkb-hermes-prod`, zero `ports`, `networks: [rkb_internal, rkb_prod_egress]`, `memory: 1024M`, `HERMES_API_TIMEOUT=15`, `ROUTER_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}`, `OPENAI_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}`, `ROUTER_MODEL=${ROUTER_MODEL:-coding-china-auto}`, `EXA_API_KEY=${EXA_API_KEY}`, volume `rkb_prod_hermes_data:/opt/data/memory`.
  - `docker-compose.prod.yml` `services.bot`: `container_name: rkb-bot-prod`, `BOT_MODE=webhook`, `NODE_ENV=production`, `HERMES_BASE_URL=http://hermes:8642`, `depends_on.hermes.condition: service_healthy`.
  - `.env.prod.example`: `ROUTER_BASE_URL=https://router.classai.id/v1`, `ROUTER_MODEL=coding-china-auto`, `HERMES_API_SERVER_KEY` (`>= 16` chars), `EXA_API_KEY` non-empty.
- **Locking & Isolation Rules:**
  - Live prod smoke probes MUST execute inside `rkb-hermes-prod` as UID `10000` and MUST NOT mutate `stock:{sku}` or `cache:katalog_kopi`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> OfflineSkipped: HERMES_LIVE_DOCKER != 1
    [*] --> PreprodTarget: HERMES_LIVE_DOCKER == 1 & env != prod
    [*] --> ProdTarget: HERMES_LIVE_DOCKER == 1 & env == prod
    state ProdTarget {
        [*] --> ContainersVerified: rkb-hermes-prod + rkb-redis-prod + rkb-bot-prod running
        ContainersVerified --> AuthAndTerroirChecked: /health 200, unauth 401/403, Gayo rejected
        AuthAndTerroirChecked --> SmokePassed: Argopuro 200 + DB UID 10000 + RSS <= limit
    }
    ProdTarget --> SmokeFailed: Missing container / bad key / guardrail fail
    OfflineSkipped --> [*]
    PreprodTarget --> [*]
    SmokePassed --> [*]
    SmokeFailed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> OfflineSkipped` | `pytest` invoked in CI | `HERMES_LIVE_DOCKER != "1"` | `OfflineSkipped` | Skip live Docker smoke; run L0/L1/L2 offline parity |
| `[*] -> ProdTarget` | `pytest` invoked with live prod flags | `HERMES_LIVE_DOCKER == "1"` and `HERMES_LIVE_ENV == "prod"` | `ContainersVerified` | Load `.env.prod` (`coding-china-auto`, `>= 16` char key) |
| `ContainersVerified -> AuthAndTerroirChecked` | Probe `docker ps` + `rkb-bot-prod` health | All 3 prod containers running and `bot` healthy | `AuthAndTerroirChecked` | Assert `/health` `200`, unauth `401`/`403`, Gayo `ORIGIN_REJECTED` |
| `AuthAndTerroirChecked -> SmokePassed` | Probe Argopuro turn + SQLite + RSS | `rss_mib <= MAX_RSS_MIB` and `db_uid == 10000` | `SmokePassed` | Emit pass summary |
| `Any -> SmokeFailed` | Assertion or container failure | Missing prod container, short key, or guardrail bypass | `SmokeFailed` | Fail closed with non-zero `pytest` exit |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-052-prod-smoke.json",
  "title": "ProdSmokeProbeResult",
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
    "environment": { "type": "string", "enum": ["preprod", "prod"] },
    "hermesContainer": { "type": "string", "enum": ["rkb-hermes-preprod", "rkb-hermes-prod"] },
    "botHealthy": { "type": "boolean" },
    "routerModel": { "type": "string", "minLength": 1 },
    "rssMib": { "type": "number", "minimum": 0 },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["environment", "hermesContainer", "botHealthy", "routerModel", "rssMib"],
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

export interface ProdSmokeProbeResult {
  readonly environment: "preprod" | "prod";
  readonly hermesContainer: "rkb-hermes-preprod" | "rkb-hermes-prod";
  readonly botHealthy: boolean;
  readonly routerModel: string;
  readonly rssMib: number;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `.env.prod` Credential Loader | `HERMES_API_SERVER_KEY` missing or `< 16` chars | Unauthenticated or weak prod probe | Length check `< 16` | `pytest.fail` immediately before `docker exec` |
| `docker-compose.prod.yml` Parity | Missing `rkb_prod_egress` or wrong `ROUTER_MODEL` | Prod Hermes fails ClassAI routing | Static YAML subset test | Fail `test_prod_compose_and_env_parity` in L1 CI |
| Live Prod Container Probe | `rkb-hermes-prod` or `rkb-bot-prod` unhealthy | Prod stack not ready for traffic | `docker ps` / health inspect | Fail `test_live_prod_container_smoke_gate` with container diagnostic |
| ClassAI Router Upstream | `429` / `504` during live smoke | Smoke turn times out | HTTP status / `15 s` timeout | Fail smoke gate; `bot` circuit breaker (`cb:state:hermes`) protects runtime |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_PROD_AUTH_INVALID` | `401` | No (`4xx`) | Safe; no state mutated | Provision valid `HERMES_API_SERVER_KEY` (`>= 16` chars) |
| `RKB_ORIGIN_REJECTED` | `200` | No (`4xx` domain) | Safe; `rkb_memory` skips write | Expected guardrail response for forbidden origins |
| `RKB_ROUTER_RATE_LIMITED` | `429` | Yes (`429`) | Safe if `X-Hermes-Session-Id` reused | Retry with backoff after `Retry-After` |
| `RKB_ROUTER_TIMEOUT` | `504` | Yes (`5xx`) | Read-only smoke; safe to re-run | Check `rkb_prod_egress` and ClassAI router health |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram / Cloudflared | Webhook `POST` with secret token to `rkb-bot-prod` | Direct public access to `rkb-hermes-prod:8642` |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-bot-prod` / `rkb-n8n-prod` | `POST /v1/chat/completions` with Bearer `API_SERVER_KEY` | Host filesystem access, Redis `FLUSHALL` |
| `TZ_INTERNAL -> External` | `rkb-hermes-prod` | HTTPS via `rkb_prod_egress` to `router.classai.id/v1` and Exa | Google Sheets writes, arbitrary host/LAN egress |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthenticated call to `rkb-hermes-prod:8642` | Require Bearer `HERMES_API_SERVER_KEY` (`>= 16` chars) | `test_live_prod_container_smoke_gate` (`401`/`403`) |
| **Tampering** | Placeholder or weak secret in `.env.prod.example` | Assert `ROUTER_MODEL=coding-china-auto`, `ROUTER_BASE_URL=https://router.classai.id/v1`, key `>= 16` chars | `test_lockdown_config.py` |
| **Repudiation** | Unattributed prod smoke turn | Include `X-Hermes-Session-Id` on every probe | `test_wire_integration.py` |
| **Info Disclosure** | Secret leaked in test output or logs | Never print raw `API_SERVER_KEY` or `ROUTER_API_KEY` | `test_telemetry.py` + code review |
| **Denial of Service** | Prod Hermes exceeds `1024M` RAM or `15 s` timeout | Assert `1024M` limit, `HERMES_API_TIMEOUT=15`, and `rss_mib <= MAX_RSS_MIB` | `test_lockdown_config.py` + `test_wire_integration.py` |
| **Elevation of Privilege** | Container runs as root or publishes host ports | Assert zero `ports:` in `docker-compose.prod.yml` and UID `10000` in live probe | `test_lockdown_config.py` + `test_wire_integration.py` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `rkb-hermes-prod` emits single-line OTel GenAI JSON with `rkb.session_hash` and zero raw PII or API keys.
- **Rollback Triggers:**
  - Halt production cutover if `test_live_prod_container_smoke_gate` fails any container health, auth, terroir guardrail, UID `10000`, or RSS threshold check.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Static lint & SDD validation | In-memory | `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json` |
| `L1` | Offline `pytest` Compose, `.env.prod.example`, and plugin wire parity | `uv run --project hermes pytest` | `test_lockdown_config.py` + `test_wire_integration.py` |
| `L2` | Live Docker container smoke (`HERMES_LIVE_DOCKER=1`, `HERMES_LIVE_ENV=prod`) | `rkb-hermes-prod`, `rkb-bot-prod`, `rkb-redis-prod` | `test_live_prod_container_smoke_gate` |
| `L3` | Ephemeral Redis Lua (`16379`) | Isolated Redis | N/A for `hermes/tests/` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `architect` / `planner` | N/A for `TKT-001` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `hermes/tests/test_lockdown_config.py` MUST verify `docker-compose.prod.yml` (`rkb-hermes-prod`, `rkb-bot-prod`, `rkb_internal`, `rkb_prod_egress`, `1024M`, zero `ports:`) and `.env.prod.example` (`https://router.classai.id/v1`, `coding-china-auto`, `EXA_API_KEY`, `HERMES_API_SERVER_KEY >= 16` chars). | `L1` `pytest` | `TKT-001` |
| **INV-02** | `hermes/tests/test_wire_integration.py` MUST verify `HERMES_API_TIMEOUT=15` in `docker-compose.prod.yml` and support live prod container smoke (`HERMES_LIVE_DOCKER=1` + `HERMES_LIVE_ENV=prod`) targeting `rkb-hermes-prod`, `rkb-redis-prod`, `rkb-bot-prod`, `.env.prod`, and `coding-china-auto`. | `L1`/`L2` `pytest` | `TKT-001` |
| **INV-03** | All existing preprod assertions (`docker-compose.preprod.yml`, `.env.preprod.example`, `rkb-hermes-preprod`) MUST remain intact and passing. | `L1` `pytest` | `TKT-001` |
