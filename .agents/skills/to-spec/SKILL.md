---
name: to-spec
description: Use when synthesizing an approved Shared Understanding into spec.draft.md, TECH-XXX dossiers, and Phase 1 issues/ without further user interviews.
origin: inspired
inspired_by: "mattpocock/skills#to-spec"
---

# To Spec

Synthesize an approved Shared Understanding and Session Brain notes (`GRILL-*.md`, `RSH-*.md`) into `spec.draft.md`, `TECH-XXX` dossiers, and Phase 1 `issues/`. Do **not** interview the user during synthesis.

Consult [references/spec-and-dossier-contracts.md](references/spec-and-dossier-contracts.md) and `.agents/templates/sdd/` (`spec.draft.template.md`, `TECH-XXX.template.md`, `issue.template.md`) for synthesis templates and contracts.

## Conditionals & Seam Alignment

- **If** the user has not explicitly confirmed the Shared Understanding -> halt synthesis and return to `grilling`.
- **If** a new factual gap surfaces during synthesis -> route it to a fresh-context `research` subagent (`researcher` mode); never interview the user for codebase facts.
- **If** proposing test seams -> prefer existing seams over new ones, use the highest seam possible (the fewer seams across the codebase, the better — the ideal number is one), and check with the user that these seams match their expectations before finalizing `spec.draft.md`.
- **If** a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, or type shape) -> inline the trimmed decision-rich snippet in `## Implementation Decisions` and note that it came from a prototype.

## Synthesis Workflow

Execute under `architect` mode:

```bash
bun run .agents/scripts/sdd/cli.ts mode set architect
```

1. Confirm Shared Understanding approval and inspect domain terminology / ADRs.
2. Sketch the highest-level test seams and check with the user that these seams match their expectations.
3. Author `spec.draft.md` using `.agents/templates/sdd/spec.draft.template.md` and [references/spec-and-dossier-contracts.md](references/spec-and-dossier-contracts.md): omit specific file paths and raw code snippets from prose (Prototype Snippet predicate above applies). Test external behavior only, and cite **prior art** for the tests.
4. Author `dossiers/TECH-XXX-<topic>.md` using `.agents/templates/sdd/TECH-XXX.template.md` with OpenSpec contracts and normative invariants.
5. Author Phase 1 `issues/<ID>.md` using `.agents/templates/sdd/issue.template.md` and obeying `INV-SDD-06`.

## `INV-SDD-06` Phase 1 Segregation

Every file in `issues/` MUST satisfy:
- `ticket_role`: `architecture` or `research` (never `implementation`).
- `verification_command`: omitted completely.
- `approved_dossiers`: non-empty array of accepted `TECH-XXX` IDs before `status: resolved`.

Keep `macro` and `subfeature` workspaces free of `artifacts/`, and `macro` free of `tickets/`.

## Validation Gate

```bash
bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json
```

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "I will add `verification_command` to `issues/` so it is ready early." | `INV-SDD-06` forbids `verification_command` and `ticket_role: implementation` in `issues/`. |
| "Listing exact file paths in `## Implementation Decisions` helps the implementer." | File paths go stale fast. Keep prose architectural; inline only prototype state-machine/schema snippets. |
| "I will skip checking the seams with the user since they already confirmed grilling." | Seam alignment prevents testing internal details instead of the highest public seam. |
| "I will draft `spec.draft.md` now and get Shared Understanding confirmation later." | Synthesis without confirmed Shared Understanding encodes unverified assumptions. |

## Red Flags

- Authoring `spec.draft.md` before explicit Shared Understanding confirmation.
- Putting `ticket_role: implementation` or `verification_command` in `issues/`.
- Skipping the user seam-check or omitting `## Further Notes` and test prior art.
- Embedding raw implementation file paths in `## Implementation Decisions` prose.
