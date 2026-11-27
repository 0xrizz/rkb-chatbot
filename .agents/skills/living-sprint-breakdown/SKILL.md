---
name: living-sprint-breakdown
description: Use when graduating a staging roadmap to docs/roadmaps/<slug>/, resolving escalation_briefs for the 5 RKB triggers, or verifying roadmap-to-ticket parity.
---

# Living Sprint Breakdown

Resolve escalation briefs, graduate screened staging roadmaps from `.scratch/roadmaps/<slug>/` into `docs/roadmaps/<slug>/`, and enforce manifest-to-ticket parity.

Consult [references/escalation-briefs-and-parity.md](references/escalation-briefs-and-parity.md) for `escalation_briefs` frontmatter schemas, the `## PM-TO-ARCHITECT ESCALATION BRIEF` block, and the 7 coded `graduate.ts` / `parity.ts` error codes.

## Conditionals & Graduation Recipe

- **If** `mode get --json` is not `pm` -> run `bun run .agents/scripts/sdd/cli.ts mode set pm` before graduating.
- **If** any `escalation_briefs` entry in `sprint-XX.draft.md` has `status` other than `"resolved"` or an empty `resolution_dossier` -> halt graduation and escalate to `architect`.
- **If** `parity <slug> --json` reports `PARITY_DRIFT_DETECTED` or any error -> block `waves --roadmap <slug>` until drift is resolved.

Execute this positive graduation sequence:

```bash
bun run .agents/scripts/sdd/cli.ts mode set pm
bun run .agents/scripts/roadmap/cli.ts graduate <slug> --dry-run --json
bun run .agents/scripts/roadmap/cli.ts graduate <slug> --json
bun run .agents/scripts/roadmap/cli.ts parity <slug> --json
```

**Staging Deletion Side Effect (`graduate.ts:152`):** Successful `graduate <slug>` promotes `sprint-XX.md` and `roadmap.md` to `docs/roadmaps/<slug>/` (`status: living`, `executable: true`) and **deletes `.scratch/roadmaps/<slug>/`**. Keep any durable notes outside `.scratch/roadmaps/<slug>/` before graduating.

## Escalation Brief Requirements (`manifest.ts`)

Inspect `.scratch/roadmaps/<slug>/sprint-XX.draft.md` (never standalone YAML manifest files). Every triggered escalation brief MUST be resolved inside `sprint-XX.draft.md` using either:
1. Frontmatter `escalation_briefs` entry with `id`, `trigger` (one of the 5 `manifest.ts` IDs), `status: "resolved"`, and non-empty `resolution_dossier`; OR
2. An inline `## PM-TO-ARCHITECT ESCALATION BRIEF` markdown section containing `status: resolved`.

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "I will mark a standalone brief file as approved and graduate." | `manifest.ts` rejects standalone brief files and non-`resolved` statuses. Use `status: "resolved"` + `resolution_dossier` in `sprint-XX.draft.md`. |
| "I will skip `--dry-run` and run `graduate <slug>` directly." | `--dry-run --json` surfaces `UNRESOLVED_ESCALATION_BRIEF` and `MISSING_TICKET` before mutating directories. |
| "Graduation succeeded, so I will skip `parity <slug>` and run `waves`." | `parity <slug> --json` is mandatory to prove zero drift before `waves --roadmap`. |
| "I still need `.scratch/roadmaps/<slug>/` after graduation." | `graduate.ts:152` deletes `.scratch/roadmaps/<slug>/` on success; `docs/roadmaps/<slug>/` is the living source. |

## Red Flags

- Referencing standalone YAML manifest files or standalone brief files with non-`resolved` statuses.
- Omitting `resolution_dossier` on a resolved escalation brief.
- Dispatching `waves --roadmap <slug>` when `parity <slug>` has not passed.
