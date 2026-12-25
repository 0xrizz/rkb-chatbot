---
title: "Production Runtime, EC2 Hardening, and Cloudflare Edge Cutover"
feature_slug: prod-runtime
target: rkb-chatbot
tier: macro
bounded_context: prod-runtime
prd_ref: "PRD.md#us-01-prod-runtime"
approved_dossiers:
  - TECH-048-prod-container-topology-and-env.md
  - TECH-049-prod-cloudflare-tunnel-and-workers.md
  - TECH-050-ec2-hardening-backup-and-smoke-gate.md
  - TECH-066-compose-hermes-timeout-alignment.md
  - TECH-071-compose-hermes-timeout-90s-headroom.md
  - TECH-075-prod-n8n-v3-external-runners-and-two-hop-upgrade.md
status: living
author: architect
created_date: 2026-12-08
version: 1.1.0
verified_commit: f6460d1f601a15f01e0be62f7ef566ff0743f885
last_updated: 2026-12-25
---
# Living Spec: Production Runtime, EC2 Hardening, and Cloudflare Edge Cutover

## 1. Purpose & Problem Framing

### Capability Purpose
Provision and harden the production and pre-production container runtime for `rkb-chatbot` on AWS EC2 (`ap-southeast-2`, Ubuntu 24.04 LTS) behind Cloudflare Zero Trust Tunnel ingress, dedicated production Cloudflare Workers, pinned `n8n` `3.6.8` with isolated external task runners, aligned `HERMES_TIMEOUT_MS=90000` headroom, and automated backup, alerting, and smoke-verification gates.

### Problem Statement
- **Trigger**: Transitioning `rkb-chatbot` from local pre-production (`preprod-runtime`) to live customer traffic on AWS EC2 `rkb-chatbot-prod`, followed by live latency tuning (`TECH-066` -> `TECH-071`) and `n8n` `1.x` EOL remediation (`TECH-075`).
- **Resolved Risks & Drift**: Earlier runtime states risked polling-mode webhook drops, credential/env leakage, premature `45001 ms` / `60001 ms` `TimeoutError` aborts on multi-step Hermes turns, and environment skew between `prod` (`1.85.4`) and `preprod` (unpinned `latest`). Both `docker-compose.prod.yml` and `docker-compose.preprod.yml` now enforce the 6-service topology, pinned `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8`, `N8N_RUNNERS_MODE=external`, and `HERMES_TIMEOUT_MS=90000` (also matched in `docker-compose.dev.yml`).
- **Ongoing Invariant**: Operators must maintain zero host-port exposure, strict `.env.prod` separation, stopped-container `.n8n` volume backups before any database-migrating `n8n` hop (`1.85.4 -> 2.50.16` Migration Report -> `3.6.8`), and passing non-destructive smoke gates.

### Proposed Solution
Maintain the coordinated production runtime layers across `TECH-048`, `TECH-049`, `TECH-050`, `TECH-066`, `TECH-071`, and `TECH-075`: isolated 6-service Compose topology on `rkb_internal` with external `n8n-runners:3.6.8`, strict environment preflight separation, Cloudflare Tunnel split ingress and edge Workers, EC2 VPS hardening with 7-day stopped-container/volume backup rotation and `ADMIN_CHAT_ID` alerting, `HERMES_TIMEOUT_MS=90000` parity across `prod`/`preprod`/`dev`, and the `preprod`-first two-hop `n8n` upgrade protocol.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Isolated 6-Service Production Stack, Pinned `3.6.8` & External Task Runners
- **Actor**: `Platform Operator` / `ProdContainerStack`
- **Why this priority**: Production cannot boot safely until container topology enforces `rkb_internal` isolation, webhook mode, pinned `n8n` `3.6.8` parity with isolated external task runners, `HERMES_TIMEOUT_MS=90000` headroom, and zero credential overlap with pre-production.
- **Independent Test**: Validate the Compose manifests, environment contract, and lifecycle runner preflight checks offline via `docker compose config --format json` and contract tests without requiring live AWS EC2 access.
- **Acceptance Scenarios**:
  1. **Given** `prod` and `preprod` Compose manifests, **When** parsed via `docker compose config --format json`, **Then** both define 6 services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`), zero host ports, 6 healthchecks, `n8nio/n8n:3.6.8`, `n8nio/runners:3.6.8`, `N8N_RUNNERS_MODE=external`, and `HERMES_TIMEOUT_MS=90000`.
  2. **Given** an incomplete environment file missing mandatory production keys, short/missing `N8N_RUNNERS_AUTH_TOKEN`, or referencing staging credentials, **When** the production lifecycle runner starts, **Then** preflight fails closed before any container starts.
  3. **Given** the `n8n-runners` and `redis` services, **When** network bindings are inspected, **Then** both attach exclusively to `rkb_internal` (`redis` with `noeviction` + AOF; `n8n-runners` authenticating to `http://n8n:5679` with read-only `/etc/n8n-task-runners.json`), and zero internal ports (`3000`, `5678`, `6379`, `8642`) are published to the host.

### Story 2 (P2): Cloudflare Tunnel Ingress Split & Production Edge Workers
- **Actor**: `Cloudflare Edge / Webhook Client`
- **Why this priority**: Telegram webhooks, n8n settlement/checkout callbacks, QRIS generation, PDF invoice compilation, and ShopeePay email settlement ingest require deterministic production hostnames and secrets.
- **Independent Test**: Verify Worker configurations, health endpoints, and secret/auth fail-closed behavior via Worker unit/Miniflare tests and tunnel ingress contract validation.
- **Acceptance Scenarios**:
  1. **Given** the production Cloudflare Tunnel ingress rules on `rkb-production`, **When** inbound HTTPS requests arrive for `bot.rkb-chatbot-hobby.my.id` or `n8n.rkb-chatbot-hobby.my.id`, **Then** traffic routes strictly to `bot:3000` and `n8n:5678` respectively over the tunnel without opening host ports `80` or `443`.
  2. **Given** production Workers deployed on `qris.rkb-chatbot-hobby.my.id`, `pdf.rkb-chatbot-hobby.my.id`, and `settlement@rkb-chatbot-hobby.my.id`, **When** authenticated requests arrive, **Then** QRIS, PDF, and email-ingest Workers execute within V8 CPU budgets and forward settlement events to `n8n.rkb-chatbot-hobby.my.id`.
  3. **Given** an unauthenticated request lacking valid Worker or webhook secrets, **When** the edge endpoint receives it, **Then** it rejects with `401` or `403` without mutating state.

### Story 3 (P3): EC2 VPS Hardening, Automated Backups, Alerting & Smoke Gate
- **Actor**: `Release Evaluator / On-Call Admin`
- **Why this priority**: Sustains durability and operational visibility after cutover through OS-level hardening, 7-day local backup rotation, EBS snapshots, admin alerting, and repeatable smoke verification.
- **Independent Test**: Verify backup archive creation, retention pruning, alert payload formatting, and smoke-gate assertions against local/mocked targets or dry-run harnesses.
- **Acceptance Scenarios**:
  1. **Given** the daily backup job runs on the EC2 host, **When** Redis AOF, n8n SQLite state, and Hermes `SessionDB` are snapshotted, **Then** compressed archives are written with `0600` permissions and backups older than 7 days are pruned.
  2. **Given** a container healthcheck failure or backup failure occurs, **When** the health/backup monitor detects the non-zero state, **Then** a concise alert is dispatched to `ADMIN_CHAT_ID` without leaking secrets.
  3. **Given** a freshly booted production stack, **When** the production smoke gate runs, **Then** it verifies bot `/health`, Hermes `/health`, Redis `noeviction` + AOF, and edge Worker reachability without mutating production order state.

### Story 4 (P2): Preprod-First Two-Hop `n8n` Upgrade & Stopped-Container Backup
- **Actor**: `Platform Operator`
- **Why this priority**: `n8n` `3.x` database migration is one-way and direct `1.x -> 3.x` jumps are unsupported.
- **Independent Test**: Verify via the two-hop upgrade runbook checklist and backup script tests (`L1`/`L4`).
- **Acceptance Scenarios**:
  1. **Given** a `1.85.4` `.n8n` volume, **When** upgrading to `3.6.8`, **Then** the operator stops `n8n`, backs up the `.n8n` volume and `N8N_ENCRYPTION_KEY`, hops to `2.50.16` to verify `Settings > Migration Report`, takes a second stopped-container backup, and only then boots `3.6.8`.
  2. **Given** a smoke-gate failure after `3.6.8` boot, **When** rollback executes, **Then** the operator restores the pre-hop `.n8n` volume tarball and matching `N8N_ENCRYPTION_KEY` rather than downgrading the container image tag alone.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: Telegram webhook retries during container restarts are absorbed by `idemp:tg:{update_id}` (`SET ... NX EX 900`) in Redis AOF without duplicate Hermes turns.
- **Dependency Unavailability & Turn Latency**: If ClassAI Router or Exa is slow or unreachable, `bot` (`HERMES_TIMEOUT_MS=90000`) provides `30s` headroom above `60s` so slow LLM + wrap-up turns (`~40s + ~20s <= 65s`) complete without premature abort, while `cb:state:hermes` protects Telegram Fast-ACK on outages.
- **Credential Cross-Contamination**: Preflight rejects configurations where `GOOGLE_SERVICE_ACCOUNT_FILE` points to staging or lacks `:ro` container mount.
- **Disk Exhaustion**: `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` paired with 14-day pruning and 7-day local backup rotation prevents `30 GiB gp3` EBS exhaustion.
- **Profile Drift**: Updating `prod` without aligning `preprod` to `3.6.8` reintroduces `:latest` skew.
- **Builtin Module Denial**: Omitting `crypto,net,zlib,node:crypto,node:net,node:zlib` from `/etc/n8n-task-runners.json` `env-overrides` breaks workflow Code nodes in external runner mode.
- **Hot SQLite Copy**: Archiving `.n8n` while `n8n` is running risks `-wal`/`-shm` divergence; stopping `n8n` and `n8n-runners` first is mandatory.

---

## 3. Behavioral Requirements (OpenSpec + EARS + Gherkin)

## Core & Modified Requirements

### Requirement: [REQ-001] Pinned 6-Service Compose Topology & `n8n` v3 Security Env (`TECH-048`, `TECH-075`)
While `prod` or `preprod` Compose stacks are configured, they SHALL define 6 healthchecked services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`), zero published host ports, `redis` on `rkb_internal` only (`noeviction` + AOF), `bot` with `NODE_ENV=production` / `BOT_MODE=webhook` (prod), pinned `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8`, `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, and `DB_SQLITE_POOL_SIZE=2`.

#### Scenario: Compose profiles enforce 6-service topology and n8n 3.6.8 external runner env
```gherkin
Scenario Outline: Compose profiles enforce 6-service topology and n8n 3.6.8 external runner env
  Given the "<profile>" Compose manifest is parsed
  When the services and n8n environment are inspected
  Then the sorted service list equals "bot,cloudflared,hermes,n8n,n8n-runners,redis"
  And zero host ports are published across all six services
  And n8n.image equals "n8nio/n8n:3.6.8" and n8n-runners.image equals "n8nio/runners:3.6.8"
  And N8N_RUNNERS_MODE equals "external" and N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS equals "true"
  And redis attaches exclusively to rkb_internal with maxmemory-policy noeviction and appendonly yes

  Examples:
    | profile |
    | prod    |
    | preprod |
```

### Requirement: [REQ-002] Production Environment Preflight & Strict Secret Separation (`TECH-048`)
If any mandatory production environment key is missing, empty, or references staging credentials, then the production lifecycle runner SHALL abort startup before launching containers without mutating runtime state.

#### Scenario: Production preflight rejects missing keys or staging leakage
```gherkin
Scenario Outline: Production preflight rejects missing keys or staging leakage
  Given a production environment file with "<condition>"
  When the production lifecycle preflight runs
  Then the preflight exits with a non-zero code
  And an explicit diagnostic identifies "<error_code>"
  And no containers are started

  Examples:
    | condition                   | error_code                 |
    | missing_required_key        | PROD_ENV_MISSING_KEY       |
    | missing_google_sa_file      | PROD_SA_FILE_NOT_FOUND     |
    | staging_sa_path_referenced  | PROD_STAGING_LEAK_DETECTED |
    | invalid_router_model        | PROD_ROUTER_CONFIG_INVALID |
```

### Requirement: [REQ-003] Cloudflare Tunnel Ingress Split & Production Edge Workers (`TECH-049`)
When inbound HTTPS or Email Routing traffic targets production hostnames, the Cloudflare edge layer SHALL route `bot.rkb-chatbot-hobby.my.id` to `bot:3000`, `n8n.rkb-chatbot-hobby.my.id` to `n8n:5678`, and bind `qris.*`, `pdf.*`, and `settlement@rkb-chatbot-hobby.my.id` to their production Workers with fail-closed secret validation.

#### Scenario: Production tunnel ingress and Workers enforce domain routing and auth
```gherkin
Scenario: Production tunnel ingress and Workers enforce domain routing and auth
  Given the production Cloudflare Tunnel and Worker manifests are configured
  When ingress routing and Worker production bindings are validated
  Then bot.rkb-chatbot-hobby.my.id routes to http://bot:3000
  And n8n.rkb-chatbot-hobby.my.id routes to http://n8n:5678
  And rkb-qris-worker, rkb-pdf-worker, and rkb-email-ingest-worker bind production routes and secrets
  And unauthenticated Worker requests fail closed with HTTP 401 or 403
```

### Requirement: [REQ-004] EC2 Hardening, Automated Backup Rotation & Production Smoke Gate (`TECH-050`)
When the production backup and smoke automation executes on the EC2 host, the operations layer SHALL archive Redis AOF, n8n SQLite, and Hermes `SessionDB` with 7-day retention, alert `ADMIN_CHAT_ID` on failure, and verify end-to-end readiness via a non-destructive smoke gate.

#### Scenario: Daily backup rotation and production smoke gate verify operational readiness
```gherkin
Scenario: Daily backup rotation and production smoke gate verify operational readiness
  Given the EC2 host runtime volumes and production endpoints are active
  When the daily backup job and production smoke gate execute
  Then compressed archives for Redis, n8n, and Hermes are created and archives older than 7 days are pruned
  And any backup or healthcheck failure dispatches a redacted alert to ADMIN_CHAT_ID
  And the smoke gate confirms bot /health, hermes /health, Redis AOF/noeviction, and Worker /health without mutating orders
```

### Requirement: [REQ-005] Compose `HERMES_TIMEOUT_MS` 90000ms Headroom Parity (`TECH-066`, `TECH-071`)
When any Compose runtime profile (`prod`, `preprod`, `dev`) configures the `bot` service environment, it SHALL set `HERMES_TIMEOUT_MS=90000` (superseding the earlier `60000` value from `TECH-066`) so the bot HTTP client timeout strictly exceeds Hermes `run_budget_seconds: 28` plus slow LLM and wrap-up calls.

#### Scenario: Compose profiles enforce HERMES_TIMEOUT_MS=90000
```gherkin
Scenario Outline: Compose profiles enforce HERMES_TIMEOUT_MS=90000
  Given the "<profile>" Compose manifest is parsed
  When the bot service environment is inspected
  Then HERMES_TIMEOUT_MS equals "90000"

  Examples:
    | profile |
    | prod    |
    | preprod |
    | dev     |
```

### Requirement: [REQ-006] External Task Runner Sidecar & Builtin Allowlist (`TECH-075`)
When `prod` or `preprod` Compose stacks configure `n8n`, they SHALL run `n8n-runners` (`n8nio/runners:3.6.8`) on `rkb_internal` only with zero host ports, a healthcheck, `N8N_RUNNERS_AUTH_TOKEN`, and a read-only `/etc/n8n-task-runners.json` allowlisting `crypto,net,zlib,node:crypto,node:net,node:zlib`.

#### Scenario: External n8n-runners sidecar enforces isolation and builtin allowlist
```gherkin
Scenario: External n8n-runners sidecar enforces isolation and builtin allowlist
  Given the prod and preprod Compose manifests are parsed
  When the n8n-runners service and task-runner config are inspected
  Then n8n-runners uses image "n8nio/runners:3.6.8"
  And n8n-runners attaches exclusively to network "rkb_internal" with zero host ports
  And n8n-runners defines a healthcheck and mounts "/etc/n8n-task-runners.json" read-only
  And NODE_FUNCTION_ALLOW_BUILTIN equals "crypto,net,zlib,node:crypto,node:net,node:zlib"
```

### Requirement: [REQ-007] Preprod-First Two-Hop Migration & Stopped-Container Backup (`TECH-075`)
When upgrading `n8n` from `1.85.4` to `3.6.8`, the operator SHALL execute a `preprod`-first two-hop sequence (`1.85.4 -> 2.50.16` with `Settings > Migration Report` verification, then `2.50.16 -> 3.6.8`) and capture a stopped-container `.n8n` volume and `N8N_ENCRYPTION_KEY` backup before each hop.

#### Scenario: Two-hop upgrade enforces stopped-container backup and Migration Report gate
```gherkin
Scenario: Two-hop upgrade enforces stopped-container backup and Migration Report gate
  Given an instance running n8nio/n8n:1.85.4
  When the two-hop upgrade protocol executes
  Then n8n is stopped and the .n8n volume plus N8N_ENCRYPTION_KEY are backed up before booting 2.50.16
  And Settings > Migration Report is verified clean at 2.50.16 before stopping for a second backup
  And n8nio/n8n:3.6.8 boots only after preprod smoke verification passes
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `ProdContainerStack` | `prod-compose-stack` | `preflight -> booting -> healthy \| degraded` | 6 services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`); zero host ports; `n8n:3.6.8` & `n8n-runners:3.6.8` parity across `prod` & `preprod`; `HERMES_TIMEOUT_MS=90000` across `prod`, `preprod`, `dev` |
| `ProdEnvContract` | `prod-env-profile` | `unverified -> validated \| rejected` | Zero staging SA or spreadsheet IDs; `BOT_MODE=webhook`; `N8N_RUNNERS_AUTH_TOKEN` validated |
| `ProdEdgeIngress` | `rkb-production` | `configured -> active \| fail_closed` | `bot.* -> bot:3000`, `n8n.* -> n8n:5678`; EC2 ports `80`/`443` closed |
| `ProdBackupSnapshot` | `rkb-backup-{YYYYMMDD}` | `creating -> archived -> pruned \| alerted` | 7-day local retention; weekly EBS snapshot; alert `ADMIN_CHAT_ID` on error |
| `N8nUpgradeHop` | `n8n-version-hop` | `v1_pinned -> backup_hop1 -> v2_staging -> report_verified -> backup_hop2 -> v3_active \| rolled_back` | No direct `1.x -> 3.x` jump; stopped-container `.n8n` volume + `N8N_ENCRYPTION_KEY` backup required before each hop |

### State Transition Guardrails
- **Monotonic Transitions**: Failed preflight states SHALL NOT proceed to container startup.
- **Auditability**: Backup, alert, and smoke-gate runs MUST emit structured single-line status logs with redacted credentials.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Container & security static lint | `0` errors | Container lint + secret hygiene audit |
| `SC-002` | Production preflight & Worker contract tests | `100%` pass | Bun contract & Miniflare tests |
| `SC-003` | Production smoke gate (`bot`, `hermes`, `redis`, Workers) | `100%` healthy (`0` order mutations) | Non-destructive smoke gate |
| `SC-004` | Backup archive creation & 7-day retention | `3/3` stores archived, `>7d` pruned | Backup script dry-run / integration test |
| `SC-005` | Compose `HERMES_TIMEOUT_MS` parity (`prod`, `preprod`, `dev`) | `90000` across all 3 profiles | `bun test tests/prod/compose-env.test.ts` |
| `SC-006` | 6-service topology & `3.6.8` parity (`prod`, `preprod`) | `6/6` services healthchecked, `:3.6.8` pinned | `bun test tests/prod/compose-env.test.ts` |
| `SC-007` | Operational script & lockdown template parity | `VALID_SERVICES` = 6; `N8N_RUNNERS_AUTH_TOKEN` validated | `mise run lint:code` + `mise run test:python` |
| `SC-008` | Preprod `3.6.8` external runner smoke & E2E | `100%` pass on `wf01`..`wf08` Code nodes | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-048-prod-container-topology-and-env.md` — Production Compose topology, pinned `n8n` SQLite, ClassAI + Exa routing, `.env.prod` separation, and lifecycle runner.
  - `dossiers/TECH-049-prod-cloudflare-tunnel-and-workers.md` — Cloudflare Tunnel `rkb-production` ingress split, DNS CNAMEs, custom-domain Workers, and Email Routing.
  - `dossiers/TECH-050-ec2-hardening-backup-and-smoke-gate.md` — EC2 VPS hardening (`ufw`, `4 GB` swap, Elastic IP, IMDSv2), daily/weekly backups, `ADMIN_CHAT_ID` alerting, and smoke gate.
  - `dossiers/TECH-066-compose-hermes-timeout-alignment.md` — Initial explicit `HERMES_TIMEOUT_MS=60000` alignment across `prod`, `preprod`, and `dev` Compose manifests (value superseded by `TECH-071`).
  - `dossiers/TECH-071-compose-hermes-timeout-90s-headroom.md` — Raised `HERMES_TIMEOUT_MS=90000` across `prod`, `preprod`, and `dev` Compose manifests for `30s` headroom over `60s`.
  - `dossiers/TECH-075-prod-n8n-v3-external-runners-and-two-hop-upgrade.md` — `3.6.8` semver pinning, `n8n-runners` external sidecar on `rkb_internal`, `/etc/n8n-task-runners.json` allowlist, 6-service Compose/script contract, and `preprod`-first two-hop upgrade runbook.
- **Implementation Decisions**:
  - **Separate Production Stack**: Production uses its own Compose definition, environment template, and lifecycle runner (`BOT_MODE=webhook`, `NODE_ENV=production`, pinned `n8n:3.6.8` & `n8n-runners:3.6.8`, zero `host.docker.internal` or `tg-mock` coupling).
  - **Explicit Compose Timeout Parity**: All three Compose manifests explicitly inject `HERMES_TIMEOUT_MS=90000` for `bot`.
  - **SQLite with Scheduled Backups**: `n8n` remains on SQLite (`sqlite-pooled` WAL mode, `DB_SQLITE_POOL_SIZE=2`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, 14-day pruning), paired with daily compressed local backups (7-day retention) and weekly EBS snapshots.
  - **Cloudflare Zero Trust Ingress Split**: All public HTTP/HTTPS traffic enters exclusively via the `rkb-production` Cloudflare Tunnel splitting `bot` and `n8n` hostnames, keeping EC2 Security Group ports `80` and `443` closed.
  - **Strict Environment & GCP Separation**: Production uses a dedicated Google Service Account and dedicated production spreadsheets, enforced by preflight fail-closed checks.
- **Public-Seam Testing Decisions**:
  - Verify Compose topology, `3.6.8` parity, `HERMES_TIMEOUT_MS=90000`, and `n8n-runners` isolation via `docker compose config --format json` in `tests/prod/compose-env.test.ts` and Python lockdown parity tests in `hermes/tests/test_lockdown_config.py`.
  - Verify Worker HTTP endpoints under Miniflare, backup/prune CLI behavior on temporary directories, and non-destructive smoke-gate HTTP/Redis probes.
- **Related Living Specifications**:
  - [preprod-runtime](../preprod-runtime/spec.md)
  - [bot-telegram](../bot-telegram/spec.md)
  - [dynamic-qris](../dynamic-qris/spec.md)
  - [pdf-compilation](../pdf-compilation/spec.md)
  - [settlement-matching](../settlement-matching/spec.md)
  - [multi-channel-delivery](../multi-channel-delivery/spec.md)
  - [hermes-nousresearch](../hermes-nousresearch/spec.md)

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- AWS EC2 instance `rkb-chatbot-prod` (`ap-southeast-2`, `c7i-flex.large`, Ubuntu 24.04 LTS, `30 GiB gp3` encrypted, termination protection ON, IMDSv2 only) is already launched and accessible to the operator via SSH.
- Cloudflare Tunnel `rkb-production` and zone `rkb-chatbot-hobby.my.id` (with Resend DKIM/SPF and Email Routing MX) already exist in the target Cloudflare account.
- `workflows/wf01`..`wf08` require no business-logic rewrites for `3.6.8` compatibility beyond external runner builtin allowlisting (`crypto`, `net`, `zlib`).
- `rkb_prod_n8n_data` remains on SQLite (`sqlite-pooled` WAL mode, `DB_SQLITE_POOL_SIZE=2`).

### Open Clarifications
None. All design-tree decisions across `TECH-048`..`TECH-075` are resolved and accepted.

### Out of Scope
- Direct `1.85.4 -> 3.6.8` upgrade without `2.50.16` `Settings > Migration Report`.
- Migrating `n8n` from SQLite to PostgreSQL or multi-node clustering.
- Rewriting `workflows/wf01`..`wf08` business logic unrelated to `3.x` compatibility.
- Live AWS EC2 SSH execution or Cloudflare production mutations during offline SDD contract tests.
