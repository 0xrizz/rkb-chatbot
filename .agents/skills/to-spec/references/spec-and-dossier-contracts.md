# Spec and Dossier Contracts

Reference pointers and authoring rules for `to-spec` Phase 1 synthesis. Load this document when authoring `spec.draft.md`, `TECH-XXX` dossiers, or `issues/` entries.

## Template Pointers

| Artifact | Canonical Template | Target Location |
| :--- | :--- | :--- |
| Draft Specification | `.agents/templates/sdd/spec.draft.template.md` | `spec.draft.md` |
| Technical Dossier | `.agents/templates/sdd/TECH-XXX.template.md` | `dossiers/TECH-XXX-<topic>.md` |
| Phase 1 Issue | `.agents/templates/sdd/issue.template.md` | `issues/<ID>.md` |

## Authoring Rules

- **No Raw File Paths or Code Snippets in Spec Prose**: Omit specific file paths and raw code snippets from `## Implementation Decisions`; they become outdated quickly.
- **Prototype Snippet Predicate**: **If** a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, or type shape) -> inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo.
- **Testing Decisions**: Test **external behavior** only, never implementation details. Target the highest-level public seams (ideal seam count is one) and cite **prior art for the tests** (similar tests in the codebase to follow as patterns).
- **`INV-SDD-06` `issues/` Transition Rule**: Never add `verification_command` to an `issues/` file (`ticket_role` must be `architecture` or `research`). Transition `status` to `resolved` only after `approved_dossiers` lists at least one accepted `TECH-XXX` identifier.

## Valid SDD Modes

`bun run .agents/scripts/sdd/cli.ts mode set <mode>` accepts only these 9 values: `standard`, `architect`, `lead-orchestrator`, `pm`, `planner`, `researcher`, `adversarial-reviewer`, `implementer`, `patch-subagent`.
