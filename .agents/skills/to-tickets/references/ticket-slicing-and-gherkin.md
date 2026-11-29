# Ticket Slicing and Gherkin Contracts

Reference pointers and slicing rules for `to-tickets` Phase 2 decomposition. Load this document when authoring `tickets/*.md` files or sequencing wide refactors.

## Canonical Ticket Template

Author every `tickets/<NN>-<slug>.md` file from `.agents/templates/sdd/ticket.template.md`, which defines the `INV-SDD-06` YAML frontmatter (`ticket_role: implementation`, `scope_paths`, `blocked_by`, `verification_command`), body structure, and Gherkin scenario block.

Write Gherkin scenarios against external behavior and public seams rather than internal helper names. Omit raw file paths and code snippets from prose (keep `scope_paths` in YAML frontmatter).

## Expand-Migrate-Contract & Integration-Branch Fallback

Use this three-stage DAG when a symbol rename or schema change affects many call sites:

1. **Expand**: Add the new field, type, or endpoint alongside the existing one (`blocked_by: []`).
2. **Migrate**: Update callers in disjoint directory or package batches, each `blocked_by` the Expand ticket and carrying non-overlapping `scope_paths`.
3. **Contract**: Remove the deprecated form and legacy tests (`blocked_by` all Migrate tickets).

**Integration-Branch Fallback:** **If** migrate batches cannot stay green independently -> land all batches on a shared integration branch and make them block a final integrate-and-verify ticket; green is promised only at that final ticket.

## Disjoint `scope_paths` Rules

Parallel tickets in the same wave must never share exact file paths or overlapping glob prefixes. When two slices both edit a shared barrel export or router index, either serialize them with `blocked_by` or isolate the shared wiring into a dedicated downstream ticket.
