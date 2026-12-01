# Dev Gap Closure (RKB-08 & RKB-13) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the remaining local development gaps for `expiry-rollback` (`RKB-08`) and the `.mise.toml` / `wf02-intake.json` verification harness (`RKB-13`) so `mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json` passes from `L0` through `L4`.

**Architecture:** Two independent, parallelizable tasks with disjoint `scope_paths`: Task 1 (`RKB-08`) delivers the atomic Redis Lua CAS rollback script (`scripts/lua/rollback_order.lua`), the dual-trigger n8n workflow (`workflows/wf06-expiry-rollback.json`), and its L2/L3 Bun integration suite (`workflows/tests/expiry.test.ts`). Task 2 (`RKB-13`) aligns `.mise.toml` with the `L2`/`L3`/`L4` task names expected by `.agents/scripts/tdd/cli.ts` and clears the two `[BP-05]` HTTP error-handling warnings in `workflows/wf02-intake.json` without altering `intake.test.ts` behavior.

**Tech Stack:** Bun `1.4.4`, Redis `7.2.4` (Lua 5.1), n8n workflow JSON (`n8n-lint`, `n8n-workflow-validator`), Miniflare `3.20250214.0`, `mise`.

**Spec:** `.scratch/expiry-rollback/spec.draft.md`, `.scratch/expiry-rollback/dossiers/TECH-006-expiry-rollback.md`, `.scratch/expiry-rollback/tickets/RKB-08-expiry-rollback.md`, `.scratch/expiry-rollback/tickets/RKB-13-dev-harness-lint-fix.md`, `tests/e2e/rkb-local-flow.test.ts`

## Global Constraints

- Never edit outside the task's `ExecutionLease.scope_paths`; `tests/e2e/**` is locked to `architect`/`planner` (`evaluateTestsE2eLock`) and MUST NOT be modified by `implementer`.
- Both `RKB-08` and `RKB-13` touch `ONE_WAY_DOOR_GLOBS` (`scripts/lua/**`, `workflows/**`), requiring `approved_one_way_doors` on the active lease.
- All n8n workflows MUST have `"active": false` in git, `<= 25` nodes, `"executionOrder": "v1"`, and pass `mise run lint:workflows` (`0` warnings) and `mise run validate:workflows:deep`.
- Redis Lua scripts MUST use integer-gram arithmetic (`math.floor(x * 1000 + 0.5)`) formatted `"%.2f"` (zero `INCRBYFLOAT`, zero raw floats) and reject non-`PENDING_PAYMENT` transitions before mutating stock or codes.
- Telegram `sendMessage` MUST use `parse_mode: "HTML"` with `&`, `<`, `>` escaped, `reorder:{order_id}` `<= 64` UTF-8 bytes, and `answerCallbackQuery` `< 3,000 ms` treating `400 query is too old` as an idempotent no-op.
- Use granular verification commands; never use aggregate `mise run lint` or `mise run test` directly during task execution (only the final orchestrator `tdd/cli.ts verify --layer all --json` gate).

## Review Focus

1. **Settlement vs. Expiry Race (`PAID` overwrite):** `rollback_order.lua` invoked when `order:{order_id}:status` is `"PAID"` MUST return `{ err = "ABORTED_ALREADY_PAID" }` and leave `stock:{sku}` and `active_codes:{subtotal}` untouched (pinned in Task 1 Step 1).
2. **Duplicate Trigger Idempotency (`EXPIRED` / `CANCELLED`):** Re-running `rollback_order.lua` on an already-terminal order MUST return `{ err = "ABORTED_ALREADY_TERMINAL" }` with zero double-restoration (pinned in Task 1 Step 1).
3. **Stale Telegram Callback (`400 query is too old`):** `wf06-expiry-rollback.json` `answerCallbackQuery` receiving HTTP `400` `"query is too old"` MUST continue to rollback as an idempotent no-op rather than aborting (pinned in Task 1 Step 1).
4. **Oversized `reorder:{order_id}` Callback & Unescaped HTML:** `reorder:{order_id}` exceeding `64` UTF-8 bytes MUST be rejected at payload construction, and `&`, `<`, `>` in HTML notice fields MUST be escaped (pinned in Task 1 Step 1).
5. **WF-02 `[BP-05]` Regression Guard on `Call Hermes Coprocessor`:** Adding `retryOnFail: true` to clear `[BP-05]` MUST preserve `maxTries: 1` and `onError: "continueErrorOutput"` so `workflows/tests/intake.test.ts` continues to pass all assertions (pinned in Task 2 Step 1).

---

### Task 1: Expiry & Cancellation 4-Step Atomic Rollback (`RKB-08`)

**Files:**
- Create: `scripts/lua/rollback_order.lua`
- Create: `workflows/wf06-expiry-rollback.json`
- Test: `workflows/tests/expiry.test.ts`

**Interfaces:**
- Consumes: `scripts/lua/reserve_stock.lua` (`stock:{sku}` `"%.2f"` format), `scripts/lua/alloc_paycode.lua` (`active_codes:{subtotal}` ZSET), `tests/e2e/rkb-local-flow.test.ts:147-156` `EVAL` call contract.
- Produces:
  - `scripts/lua/rollback_order.lua`: Redis Lua script accepting `KEYS = [order_status_key, stock_key, active_codes_key, optional_pending_expiry_zset]` and `ARGV = [target_status, qty_kg_str, unique_code_str, optional_order_id]`; returns `[target_status, new_stock_str]` or `{ err = "ABORTED_ALREADY_PAID" | "ABORTED_ALREADY_TERMINAL" | "INVALID_ARGS" }`.
  - `workflows/wf06-expiry-rollback.json`: n8n workflow (`"active": false`, `<= 25` nodes) with 60s `scheduleTrigger` (`EXPIRED`) and `executeWorkflowTrigger` (`cancel:{order_id}` -> `CANCELLED`), `lock:order:{order_id}` (`PX 10000`), `rollback_order.lua`, `Pesanan_B2B` update (`retryOnFail: true`, `maxTries: 3`, `waitBetweenTries: 5000`), and `tg-mock` (`8081`) HTML `sendMessage` (`reorder:{order_id}` `<= 64` bytes).

- [ ] **Step 1: Write the failing tests (`RED`) in `workflows/tests/expiry.test.ts`**

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

describe("RKB-08: Expiry & Cancellation 4-Step Atomic Rollback", () => {
  test("CAS guard aborts rollback of PAID order without restoring stock or code", async () => {
    // Seed order:ORD-2002:status = "PAID", stock:RKB-ARG-CIKAS = "47.50", active_codes:120000 = {77}
    // EVAL rollback_order.lua with target "EXPIRED"
    expect(err.message).toContain("ABORTED_ALREADY_PAID");
    expect(stockAfter).toBe("47.50");
    expect(codeScoreAfter).not.toBeNull();
  });

  test("Duplicate rollback on EXPIRED or CANCELLED order is idempotent no-op", async () => {
    // EVAL rollback_order.lua when status is "EXPIRED" and when status is "CANCELLED"
    expect(err.message).toContain("ABORTED_ALREADY_TERMINAL");
    expect(stockAfter).toBe("47.50");
  });

  test("Valid PENDING_PAYMENT rollback restores integer-gram stock, removes ZSET entries, and sends HTML notice", async () => {
    // Seed ORD-2003 PENDING_PAYMENT, stock "47.50", qty "1.00", code "77", orders:pending_expiry
    // Run rollback_order.lua + WF-06 payload builder against local tg-mock
    expect(stockAfter).toBe("48.50");
    expect(statusAfter).toBe("EXPIRED");
    expect(codeScoreAfter).toBeNull();
    expect(pendingExpiryScoreAfter).toBeNull();
    expect(sentPayload.parse_mode).toBe("HTML");
    expect(Buffer.byteLength(reorderCallbackData, "utf8")).toBeLessThanOrEqual(64);
  });

  test("Manual cancel ACKs answerCallbackQuery < 3000 ms and treats 'query is too old' 400 as no-op", async () => {
    expect(ackLatencyMs).toBeLessThan(3000);
    expect(staleAckHandledCleanly).toBe(true);
  });

  test("Rejects reorder:{order_id} > 64 UTF-8 bytes and escapes &, <, > in HTML", () => {
    expect(() => buildReorderCallbackData("ORD-" + "X".repeat(60))).toThrow();
    expect(escapeHtml("A & B <C>")).toBe("A &amp; B &lt;C&gt;");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workflows/tests/expiry.test.ts`
Expected: FAIL with missing `scripts/lua/rollback_order.lua` and `workflows/wf06-expiry-rollback.json`.

- [ ] **Step 3: Implement `scripts/lua/rollback_order.lua` and `workflows/wf06-expiry-rollback.json` (`GREEN`)**

1. In `scripts/lua/rollback_order.lua`:
   - Validate `#KEYS >= 3` and `#ARGV >= 3`, `ARGV[1]` in `{"EXPIRED", "CANCELLED"}`, and `ARGV[2]` matches non-negative 2-decimal `kg` format (`parse_non_negative_decimal`).
   - Step 1 CAS: `local status = redis.call("GET", KEYS[1])`; if `status == "PAID"` return `{ err = "ABORTED_ALREADY_PAID" }`; if `status ~= "PENDING_PAYMENT"` return `{ err = "ABORTED_ALREADY_TERMINAL" }`.
   - Set `KEYS[1]` to `ARGV[1]`.
   - Step 2 Stock Restore: read `KEYS[2]` (`stock:{sku}`), add `math.floor(qty_kg * 1000 + 0.5)` to `cur_g`, write `string.format("%.2f", (cur_g + qty_g) / 1000)` back to `KEYS[2]`. If `KEYS[4]` and `ARGV[4]` are non-empty, `redis.call("ZREM", KEYS[4], ARGV[4])` (`orders:pending_expiry`).
   - Step 3 Code Release: `redis.call("ZREM", KEYS[3], ARGV[3])` (`active_codes:{subtotal}`).
   - Return `{ ARGV[1], next_stock }`.
2. In `workflows/wf06-expiry-rollback.json`:
   - Author valid n8n workflow JSON (`"active": false`, `"settings": { "executionOrder": "v1" }`, `<= 25` nodes) with `scheduleTrigger` (60s `ZRANGEBYSCORE orders:pending_expiry -inf <now>`), `executeWorkflowTrigger` (`cancel:{order_id}`), `Answer Callback Query` HTTP Request (`timeout: 2500`, `neverError: true`, `onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 1`), Redis lock + `rollback_order.lua` Code node, `Update Pesanan_B2B` HTTP Request (`onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 3`, `waitBetweenTries: 5000`), and `Send Telegram Rollback Notice` HTTP Request (`parse_mode: "HTML"`, `&`/`<`/`>` escaped, `reorder:{order_id}` `<= 64` bytes, `onError: "continueErrorOutput"`, `retryOnFail: true`).

- [ ] **Step 4: Run tests and workflow lint to verify they pass**

Run: `bun test workflows/tests/expiry.test.ts && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS (`0` failed tests, `0` `n8n-lint` warnings on `wf06-expiry-rollback.json`, deep schema validation passes).

- [ ] **Step 5: Commit**

```bash
git add scripts/lua/rollback_order.lua workflows/wf06-expiry-rollback.json workflows/tests/expiry.test.ts
git commit -m "feat(expiry-rollback): add atomic rollback_order.lua and wf06-expiry-rollback"
```

---

### Task 2: Align `.mise.toml` L2/L3/L4 Test Tasks & Clear WF-02 `[BP-05]` Warnings (`RKB-13`)

**Files:**
- Modify: `.mise.toml:120-131`
- Modify: `workflows/wf02-intake.json:60-66,140-148`
- Test: `workflows/tests/intake.test.ts` (existing regression suite; do not modify)

**Interfaces:**
- Consumes: `.agents/scripts/tdd/cli.ts:1053,1066,1073` (`mise run test:contracts`, `mise run test:edge:local`, `mise run test:e2e`), `workflows/tests/intake.test.ts:787-790` (`maxTries: 1`, `onError: "continueErrorOutput"`).
- Produces:
  - `.mise.toml` tasks: `[tasks."test:contracts"]`, `[tasks."test:edge:local"]`, `[tasks."test:e2e"]`.
  - `workflows/wf02-intake.json`: `"retryOnFail": true` on `"Answer Callback Query"` and `"Call Hermes Coprocessor"` (keeping `"maxTries": 1` and `"onError": "continueErrorOutput"`).

- [ ] **Step 1: Verify current `RED` state via CLI**

Run: `mise run test:contracts; mise run lint:workflows`
Expected: FAIL on `mise run test:contracts` (`task not found`), and `lint:workflows` emits `2` `[BP-05]` warnings on `workflows/wf02-intake.json` (`Answer Callback Query`, `Call Hermes Coprocessor`).

- [ ] **Step 2: Assert `workflows/tests/intake.test.ts` baseline**

Run: `(cd workflows && bun test tests/intake.test.ts)`
Expected: PASS (establishes baseline before editing `workflows/wf02-intake.json`).

- [ ] **Step 3: Update `.mise.toml` and `workflows/wf02-intake.json` (`GREEN`)**

1. In `.mise.toml` under `# --- Testing Suites ---`, add:
```toml
[tasks."test:contracts"]
description = "Execute L2 workflow contract and integration tests"
run = "(cd workflows && bun test)"

[tasks."test:edge:local"]
description = "Execute L3 Cloudflare Workers edge fulfillment tests via Miniflare"
run = "(cd workers && bun test)"

[tasks."test:e2e"]
description = "Execute L4 local end-to-end verification suite"
run = "bun test tests/e2e"
```
2. In `workflows/wf02-intake.json`:
   - On node `"Answer Callback Query"` (`wf02-ack-callback`), add `"retryOnFail": true,` and `"maxTries": 1,` alongside `"onError": "continueErrorOutput"`.
   - On node `"Call Hermes Coprocessor"` (`wf02-call-hermes`), change `"retryOnFail": false` to `"retryOnFail": true` while preserving `"maxTries": 1` and `"onError": "continueErrorOutput"`.

- [ ] **Step 4: Run tests and lint to verify they pass**

Run: `mise run lint:workflows && mise run test:contracts && mise run test:edge:local`
Expected: PASS (`0` warnings from `n8n-lint`, `test:contracts` and `test:edge:local` exit `0`, all `intake.test.ts` assertions pass).

- [ ] **Step 5: Commit**

```bash
git add .mise.toml workflows/wf02-intake.json
git commit -m "chore(harness): add test:contracts/edge:local/e2e tasks and clear wf02 BP-05"
```

---

## Final Verification Gate (Post-Merge / Orchestrator)

After both Task 1 and Task 2 are merged and leases released, run the full 5-layer local verification matrix:

```bash
mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json
```

Expected: `L0`, `L1`, `L2`, `L3`, and `L4` (`tests/e2e/rkb-local-flow.test.ts`) all pass with exit code `0`.
