---
name: wayfinder
description: Use when planning multi-session work wrapped in fog as a shared map of decision tickets, or orienting across an active SDD or roadmap workspace to choose the next gate or skill.
origin: inspired
inspired_by: "mattpocock/skills#wayfinder"
---

# Wayfinder

Plan work too large for one agent session by charting a **shared map** of **decision tickets** and resolving them one at a time until the route to the destination is clear. Inspect actual workspace state first before proposing any transition.

Consult [references/sdd-navigation-matrix.md](references/sdd-navigation-matrix.md) for the `<map-body>` template, SDD/roadmap state-to-command routing table, and valid mode matrix.

## Core Principles

- **Plan, don't do**: Decision tickets produce decisions, not deliverables. When you feel the pull to build, you have reached the edge of the map and it is time to hand off.
- **Refer by name**: Refer to maps and tickets by their **title** in narration and `## Decisions so far`, never by bare IDs, numbers, or slugs.
- **Map as index**: The map never restates decisions; it stores a one-line gist and link per resolved ticket.

## HITL vs. AFK & Fog of War Predicates

- **If** no fog exists (the way to the destination fits in one session) -> run single-session SDD (`grilling` -> `to-spec` -> `to-tickets`) without creating a map.
- **If** fog exists -> chart the map (`wayfinder:map`) and graduate fog incrementally into `issues/` decision tickets.
- **If** evaluating fog vs. ticket -> apply the Fog of War test: **ticket when** you can state the question precisely now (even if blocked); keep in `## Not yet specified` when you cannot yet phrase it sharply. Never pre-slice fog.
- **If** a ticket is **HITL** (`Grilling (HITL)`, `Prototype (HITL)`, or HITL `Task`) -> require live human confirmation; the agent **never stands in for the human's side of it**.
- **If** a ticket is **AFK** (`Research (AFK)` or AFK `Task`) -> drive autonomously. For `Research (AFK)` tickets, dispatch parallel fresh-context `researcher` subagents writing to Session Brain `<session-brain>/RSH-<topic>.md` (never create a git branch for research).
- **If** a ticket turns out to sit beyond the destination -> close it and record one line with its link under `## Out of scope`, never `## Decisions so far`.

## Two-Mode Invocation

**Session Limit:** Resolve at most **one** non-research decision ticket per session. **If** multiple unblocked `Research (AFK)` tickets exist -> dispatch parallel fresh-context `researcher` subagents to resolve them into Session Brain `RSH-*.md`.

1. **Chart the map** (loose idea):
   - Name the destination (`grilling` + `domain-modeling`), then grill **breadth-first** to surface fog.
   - Create the map (`<map-body>` in [references/sdd-navigation-matrix.md](references/sdd-navigation-matrix.md)) with `## Destination`, `## Notes`, and `## Not yet specified`.
   - Create sharp child `issues/` tickets (`## Question` body), then wire `blocked_by` edges in a **second pass** once IDs exist.
   - Fire parallel fresh-context `researcher` subagents for any `Research (AFK)` tickets (writing to `<session-brain>/RSH-*.md`), then stop.
2. **Work through the map** (existing map):
   - Load the low-res map and inspect workspace state (`mode get`, `lease list`, `parity --all`, `frontier --feature <slug> --json`).
   - Claim the next frontier ticket first, resolve it according to its type (`Research`, `Prototype`, `Grilling`, `Task`), record the answer + append a gist link to `## Decisions so far`, and graduate newly sharp fog from `## Not yet specified`.

## Workspace State Inspection & Authority

```bash
bun run .agents/scripts/sdd/cli.ts mode get --json
bun run .agents/scripts/sdd/cli.ts lease list --json
bun run .agents/scripts/roadmap/cli.ts parity --all --json
bun run .agents/scripts/sdd/cli.ts frontier --feature <slug> --json
bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json
bun run .agents/scripts/sdd/cli.ts mode set <mode>
```

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "I know what the user wants on this `Grilling (HITL)` ticket, so I will answer and close it." | The agent never stands in for the human on HITL tickets. Wait for live user input. |
| "I will solve two or three decision tickets in this session to finish faster." | Resolve at most one non-research decision ticket per session so context and decisions stay sharp. |
| "I will pre-slice the vague `## Not yet specified` area into 5 tickets now." | Fog of war is coarser than tickets. Ticket only when you can state the question precisely now. |
| "I will save `Research (AFK)` findings on a `research/<topic>` git branch." | RKB `research-quarantine.md` prohibits repo/branch research artifacts. Write to `<session-brain>/RSH-<topic>.md`. |

## Red Flags

- Solving more than one non-research decision ticket in a single session.
- Answering HITL (`Grilling`, `Prototype`) questions on the user's behalf.
- Pre-slicing unsharp fog or putting out-of-scope closures in `## Decisions so far`.
- Charging into `tickets/` or implementation deliverables during planning.
