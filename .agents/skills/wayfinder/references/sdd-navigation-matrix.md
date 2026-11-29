# SDD and Roadmap Navigation Matrix

Reference templates and routing table for `wayfinder`. Load this file when charting a map or classifying workspace state into the next valid SDD or roadmap transition.

## `<map-body>` Template

<map-body>

```markdown
## Destination

<what reaching the end of this map looks like: the spec, decision, or change this effort is finding its way to. One or two lines; every session orients to it before choosing a ticket.>

## Notes

<domain; skills every session should consult; standing preferences for this effort>

## Decisions so far

<!-- the index: one line per closed ticket, referred to by title with link, never bare IDs -->

- [<closed ticket title>](link): <one-line gist of the answer>

## Not yet specified

<!-- in-scope fog you cannot ticket yet; graduates as the frontier advances -->

## Out of scope

<!-- work ruled beyond the destination; closed, never graduates -->
```

</map-body>

## Ticket Types & HITL vs. AFK Contract

- **Research (AFK)**: Investigate docs, APIs, or codebase via fresh-context `researcher` subagent writing to `<session-brain>/RSH-<topic>.md`.
- **Prototype (HITL)**: Build a cheap, rough artifact to react to, then confirm with the user.
- **Grilling (HITL)**: Live design-tree interview (`grilling` + `domain-modeling`); requires user answers.
- **Task (HITL or AFK)**: Prerequisite manual setup (provisioning, credentials, data move) that unblocks a decision.

## State-to-Action Routing Table

| Observed Workspace State | Blocking Gate | Next Skill | Grounded Command |
| :--- | :--- | :--- | :--- |
| Ambiguous request, no Shared Understanding | Confirmation gate | `grilling` | `bun run .agents/scripts/sdd/cli.ts mode set architect` |
| Shared Understanding confirmed, no `spec.draft.md` | Phase 1 synthesis | `to-spec` | `bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json` |
| Open `issues/` missing `approved_dossiers` | `INV-SDD-06` Phase 1 | `research` / `to-spec` | `bun run .agents/scripts/sdd/cli.ts frontier --feature <slug> --json` |
| All `issues/` resolved, no `tickets/` | Phase 2 slicing | `to-tickets` | `bun run .agents/scripts/roadmap/cli.ts waves --feature <slug> --json` |
| `tickets/` ready, parallel wave needed | Disjoint `scope_paths` | `wave-collision-guard` | `bun run .agents/scripts/sdd/cli.ts lease list --json` |
| Unstaged sprint proposal | `pm` write-seam lock | `staging-roadmap` | `bun run .agents/scripts/sdd/cli.ts mode set pm` |
| Draft roadmap ready to promote | 5-trigger screening | `living-sprint-breakdown` | `bun run .agents/scripts/roadmap/cli.ts graduate <slug> --dry-run --json` |
| Living roadmap with parity drift | `parity` failure | `living-sprint-breakdown` | `bun run .agents/scripts/roadmap/cli.ts parity <slug> --json` |

## Valid Active Modes

`bun run .agents/scripts/sdd/cli.ts mode set <mode>` accepts: `standard`, `architect`, `lead-orchestrator`, `pm`, `planner`, `researcher`, `adversarial-reviewer`, `implementer`, `patch-subagent`.
