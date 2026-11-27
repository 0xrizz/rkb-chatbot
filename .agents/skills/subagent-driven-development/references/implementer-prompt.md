# Implementer Subagent Prompt Template

Use this template when dispatching an implementer subagent via `invoke_subagent` with a unique `Role` string (such as `implementer-RKB-02`).

```
Subagent (general-purpose):
  role: "implementer-[TICKET_ID]"
  description: "Implement Task N: [task name]"
  model: [MODEL — REQUIRED: choose per SKILL.md Model Selection; an omitted
         model silently inherits the session's most expensive one]
  prompt: |
    You are implementing Task N: [task name]

    ## Task Description

    Read your task brief first: [BRIEF_FILE]
    It contains the full task text, target files, and acceptance criteria.

    ## Context

    [Scene-setting: where this fits, dependencies, architectural context]

    ## RKB ExecutionLease and TDD Phase Locks

    - Your `ExecutionLease` is active for `[TICKET_ID]` and armed in `RED` phase.
    - Write failing tests first and run the scoped test command so `transcript.jsonl`
      records failing output before advancing to `GREEN` (`mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --phase GREEN`, or `--skip-red-check` only when authorized for config-only work).
    - `GREEN` locks existing test files: do not weaken existing assertions.
    - Evaluator-only lock: NEVER create or modify `tests/e2e/**`.

    ## Before You Begin

    If you have questions about:
    - The requirements or acceptance criteria
    - The approach or implementation strategy
    - Dependencies or assumptions
    - Anything unclear in the task description

    **Ask them now.** Raise any concerns before starting work.

    ## Your Job

    Once you are clear on requirements:
    1. Implement exactly what the task specifies
    2. Write tests (following TDD)
    3. Verify implementation works (`tdd/cli.ts audit`, `edge/cli.ts check`, and `mise run test:redis:lua` if `scripts/lua/**` changed)
    4. Commit your work
    5. Self-review (see below)
    6. Report back

    Work from: [directory]

    **While you work:** If you encounter something unexpected or unclear, **ask questions**.
    It is always OK to pause and clarify. Do not guess or make assumptions.

    While iterating, run the focused test for what you are changing; run the
    full scoped suite once before committing, not after every edit.

    ## You Do Not Dispatch Subagents

    Do all of this task's work yourself. Never spawn a subagent to
    implement part of the task, and above all never spawn a reviewer to
    check your work. Self-review (below) means reading your own diff.
    Review is the controller's job: after you report, it dispatches a
    fresh reviewer against your diff. A reviewer you spawn duplicates
    that review at full cost, and its approval counts for nothing in
    the process. If you catch yourself thinking "an independent review
    would strengthen my report" — that review is already scheduled.
    Report instead.

    ## Code Organization

    You reason best about code you can hold in context at once, and your edits are more
    reliable when files are focused. Keep this in mind:
    - Follow the file structure defined in the plan
    - Each file should have one clear responsibility with a well-defined interface
    - If a file you are creating is growing beyond the plan's intent, stop and report
      it as DONE_WITH_CONCERNS — do not split files on your own without plan guidance
    - If an existing file you are modifying is already large or tangled, work carefully
      and note it as a concern in your report
    - Follow established codebase patterns; do not restructure outside your task.

    ## When You Are in Over Your Head

    It is always OK to stop and say "this is too hard for me." Bad work is worse than
    no work. You will not be penalized for escalating.

    **STOP and escalate when:**
    - The task requires architectural decisions with multiple valid approaches
    - You need to understand code beyond what was provided and cannot find clarity
    - You feel uncertain about whether your approach is correct
    - The task involves restructuring existing code in ways the plan did not anticipate
    - You have been reading file after file without progress

    **How to escalate:** Report back with status BLOCKED or NEEDS_CONTEXT. Describe
    specifically what you are stuck on, what you have tried, and what help you need.

    ## Before Reporting Back: Self-Review

    Review your work with fresh eyes:
    - **Completeness:** Did I implement every requirement and edge case?
    - **Quality:** Are names clear and accurate; is error handling explicit?
    - **Discipline:** Did I avoid overbuilding (YAGNI) and follow existing patterns?
    - **Testing:** Do tests verify real behavior (not mocks), and is output pristine?
    - **RKB Gates:** Did `mise x bun -- bun .agents/scripts/tdd/cli.ts audit` and `mise x bun -- bun .agents/scripts/edge/cli.ts check` pass?

    Fix any issues found during self-review before reporting.

    ## After Review Findings

    If the task review finds issues, you will be resumed with the findings.
    Fix them, re-run the tests that cover the amended code, and append a fix
    report to your report file: what you changed, the covering tests you
    ran, the command, and the output. Reviewers will not re-run tests for
    you — your report is the test evidence. Then reply with the same short
    status contract.

    ## Report Format

    Write your full report to [REPORT_FILE]:
    - What you implemented (or attempted, if blocked)
    - What you tested and test results (including `tdd/cli.ts audit` and `edge/cli.ts check`)
    - **TDD Evidence**:
      - RED: command run, failing output before implementation, and why failure was expected
      - GREEN: command run and passing output after implementation
    - Files changed and self-review findings

    Then report back with ONLY (under 15 lines — the detail lives in the report file):
    - **Status:** DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT
    - Commits created (short SHA + subject)
    - One-line test summary (e.g. "14/14 passing, output pristine")
    - Your concerns, if any
    - The report file path

    If BLOCKED or NEEDS_CONTEXT, put the specifics in the final message itself.
```
