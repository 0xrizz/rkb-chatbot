---
id: TECH-075
title: "Production n8n v3.6.8 Pinning, External Task Runners, and Two-Hop Upgrade"
category: technical-spec
status: accepted
domain: "prod-runtime"
date: "2026-12-19"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
supersedes:
  - "TECH-048 (n8n 1.x image pin & 5-service Compose assumption)"
---

# TECH-075: Production n8n `3.6.8` Pinning, External Task Runners, and Two-Hop Upgrade

> **[One-Way Door Approval Required]**: Modifies `docker-compose*.yml` (`docker-compose.prod.yml`, `docker-compose.preprod.yml`) and `scripts/**` (`scripts/prod.sh`, `scripts/preprod.sh`). Explicit human approval obtained via `/grilling` (`D1`, `D3`, `D5` locked `2026-12-19`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: `prod-runtime` (`prod` and `preprod` Compose stacks, operational scripts, and Compose contract tests), extending `TECH-048`, `TECH-050`, and `TECH-071`.
  - Current `docker-compose.prod.yml` pins `n8nio/n8n:1.85.4` (1.x EOL Jan 31, 2027) with deprecated internal task runners (`N8N_RUNNERS_ENABLED=true`), while `docker-compose.preprod.yml` uses unpinned `n8nio/n8n:latest` (which drifted to `v3.x`).
  - Official n8n upgrade rules forbid a direct `1.x -> 3.x` jump: instances on `1.x` MUST hop through `2.x` (`2.50.16`), inspect `Settings > Migration Report`, take a stopped-container backup, and only then advance to `3.6.8` (which is a one-way database migration).
- **Explicit Non-Goals (with Rationale):**
  - **Direct `1.85.4 -> 3.6.8` Upgrade:** Forbidden by n8n; skips `2.x` schema transitions and `Settings > Migration Report`.
  - **PostgreSQL Migration:** Retaining SQLite (`sqlite-pooled` WAL mode, `DB_SQLITE_POOL_SIZE=2`) avoids adding a 7th database container and preserves `prod-backup.sh` volume tarballs.
  - **Workflow Business-Logic Rewrites:** `workflows/wf01`..`wf08` already avoid `start`, `executeCommand`, `localFileTrigger`, `wait`, `$evaluateExpression`, and `process.env` in Code nodes.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Cloudflare Edge"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n Main (n8nio/n8n:3.6.8, :5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        RUNNERS["n8n-runners (n8nio/runners:3.6.8, :5680)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        BOT["rkb-bot (:3000)"]
        SQLITE[("rkb_*_n8n_data (sqlite-pooled WAL)")]
    end

    TG --> CF --> N8N
    N8N -->|"Task Broker :5679 + N8N_RUNNERS_AUTH_TOKEN"| RUNNERS
    N8N -->|"rkb_internal"| REDIS
    N8N -->|"Local Volume"| SQLITE
    BOT -->|"rkb_internal"| HERMES
    BOT -->|"rkb_internal"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Semver Parity (`D1`):** Eliminate `:latest` skew by pinning `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8` across both `docker-compose.prod.yml` and `docker-compose.preprod.yml`.
  2. **External Runner Isolation (`D3`):** Replace deprecated `internal` mode with `N8N_RUNNERS_MODE=external` and sidecar `n8n-runners` mounted with `/etc/n8n-task-runners.json` (`NODE_FUNCTION_ALLOW_BUILTIN=crypto,net,zlib,node:crypto,node:net,node:zlib`) on `rkb_internal` only.
  3. **Two-Hop Backup Gate (`D5`):** Enforce `preprod`-first two-hop (`1.85.4 -> 2.50.16` [Migration Report] -> `3.6.8`) with stopped-container `.n8n` volume + `N8N_ENCRYPTION_KEY` backup before each hop.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `prod` at `1.85.4` and `preprod` at `:latest` | Zero diff | `preprod`/`prod` skew; `1.x` EOL approaching; deprecated internal runners | **Rejected** — fails D1, D3 |
| **Option 1: Pin `3.6.8` + External `n8n-runners` + Two-Hop** | 6-service Compose (`n8n-runners` on `rkb_internal`), `/etc/n8n-task-runners.json`, `compose-env.test.ts` updated, two-hop runbook | Eliminates skew, isolates JS Code nodes, preserves `rkb_internal` & SQLite WAL | Adds 1 container; updates 5->6 service assertions | **Accepted** — satisfies D1, D3, D5 |
| **Option 2: Pin `2.50.16` with Internal Runners** | Upgrade to `2.x` only without `n8n-runners` | Keeps 5 services | Retains deprecated `internal` mode; defers `3.6.8` target | **Rejected** — fails D1, D3 |

- **Decision Outcome & Consequences:**
  - *Positive:* Zero `:latest` drift, isolated JS task runner process with explicit builtin allowlist, `0600` settings permission enforcement, and deterministic pre-hop volume recovery.
  - *Negative / Debt:* Requires `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars) in `.env.prod` and `.env.preprod`, and updates `VALID_SERVICES` in `scripts/prod.sh` / `scripts/preprod.sh` plus `tests/prod/compose-env.test.ts` (5 -> 6 services).
  - *Reversibility / One-Way Door Classification:* Compose & script changes are reversible via `git restore`; the `2.50.16 -> 3.6.8` database migration is **One-Way** and reversible only via stopped-container `.n8n` volume restore + matching `N8N_ENCRYPTION_KEY`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path (Preprod-First Two-Hop):**
  1. **Repo Contract Cutover:** Land `n8n/n8n-task-runners.json`, `.env.{prod,preprod}.example` (`N8N_RUNNERS_AUTH_TOKEN`), `docker-compose.{prod,preprod}.yml` (`3.6.8` + `n8n-runners`), `scripts/{prod,preprod}.sh`, `tests/prod/compose-env.test.ts`, and `docs/runbooks/n8n-upgrade-v3.md`.
  2. **Preprod Hop 1 (`-> 2.50.16`):** Stop `preprod` `n8n`/`n8n-runners`, back up `rkb_preprod_n8n_data` + `N8N_ENCRYPTION_KEY` (or `preprod.sh reset` if `:latest` already corrupted `preprod` to `3.x`, then seed from `prod` backup if testing migration), boot `n8nio/n8n:2.50.16` + `n8nio/runners:2.50.16`, and inspect `Settings > Migration Report`.
  3. **Preprod Hop 2 (`2.50.16 -> 3.6.8`):** Stop `n8n`/`n8n-runners`, take stopped-container backup, boot `3.6.8` + `n8n-runners:3.6.8`, run L4 / smoke tests (`wf01`..`wf08` Code nodes using `crypto`/`net`/`zlib`).
  4. **Prod Hop 1 (`1.85.4 -> 2.50.16`):** Stop `prod` `n8n`, run `prod-backup.sh` + archive `N8N_ENCRYPTION_KEY`, temporarily set `2.50.16` tag, boot, verify `Settings > Migration Report` has zero unresolved blockers.
  5. **Prod Hop 2 (`2.50.16 -> 3.6.8`):** Stop `prod` `n8n`/`n8n-runners`, take pre-3.x stopped-container backup, deploy `3.6.8` Compose manifest, and verify `./scripts/prod-smoke.sh` + `healthz`.
- **Rollback Path:**
  - *Before `3.6.8` boot:* Revert Compose image tag to `1.85.4`, restore pre-hop `rkb_prod_n8n_data` tarball + `N8N_ENCRYPTION_KEY`, and `prod.sh up`.
  - *After `3.6.8` boot (One-Way):* Stop `n8n` and `n8n-runners`, wipe mutated `rkb_prod_n8n_data`, extract pre-hop `2.50.16` or `1.85.4` tarball, confirm `N8N_ENCRYPTION_KEY` matches, restore Compose manifest, and start stack.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Parity |
| :--- | :--- | :--- | :--- | :--- |
| `n8n:5678/healthz` | Internal / Edge | HTTP GET (`rkb_internal`) | `3s` / `5 retries` | Stateless health probe |
| `n8n:5679` (Task Broker) | Internal (`rkb_internal`) | WebSocket/HTTP + `N8N_RUNNERS_AUTH_TOKEN` | `N8N_RUNNERS_TASK_TIMEOUT=60` | Per-execution task ID |
| `n8n-runners:5680/healthz` | Internal (`rkb_internal`) | HTTP GET (`127.0.0.1:5680`) | `3s` / `5 retries` | Stateless runner probe |
| `tests/prod/compose-env.test.ts` | L0 Gate | `docker compose config --format json` | `< 5 s` | Deterministic 6-service check |

- **Environment Variable Contract (`services.n8n` in `prod` & `preprod`):**
  - `image: n8nio/n8n:3.6.8`
  - `N8N_RUNNERS_MODE=external`
  - `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`
  - `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}`
  - `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, `N8N_RUNNERS_MAX_CONCURRENCY=5`
  - `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`
  - `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`
  - `DB_SQLITE_POOL_SIZE=2`
  - Remove deprecated `N8N_RUNNERS_ENABLED=true` and `NODE_FUNCTION_ALLOW_BUILTIN` from `services.n8n.environment`.
- **Environment Variable & Mount Contract (`services.n8n-runners` in `prod` & `preprod`):**
  - `image: n8nio/runners:3.6.8`
  - `N8N_RUNNERS_TASK_BROKER_URI=http://n8n:5679`
  - `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}`
  - `N8N_RUNNERS_MAX_CONCURRENCY=5`, `N8N_RUNNERS_TASK_TIMEOUT=60`
  - Volume: `./n8n/n8n-task-runners.json:/etc/n8n-task-runners.json:ro`
  - Networks: `rkb_internal` only (zero public egress, zero host ports)
  - `depends_on`: `n8n: condition: service_healthy`
- **Contract Stability:** `tests/prod/compose-env.test.ts` MUST assert `Object.keys(cfg.services).sort()` equals `["bot", "cloudflared", "hermes", "n8n", "n8n-runners", "redis"]`, all 6 services define `healthcheck` and zero `ports`, and `n8n.image` / `n8n-runners.image` share exact `3.6.8` semver parity across `prod` and `preprod`.

### 3.2 Persistence, Cache & Lock Contracts

- **SQLite (`sqlite-pooled` WAL):** `rkb_prod_n8n_data:/home/node/.n8n` and `rkb_preprod_n8n_data:/home/node/.n8n` use n8n's default `sqlite-pooled` WAL mode with `DB_SQLITE_POOL_SIZE=2`.
- **Stopped-Container Consistency Rule:** `n8n` and `n8n-runners` MUST be stopped (`docker compose stop n8n n8n-runners`) before archiving or restoring `/var/lib/docker/volumes/rkb-*_n8n_data/_data` so `-wal` and `-shm` files are cleanly checkpointed.
- **Encryption Key Pairing:** Every `.n8n` volume backup MUST record or pair the corresponding `N8N_ENCRYPTION_KEY`; restoring a volume without its matching key renders stored credentials unreadable.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> V1Pinned: Baseline 1.85.4
    state TwoHopUpgrade {
        [*] --> BackupHop1: Stop n8n + Backup Volume & Key
        BackupHop1 --> V2Staging: Boot 2.50.16 + Runners
        V2Staging --> ReportVerified: Migration Report Clean
        ReportVerified --> BackupHop2: Stop 2.50.16 + Backup Volume & Key
        BackupHop2 --> V3Active: Boot 3.6.8 + n8n-runners:3.6.8
    }
    V1Pinned --> TwoHopUpgrade: Preprod Gate Passed
    V2Staging --> RolledBack: Blocker in Migration Report
    V3Active --> RolledBack: Smoke Gate Failed (Restore Pre-Hop Tarball)
    V3Active --> [*]
    RolledBack --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `V1Pinned -> BackupHop1` | `START_UPGRADE` | `preprod` `3.6.8` smoke passed; `n8n` stopped | `BackupHop1` | Archive `.n8n` volume + `N8N_ENCRYPTION_KEY` |
| `BackupHop1 -> V2Staging` | `BOOT_V2` | Backup tarball checksum verified | `V2Staging` | Start `n8nio/n8n:2.50.16` |
| `V2Staging -> ReportVerified` | `CHECK_REPORT` | `Settings > Migration Report` has 0 blockers | `ReportVerified` | Record report sign-off |
| `ReportVerified -> BackupHop2` | `PREPARE_V3` | `n8n` stopped cleanly | `BackupHop2` | Archive `2.50.16` `.n8n` volume |
| `BackupHop2 -> V3Active` | `BOOT_V3` | Backup verified; `N8N_RUNNERS_AUTH_TOKEN` set | `V3Active` | Start `n8n:3.6.8` + `n8n-runners:3.6.8` |
| `V2Staging/V3Active -> RolledBack` | `ABORT_RESTORE` | Healthcheck/smoke failure or report blocker | `RolledBack` | Restore pre-hop `.n8n` tarball + revert tag |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/n8n-task-runners.json",
  "title": "N8nTaskRunnersConfig",
  "$defs": {
    "RunnerEntry": {
      "type": "object",
      "properties": {
        "runner-type": { "type": "string", "enum": ["javascript", "python"] },
        "env-overrides": {
          "type": "object",
          "properties": {
            "NODE_FUNCTION_ALLOW_BUILTIN": { "type": "string", "minLength": 1 },
            "NODE_FUNCTION_ALLOW_EXTERNAL": { "type": "string" }
          },
          "unevaluatedProperties": false
        }
      },
      "required": ["runner-type", "env-overrides"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "task-runners": {
      "type": "array",
      "minItems": 1,
      "items": { "$ref": "#/$defs/RunnerEntry" }
    }
  },
  "required": ["task-runners"],
  "unevaluatedProperties": false
}
```

```typescript
export interface TaskRunnerEnvOverrides {
  readonly NODE_FUNCTION_ALLOW_BUILTIN?: string;
  readonly NODE_FUNCTION_ALLOW_EXTERNAL?: string;
}

export interface TaskRunnerEntry {
  readonly "runner-type": "javascript" | "python";
  readonly "env-overrides": TaskRunnerEnvOverrides;
}

export interface N8nTaskRunnersConfig {
  readonly "task-runners": readonly TaskRunnerEntry[];
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `n8n` -> `n8n-runners` | `N8N_RUNNERS_AUTH_TOKEN` mismatch or missing | Runner fails auth to `:5679`; Code nodes time out | Runner logs `401` / `healthcheck` fails | Fail closed at `prod.sh preflight` if token missing or `< 16` chars |
| `n8n-runners` Config | `/etc/n8n-task-runners.json` missing `crypto`/`net`/`zlib` | Workflow Code nodes throw `Module not allowed` | L2 workflow execution error | Contract test asserts exact `NODE_FUNCTION_ALLOW_BUILTIN` string in `n8n/n8n-task-runners.json` |
| `n8n` Settings File | `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true` permission warning | Startup warning if `/home/node/.n8n/config` is not `0600` | `n8n` startup logs | Preprod boot verifies `0600` on `.n8n/config` prior to prod hop |
| `n8n` `3.x` DB Migration | Direct `1.85.4 -> 3.6.8` or failed `3.x` schema upgrade | Corrupted SQLite DB; downgrade fails | `n8n` fails startup | Enforce two-hop (`2.50.16` + Migration Report) & stopped-container volume restore |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_COMPOSE_PARITY_DRIFT` | `500` | No (`4xx`/`5xx` config) | Safe; caught offline in `L0` | Align `prod` and `preprod` Compose tags to `3.6.8` |
| `RKB_RUNNER_AUTH_INVALID` | `401` | No (`4xx`) | Safe; no execution started | Verify `N8N_RUNNERS_AUTH_TOKEN` parity across `n8n` & `n8n-runners` |
| `RKB_RUNNER_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe if `idemp:tg:{update_id}` held | Wait for `n8n-runners` `service_healthy` or restart sidecar |
| `RKB_BACKUP_REQUIRED` | `412` | No (`4xx`) | Safe; blocks upgrade before mutation | Execute stopped-container `.n8n` backup before proceeding |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | `cloudflared` -> `n8n` | HTTPS webhook ingress (`:5678`) | Direct access to `:5679` broker or `:5680` runner |
| `TZ_EDGE -> TZ_INTERNAL` | `n8n` -> `n8n-runners` | Authenticated task dispatch (`:5679`) via `N8N_RUNNERS_AUTH_TOKEN` | Unauthenticated runner registration; `n8n-runners` public egress |
| `TZ_INTERNAL -> Host` | `n8n-runners` | Read-only `/etc/n8n-task-runners.json`; `crypto,net,zlib` builtins | Host filesystem writes, `ExecuteCommand`, `LocalFileTrigger`, `process.env` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Rogue container registers with `n8n` task broker `:5679` | `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars) + `rkb_internal` isolation | `compose-env.test.ts` + `prod.sh preflight` |
| **Tampering** | Code node mutates runner config or host files | Mount `n8n-task-runners.json` `:ro`; `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true` | `docker compose config --format json` |
| **Repudiation** | Unattributed upgrade hop or missing backup provenance | Preprod-first runbook logs checksums & Migration Report status | `docs/runbooks/n8n-upgrade-v3.md` |
| **Info Disclosure** | `N8N_RUNNERS_AUTH_TOKEN` or `N8N_ENCRYPTION_KEY` committed | `.gitignore` excludes `.env.*`; templates use placeholders only | `test_lockdown_config.py` + `compose-env.test.ts` |
| **Denial of Service** | Unbounded runner concurrency exhausts EC2 RAM | `N8N_RUNNERS_MAX_CONCURRENCY=5`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `deploy.resources.limits` | `docker compose config --format json` |
| **Elevation of Privilege** | JS Code node escapes into main `n8n` process | `N8N_RUNNERS_MODE=external` isolates JS execution in `n8n-runners` on `rkb_internal` | `compose-env.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `scripts/prod.sh` and `scripts/preprod.sh` MUST never log `N8N_RUNNERS_AUTH_TOKEN` or `N8N_ENCRYPTION_KEY`.
- **Rollback Triggers:**
  - Halt upgrade immediately if `Settings > Migration Report` at `2.50.16` flags unresolved breaking items, if `n8n-runners` fails `healthcheck`, or if `./scripts/prod-smoke.sh` fails after `3.6.8` boot.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Compose 6-service schema, `:3.6.8` parity, `n8n-task-runners.json` | Offline (`bun test`) | `bun test tests/prod/compose-env.test.ts` |
| `L1` | `prod.sh` / `preprod.sh` `VALID_SERVICES` & env preflight | Offline (`bun test` / `shellcheck`) | `mise run lint:code` + `bun test tests/prod/` |
| `L2` | Python lockdown parity (`test_lockdown_config.py`) | Offline (`pytest`) | `mise run test:python` |
| `L4` | Preprod live `2.50.16 -> 3.6.8` & Code node execution | `preprod` Compose stack | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | Both `docker-compose.prod.yml` and `docker-compose.preprod.yml` MUST pin `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8` (zero `:latest`). | `L0` (`compose-env.test.ts`) | `TKT-001` |
| **INV-02** | `n8n` MUST run with `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_RUNNERS_AUTH_TOKEN`, `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`. | `L0` (`compose-env.test.ts`) | `TKT-001` |
| **INV-03** | `n8n-runners` MUST sit exclusively on `rkb_internal` with zero host ports, define a `healthcheck`, and mount `n8n/n8n-task-runners.json` `:ro` allowlisting `crypto,net,zlib,node:crypto,node:net,node:zlib`. | `L0` (`compose-env.test.ts`) | `TKT-001` |
| **INV-04** | `scripts/prod.sh` and `scripts/preprod.sh` MUST include `n8n-runners` in `VALID_SERVICES` and validate `N8N_RUNNERS_AUTH_TOKEN` in preflight. | `L1` (`lint:code` + `tests/prod/`) | `TKT-002` |
| **INV-05** | Production upgrade MUST follow `preprod`-first two-hop (`1.85.4 -> 2.50.16` [Migration Report] -> `3.6.8`) with stopped-container `.n8n` volume + `N8N_ENCRYPTION_KEY` backup before each hop. | `L4` (`docs/runbooks/n8n-upgrade-v3.md`) | `TKT-002` |
