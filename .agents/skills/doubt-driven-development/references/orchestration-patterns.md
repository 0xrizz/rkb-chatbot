# RKB Orchestration Patterns for Doubt-Driven Review

Guidance for `lead-orchestrator` when dispatching fresh-context adversarial reviewers in Step 3 (`DOUBT`) and integrating with RKB's subagent harness.

## 1. Orchestrator-Only Dispatch Discipline

- **Main-Session Orchestrator Owns `DOUBT`**: Only `lead-orchestrator` dispatches adversarial reviewers via `invoke_subagent`. Subagent personas (`implementer`, `patch-subagent`, `task-reviewer`) never spawn nested subagents.
- **Unique `Role` Naming**: Pass a distinct, task-scoped `Role` string on every `invoke_subagent` call (for example, `doubt-reviewer-RKB-04-c1`), and never use a self-referential type name.
- **Context Isolation**: Pass only `ARTIFACT` and `CONTRACT` to the reviewer. Never pass conversation history, prior attempts, or the orchestrator's `CLAIM`.

## 2. Anti-Patterns to Reject

| Anti-Pattern | Why It Fails | Correct Pattern |
|---|---|---|
| Adding `doubt-driven-development` to subagent `skills:` frontmatter | Personas cannot spawn fresh-context reviewers; turns `DOUBT` into degraded self-review | Keep skill on `lead-orchestrator` only |
| Router persona forwarding orchestrator decisions | Adds indirection and paraphrases `CONTRACT` | Dispatch reviewer directly from `lead-orchestrator` |
| Paraphrasing the sequential orchestrator | Leaks `CLAIM` and reasoning bias into `DOUBT` | Extract `ARTIFACT + CONTRACT` verbatim |
| Re-using the same reviewer context across cycles | Reviewer anchors on its own prior findings | Spawn a fresh context per `DOUBT` cycle (max 3) |

## 3. RKB Scope and CLI Guardrails

- When `roadmap/cli.ts waves` is invoked to inspect scope, always pass `--feature <slug>` or `--roadmap <path>`.
- When `exec/cli.ts pr sync` is invoked before branch integration, always pass `--base <branch>`.
- Enforce `ExecutionLease` boundaries (`sdd/cli.ts lease grant` / `lease revoke`) and keep `tests/e2e/**` locked to `planner` and `architect` roles only.
