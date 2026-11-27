# Ledgers and Context Quarantine

## Brief Quarantine Rules

Every subagent brief compiled by `lead-orchestrator` MUST stay under 1,200 tokens. Exceeding this budget dilutes attention and increases instruction drift.

| Brief Section | Allowed Content | Prohibited Content |
| :--- | :--- | :--- |
| **Objective** | Single ticket ID and one-sentence goal | Multi-ticket roadmaps or prior task history |
| **Scope Paths** | Exact writable file globs for the slice | Repository-wide file trees |
| **Interfaces** | Exact function signatures and types | Full file contents pasted inline |
| **Acceptance** | Gherkin scenarios and verification command | Speculative future requirements |

## Execution Ledger Schema

Maintain the execution ledger in the active Session Brain or staging workspace to survive context compaction:

```markdown
# Execution Ledger: <feature-slug>

- Baseline Commit: <sha>
- Active Wave: <wave-number>

## Rulings
- Ruling: <decision> | Reason: <dossier-or-spec-clause> | Cost if wrong: <rework-scope>

## Ticket Status
| Ticket | Role | Lease ID | Phase | Baseline | Loops | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| RKB-02 | implementer-RKB-02 | lease-01 | GREEN | abc1234 | 1 | DONE |
```

## Wave Isolation Checklist

1. Run `bun run .agents/scripts/roadmap/cli.ts waves --feature <slug>` before each wave.
2. Verify zero overlapping `scope_paths` across tickets scheduled for parallel dispatch.
3. Require each subagent to write detailed findings to its designated report file and return only status, modified paths, and verification summary.
4. Never reuse a `Role` identifier across two active or sequential `invoke_subagent` calls.
