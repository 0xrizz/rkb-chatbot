# Writing Good Tests

Design tests that catch real regressions rather than echoing implementation details or mocking away the system under test.

## Principle 1: Name the Break

Before writing a test body, state the concrete production defect that would make this test fail.

- **Derive expectations independently**: Compute expected outputs from the specification, not by calling or copying the production formula (`want` must not mirror `got`'s calculation).
- **No change detectors**: Do not assert exact log wording, private field names, or arbitrary call counts unless the contract requires them.
- **Test behavior, not source text**: Never grep source files in a test (`tdd/cli.ts audit` flags `SOURCE_GREP`).
- **Test your code, not the framework**: Do not write tests that only verify `pydantic`, `bun:test`, or `zod` built-ins.

**Gate Function (Principle 1):**
Before finalizing any assertion, ask: *"If I broke the production logic inside this function, would this test fail for the right reason?"*

## Principle 2: Exercise the Real Thing

- **Mocks earn no assertions**: Assert on returned values, state transitions, HTTP responses, or persisted records — never on `expect(mock).toHaveBeenCalled()` alone (`tdd/cli.ts audit` flags `OVER_MOCKING`).
- **Inject dependencies at the seam**: Prefer constructor/parameter dependency injection with typed SDK-style interfaces over module-level monkey-patching or generic `fetch(endpoint, options)` stubs.
- **Mirror real data completely**: Test fixtures must match real schemas (valid Telegram `update_id`, real EMVCo TLV tags, valid Redis key formats).
- **Production classes carry production methods only**: Never add test-only `destroy()`, `resetForTest()`, or backdoor setters to production modules.
- **Prefer real components**: Use real ephemeral Redis/Lua (`L3`) and real Miniflare (`L3`) at integration boundaries.

**Gate Function (Principle 2):**
Ask: *"Does this test exercise the real code path I am shipping, or am I testing my own mock?"*

## The Mutation Check (5 Mental Mutations)

Mentally apply five mutations to your production code and confirm your tests catch all five:
1. Wrong constant or argument passed to a helper
2. Inverted or wrong conditional branch
3. Missing side effect (dropped cache write, skipped event, missing audit entry)
4. Empty or default return value instead of computed result
5. Missing validation for zero, empty string, `null`/`undefined`, unauthorized, or malformed input

## Quick Reference

| Anti-Pattern | Fix |
|---|---|
| `expect(true).toBe(true)` or no assertions | Assert specific contract output (`VACUOUS_ASSERTION`) |
| `test.skip` / empty test body | Implement or delete (`EMPTY_OR_SKIPPED_TEST`) |
| Asserting on `mock.calls` only | Assert on observable output or state |
| Recomputing `expected = fn(input)` | Use literal, independently derived expected values |
| Testing private helper directly | Test through the public Seam |
| Reading `.ts`/`.py` source with `fs.readFileSync` in unit test | Execute the module instead (`SOURCE_GREP`) |
| Coupled `new Client()` inside handler | Inject client via parameter/factory |
| Shared mutable fixture across tests | Fresh fixture per test (DAMP over DRY) |
| Multiple unrelated behaviors in one test | One assertion concept per test (Arrange-Act-Assert) |
| Test-only methods on production class | Remove them; configure via public constructor/options |

## Warning Signs

- Test passes immediately on first write (never saw RED)
- More lines of mock setup than actual behavior under test
- Copying production expressions into `expected`
- Changing production code without any test failing
- Tests coupled to internal helper names rather than public contracts
- Skipping edge cases (empty, boundary, malformed, concurrent)
