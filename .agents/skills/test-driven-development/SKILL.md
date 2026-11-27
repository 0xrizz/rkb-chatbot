---
name: test-driven-development
description: Use when implementing any feature, bugfix, or Lua/Worker change, before writing implementation code.
origin: inspired
inspired_by: "upstream/global/skills/test-driven-development/ + upstream/community/mattpocock-skills/skills/engineering/tdd/ + upstream/community/addyosmani-agent-skills/skills/test-driven-development/"
---

# Test-Driven Development (TDD)

Write the test first, watch it fail for the right reason, write minimal code to pass, and refactor while keeping the suite green.

**Violating the letter of the rules is violating the spirit of the rules.**

## The Iron Law

```
NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST
```

Write code before the test? Delete it. Start over.

**No exceptions:**
- Do not keep it as "reference"
- Do not "adapt" it while writing tests
- Do not look at it
- Delete means delete. Implement fresh from tests. Period.

## When to Use and Exceptions

Always apply for new features, bug fixes, refactoring, and behavior changes. Exceptions require the human partner's explicit permission (throwaway prototypes, generated code, configuration-only edits with `--skip-red-check`).

Discover repo test commands first: in RKB, run `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3|L4|all>` and granular `mise run <task>` targets (never aggregate `mise run test` or `mise run lint`).

## Red-Green-Refactor Cycle and RKB Phase Locks

```dot
digraph tdd_cycle {
  rankdir=LR;
  red [label="RED\nWrite failing test" shape=box];
  verify_red [label="Verify RED\nFails for right reason?" shape=diamond];
  green [label="GREEN\nMinimal code" shape=box];
  verify_green [label="Verify GREEN\nAll tests pass?" shape=diamond];
  refactor [label="REFACTOR\nClean up" shape=box];
  next [label="Next vertical slice" shape=box];

  red -> verify_red;
  verify_red -> red [label="no: wrong failure\nor passed"];
  verify_red -> green [label="yes"];
  green -> verify_green;
  verify_green -> green [label="no"];
  verify_green -> refactor [label="yes"];
  refactor -> verify_green;
  verify_green -> next [label="yes, green"];
}
```

- **RKB `ExecutionLease` Locks**: Arm `RED` via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --phase RED` (`RED` blocks production edits until failing test output appears in `transcript.jsonl`, unless `--skip-red-check` is authorized). `GREEN` locks existing test files so assertions cannot be weakened. `REFACTOR` preserves green status. `tests/e2e/**` is locked to `planner` and `architect` roles only.
- **Suite-Wide Honesty**: "Other tests" means the full scoped project suite, not only your new file. Omitting red tests watched scrolling past is falsification by omission.

## Seams, Vertical Slicing, and Prove-It Bug Fixes

- **Seams and Vertical Slices**: Agree on the public Seam under test first, then iterate with vertical tracer bullets (1 test -> 1 implementation -> repeat) rather than horizontal slicing (all tests first, then all implementation).
- **Prove-It Pattern (Bug Fixes)**: Reproduce the bug in a failing test first:
  `Bug report -> Write failing test -> Verify RED -> Fix minimal code -> Verify GREEN -> Refactor`

## Good vs. Bad Examples

**RED — Test real behavior, not mocks:**

```typescript
// <Good> Real behavior and real counter
import { expect, test } from "bun:test";
test("retries failed operations 3 times before succeeding", async () => {
  let attempts = 0;
  const op = () => (++attempts < 3 ? Promise.reject(new Error("fail")) : Promise.resolve("ok"));
  expect(await retryOperation(op)).toBe("ok");
  expect(attempts).toBe(3);
});

// <Bad> Mock-only assertion and vague name
test("retry works", async () => {
  const mockFn = mock().mockRejectedValueOnce(new Error("fail")).mockResolvedValueOnce("ok");
  await retryOperation(mockFn);
  expect(mockFn).toHaveBeenCalledTimes(2);
});
```

**GREEN — Minimal code, no speculative extras (`submitForm` bug fix):**

```typescript
// <Good> Minimal check matching the failing test
export function submitForm(data: { email?: string }) {
  if (!data.email?.trim()) return { ok: false, error: "Email required" };
  return { ok: true };
}

// <Bad> Speculative options, backoff, or unrequested abstractions before a second test requires them
```

For deep test design rules (Name the Break, Exercise the Real Thing, Mutation Check, DI vs. mocking, DAMP/AAA), read [references/writing-good-tests.md](references/writing-good-tests.md).

## RKB 5-Layer Verification Matrix

| Layer | Scope | Tooling and Threshold |
|---|---|---|
| **L0** | Static lint, security scan, AST banned-API scan, TDD audit | `edge/cli.ts check`, `tdd/cli.ts audit`, `tsc --noEmit`, `ruff` |
| **L1** | Isolated unit tests | `pytest` and `bun test` (`85%` minimum coverage) |
| **L2** | Contract tests | `mise run test:contracts` (Pydantic schemas, Telegram Bot API, EMVCo QRIS tags) |
| **L3** | Ephemeral local service integration | `mise run test:redis:lua`, `mise run test:edge:local` (`redis-server` `16379`, `miniflare`, `tg-mock`) |
| **L4** | End-to-end acceptance | `tests/e2e/**` (Evaluator `planner` / `architect` only) |

Stack guides: [references/bun-workers.md](references/bun-workers.md), [references/pytest-hermes.md](references/pytest-hermes.md), [references/redis-lua-miniflare.md](references/redis-lua-miniflare.md).

## Verification Checklist

- [ ] Every new function or method has a test that failed before implementation
- [ ] Watched each test fail for the expected reason (missing feature/bug, not typo)
- [ ] Wrote minimal code to pass each test
- [ ] All tests pass with pristine output (no warnings or errors)
- [ ] Tests use real code and real doubles at boundaries (not mock behavior)
- [ ] Edge cases and error paths covered
- [ ] `tdd/cli.ts audit` and `edge/cli.ts check` pass
- [ ] Full scoped suite verified green

## When Stuck

| Problem | Solution |
|---|---|
| Do not know how to test | Write the wished-for API first; ask the human partner if the seam is unclear |
| Test too complicated | Design is too coupled; simplify the interface before writing more code |
| Must mock everything | Code is tightly coupled; inject dependencies at the boundary |
| Test setup is huge | Extract focused factories/helpers or split the module |

## Common Rationalizations

| Excuse | Reality |
|---|---|
| "Too simple to test" | Simple code breaks. Test takes 30 seconds. |
| "I'll test after" | Tests written after pass immediately — which proves nothing. Test-first forces failure. |
| "Tests after achieve same goals (spirit not ritual)" | Tests-after answer "what does this do?"; tests-first answer "what should this do?" Coverage without proof the tests work. |
| "Already manually tested" | Manual testing is ad-hoc: no record, no re-runnable proof, easy to miss edge cases under pressure. |
| "Deleting X hours is wasteful" | Sunk cost fallacy. Keeping code you cannot trust is the real waste. |
| "Keep as reference, write tests first" | You will adapt it. That is testing after. Delete means delete. |
| "Need to explore first" | Fine. Throw away exploration, start with TDD. |
| "Test hard = design unclear" | Listen to the test. Hard to test means hard to use. |
| "TDD will slow me down" | TDD IS the pragmatic path: prevents regressions and lets you refactor without fear. |
| "Manual test faster" | Manual does not prove edge cases. You will re-test every change. |
| "Existing code has no tests" | You are improving it. Add tests for the existing code you touch. |
| "The code is self-explanatory" | Tests ARE the executable specification. Self-explanatory code still regresses silently. |
| "Let me run the tests again just to be extra sure" | Do not repeat the same command on unchanged code. Change code or inspect output. |

## Red Flags - STOP and Start Over

- Code before test; test after implementation; test passes immediately on first run
- Cannot explain why the test failed; tests added "later"
- Rationalizing "just this once", "I already manually tested it", "Tests after achieve the same purpose", "It's about spirit not ritual"
- "Keep as reference" / "adapt existing code"; "Already spent X hours, deleting is wasteful"
- "TDD is dogmatic, I'm being pragmatic"; "This is different because..."
- Reaching for default `npm test` without checking repo; bug fixes without reproduction tests; skipping tests to pass CI; re-running identical test command with no code change

**All of these mean: Delete code. Start over with TDD.**

## Final Rule

```
Production code -> test exists and failed first
Otherwise -> not TDD
```

No exceptions without your human partner's permission.
