# Escalation Briefs and Parity Contract

Reference schemas and coded error catalog for `living-sprint-breakdown`. Load this file when resolving `escalation_briefs` in `sprint-XX.draft.md` or diagnosing `graduate` / `parity` failures.

## `escalation_briefs` Schema (`manifest.ts`)

Resolve fired triggers inside `.scratch/roadmaps/<slug>/sprint-XX.draft.md` frontmatter:

```yaml
---
id: sprint-01
roadmap_slug: qris-checkout-hardening
status: draft
executable: false
tickets:
  - RKB-101
escalation_briefs:
  - id: ESC-01
    trigger: redis-keyspace-lua-cas
    status: "resolved"
    resolution_dossier: ".products/rkb-chatbot/specs/qris-mutation/dossiers/TECH-001-lua-cas.md"
---
```

Alternatively, include an inline markdown section in `sprint-XX.draft.md`:

```markdown
## PM-TO-ARCHITECT ESCALATION BRIEF
- id: ESC-01
- trigger: redis-keyspace-lua-cas
- status: resolved
- resolution_dossier: .products/rkb-chatbot/specs/qris-mutation/dossiers/TECH-001-lua-cas.md
```

## Coded Error Catalog (`graduate.ts` & `parity.ts`)

| Error Code | Cause | Remediation |
| :--- | :--- | :--- |
| `UNRESOLVED_ESCALATION_BRIEF` | Brief has `status` != `"resolved"` or empty `resolution_dossier` | Obtain `architect` resolution and set `status: "resolved"` + `resolution_dossier` |
| `STALE_STAGING_DRAFT` | Staging sprint file is malformed or out of sync | Fix `sprint-XX.draft.md` frontmatter and re-run `--dry-run` |
| `PARITY_DRIFT_DETECTED` | Living `docs/roadmaps/<slug>/` disagrees with `tickets/` on disk | Reconcile `tickets/` status/`scope_paths` and re-run `parity <slug> --json` |
| `MISSING_TICKET` | Referenced ticket ID does not exist in `tickets/` | Author ticket via `to-tickets` or remove stale reference |
| `INVALID_TICKET_ROLE` | Referenced ticket violates `INV-SDD-06` role rules | Set `ticket_role: implementation` in `tickets/` |
| `MISSING_APPROVED_DOSSIERS` | Phase 1 issue lacks accepted `approved_dossiers` | Accept `TECH-XXX` dossier and link in `issues/` |
| `DAG_CYCLE_DETECTED` | Circular `blocked_by` dependency among tickets | Break the cycle in `tickets/` `blocked_by` edges |
