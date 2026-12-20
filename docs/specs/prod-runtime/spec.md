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
  - TECH-071-compose-hermes-timeout-90s-headroom.md
  - TECH-075-prod-n8n-v3-external-runners-and-two-hop-upgrade.md
status: living
author: architect
created_date: 2026-12-08
updated_date: 2026-12-19
version: 1.0.3
verified_commit: f6460d1f601a15f01e0be62f7ef566ff0743f885
last_updated: 2026-12-20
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
Provision and harden the production and pre-production container runtime for `rkb-chatbot` on AWS EC2 behind Cloudflare Zero Trust Tunnel ingress, pinned `n8n` `3.6.8` with isolated external task runners, automated stopped-container backups, and fail-closed contract verification gates.

### Problem Statement
- **Trigger**: Production currently pins `n8n` at `1.85.4` (1.x EOL Jan 31, 2027) with deprecated internal task runners, while pre-production tracks unpinned `latest` (which drifted to `3.x`), creating environment skew and risking unsafe `1.x -> 3.x` database jumps.
- **Current Behavior**: Compose manifests define a 5-service stack with `N8N_RUNNERS_ENABLED=true` inside the main `n8n` container, `preprod` has no semver pin, and Compose contract tests reject a 6th `n8n-runners` service.
- **Impact**: `preprod` cannot faithfully validate `prod` upgrades, internal task runners face deprecation removal, and an unguarded `1.x -> 3.x` jump risks irreversible SQLite schema corruption.

### Proposed Solution
Extend `prod-runtime` (`v1.0.2 -> v1.1.0`) via `TECH-075` to pin `n8n` and `n8n-runners` at `3.6.8` across both `prod` and `preprod`, isolate JavaScript Code node execution into an external `n8n-runners` sidecar on `rkb_internal` with an explicit builtin allowlist and shared auth token, enforce `0600` settings permissions and `sqlite-pooled` WAL configuration, update the 6-service Compose contract and operational scripts, and mandate a `preprod`-first two-hop upgrade (`1.85.4 -> 2.50.16` Migration Report -> `3.6.8`) with stopped-container backups before each hop.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Pinned `3.6.8` Parity & External Task Runner Isolation
- **Actor**: `Platform Operator` / `ProdContainerStack`
- **Why this priority**: Eliminates `preprod`/`prod` image skew and replaces deprecated internal runners with isolated external runners before `1.x` EOL.
- **Independent Test**: Verify via offline Compose contract and schema validation suites without booting live containers.
- **Acceptance Scenarios**:
  1. **Given** `prod` and `preprod` Compose manifests, **When** parsed via `docker compose config --format json`, **Then** both define 6 services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`), zero host ports, 6 healthchecks, and exact `3.6.8` tags for `n8n` and `n8n-runners`.
  2. **Given** the `n8n-runners` service, **When** its environment and network bindings are inspected, **Then** it attaches only to `rkb_internal`, authenticates to `http://n8n:5679` via `N8N_RUNNERS_AUTH_TOKEN`, and mounts the read-only task-runner allowlist config.
  3. **Given** an omitted or short `N8N_RUNNERS_AUTH_TOKEN`, **When** operational preflight runs, **Then** preflight fails closed without starting the stack.

### Story 2 (P2): Preprod-First Two-Hop Upgrade & Stopped-Container Backup
- **Actor**: `Platform Operator`
- **Why this priority**: `n8n` `3.x` database migration is one-way and direct `1.x -> 3.x` jumps are unsupported.
- **Independent Test**: Verify via the two-hop upgrade runbook checklist and backup script tests (`L1`/`L4`).
- **Acceptance Scenarios**:
  1. **Given** a `1.85.4` `.n8n` volume, **When** upgrading to `3.6.8`, **Then** the operator stops `n8n`, backs up the `.n8n` volume and `N8N_ENCRYPTION_KEY`, hops to `2.50.16` to verify `Settings > Migration Report`, takes a second stopped-container backup, and only then boots `3.6.8`.
  2. **Given** a smoke-gate failure after `3.6.8` boot, **When** rollback executes, **Then** the operator restores the pre-hop `.n8n` volume tarball and matching `N8N_ENCRYPTION_KEY` rather than downgrading the container image tag alone.

### Edge Cases & Unwanted Behavior
- **Profile Drift**: Updating `prod` without aligning `preprod` to `3.6.8` reintroduces `:latest` skew.
- **Builtin Module Denial**: Omitting `crypto,net,zlib,node:crypto,node:net,node:zlib` from `/etc/n8n-task-runners.json` `env-overrides` breaks workflow Code nodes in external runner mode.
- **Hot SQLite Copy**: Archiving `.n8n` while `n8n` is running risks `-wal`/`-shm` divergence; stopping `n8n` and `n8n-runners` first is mandatory.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: [REQ-001] Pinned 6-Service Compose Topology & n8n v3 Security Env (`TECH-048`, `TECH-075`)
While `prod` or `preprod` Compose stacks are configured, they SHALL define 6 healthchecked services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`), pin `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8`, and set `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, and `DB_SQLITE_POOL_SIZE=2`.

#### Scenario: Compose profiles enforce 6-service topology and n8n 3.6.8 external runner env
```gherkin
Scenario Outline: Compose profiles enforce 6-service topology and n8n 3.6.8 external runner env
  Given the "<profile>" Compose manifest is parsed
  When the services and n8n environment are inspected
  Then the sorted service list equals "bot,cloudflared,hermes,n8n,n8n-runners,redis"
  And n8n.image equals "n8nio/n8n:3.6.8" and n8n-runners.image equals "n8nio/runners:3.6.8"
  And N8N_RUNNERS_MODE equals "external" and N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS equals "true"

  Examples:
    | profile |
    | prod    |
    | preprod |
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `ProdContainerStack` | `prod-compose-stack` | `preflight -> booting -> healthy \| degraded` | 6 services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`); zero host ports; `n8n:3.6.8` & `n8n-runners:3.6.8` parity across `prod` & `preprod`; `HERMES_TIMEOUT_MS=90000` across `prod`, `preprod`, `dev` |
| `N8nUpgradeHop` | `n8n-version-hop` | `v1_pinned -> backup_hop1 -> v2_staging -> report_verified -> backup_hop2 -> v3_active \| rolled_back` | No direct `1.x -> 3.x` jump; stopped-container `.n8n` volume + `N8N_ENCRYPTION_KEY` backup required before each hop |

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-005` | Compose `HERMES_TIMEOUT_MS` parity (`prod`, `preprod`, `dev`) | `90000` across all 3 profiles | `bun test tests/prod/compose-env.test.ts` |
| `SC-006` | 6-service topology & `3.6.8` parity (`prod`, `preprod`) | `6/6` services healthchecked, `:3.6.8` pinned | `bun test tests/prod/compose-env.test.ts` |
| `SC-007` | Operational script & lockdown template parity | `VALID_SERVICES` = 6; `N8N_RUNNERS_AUTH_TOKEN` validated | `mise run lint:code` + `mise run test:python` |
| `SC-008` | Preprod `3.6.8` external runner smoke & E2E | `100%` pass on `wf01`..`wf08` Code nodes | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `TECH-048`, `TECH-049`, `TECH-050`, `TECH-066`, `TECH-071` — prior production runtime contracts.
  - `TECH-075-prod-n8n-v3-external-runners-and-two-hop-upgrade.md` — `3.6.8` semver pinning, `n8n-runners` external sidecar on `rkb_internal`, `/etc/n8n-task-runners.json` allowlist, 6-service Compose/script contract, and `preprod`-first two-hop upgrade runbook.
- **Public-Seam Testing Decisions**:
  - Verify Compose topology, `3.6.8` parity, and `n8n-runners` isolation via `docker compose config --format json` in the existing production Compose contract suite (prior art: `tests/prod/compose-env.test.ts`) and Python lockdown parity tests (prior art: `hermes/tests/test_lockdown_config.py`).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `workflows/wf01`..`wf08` require no business-logic rewrites for `3.6.8` compatibility beyond external runner builtin allowlisting (`crypto`, `net`, `zlib`).
- `rkb_prod_n8n_data` remains on SQLite (`sqlite-pooled` WAL mode, `DB_SQLITE_POOL_SIZE=2`).

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`D1`, `D3`, `D5`) were settled during `/grilling` (`2026-12-19`).

### Out of Scope
- Direct `1.85.4 -> 3.6.8` upgrade without `2.50.16` `Settings > Migration Report`.
- Migrating `n8n` from SQLite to PostgreSQL.
- Rewriting `workflows/wf01`..`wf08` business logic unrelated to `3.x` compatibility.
