# Ticket Slicing and Gherkin Contracts

Reference templates for `to-tickets` Phase 2 decomposition. Load this document when authoring `tickets/*.md` files or sequencing wide refactors.

## `<local-ticket-template>` & `INV-SDD-06` Frontmatter

Every `tickets/<NN>-<slug>.md` file combines `INV-SDD-06` YAML frontmatter with the `<local-ticket-template>` body and at least one Gherkin `Scenario:` or `Scenario Outline:`:

```yaml
---
id: RKB-02
title: "<Concise Vertical Slice Title>"
status: open
ticket_role: implementation
priority: high
blocked_by:
  - RKB-01
scope_paths:
  - "src/feature/handler.ts"
  - "tests/feature/handler.test.ts"
verification_command: "bun test tests/feature/handler.test.ts"
---
```

<local-ticket-template>

# <NN>: <Ticket title>

**What to build:** the end-to-end behaviour this ticket makes work, from the user's perspective, not a layer-by-layer implementation list.

**Blocked by:** the numbers/titles of the tickets that gate this one, or "None (can start immediately)".

**Status:** ready-for-agent

- [ ] Acceptance criterion 1
- [ ] Acceptance criterion 2

```gherkin
Scenario: Valid request returns structured response
  Given a valid input payload
  When the handler processes the request
  Then it returns status 200 with deterministic JSON
```

</local-ticket-template>

Write Gherkin scenarios against external behavior and public seams rather than internal helper names. Omit raw file paths and code snippets from prose (keep `scope_paths` in YAML frontmatter).

## Expand-Migrate-Contract & Integration-Branch Fallback

Use this three-stage DAG when a symbol rename or schema change affects many call sites:

1. **Expand**: Add the new field, type, or endpoint alongside the existing one (`blocked_by: []`).
2. **Migrate**: Update callers in disjoint directory or package batches, each `blocked_by` the Expand ticket and carrying non-overlapping `scope_paths`.
3. **Contract**: Remove the deprecated form and legacy tests (`blocked_by` all Migrate tickets).

**Integration-Branch Fallback:** **If** migrate batches cannot stay green independently -> land all batches on a shared integration branch and make them block a final integrate-and-verify ticket; green is promised only at that final ticket.

## Disjoint `scope_paths` Rules

Parallel tickets in the same wave must never share exact file paths or overlapping glob prefixes. When two slices both edit a shared barrel export or router index, either serialize them with `blocked_by` or isolate the shared wiring into a dedicated downstream ticket.
