# Waves CPM, Lease Lifecycle, and Preflight Contract

Reference contract for `wave-collision-guard`. Load this document when partitioning colliding tickets, inspecting `blast_radius_warnings`, writing `preflight.md`, or managing `sdd/cli.ts` leases.

## CPM Wave Scheduling, Flags, and Errors

`roadmap/cli.ts waves` builds an acyclic DAG from `blocked_by` edges, computes critical-path priority, and packs ready tickets into waves up to `--max-concurrency 4`:

- `--strict-collisions`: Fails with `SCOPE_COLLISION` if two ready tickets share exact paths or overlapping glob prefixes.
- `--split-collisions` (default): Automatically defers lower-priority colliding tickets to subsequent waves.
- `EMPTY_SCOPE_PATHS`: Raised by `scope-guard.ts` when a ticket has an empty `scope_paths` array.
- `blast_radius_warnings`: Emitted when `graphify-out/graph.json` is present and a ticket's `scope_paths` touch high-centrality nodes.

## Controller Lockout Globs (`sdd/cli.ts`)

Protected runtime surfaces are locked for `architect` and `lead-orchestrator` modes:
- `workflows/**`
- `hermes/**`
- `workers/**`
- `scripts/**`

Only `implementer` or `patch-subagent` holding an active, unexpired `ExecutionLease` matching `scope_paths` may write to these surfaces.

## `lease set-phase` Behavior

`bun run .agents/scripts/sdd/cli.ts lease set-phase --lease <ticket-id> --phase <RED|GREEN|REFACTOR> [--skip-red-check] --json` matches `--lease` against `lease.ticket_id`. Transitioning `RED` -> `GREEN` without `--skip-red-check` runs `mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket <ticketId> --json`.

## `preflight.md` Report Schema

Write to `docs/roadmaps/<slug>/preflight.md` (roadmap) or `.scratch/<feature>/preflight.md` (single feature):

```markdown
# Wave Preflight Report

- Target: `<roadmap-or-feature-slug>`
- Parity Verified: `true`
- Max Concurrency: `4`

## Active Wave Tickets
| Ticket ID | Scope Paths | Lease Status |
| :--- | :--- | :--- |
| `RKB-02` | `src/a.ts`, `tests/a.test.ts` | `granted` |
```
