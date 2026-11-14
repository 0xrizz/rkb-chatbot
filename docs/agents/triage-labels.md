# Triage Labels

The engineering skills speak in terms of five canonical triage roles. This file maps those roles to the label strings and defines their triggering conditions in this repository.

## Canonical Triage Roles

| Label in mattpocock/skills | Label in our tracker | Meaning | Triggering Condition |
| :--- | :--- | :--- | :--- |
| `needs-triage` | `needs-triage` | Maintainer needs to evaluate this issue | Default state when a ticket is created from `/wayfinder` or user exploration before scope validation. |
| `needs-info` | `needs-info` | Waiting on research, dossier, or clarification | Ticket cannot proceed because an `RSH` research dossier, `TECH` design schema, or human domain clarification is missing. |
| `ready-for-agent` | `ready-for-agent` | Fully specified, ready for an AFK agent | Ticket contains clear What to Build, unambiguous test seams, and Context Pointers to `spec.draft.md` and dossiers. |
| `ready-for-human` | `ready-for-human` | Requires human implementation or physical action | Requires external credentials, production secrets, hardware access, or human approval. |
| `wontfix` | `wontfix` | Will not be actioned | Issue is out of scope, unfeasible after research, or rejected during `/grilling`. |

## State Transitions

When working with tickets in `.scratch/<feature-slug>/issues/`:
- Transition from `needs-triage` to `needs-info` if foundational research or wire contracts are unknown.
- Transition from `needs-info` to `ready-for-agent` once the required `dossiers/RSH-*.md` or `dossiers/TECH-*.md` is committed and approved.
- Mark tickets `ready-for-human` if manual human intervention (e.g. physical coffee cupping setup or external token issuance) is blocked.
- Mark tickets `wontfix` if discarded during refinement.

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.
