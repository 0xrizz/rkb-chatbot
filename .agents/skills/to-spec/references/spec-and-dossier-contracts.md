# Spec and Dossier Contracts

Reference schemas and templates for `to-spec` Phase 1 synthesis. Load this document when authoring `spec.draft.md`, `TECH-XXX` dossiers, or `issues/` entries.

## `<spec-template>` (`spec.draft.md`)

<spec-template>

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

The solution to the problem, from the user's perspective.

## User Stories

A LONG, numbered list of user stories covering all aspects of the feature:

1. As an `<actor>`, I want a `<feature>`, so that `<benefit>`

<user-story-example>
1. As a mobile bank customer, I want to see balance on my accounts, so that I can make better informed decisions about my spending
</user-story-example>

## Implementation Decisions

A list of architectural decisions that were made:
- Modules that will be built or modified
- Public interfaces of those modules
- Technical clarifications, architectural decisions, schema changes, API contracts, and specific interactions

Do NOT include specific file paths or code snippets in prose; they become outdated quickly.

**Prototype Snippet Predicate:** **If** a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, or type shape) -> inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo.

## Testing Decisions

- What makes a good test: test **external behavior** only, never implementation details.
- Which modules will be tested at the highest-level public seams (ideal seam count is one).
- **Prior art for the tests**: similar tests in the codebase to follow as patterns.

## Out of Scope

Explicit description of capabilities excluded from this spec.

## Further Notes

Any further notes, constraints, or links to accepted `TECH-XXX` dossiers.

</spec-template>

## `TECH-XXX` Dossier Schema

Place technical contracts under `dossiers/TECH-XXX-<topic>.md`:

```yaml
---
id: TECH-001
title: "<Concise Technical Contract Title>"
category: technical-spec
status: accepted
domain: "<feature-or-component-slug>"
governing_tickets:
  - RKB-01
---
```

Include four sections in every dossier: Executive Summary, OpenSpec Technical Data Contracts, TypeScript or JSON Schemas, and Normative Invariants with verification commands.

## Phase 1 `issues/` Frontmatter Contract

```yaml
---
id: RKB-01
title: "<Architecture or Research Issue Title>"
status: resolved
ticket_role: architecture
priority: high
approved_dossiers:
  - TECH-001
---
```

Never add `verification_command` to an `issues/` file. Transition `status` to `resolved` only after `approved_dossiers` lists at least one accepted `TECH-XXX` identifier.

## Valid SDD Modes

`bun run .agents/scripts/sdd/cli.ts mode set <mode>` accepts only these 9 values: `standard`, `architect`, `lead-orchestrator`, `pm`, `planner`, `researcher`, `adversarial-reviewer`, `implementer`, `patch-subagent`.
