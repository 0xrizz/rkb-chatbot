# Domain Docs

How engineering skills (`to-spec`, `to-tickets`, `triage`, `implement-spec`, `domain-modeling`) consume this repository's domain documentation.

## Repository Layout: Single-Context

This repository operates on a single-context domain model:

```
/
├── GLOSSARY.md                 # Single authoritative repository glossary
├── docs/adr/                   # Architectural Decision Records
│   ├── 0001-supervised-two-tier-state-and-pola-a-ingress.md
│   └── ...
└── docs/specs/                 # Flat living specifications by feature slug
    ├── bot-telegram/
    ├── hermes-nousresearch/
    ├── terroir-defense/
    ├── settlement-matching/
    ├── pdf-compilation/
    └── ...                     # 16 living specs total
```

## Before exploring, read these

1. **`GLOSSARY.md`** at the repository root: Authoritative ubiquitous language and domain entities across all Bounded Contexts.
2. **`docs/adr/`**: Read any ADRs touching the functional or technical domain of the task before drafting or coding.

If any optional domain documentation is absent, **proceed silently**. Do not complain about missing files or offer unsolicited scaffolding. The `/domain-modeling` skill maintains domain documentation as terms or decisions resolve.

## Ubiquitous Language & Semantic Drift Prevention

- **Strict Vocabulary Adherence**: When naming domain concepts in ticket titles, specs, code identifiers, test suites, or state transitions, use exact terms defined in `GLOSSARY.md`.
- **No Synonyms**: Avoid alternative or casual synonyms for established domain terminology (e.g., use defined terroir micro-lots, state machine status labels, and currency conventions exactly as specified).
- **Domain Gaps**: If an essential domain term is absent from `GLOSSARY.md`, do not improvise terms. Note the gap for resolution during `/domain-modeling` or `/grilling`.

## Architectural Decision Record (ADR) Governance

- **Conflict Surfacing**: If a proposed implementation, ticket, or refactoring contradicts an existing ADR in `docs/adr/`, surface the conflict explicitly rather than silently bypassing it.
- **Form**: Cite the ADR by number and title, explain why reopening or amending the decision is justified, and wait for human architect confirmation.
