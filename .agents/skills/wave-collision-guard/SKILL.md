---
name: wave-collision-guard
description: Use when computing parallel execution waves, checking scope_paths collisions before subagent dispatch, or managing sdd/cli.ts lease grant, set-phase, and revoke locks.
---

# Wave Collision Guard

Compute collision-free parallel execution waves, enforce `parity` before roadmap wave planning, write `preflight.md` reports, and manage `sdd/cli.ts` execution leases on disjoint `scope_paths`.

Consult [references/waves-cpm-and-preflight-contract.md](references/waves-cpm-and-preflight-contract.md) for `waves` flags, coded errors (`SCOPE_COLLISION`, `EMPTY_SCOPE_PATHS`), `blast_radius_warnings`, and controller lockout globs.

## Mode & Hard Parity Gate

Activate `lead-orchestrator` mode before planning waves or granting leases:

```bash
bun run .agents/scripts/sdd/cli.ts mode set lead-orchestrator
```

- **If** targeting `--roadmap <slug>` -> run `parity <slug> --json` first; halt immediately if `parity` fails. `waves.ts:71` silently falls back to `.scratch/roadmaps/<slug>/` when `docs/roadmaps/<slug>/` is absent without checking `parity` or `status: living`, so `parity <slug> --json` is a mandatory pre-check.
- **If** `--strict-collisions` is passed and `scope_paths` overlap -> fail with `SCOPE_COLLISION`. (Default `--split-collisions` defers lower-priority colliding tickets to later waves.)
- **If** a ticket's `scope_paths` touch a One-Way Door glob -> pass `--one-way-door <glob,...>` to `lease grant`.
- **If** advancing `lease set-phase` from `RED` to `GREEN` -> run telemetry verification (`--skip-red-check` is used only when explicitly authorized).

```bash
bun run .agents/scripts/roadmap/cli.ts parity <slug> --json
bun run .agents/scripts/roadmap/cli.ts waves --roadmap <slug> --max-concurrency 4 --strict-collisions --json
bun run .agents/scripts/roadmap/cli.ts waves --feature <slug> --max-concurrency 4 --split-collisions --json
```

Never pass `--max-concurrency` greater than `4`.

## Canonical `preflight.md` & Lease Lifecycle

Write `preflight.md` to `docs/roadmaps/<slug>/preflight.md` for roadmap runs or `.scratch/<feature>/preflight.md` for single-feature runs (never `.scratch/roadmaps/<slug>/`, which `graduate.ts:152` deletes).

```bash
bun run .agents/scripts/sdd/cli.ts lease list --json
bun run .agents/scripts/sdd/cli.ts lease grant --role <implementer|patch-subagent> --ticket <id> --scope <glob,...> [--ttl <sec>] [--one-way-door <glob,...>] --json
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease <ticket-id> --phase <RED|GREEN|REFACTOR> [--skip-red-check] --json
bun run .agents/scripts/sdd/cli.ts lease revoke (--ticket <id> | --all) --json
```

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "I will run `waves --roadmap` directly without `parity`." | `waves.ts:71` silently falls back to `.scratch/roadmaps/`. Always run `parity <slug> --json` first. |
| "I will grant a lease with just `--ticket` and omit `--scope`." | `lease grant` requires `--role`, `--ticket`, and `--scope` to enforce disjoint write boundaries. |
| "I will write `preflight.md` in `.scratch/roadmaps/<slug>/`." | `graduate.ts:152` deletes `.scratch/roadmaps/<slug>/`. Use `docs/roadmaps/<slug>/preflight.md` or `.scratch/<feature>/preflight.md`. |
| "Subagent finished, so I will leave the lease active." | Always run `lease revoke --ticket <id>` upon completion so no stale lock blocks later waves. |

## Red Flags

- Running `waves --roadmap <slug>` without a passing `parity <slug> --json` check.
- Calling `lease grant` without `--role`, `--ticket`, and `--scope`, or omitting `lease revoke`.
- Writing `preflight.md` under `.scratch/roadmaps/<slug>/`.
