---
trigger: model_decision
description: "Enforce INV-RM-01 two-tier roadmap quarantine, pm write-authority lock, roadmap CLI gates, and architect escalation triggers."
---

# Roadmap Governance

This rule governs sprint roadmap authoring, `pm` write locks, wave scheduling, and architect escalation triggers in `rkb-chatbot`.

## Two-Tier Roadmap Quarantine (`INV-RM-01`)

Separate non-executable drafts from executable living roadmaps:

- **Staging Tier (Non-Executable)**: `.scratch/roadmaps/<slug>/` (`roadmap.draft.md`, `sprint-XX.draft.md`) must declare `status: draft` and `executable: false`. `planner` and `lead-orchestrator` must abort dispatch if `status !== "living"` or `executable !== true`.
- **Living Tier (Executable)**: `docs/roadmaps/<slug>/` (`roadmap.md`, `sprint-XX.md`) carries `status: living` and `executable: true`, promoted solely via `mise x bun -- .agents/scripts/roadmap/cli.ts graduate`.

## `pm` Write-Authority Lock

Restrict `pm` writes to `.scratch/roadmaps/**` and `docs/roadmaps/**` with `production_edits_allowed: false` and `ticket_authoring_authority: false`. `mise x bun -- .agents/scripts/sdd/cli.ts guard pre-tool` denies `pm` writes to `workflows/**`, `hermes/**`, `workers/**`, `scripts/**`, `issues/**`, and `tickets/**`.

## Dedicated Roadmap CLI (`graduate`, `parity`, `waves`)

Run all roadmap automation via `mise x bun -- .agents/scripts/roadmap/cli.ts <subcommand> --json` using `CliEnvelope<T>`:

- `graduate`: Promotes `.scratch/roadmaps/<slug>/` to `docs/roadmaps/<slug>/` only when every referenced `RKB-XXX` ticket has `ticket_role: implementation`, non-empty `approved_dossiers`, and zero DAG cycles.
- `parity`: Verifies alignment between `docs/roadmaps/<slug>/` and active `tickets/` and `issues/`.
- `waves`: Computes Kahn's topological sort and CPM metrics (`early_start`, `early_finish`, `late_start`, `late_finish`, `total_float`), enforces `max_concurrency <= 4`, rejects empty `scope_paths` on `implementation` tickets (`EMPTY_SCOPE_PATHS`, `exit_code: 1`), and enforces disjoint `scope_paths` across `workflows/`, `hermes/`, `workers/`, and `scripts/`.

## Architect Escalation Brief Triggers

`pm` must emit a `PM-TO-ARCHITECT ESCALATION BRIEF` and halt sprint graduation whenever a sprint modifies Redis keyspaces or Lua CAS scripts, Google Sheets schemas, `rkb_internal` (`172.28.10.0/24`) network topology, Pola A `< 50 ms` ingress paths, or Cloudflare Worker V8, QRIS, email, or PDF contracts.
