---
name: to-tickets
description: Use when decomposing accepted TECH-XXX dossiers and spec.draft.md into vertical tracer-bullet implementation tickets with Gherkin scenarios and disjoint scope_paths.
origin: inspired
inspired_by: "mattpocock/skills#to-tickets"
---

# To Tickets

Decompose accepted `TECH-XXX` dossiers and `spec.draft.md` into vertical **tracer-bullet** `tickets/` for Phase 2 execution. Run under `architect` mode (`mise x bun -- bun .agents/scripts/sdd/cli.ts mode set architect`).

Consult `.agents/templates/sdd/ticket.template.md` for the ticket template and [references/ticket-slicing-and-gherkin.md](references/ticket-slicing-and-gherkin.md) for Gherkin slicing, expand-migrate-contract, and disjoint `scope_paths` rules.

## Conditionals & Phase 1 Gate

- **If** any file in `issues/` is not `status: resolved` with non-empty `approved_dossiers` -> halt immediately; do not create `tickets/`.
- **If** prefactoring makes the target change easier ("Make the change easy, then make the easy change") -> create leading prefactoring slices first via `blocked_by`.
- **If** a change is a **wide refactor** (mechanical rename/retype fanning across many call sites) -> sequence as **expand -> migrate batches -> contract**. **If** migrate batches cannot stay green alone -> let them share an integration branch that all block a final integrate-and-verify ticket.
- **If** two ready tickets share overlapping `scope_paths` -> serialize them via `blocked_by` or split the shared file into a prerequisite slice.
- **If** a prototype produced a snippet encoding a state machine, reducer, schema, or type shape -> inline the trimmed snippet in the ticket body and note its prototype provenance; otherwise omit raw file paths and code snippets from prose (keep `scope_paths` in YAML frontmatter for `INV-SDD-06`).

## 4-Step Decomposition & Quiz Workflow

1. **Gather & Explore**: Read `spec.draft.md`, `dossiers/TECH-XXX-*.md`, domain glossary, and ADRs. Identify prefactoring opportunities ("Make the change easy, then make the easy change").
2. **Draft Vertical Slices**: Cut narrow, complete paths across schema, logic, seam, and tests sized for one fresh context window. Any prefactoring should be done first.
3. **Quiz the User (Mandatory Gate)**: Present the proposed breakdown as a numbered list showing **Title**, **Blocked by**, and **What it delivers**, then ask these 3 calibration questions and iterate until the user approves:
   - Does the granularity feel right (too coarse / too fine)?
   - Are the blocking edges correct: does each ticket only depend on tickets that genuinely gate it?
   - Should any tickets be merged or split further?
4. **Publish `tickets/`**: Write one file per ticket using `.agents/templates/sdd/ticket.template.md` (`ticket_role: implementation`, `scope_paths`, `blocked_by`, `verification_command`, Gherkin `Scenario:`). **Do NOT close or modify any parent issue** (`issues/`).

## Verification Gate

```bash
bun run .agents/scripts/sdd/cli.ts frontier --feature <slug> --json
bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json
bun run .agents/scripts/roadmap/cli.ts waves --feature <slug> --json
```

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "The spec is clear, so I will skip the 3-question quiz and write `tickets/` directly." | Uncalibrated slices cause scope collisions and wrong granularity. Quiz the user until approved. |
| "One `issues/` ticket is still open, so I will draft `tickets/` in advance." | `INV-SDD-06` blocks Phase 2 until every `issues/` entry is `status: resolved`. |
| "I will close the parent `issues/` file now that I created its implementation tickets." | Do NOT close or modify any parent issue during ticket publishing. |
| "I will skip prefactoring and bundle the refactor into every feature slice." | Make the change easy, then make the easy change: sequence prefactoring first. |

## Red Flags

- Publishing `tickets/` without running the 3-question breakdown quiz and receiving user approval.
- Creating `tickets/` while any `issues/` entry is not `status: resolved`.
- Modifying or closing parent `issues/` files.
- Omitting `ticket_role: implementation`, `scope_paths`, `verification_command`, or Gherkin `Scenario:`.
