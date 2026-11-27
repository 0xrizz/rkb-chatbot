---
name: writing-plans
description: Use when you have an accepted spec or requirements for a multi-step task, before authoring implementation code or dispatching subagents.
origin: inspired
inspired_by: "upstream/global/skills/writing-plans/"
---

# Writing Plans

## Overview

Write implementation plans for an engineer who has not seen this codebase or this spec. Assume they write idiomatic code in the project's language once they know the exact interface and the exact test, and that they will make a reasonable choice wherever the plan leaves one open. Document what they cannot know: which files, which names and signatures, which values from the spec, and which tests prove each task. Deliver the whole plan as bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

**Announce at start:** `"I'm using the writing-plans skill to create the implementation plan."`

**Mode activation:** Operate in Stage 3 `planner` mode:

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts mode set planner
```

**Save plans to:** `docs/superpowers/plans/YYYY-MM-DD-<feature-name>.md` (user preferences for plan location override this default).

**L4 Evaluator Authority (`tests/e2e/**`):** `tests/e2e/**` is L4 evaluator territory reserved for `planner` and `architect` (`evaluateTestsE2eLock` blocks `implementer` and `patch-subagent` from modifying `tests/e2e/**`). Author or update L4 E2E acceptance specs in `tests/e2e/**` during Stage 3 planning, and never assign `tests/e2e/**` edits in `implementer` or `patch-subagent` task scopes.

## Scope Check

If the spec covers multiple independent subsystems, it should be broken into separate sub-project specs before planning. If it was not, propose breaking it into separate plans — one per subsystem — so each plan produces working, testable software on its own.

## File Structure

Before defining tasks, map out which files will be created or modified and what each one is responsible for. This locks in decomposition decisions and `scope_paths` boundaries:

- Design units with clear boundaries and well-defined interfaces. Each file should have one clear responsibility.
- Prefer smaller, focused files over large ones that do too much.
- Files that change together should live together. Split by responsibility, not by technical layer.
- In existing codebases, follow established patterns. Do not unilaterally restructure large files, though splitting an unwieldy file you are modifying is reasonable.

## Task Right-Sizing

A task is the smallest unit that carries its own test cycle and is worth a fresh reviewer's gate. Fold setup, configuration, scaffolding, and documentation steps into the task whose deliverable needs them; split only where a reviewer could meaningfully reject one task while approving its neighbor. Each task ends with an independently testable deliverable.

## Step Granularity

Each step is one action with a checkable result aligned with `sdd/cli.ts` `RED -> GREEN -> REFACTOR`:

1. Write the failing test (`RED`)
2. Run it to verify it fails
3. Implement the minimal code to make the test pass (`GREEN` / `REFACTOR`)
4. Run the tests to verify they pass
5. Commit

## Plan Document Header

Every plan MUST start with this header:

```markdown
# [Feature Name] Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** [One sentence describing what this builds]

**Architecture:** [2-3 sentences about approach]

**Tech Stack:** [Key technologies/libraries]

**Spec:** [Path to the spec/design doc this plan implements — executors read both]

## Global Constraints

[Project-wide requirements from the spec — version floors, dependency limits, naming/copy rules, platform requirements — one line each, copied verbatim. Every task implicitly includes this section.]

## Review Focus

[The five input classes or failure modes the spec implies but no task's tests exercise that are most likely to bite a user — one line each, naming the input/condition and expected behavior, most likely first. Then add the test that pins each line to the owning task in that task's step style.]

---
```

## Task Structure

````markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.ts`
- Modify: `exact/path/to/existing.ts:123-145`
- Test: `tests/exact/path/to/file.spec.ts`

**Interfaces:**
- Consumes: [What this task uses from earlier tasks — exact signatures]
- Produces: [What later tasks rely on — exact function names, parameter and return types]

- [ ] **Step 1: Write the failing test**

```ts
import { expect, test } from "bun:test";

test("specific behavior", () => {
  expect(targetFn(input)).toEqual(expected);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test tests/exact/path/to/file.spec.ts`
Expected: FAIL with "targetFn is not defined"

- [ ] **Step 3: Implement `targetFn(input: InputType): ResultType` in `exact/path/to/file.ts`**

One line on the approach when the signature and test leave a choice (which library call or data structure); include a code block only for an algorithm they do not determine.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test tests/exact/path/to/file.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add tests/exact/path/to/file.spec.ts exact/path/to/file.ts
git commit -m "feat: add specific feature"
```
````

## What a Step Contains

A step is done when the implementer can write exactly one reasonable thing from it — unambiguous, not complete:

- **A test step:** The test's name and assertions as code, using exact values from the spec.
- **A code step:** The exact signature (name, parameters, return type), target file, and pinned spec values. Include a body only for algorithms not determined by the signature and tests, or exact copy fixed by the spec.
- **A verification step:** The command to run and the expected output.
- **A reference to another task:** Use that task's `Interfaces` block; do not repeat its code.

A plan longer than the code it describes has written the code instead. Lines that decide nothing (`"TBD"`, `"handle edge cases"`, `"add appropriate validation"`, `"write tests for the above"`, or undefined types/functions) are the opposite failure; self-review catches both.

## Self-Review

After writing the complete plan, check it against the spec with fresh eyes. Run this checklist yourself — not via a subagent dispatch:

1. **Spec coverage:** Skim each section/requirement in the spec. Can you point to a task that implements it? Add tasks for any gaps.
2. **Step scan:** Every step lets the implementer write one reasonable thing without carrying excess code. Replace vague lines and over-long function bodies alike.
3. **Type consistency:** Verify types, method signatures, and property names match across tasks (for example, `clearLayers()` in Task 3 vs `clearFullLayers()` in Task 7 is a bug).
4. **Review Focus:** Confirm each implied input class or failure mode is exercised by a task test; list the five uncovered ones most likely to fail in `Review Focus` and add their tests to owning tasks. An empty section means you checked and found none.
5. **Proportion:** Compare plan length to spec length. If code blocks dominate, replace bodies with signatures, test names, and assertions while keeping steps unambiguous.

Fix any issues inline and move on.

## Execution Handoff

After saving and self-reviewing the plan, link it for your human partner to read. If an execution method was already explicitly supplied, ask them to review the plan and confirm it captures what they want, then proceed with that method. Otherwise, ask them to choose:

> **"Plan complete and saved to `docs/superpowers/plans/<filename>.md`. Please review the plan. Which execution approach would you prefer?**
>
> - **Subagent-driven** — A fresh subagent implements each task under a `sdd/cli.ts` `ExecutionLease` using `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) and `subagent-driven-development`, with a fresh reviewer checking each slice before the next starts, plus a whole-branch review at the end.
> - **Native** — I implement every task in this session, then `adversarial-reviewer` checks the whole branch via `.agents/scripts/exec/cli.ts review-package`. Cheapest and fastest; no independent per-task review until the end.
>
> **For this plan I recommend <Subagent-driven | Native>, because <one sentence from the plan: task coupling, count, and mistake cost>. Does the plan capture what you want, and which approach should we use?"**

- **If Subagent-driven chosen:** Use `subagent-driven-development` with `.agents/scripts/exec/cli.ts` and `sdd/cli.ts`.
- **If Native chosen:** Execute tasks sequentially in-session, then dispatch `adversarial-reviewer` with `.agents/scripts/exec/cli.ts review-package`.
