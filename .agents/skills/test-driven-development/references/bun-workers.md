# Bun Test and Cloudflare Workers Testing

## Test Runner Standard

TypeScript and JavaScript modules in this repository execute exclusively with `bun test` (`L1` unit and `L2` contract tests). Never introduce `vitest`, `happy-dom`, `drizzle`, or `d1`.

```bash
bun test --coverage
```

Maintain at least `85%` `L1` coverage across modified TypeScript modules and verify with `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1`.

## Arrange-Act-Assert and DAMP Conventions

- **Arrange-Act-Assert (AAA)**: Separate setup, invocation, and assertion clearly.
- **DAMP over DRY**: Keep each test self-contained and readable rather than hiding setup behind opaque shared helpers.
- **One Assertion Concept Per Test**: Test one behavioral contract per `test(...)` block.

## Cloudflare Workers Handler Pattern

Test Worker `fetch` handlers directly against standard `Request` and `Response` Web APIs with explicit environment bindings:

```typescript
import { describe, expect, test } from "bun:test";
import worker from "../src/index";

describe("webhook ingress", () => {
  test("returns 400 when payload is missing update_id", async () => {
    const req = new Request("https://worker.local/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    const res = await worker.fetch(req, {} as Env, {} as ExecutionContext);
    expect(res.status).toBe(400);
  });
});
```

## Guardrails

- Assert on HTTP status codes, headers, and parsed JSON bodies rather than internal helper calls.
- Keep `tests/e2e/**` (`L4`) untouched during implementer slices; Evaluator (`planner`/`architect`) roles own end-to-end acceptance specs.
- Run `mise x bun -- bun .agents/scripts/tdd/cli.ts audit` and `mise x bun -- bun .agents/scripts/edge/cli.ts check` (`L0`) before reporting completion.
