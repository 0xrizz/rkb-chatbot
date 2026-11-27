---
name: subagent-driven-development
description: Use when executing implementation plans or SDD ticket waves with independent tasks in the current session.
origin: inspired
inspired_by: "upstream/global/skills/subagent-driven-development/ (obra/superpowers#subagent-driven-development)"
---

# Subagent-Driven Development

Execute Stage 4 implementation plans and SDD ticket waves by dispatching a fresh subagent per independent task, gating every slice with a diff-first task review (mapped to RKB's 4-Lens Adversarial Council), and maintaining a compaction-surviving ledger.

**Violating the letter of the dispatch, review, or ledger rules violates the spirit of the skill.**

## Core Principles

- **Narration Cap**: Emit at most one short line between tool calls; the ledger and tool outputs carry the record.
- **Continuous Execution**: Never pause to ask "Should I continue?" between tasks.
- **Rulings, Not Stalls**: Resolve plan ambiguities, conflicts, or cap adjudications against the accepted technical dossier and log `Ruling: <decision> — <why> — <cost if wrong>` in the ledger.
- **Only 4 Stop Conditions**: Pause for user input only for (1) an irreversible or destructive operation, (2) a security-sensitive action, (3) an external side effect outside the worktree (merge, push to shared branch, publish), or (4) a plan so broken every path forward is a guess.

## When to Use

```dot
digraph when_to_use {
  rankdir=TB;
  has_plan [label="Have implementation\nplan or SDD wave?" shape=diamond];
  independent [label="Tasks mostly\nindependent?" shape=diamond];
  inline [label="Partner chose inline\nor no subagent tool?" shape=diamond];
  sdd [label="Use subagent-driven-development" shape=box];
  exec [label="Use executing-plans" shape=box];
  brainstorm [label="Stop: refine spec or\nexecute manually" shape=box];

  has_plan -> independent [label="yes"];
  has_plan -> brainstorm [label="no"];
  independent -> inline [label="yes"];
  independent -> brainstorm [label="no: tightly coupled"];
  inline -> exec [label="yes"];
  inline -> sdd [label="no"];
}
```

Use inline execution (`executing-plans`) when the partner requests it or subagents are unavailable; use `subagent-driven-development` for independent tasks in the current session with fresh context per task.

## The Process

```dot
digraph process {
  rankdir=TB;
  setup [label="Setup: worktree, ledger,\nwaves --feature, pre-flight scan" shape=box];
  lease [label="Grant ExecutionLease +\narm RED phase" shape=box];
  impl [label="Dispatch implementer\n(unique Role, <=1200T brief)" shape=box];
  q [label="NEEDS_CONTEXT?" shape=diamond];
  answer [label="Answer with exact facts,\nresume implementer" shape=box];
  pkg [label="Build BASE..HEAD review\npackage + dispatch reviewer" shape=box];
  pass [label="Spec ✅ and\nQuality Approved?" shape=diamond];
  fix [label="Fix Loop (1-3 resume,\n4-5 fresh higher tier,\nscoped re-review)" shape=box];
  done_task [label="Append ledger, revoke lease,\nmark ticket complete" shape=box];
  more [label="More tasks?" shape=diamond];
  final [label="Final whole-branch review\n(MERGE_BASE..HEAD) -> finish" shape=box];

  setup -> lease -> impl -> q;
  q -> answer [label="yes"];
  answer -> impl;
  q -> pkg [label="no"];
  pkg -> pass;
  pass -> fix [label="no"];
  fix -> pass;
  pass -> done_task [label="yes"];
  done_task -> more;
  more -> lease [label="yes"];
  more -> final [label="no"];
}
```

## Setup, Ledger, and RKB Leases

1. **Inspect Startable Waves**: Run `mise x bun -- bun .agents/scripts/roadmap/cli.ts waves --feature <slug>` (always pass `--feature <slug>` or `--roadmap <path>`).
2. **Initialize Compaction-Surviving Ledger**: Create the ledger outside tracked source with header `# SDD ledger — plan: <plan file path>`, baseline `MERGE_BASE` SHA (`git rev-parse HEAD`), and per-task rows. Warn against `git clean -fdx`; recover lost state from `git log` if needed.
3. **Pre-Flight Conflict Scan**: Before Task 1, record a ledger table with one row per task pair sharing a file or interface and one row per task checking internal consistency and plan-mandated rubric defects (details in [references/loop-and-escalation.md](references/loop-and-escalation.md)).
4. **Arm ExecutionLease and TDD Locks**: Before dispatching an implementer, grant a scoped lease and arm `RED`:
   ```bash
   mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket <ticket-id> --role implementer
   mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --phase RED
   ```
   `RED` enforces a production-code lock until failing test telemetry appears in `transcript.jsonl` (unless `--skip-red-check` is authorized for configuration-only work). `GREEN` locks existing test files so assertions cannot be weakened. `tests/e2e/**` remains locked to `planner` and `architect` roles only.

## Model Selection Matrix

Pass an explicit `model` on every dispatch; omitting it silently inherits the session's most expensive model. Turn count beats token price on prose-driven tasks: use a mid-tier floor for reviewers and prose-driven implementers.

| Task Shape | Model Tier |
|---|---|
| Mechanical (1-2 files, complete spec/code) | Cheap |
| Integration or judgment (multi-file) | Standard |
| Architecture, design, or final whole-branch review | Most capable |
| Fix-loop rounds 4-5 | One tier above stuck implementer |

## The Task Loop

- **Waiting Discipline**: Never poll with short timeouts or sit in open-ended silent waits; work locally while children run, or wait in bounded 5-10 minute stretches and reconcile live children.
- **Brief Quarantine**: Compile briefs under 1,200 tokens with exact file paths, interface signatures, and verification commands; never paste prior task history. Assign a unique `Role` string on every `invoke_subagent` call (such as `implementer-RKB-02`), and forbid nested subagents inside implementers or reviewers.
- **Implementer Dispatch**: Use [references/implementer-prompt.md](references/implementer-prompt.md). Require `tdd/cli.ts audit`, `edge/cli.ts check`, and `mise run test:redis:lua` on `scripts/lua/**` changes before reporting.
- **Non-DONE Reports**: Handle `DONE_WITH_CONCERNS`, `NEEDS_CONTEXT`, and `BLOCKED` per [references/loop-and-escalation.md](references/loop-and-escalation.md).
- **Review Package and Task Review**: Build `BASE..HEAD` diff packages (`git log --oneline`, `git diff --stat`, `git diff -U10` guarded by `git merge-base --is-ancestor`, never `HEAD~1`). Dispatch [references/task-reviewer-prompt.md](references/task-reviewer-prompt.md) with verbatim global constraints. Never tell a reviewer "do not flag", "at most Minor", or "the plan chose", and never ask a reviewer to re-run tests the implementer already ran. Resolve `⚠️ Cannot verify from diff` items at the controller level.
- **Fix Loop and Breaker**: Defer `Minor` findings to the ledger (`Task <N>: minor (deferred): <one-liner>`). For `Critical`/`Important` or spec gaps, resume the original implementer in rounds 1-3; dispatch a fresh higher-tier implementer in rounds 4-5 (`"A prior implementer attempted this task [N] times; you own it now."`). End every fix round with [references/re-review-prompt.md](references/re-review-prompt.md). At the round 5 cap, adjudicate each open finding (park non-load-bearing or rule smallest fix) and log rulings.

## Final Whole-Branch Review

After all tasks pass, dispatch a final whole-branch review (`MERGE_BASE..HEAD`) on the most capable model, pointed at deferred-minor and parked ledger lines. Run at most ONE fix wave with a single fixer and ONE scoped re-review, collect every `Ruling:` into a `"Rulings I made"` list with cost-if-wrong, revoke leases, and transition to `finishing-a-development-branch`.

## Common Rationalizations

| Excuse | Reality |
|---|---|
| "Close enough on spec compliance" | Reviewer found spec gaps = not done. Fix or hit the cap and adjudicate — those are the only exits. |
| "I'll fix it myself, dispatching is overhead" | Controller fixes pollute your context and skip review. Resume the implementer. |
| "One more round will converge" | Past the cap, rounds don't converge — the failure is structural. Adjudicate and route. |
| "The reviewer will just find something new anyway" | Scoped re-reviews verify fixes; they cannot wander. New findings on untouched code go to the ledger, not the loop. |
| "This finding is obviously wrong, I'll drop it" | You adjudicate only at the cap, and every ruling is a ledger entry. Silent discards are forbidden. |
| "The fix was small, skip the re-review" | Unreviewed fixes are how regressions land. Every round ends with a scoped re-review. |
| "Reviews slow the loop down" | The loop without reviews is just unverified churn. Reviews are the loop's brakes and steering. |
| "Ledger bookkeeping is overhead" | The ledger is what survives compaction. Controllers without one have re-dispatched entire completed task sequences. |
| "The implementer spawned its own reviewer — free extra assurance" | It's a duplicate seat reviewing the same diff; the task review is the gate. A worker-spawned reviewer is a defect to flag, not rigor. |

## Red Flags

- Controller editing production code directly instead of resuming the implementer
- Silently dropping a reviewer finding without a cap adjudication and `Ruling:` ledger entry
- Skipping scoped re-review after a fix round
- Diffing `HEAD~1` instead of recorded `BASE..HEAD`
- Dispatching an implementer without `ExecutionLease` and armed `RED` phase
- Allowing nested subagent spawns inside implementers or reviewers, or omitting unique `Role`
