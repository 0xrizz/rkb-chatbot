---
title: "Production Runtime, EC2 Hardening, and Cloudflare Edge Cutover Draft Specification"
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
status: living
author: architect
created_date: 2026-12-08
updated_date: 2026-12-09
version: 1.0.1
verified_commit: 86f249dcc07fff96df91eebd6dcd101a93153b2b
last_updated: 2026-12-09
---
# Living Spec: Production Runtime, EC2 Hardening, and Cloudflare Edge Cutover

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/prod-runtime/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/prod-runtime/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature prod-runtime --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Provision and harden the production runtime for `rkb-chatbot` on AWS EC2 (`ap-southeast-2`, Ubuntu 24.04 LTS) behind Cloudflare Zero Trust Tunnel ingress, dedicated production Cloudflare Workers, and automated backup, alerting, and smoke-verification gates.

### Problem Statement
- **Trigger**: Transitioning `rkb-chatbot` from local pre-production (`preprod-runtime`) to live customer traffic on the launched AWS EC2 `rkb-chatbot-prod` instance, plus post-`699dc6b` production forensic evidence (`2026-12-09`) where `HERMES_TIMEOUT_MS=45000` in Compose overrides caused `bot` to abort valid `45s–58s` Hermes turns (`TimeoutError`, `latencyMs: 45001`).
- **Current Behavior**: The base runtime established production compose topology, Cloudflare tunnel/Workers, and EC2 hardening, while Compose manifests (`prod`, `preprod`, `dev`) still inject `HERMES_TIMEOUT_MS=45000`—undercutting `bot/src/config.ts`'s `60000 ms` default and Hermes's `58 s` (`run_budget_seconds: 38` + `request_timeout_seconds: 20`) worst-case turn budget.
- **Impact**: Operators cannot deploy `rkb-chatbot` safely without risking polling-mode webhook drops, credential/env leakage, unrecovered state loss, or premature `45001 ms` `TimeoutError` aborts on legitimate Hermes consultation turns.

### Proposed Solution
Maintain the three coordinated production runtime layers (`TECH-048`, `TECH-049`, `TECH-050`) and align `HERMES_TIMEOUT_MS=60000` across the production, pre-production, and development Compose manifests (`TECH-066`) so container runtime environments honor the `60000 ms` bot timeout budget.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Isolated Production Container Stack & Strict Env Separation
- **Actor**: `Platform Operator`
- **Why this priority**: Production cannot boot safely until the container topology enforces `rkb_internal` isolation, webhook mode, pinned `n8n` image, ClassAI LLM routing, `HERMES_TIMEOUT_MS=60000` budget parity, and zero credential overlap with pre-production.
- **Independent Test**: Validate the production Compose manifest, environment contract, and lifecycle runner preflight checks offline via container lint and schema/preflight assertions without requiring live AWS EC2 access.
- **Acceptance Scenarios**:
  1. **Given** a production environment configuration with dedicated production Google Service Account and spreadsheet IDs, **When** the production lifecycle preflight validates required keys and mounts, **Then** the stack boots with `NODE_ENV=production`, `BOT_MODE=webhook`, `HERMES_TIMEOUT_MS=60000`, `ROUTER_MODEL=coding-china-auto`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, and zero `host.docker.internal` or `tg-mock` references.
  2. **Given** an incomplete environment file missing mandatory production keys or referencing staging credentials, **When** the production lifecycle runner starts, **Then** preflight fails closed before any container starts.
  3. **Given** the running production stack, **When** network bindings are inspected, **Then** Redis attaches exclusively to `rkb_internal` (`noeviction` + AOF) and zero internal ports (`3000`, `5678`, `6379`, `8642`) are published to the host.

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

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: Telegram webhook retries during container restarts are absorbed by `idemp:tg:{update_id}` (`SET ... NX EX 900`) in Redis AOF without duplicate Hermes turns.
- **Dependency Unavailability**: If ClassAI Router or Exa is unreachable, `hermes` degrades/times out within `run_budget_seconds: 38` + `request_timeout_seconds: 20` (`58 s`) while `bot` (`HERMES_TIMEOUT_MS=60000`) and circuit breaker (`cb:state:hermes`) protect Telegram Fast-ACK without prematurely aborting valid `45s–58s` turns.
- **Credential Cross-Contamination**: Preflight rejects configurations where `GOOGLE_SERVICE_ACCOUNT_FILE` points to staging or lacks `:ro` container mount.
- **Disk Exhaustion**: `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` paired with 14-day pruning and 7-day local backup rotation prevents `30 GiB gp3` EBS exhaustion.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Isolated Production Container Topology & Pinned Runtime
When the production stack boots, the container orchestrator SHALL run `redis` (`rkb_internal` only, `noeviction` + AOF), `hermes` (`rkb_internal` + `rkb_prod_egress`, ClassAI + Exa egress, zero `host.docker.internal`), pinned `n8n` (SQLite, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `:ro` prod SA mount), `bot` (`NODE_ENV=production`, `BOT_MODE=webhook`), and `cloudflared` with healthchecks on all five services and zero published host ports.

#### Scenario: Production compose topology enforces isolation and pinned runtime
```gherkin
Background:
  Given the production runtime specification is active
  And the production compose manifest is loaded

Scenario: Production compose topology enforces isolation and pinned runtime
  Given the production compose configuration is inspected
  When network attachments, port bindings, and service environment defaults are evaluated
  Then redis attaches exclusively to rkb_internal with maxmemory-policy noeviction and appendonly yes
  And zero host ports are published across all five services
  And n8n uses a pinned image tag with EXECUTIONS_DATA_SAVE_ON_SUCCESS set to none
  And bot sets NODE_ENV to production and BOT_MODE to webhook
  And all five services define healthcheck directives
```

### Requirement: [REQ-002] Production Environment Preflight & Strict Secret Separation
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
    | condition                   | error_code                |
    | missing_required_key        | PROD_ENV_MISSING_KEY      |
    | missing_google_sa_file      | PROD_SA_FILE_NOT_FOUND    |
    | staging_sa_path_referenced  | PROD_STAGING_LEAK_DETECTED|
    | invalid_router_model        | PROD_ROUTER_CONFIG_INVALID|
```

### Requirement: [REQ-003] Cloudflare Tunnel Ingress Split & Production Edge Workers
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

### Requirement: [REQ-004] EC2 Hardening, Automated Backup Rotation & Production Smoke Gate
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

### Requirement: [REQ-005] Compose `HERMES_TIMEOUT_MS` 60000ms Parity
When any Compose runtime profile (`prod`, `preprod`, `dev`) configures the `bot` service environment, it SHALL set `HERMES_TIMEOUT_MS=60000` so the bot HTTP client timeout exceeds Hermes's `58 s` worst-case single-turn budget (`run_budget_seconds: 38` + `request_timeout_seconds: 20`).

#### Scenario: Compose profiles enforce HERMES_TIMEOUT_MS=60000
```gherkin
Scenario Outline: Compose profiles enforce HERMES_TIMEOUT_MS=60000
  Given the "<profile>" Compose manifest is parsed
  When the bot service environment is inspected
  Then HERMES_TIMEOUT_MS equals "60000"

  Examples:
    | profile |
    | prod    |
    | preprod |
    | dev     |
```

## MODIFIED Requirements
None.

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `ProdContainerStack` | `prod-compose-stack` | `preflight -> booting -> healthy \| degraded` | `redis` on `rkb_internal` only; zero published host ports; pinned `n8n` tag; `HERMES_TIMEOUT_MS=60000` |
| `ProdEnvContract` | `prod-env-profile` | `unverified -> validated \| rejected` | Zero staging SA or spreadsheet IDs; `BOT_MODE=webhook` |
| `ProdEdgeIngress` | `rkb-production` | `configured -> active \| fail_closed` | `bot.* -> bot:3000`, `n8n.* -> n8n:5678`; EC2 ports `80`/`443` closed |
| `ProdBackupSnapshot` | `rkb-backup-{YYYYMMDD}` | `creating -> archived -> pruned \| alerted` | 7-day local retention; weekly EBS snapshot; alert `ADMIN_CHAT_ID` on error |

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
| `SC-005` | Compose `HERMES_TIMEOUT_MS` parity (`prod`, `preprod`, `dev`) | `60000` across all 3 profiles | `bun test tests/prod/compose-env.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-048-prod-container-topology-and-env.md` — Production Compose topology, pinned `n8n` SQLite, ClassAI + Exa routing, `.env.prod` separation, and lifecycle runner.
  - `dossiers/TECH-049-prod-cloudflare-tunnel-and-workers.md` — Cloudflare Tunnel `rkb-production` ingress split, DNS CNAMEs, custom-domain Workers, and Email Routing.
  - `dossiers/TECH-050-ec2-hardening-backup-and-smoke-gate.md` — EC2 VPS hardening (`ufw`, `4 GB` swap, Elastic IP, IMDSv2), daily/weekly backups, `ADMIN_CHAT_ID` alerting, and smoke gate.
  - `dossiers/TECH-066-compose-hermes-timeout-alignment.md` — Explicit `HERMES_TIMEOUT_MS=60000` alignment across `prod`, `preprod`, and `dev` Compose manifests to match `bot` default and exceed Hermes's `58 s` budget.

## Implementation Decisions

- **Separate Production Stack**: Production uses its own Compose definition, environment template, and lifecycle runner rather than sharing pre-production defaults, ensuring `BOT_MODE=webhook`, `NODE_ENV=production`, pinned `n8n` image, and zero `host.docker.internal` or `tg-mock` coupling.
- **Explicit Compose Timeout Parity**: All three Compose manifests explicitly inject `HERMES_TIMEOUT_MS=60000` for `bot` rather than relying on an implicit code fallback or keeping `45000`, ensuring container inspection matches the `60000 ms` bot timeout contract (`58 s` Hermes worst-case < `60 s` bot abort).
- **SQLite with Scheduled Backups**: `n8n` remains on SQLite with `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` and 14-day pruning, paired with daily compressed local backups (7-day retention) and weekly EBS snapshots rather than introducing a separate PostgreSQL container.
- **Cloudflare Zero Trust Ingress Split**: All public HTTP/HTTPS traffic enters exclusively via the `rkb-production` Cloudflare Tunnel splitting `bot` and `n8n` hostnames, keeping EC2 Security Group ports `80` and `443` closed.
- **Strict Environment & GCP Separation**: Production uses a dedicated Google Service Account and dedicated production spreadsheets, enforced by preflight fail-closed checks.
- **Public-Seam Testing Decisions**: Verify external behavior at public boundaries: Compose/env preflight CLI exit codes and `docker compose config --format json` assertions, Worker HTTP endpoints under Miniflare, backup/prune CLI behavior on temporary directories, and non-destructive smoke-gate HTTP/Redis probes.
  - **Prior Art**: `docs/specs/preprod-runtime/spec.md`, `tests/prod/compose-env.test.ts`, and `tests/e2e/rkb-preprod-e2e.test.ts` (live E2E and pre-production SLA gate patterns); Worker Miniflare tests under `workers/`.

- **Related Living Specifications**:
  - [preprod-runtime](../../docs/specs/preprod-runtime/spec.md)
  - [bot-telegram](../../docs/specs/bot-telegram/spec.md)
  - [dynamic-qris](../../docs/specs/dynamic-qris/spec.md)
  - [pdf-compilation](../../docs/specs/pdf-compilation/spec.md)
  - [settlement-matching](../../docs/specs/settlement-matching/spec.md)
  - [multi-channel-delivery](../../docs/specs/multi-channel-delivery/spec.md)
  - [hermes-nousresearch](../../docs/specs/hermes-nousresearch/spec.md)

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- AWS EC2 instance `rkb-chatbot-prod` (`ap-southeast-2`, `c7i-flex.large`, Ubuntu 24.04 LTS, `30 GiB gp3` encrypted, termination protection ON, IMDSv2 only) is already launched and accessible to the operator via SSH.
- Cloudflare Tunnel `rkb-production` and zone `rkb-chatbot-hobby.my.id` (with Resend DKIM/SPF and Email Routing MX) already exist in the target Cloudflare account.

### Open Clarifications (Strictly <= 3 Markers)
None. All design-tree branches (`Q1`–`Q13` plus re-open `Q1`–`Q3`) were settled and confirmed during `/grilling`.

### Out of Scope
- Migrating `n8n` from SQLite to PostgreSQL or multi-node clustering.
- Changing business logic or payload contracts of existing domain specs (`bot-telegram`, `dynamic-qris`, `pdf-compilation`, `settlement-matching`, `multi-channel-delivery`, `hermes-nousresearch`).
- Live AWS EC2 SSH execution or Cloudflare production mutations during Phase 1/Phase 2 SDD authoring.

---

## Further Notes

- **One-Way Door Governance**: Production changes touching `docker-compose*.yml`, `workers/**`, `scripts/**`, or `workflows/**` require explicit `[One-Way Door]` approval on the Stage 4 `ExecutionLease` before implementation begins.
- **Cutover Sequence**: Operator executes EC2 VPS hardening (`TECH-050`) and `.env.prod` secret population (`TECH-048`) prior to Cloudflare Tunnel/Worker deployment (`TECH-049`), Compose `HERMES_TIMEOUT_MS=60000` rollout (`TECH-066`), and final smoke-gate sign-off.
