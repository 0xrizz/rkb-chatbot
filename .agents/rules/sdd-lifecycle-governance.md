---
trigger: model_decision
description: "Enforce INV-SDD-06 two-phase SDD gating, /grilling Shared Understanding gate, target CLI routing, and ExecutionLease controller lockout."
---

# SDD Lifecycle Governance

This rule governs Spec-Driven Development execution, pre-execution gates, target-repo CLI routing, and runtime write locks for `rkb-chatbot`.

## Two-Phase SDD Gating (`INV-SDD-06`)

Enforce strict segregation between Phase 1 (`issues/`) and Phase 2 (`tickets/`):

- `issues/` accepts only `ticket_role: architecture` or `ticket_role: research`. The `implementation` role and `verification_command` field are forbidden in `issues/`. Transitioning an issue to `status: resolved` requires a non-empty `approved_dossiers` array referencing accepted `TECH-XXX` dossiers.
- `tickets/` accepts only `ticket_role: implementation`. Every ticket body must include at least one Gherkin `Scenario:` or `Scenario Outline:` header and a non-empty `scope_paths` list.
- `frontier` blocks all `tickets/` until every file in `issues/` reaches `status: resolved`.

## Pre-Execution `/grilling` Gate

Run `/grilling` to resolve scope, invariants, and edge cases before any authoring begins. Obtain explicit user confirmation of the Shared Understanding before writing `spec.draft.md`, creating `issues/`, or dispatching subagents.

## Target CLI Routing and Dependency Isolation

Route target-repo SDD lifecycle operations and authoring workflows to target-local scripts and templates:

- `.agents/scripts/sdd/cli.ts` (`mise x bun -- .agents/scripts/sdd/cli.ts <subcommand> --json`) owns all target-repo SDD lifecycle operations: `validate`, `frontier`, `graduate`, `abort`, `lease` (`grant`, `revoke`, `list`, `set-phase`), `mode` (`set`, `get`), and `guard` (`pre-tool`, `post-tool`).
- Execution and verification workflows run via `.agents/scripts/roadmap/cli.ts`, `.agents/scripts/exec/cli.ts`, `.agents/scripts/tdd/cli.ts`, and `.agents/scripts/edge/cli.ts`, sharing contracts in `.agents/scripts/sdd/lib/` (`CliEnvelope<T>`, `CliError`, `Bun.YAML.parse`, and atomic `state.ts` writes using `.tmp.<pid>` plus `renameSync`).
- Agent-driven SDD authoring creates `spec.draft.md`, `spec.md`, `prd.md`, `issues/`, `dossiers/TECH-XXX.md`, and `tickets/` directly from `.agents/templates/sdd/`.
- Isolate all harness dependencies in `.agents/package.json` and `.mise.toml`. Keep `workers/package.json` and `hermes/pyproject.toml` free of agent tooling dependencies.
- Track target-repo cleanup (`ADV-RKB-01..03`) as Target-Repo Advisories outside harness authoring, and direct all agent workflows exclusively to `.agents/scripts/sdd/cli.ts`, `roadmap/cli.ts`, `exec/cli.ts`, `tdd/cli.ts`, and `.agents/templates/sdd/`.

## `ExecutionLease` and Controller Lockout

Protect runtime surfaces through `.agents/state.json`, which records `execution_posture.active_mode` and `execution_posture.active_leases`:

- `architect` and `lead-orchestrator` must never edit protected runtime surfaces (`workflows/**`, `hermes/**`, `workers/**`, `scripts/**`) directly.
- Only `implementer` or `patch-subagent` holding an active, unexpired `ExecutionLease` whose `scope_paths` matches the target path may write to protected surfaces, subject to `tdd_phase` and One-Way Door approval gates.
