# ExecutionLease and Adversarial Council Protocol

## Lease Lifecycle Commands

The `lead-orchestrator` manages TDD phase enforcement through `.agents/scripts/sdd/cli.ts`:

```bash
# 1. Grant lease for the ticket scope
bun run .agents/scripts/sdd/cli.ts lease grant --ticket <ticket-id> --role implementer

# 2. Arm RED phase (locks production code)
bun run .agents/scripts/sdd/cli.ts lease set-phase --phase RED

# 3. Advance to GREEN phase (verifies failing test in transcript.jsonl; locks existing tests)
bun run .agents/scripts/sdd/cli.ts lease set-phase --phase GREEN

# 4. Optional override only for non-code/config tickets
bun run .agents/scripts/sdd/cli.ts lease set-phase --phase GREEN --skip-red-check

# 5. Revoke lease after council approval or escalation
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket <ticket-id>
```

## Phase Lock Semantics

- **RED Production-Code Lock**: Blocks writes to production source paths until failing test evidence exists.
- **GREEN Existing-Test Lock**: Blocks edits or deletions on pre-existing test assertions while production code is implemented.
- **Telemetry Gate**: Phase transitions inspect `transcript.jsonl` for failing verification output before unlocking `GREEN`.

## 4-Lens Adversarial Council

Dispatch four focused review passes (or sequential lenses with distinct `Role` identifiers):

1. **Specification Lens**: Diff implementation against Gherkin scenarios and `TECH-XXX` invariants.
2. **Security Lens**: Inspect input validation, auth checks, injection vectors, and secret handling.
3. **Concurrency and Performance Lens**: Check race conditions, Redis atomicity, and bounded loops.
4. **Testing Lens**: Confirm `RED -> GREEN` evidence, edge-case coverage, and absence of weakened assertions.

## Escalation Matrix

| Condition | Action |
| :--- | :--- |
| Fix resolves all findings within 3 loops and 6 rounds | Accept slice, revoke lease, update ledger |
| Findings remain after 3 loops or 6 rounds | Halt remediation, revoke lease, escalate to user |
| `ImplementerResponse` is `BLOCKED` on missing dependency | Re-order wave or escalate blocker |
| `ImplementerResponse` is `NEEDS_CONTEXT` | Supply targeted contract excerpt and resume |
