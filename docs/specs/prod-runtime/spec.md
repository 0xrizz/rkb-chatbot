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
status: living
author: architect
created_date: 2026-12-08
updated_date: 2026-12-10
version: 1.0.2
verified_commit: d505476fd04f8275d556ffa019719eb5033de075
last_updated: 2026-12-09
---
# Living Spec: Production Runtime, EC2 Hardening, and Cloudflare Edge Cutover

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/specs/prod-runtime/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/prod-runtime/spec.md` (`status: living`) via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature prod-runtime --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Provision and harden the production runtime for `rkb-chatbot` on AWS EC2 (`ap-southeast-2`, Ubuntu 24.04 LTS) behind Cloudflare Zero Trust Tunnel ingress, dedicated production Cloudflare Workers, and automated backup, alerting, and smoke-verification gates.

### Problem Statement
- **Trigger**: Live Telegram test on `2026-12-10` (`rkb:tg:7227123826:v5`) surfaced a `TimeoutError` (`latencyMs: 60001`) on `rkb-bot-prod` when a `40.2s` Hermes LLM call exceeded `run_budget_seconds: 38` and triggered a `20.3s` wrap-up call (`60.7s` total, finishing `715 ms` after `bot` aborted at `60,001 ms`).
- **Current Behavior**: Compose manifests (`docker-compose.prod.yml`, `docker-compose.preprod.yml`, `docker-compose.dev.yml`) and `tests/prod/compose-env.test.ts` enforce `HERMES_TIMEOUT_MS=60000` (`TECH-066`), leaving zero headroom when a single slow LLM call triggers Hermes's wrap-up turn.
- **Impact**: Legitimate Hermes consultation turns are aborted at `60,001 ms`, sending a generic timeout fallback menu to the user and incrementing `cb:failures:hermes`.

### Proposed Solution
Extend `prod-runtime` (`v1.0.1 -> v1.0.2`) via `TECH-071` to raise `HERMES_TIMEOUT_MS` from `60000` to `90000` in `docker-compose.prod.yml`, `docker-compose.preprod.yml`, `docker-compose.dev.yml`, and `tests/prod/compose-env.test.ts` (preserving `TECH-066` cross-profile parity) so `HERMES_TIMEOUT_MS` (`90000 ms`) strictly exceeds `run_budget_seconds: 28` (`hermes-nousresearch` `TECH-070`) + slow LLM call + wrap-up call.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Compose `HERMES_TIMEOUT_MS=90000` Headroom Parity Across All Profiles
- **Actor**: `Platform Operator` / `services.bot`
- **Why this priority**: Prevents `bot` `AbortSignal.timeout` from prematurely aborting Hermes turns when a slow LLM call triggers a wrap-up call.
- **Independent Test**: Verify via offline contract test `bun test tests/prod/compose-env.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** `docker-compose.prod.yml`, `docker-compose.preprod.yml`, and `docker-compose.dev.yml`, **When** `tests/prod/compose-env.test.ts` parses the Compose manifests, **Then** `bot` sets `HERMES_TIMEOUT_MS=90000` in all three profiles and avoids `60000`, `45000`, and `30000`.

### Edge Cases & Unwanted Behavior
- **Profile Drift**: Updating only `docker-compose.prod.yml` without aligning `preprod` and `dev` violates `TECH-066` parity invariant.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements
None.

## MODIFIED Requirements

### Requirement: [REQ-005] Compose `HERMES_TIMEOUT_MS` 90000ms Parity (`TECH-066`, `TECH-071`)
When any Compose runtime profile (`prod`, `preprod`, `dev`) configures the `bot` service environment, it SHALL set `HERMES_TIMEOUT_MS=90000` so the bot HTTP client timeout strictly exceeds Hermes's `run_budget_seconds: 28` + slow LLM call + wrap-up call budget.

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

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `ProdContainerStack` | `prod-compose-stack` | `preflight -> booting -> healthy \| degraded` | `redis` on `rkb_internal` only; zero published host ports; pinned `n8n` tag; `HERMES_TIMEOUT_MS=90000` across `prod`, `preprod`, `dev` |

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-005` | Compose `HERMES_TIMEOUT_MS` parity (`prod`, `preprod`, `dev`) | `90000` across all 3 profiles | `bun test tests/prod/compose-env.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-048`, `TECH-049`, `TECH-050`, `TECH-066` — prior production runtime contracts.
  - `dossiers/TECH-071-compose-hermes-timeout-90s-headroom.md` — raises `HERMES_TIMEOUT_MS` from `60000` to `90000` across `prod`, `preprod`, and `dev` Compose manifests and `tests/prod/compose-env.test.ts`.
- **Cross-Boundary Interactions**:
  - Coordinated with `hermes-nousresearch` `TECH-070` (`agent.run_budget_seconds: 28`); `bot/src/config.ts` and `bot/src/clients.ts` already honor `HERMES_TIMEOUT_MS` via `AbortSignal.timeout(config.hermesTimeoutMs)` with zero `bot/src/` changes.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `bot/src/**`, `workflows/**`, `workers/**`, `scripts/qa-live/**`, and `.env.prod.example` require no changes.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`Q1`–`Q3`) were settled during `/grilling` (`2026-12-10`).

### Out of Scope
- Modifying `bot/src/**`, `hermes/**`, `workflows/**`, `workers/**`, or `scripts/qa-live/**`.
