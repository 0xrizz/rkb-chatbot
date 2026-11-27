# Degraded Fallback: Subagent Self-Doubt Checklist and ImplementerResponse

Use this checklist **strictly as a degraded fallback** when an `implementer` or `patch-subagent` cannot spawn a fresh-context adversarial reviewer via the orchestrator. Always flag self-doubt-only verification as degraded in `ImplementerResponse`.

## Expanded Edge-Case Audit Checklist

Walk this list before finalizing any `implementer` or `patch-subagent` slice:

- **Input Boundaries**: Empty strings, empty arrays, zero, negative numbers, maximum lengths, and malformed JSON or UTF-8 payloads.
- **State and Concurrency**: Duplicate webhook deliveries, out-of-order events, expired leases, and concurrent Redis Lua updates under `scripts/lua/**` (verified via `mise run test:redis:lua` and its isolated `.sh` runner harness).
- **Error Paths**: Non-200 upstream responses, timeouts, partial failures, and rollback behavior that prevents data loss.
- **Test Honesty**: Confirm each new test failed during `RED` (`sdd/cli.ts lease set-phase --phase RED`, failing output in `transcript.jsonl` unless `--skip-red-check` authorized) before production code existed, and confirm zero existing assertions were weakened during `GREEN`.
- **Evaluator Boundary**: Confirm the diff touches zero files under `tests/e2e/**`.
- **Deterministic Gates**: Run `mise x bun -- bun .agents/scripts/tdd/cli.ts audit` and `mise x bun -- bun .agents/scripts/edge/cli.ts check`.

## Fallback Anti-Rationalization Table

| Rationalization | Reality |
|---|---|
| "The change is small, skip `edge/cli.ts check`" | Small boundary omissions cause production incidents. Run the check every time. |
| "Tests passed before the last refactor" | Stale test output proves nothing about the current diff. Re-run after the final edit. |
| "I will mark `DONE` and mention the gap later" | Use `DONE_WITH_CONCERNS` whenever any residual risk or assumption remains. |
| "I will spawn a helper subagent to double-check" | Implementers never spawn nested subagents; escalate to `lead-orchestrator` instead. |

## ImplementerResponse Payload Examples

### DONE (with degraded self-doubt note when orchestrator review pending)

```json
{
  "status": "DONE",
  "modified_paths": ["src/handlers/webhook.ts", "tests/webhook.test.ts"],
  "verification_summary": "bun test passed (14 pass, 0 fail); tdd/cli.ts audit and edge/cli.ts check clean. Degraded fallback: self-doubt checklist run; orchestrator DOUBT review pending.",
  "concerns": []
}
```

### DONE_WITH_CONCERNS

```json
{
  "status": "DONE_WITH_CONCERNS",
  "modified_paths": ["src/services/quota.ts", "tests/quota.test.ts"],
  "verification_summary": "bun test passed (9 pass, 0 fail); tdd/cli.ts audit and edge/cli.ts check clean.",
  "concerns": ["Retry backoff assumes caller supplies an idempotency key; verify upstream caller contract."]
}
```

### NEEDS_CONTEXT

```json
{
  "status": "NEEDS_CONTEXT",
  "modified_paths": [],
  "verification_summary": "Halted before edits; no files modified.",
  "concerns": ["Ticket brief omits maximum payload size for PDF attachment validation."]
}
```

### BLOCKED

```json
{
  "status": "BLOCKED",
  "modified_paths": [],
  "verification_summary": "Halted on RED production-code lock.",
  "concerns": ["ExecutionLease is missing for ticket RKB-04; cannot write test or source files."]
}
```
