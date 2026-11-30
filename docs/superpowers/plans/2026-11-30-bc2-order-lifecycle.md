# BC2 OrderLifecycle (Dev) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement Bounded Context 2 (`OrderLifecycle`) for the local development (`full local`) profile across conversational intake (`RKB-05`), atomic decimal-kg inventory reservation (`RKB-06`), and 4-step expiry/cancellation rollback (`RKB-08`).

**Architecture:** n8n `WF-01` acknowledges Telegram webhooks in `< 50 ms` using Redis `idemp:tg:{update_id}` (`NX EX 900`) and dispatches `WF-02` to Hermes (`:8642` backed by local `9router` `http://host.docker.internal:20128/v1`, `ROUTER_MODEL=gemini hydrogen low`), bypassing external `GEMINI_API_KEY` in dev to degrade directly to Tier 3 `InlineKeyboardMarkup`. Checkout and rollback execute under `lock:order:{order_id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`) using integer-gram Redis Lua CAS scripts (`reserve_stock.lua`, `rollback_order.lua`) verified against isolated Redis (`16379`) and `tg-mock` (`8081`).

**Tech Stack:** TypeScript (`bun test`), Python 3.12 (`uv`, Pydantic v2, FastAPI, SQLite WAL+FTS5, `pytest`), Redis 7.2 Lua (`127.0.0.1:16379`), n8n workflow JSON (`workflows/*.json`), `tg-mock` (`127.0.0.1:8081`), `9router` (`http://host.docker.internal:20128/v1`).

**Spec:**
- `.scratch/conversational-intake/spec.draft.md` and `.scratch/conversational-intake/dossiers/TECH-004-conversational-intake.md` (`RKB-05`)
- `.scratch/inventory-reservation/spec.draft.md` and `.scratch/inventory-reservation/dossiers/TECH-005-inventory-reservation.md` (`RKB-06`)
- `.scratch/expiry-rollback/spec.draft.md` and `.scratch/expiry-rollback/dossiers/TECH-006-expiry-rollback.md` (`RKB-08`)

## Global Constraints

- Scope is **Development (`full local`)** ONLY: `ROUTER_BASE_URL=http://host.docker.internal:20128/v1`, `ROUTER_MODEL=gemini hydrogen low`, empty `GEMINI_API_KEY` (Tier 2 bypasses Google AI Studio and routes to Tier 3 `InlineKeyboardMarkup`), `tg-mock` on `127.0.0.1:8081`, and isolated Redis on `127.0.0.1:16379`. Zero production VPS, `cloudflared`, or live Google Sheets deployment steps.
- Canonical SKUs: `RKB-ARG-CIKAS`, `RKB-ARG-KLPK`, `RKB-ARG-MNTG`, `RKB-ARG-GB`, `RKB-BLD-RENGG` (forbids `25kg`), `RKB-DRP-ASSORT` (`100g` only).
- Allowed packaging tiers: `100g` (`0.1 kg`), `200g` (`0.2 kg`), `1kg` (`1.0 kg`), `25kg` (`25.0 kg` green bean).
- Hermes (`hermes/src/slots/**`) operates strictly in Tier 1 (`INIT`, `FAQ_CONSULT`, `DRAFT`) with `ConfigDict(extra="forbid")` and never mutates Tier 2 `Pesanan_B2B` or `stock:{sku}`.
- Never use `INCRBYFLOAT`, never return raw Lua floats, and never coerce `redis.call("GET", k) == false` to `"0"`.
- All Telegram outbound messages use `parse_mode: "HTML"` (`&`, `<`, `>` escaped) and `callback_data <= 64` UTF-8 bytes; `answerCallbackQuery` completes in `< 3,000 ms`.
- Every edit must stay strictly inside the owning ticket's `scope_paths`; `tests/e2e/**` is locked to `planner`/`architect`.

## Review Focus

1. Concurrent `HALF_OPEN` canary probes (`cb:probe:hermes` `SET ... 1 NX PX 5000`) when `cb:state:hermes` expires: only one probe winner calls Hermes (`4,000 ms` cap) while concurrent turns route to Tier 3 `InlineKeyboardMarkup`, and a failed canary extends `cb:state:hermes` to `120s` (pinned in Task 1 `workflows/tests/intake.test.ts`).
2. Non-numeric or malformed `ARGV` quantity passed to `scripts/lua/reserve_stock.lua` (e.g., `"abc"` or `""`): script fails closed with `INVALID_NUMBER` without mutating any `stock:{sku}` key (pinned in Task 2 `scripts/test-redis-lua.sh`).
3. Stale `lock:order:{order_id}` or `lock:inventory:{sku}` token release after `PX` TTL expiry: token-checked Lua `DEL` (`GET == ARGV[1]`) returns `0` and leaves another owner's active lock intact (pinned in Task 2 `workflows/tests/inventory.test.ts`).
4. Cross-`chat_id` forged `cancel:{order_id}` callback (`callback_query.message.chat.id != order:{order_id}:meta.chat_id`): `WF-06` rejects the cancel, preserves `PENDING_PAYMENT`, and mutates zero stock or `active_codes` (pinned in Task 3 `workflows/tests/expiry.test.ts`).
5. Stale Telegram `answerCallbackQuery` returning HTTP `400` `"Bad Request: query is too old"` on `cancel:{order_id}`: `WF-06` treats it as an idempotent no-op and completes the 4-step rollback without alerting (pinned in Task 3 `workflows/tests/expiry.test.ts`).

---

### Task 1: Conversational Intake, Pola A Fast-ACK & Dev 3-Tier CB (`RKB-05`)

**Files:**
- Create: `hermes/src/slots/__init__.py`
- Create: `hermes/src/slots/models.py`
- Create: `hermes/src/slots/validator.py`
- Create: `hermes/src/slots/session_db.py`
- Create: `workflows/wf01-ingress.json`
- Create: `workflows/wf02-intake.json`
- Test: `hermes/tests/test_slots.py`
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `TECH-004` Redis keyspace (`idemp:tg:{update_id}`, `errctx:exec:{id}`, `session:{chat_id}`, `cb:failures:hermes`, `cb:state:hermes`, `cb:probe:hermes`), local `9router` (`http://host.docker.internal:20128/v1`, `gemini hydrogen low`), `tg-mock` (`http://127.0.0.1:8081`).
- Produces:
  - `OrderItemPayload`, `ShippingAddressVO`, `OrderDraftPayload`, `SlotValidationResult` (`hermes/src/slots/models.py`)
  - `validate_order_draft(payload: dict) -> SlotValidationResult` (`hermes/src/slots/validator.py`)
  - `SessionDB(db_path: str)` with `WAL`, `FTS5`, `busy_timeout=3000` (`hermes/src/slots/session_db.py`)
  - `workflows/wf01-ingress.json` (`POST /webhook/tg`, `responseMode: "responseNode"`, `SET idemp:tg:{update_id} 1 NX EX 900`, `errctx:exec:{$execution.id}` `EX 3600`)
  - `workflows/wf02-intake.json` (3-tier dev CB: Hermes `4,000 ms` `maxTries: 1` -> dev Tier 2 bypass -> Tier 3 HTML `InlineKeyboardMarkup` `<= 64` bytes)

- [ ] **Step 1: Write the failing tests (`RED`)**

In `hermes/tests/test_slots.py`:
```python
import pytest
from hermes.src.slots.validator import validate_order_draft
from hermes.src.slots.session_db import SessionDB


def test_grind_gate_requires_confirmation_for_non_whole_bean():
    res = validate_order_draft({
        "chat_id": 12345,
        "status": "DRAFT",
        "items": [{
            "sku": "RKB-ARG-CIKAS",
            "packaging_grams": "200g",
            "grind_size": "Giling Halus",
            "brewing_method_confirmed": False,
            "quantity": 1,
        }],
    })
    assert res.status == "VALIDATION_FAILED"
    assert res.action_required == "EMIT_INLINE_KEYBOARD"


@pytest.mark.parametrize("sku,tier,expected", [
    ("RKB-ARG-CIKAS", "25kg", "VALID"),
    ("RKB-BLD-RENGG", "25kg", "REJECT"),
    ("RKB-DRP-ASSORT", "200g", "REJECT"),
])
def test_per_sku_packaging_exclusions(sku: str, tier: str, expected: str):
    res = validate_order_draft({
        "chat_id": 12345,
        "status": "DRAFT",
        "items": [{
            "sku": sku,
            "packaging_grams": tier,
            "grind_size": "Biji Utuh",
            "brewing_method_confirmed": True,
            "quantity": 1,
        }],
    })
    assert res.outcome == expected


def test_extra_forbid_and_session_db_wal_fts5(tmp_path):
    res = validate_order_draft({"chat_id": 1, "status": "DRAFT", "items": [], "rogue": 1})
    assert res.status == "VALIDATION_FAILED"
    db = SessionDB(str(tmp_path / "session.db"))
    assert db.journal_mode() == "wal"
```

In `workflows/tests/intake.test.ts`:
```ts
import { expect, test } from "bun:test";

test("Pola A ingress deduplicates update_id for 900s and ACKs < 50 ms", async () => {
  // Valid secret + new update_id 9001001 -> 200 in < 50 ms, idemp:tg:9001001 EX 900
  // Duplicate update_id 9001001 -> 200 without Hermes call; bad secret -> 401
  expect(ackLatencyMs).toBeLessThan(50);
  expect(duplicateInvokedHermes).toBe(false);
  expect(badSecretStatus).toBe(401);
});

test("Dev 3-tier CB trips at 3 failures to Tier 3 InlineKeyboardMarkup and resets on 422", async () => {
  // 3rd Hermes timeout (> 4000 ms) opens cb:state:hermes (EX 60) -> tg-mock receives HTML + callback_data <= 64 bytes
  // 422 RKB_ORIGIN_REJECTED resets cb:failures:hermes to 0
  expect(cbState).toBe("OPEN");
  expect(Buffer.byteLength(callbackData, "utf8")).toBeLessThanOrEqual(64);
  expect(failuresAfter422).toBe(0);
});

test("HALF_OPEN canary single-flight lock routes losers to Tier 3 and extends to 120s on failure", async () => {
  // Concurrent turns contend on cb:probe:hermes (NX PX 5000); failed canary sets cb:state:hermes EX 120
  expect(hermesProbeCount).toBe(1);
  expect(extendedTtlSeconds).toBe(120);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run --project hermes pytest hermes/tests/test_slots.py && bun test workflows/tests/intake.test.ts`
Expected: FAIL with `ModuleNotFoundError: No module named 'hermes.src.slots'` and missing `workflows/wf01-ingress.json` / `workflows/wf02-intake.json`.

- [ ] **Step 3: Implement Hermes slot models/validator/SessionDB and n8n `WF-01` / `WF-02` workflows (`GREEN`)**

1. Create `hermes/src/slots/models.py` with Pydantic v2 `ConfigDict(extra="forbid")` models `OrderItemPayload`, `ShippingAddressVO`, `OrderDraftPayload`, and `SlotValidationResult` matching `TECH-004#L128-L228`.
2. Create `hermes/src/slots/validator.py` exporting `validate_order_draft(payload: dict) -> SlotValidationResult`: enforce per-SKU exclusions (`RKB-BLD-RENGG` forbids `25kg`; `RKB-DRP-ASSORT` allows `100g` only) and grinding gate (`grind_size != "Biji Utuh"` and `not brewing_method_confirmed` -> `status="VALIDATION_FAILED"`, `action_required="EMIT_INLINE_KEYBOARD"`).
3. Create `hermes/src/slots/session_db.py` exporting `SessionDB(db_path: str)` initializing SQLite with `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;` and an `FTS5` virtual table for Argopuro terroir/catalog FAQ queries, plus `hermes/src/slots/__init__.py`.
4. Create `workflows/wf01-ingress.json` (`POST /webhook/tg`, `responseMode: "responseNode"`, `X-Telegram-Bot-Api-Secret-Token` check -> `401` on mismatch, `SET idemp:tg:{update_id} 1 NX EX 900`, `SET errctx:exec:{$execution.id} ... EX 3600`, fast `200 OK`, async `Execute Workflow` to `WF-02`).
5. Create `workflows/wf02-intake.json` implementing the dev 3-tier circuit breaker (`cb:state:hermes`, `cb:failures:hermes`, `cb:probe:hermes` `NX PX 5000`, `4,000 ms` `maxTries: 1` Hermes call using `ROUTER_BASE_URL` / `ROUTER_MODEL`, `422` reset to `0`, dev `GEMINI_API_KEY` empty bypass -> Tier 3 `InlineKeyboardMarkup` to `tg-mock` `8081` with `parse_mode: "HTML"` and `<= 64`-byte `callback_data`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `uv run --project hermes pytest hermes/tests/test_slots.py && bun test workflows/tests/intake.test.ts`
Expected: PASS (all `test_slots.py` and `intake.test.ts` assertions green).

- [ ] **Step 5: Commit**

```bash
git add hermes/src/slots/ hermes/tests/test_slots.py workflows/wf01-ingress.json workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "feat(bc2): implement conversational intake, Pola A ingress, and dev 3-tier CB (RKB-05)"
```

---

### Task 2: Atomic Decimal-kg Inventory Reservation & Sorted Mutexes (`RKB-06`)

**Files:**
- Create: `scripts/lua/reserve_stock.lua`
- Modify: `scripts/test-redis-lua.sh:47-96`
- Create: `workflows/tests/inventory.test.ts`

**Interfaces:**
- Consumes: `TECH-005` Redis keyspace (`lock:order:{order_id}` `PX 10000`, sorted `lock:inventory:{sku}` `PX 5000`, `stock:{sku}`, `orders:pending_expiry`, `active_codes:{subtotal_idr}`), `OrderDraftPayload` from Task 1.
- Produces:
  - `scripts/lua/reserve_stock.lua`: `EVALSHA` with `KEYS[1..N]` = `stock:{sku_1..N}`, `ARGV[1..N]` = decimal `kg` strings; returns array of updated `"%.2f"` strings or `{ err = "SKU_NOT_FOUND" | "MIN_ORDER_0_1_KG" | "INSUFFICIENT_STOCK" | "INVALID_NUMBER" }`.
  - `scripts/test-redis-lua.sh`: L3 isolated Redis (`16379`) verification for decimal-kg CAS, `< 0.1 kg`, `SKU_NOT_FOUND`, `INVALID_NUMBER`, multi-SKU atomic abort, and preserved `active_codes` ZSET Nil Bulk check.
  - `workflows/tests/inventory.test.ts`: L1/L3 verification of sorted SKU lock order, token-checked lock release, `orders:pending_expiry` / `active_codes` registration, and single `PENDING_PAYMENT` commit write.

- [ ] **Step 1: Write the failing tests (`RED`)**

In `scripts/test-redis-lua.sh` (replacing lines 47-66 legacy `DECRBY` check while preserving lines 67-95 `active_codes` check):
```bash
# Assert scripts/lua/reserve_stock.lua via redis-cli -p 16379:
# 1. "48.50" - "0.2" and "10.00" - "1.0" -> returns "48.30", "9.00"
# 2. "0.05" -> ERR MIN_ORDER_0_1_KG
# 3. missing key -> ERR SKU_NOT_FOUND
# 4. non-numeric "abc" -> ERR INVALID_NUMBER (stock unchanged)
# 5. multi-SKU abort when SKU 2 insufficient -> ERR INSUFFICIENT_STOCK and SKU 1 remains "48.30"
```

In `workflows/tests/inventory.test.ts`:
```ts
import { expect, test } from "bun:test";

test("acquires sorted lock:inventory:{sku} before reserve_stock.lua and commits Pesanan_B2B once", async () => {
  // Input SKUs ["RKB-DRP-ASSORT", "RKB-ARG-CIKAS"] -> acquired ["lock:inventory:RKB-ARG-CIKAS", "lock:inventory:RKB-DRP-ASSORT"]
  expect(acquiredOrder).toEqual([
    "lock:inventory:RKB-ARG-CIKAS",
    "lock:inventory:RKB-DRP-ASSORT",
  ]);
  expect(sheetsCommitCount).toBe(1);
});

test("stale owner token cannot release another owner's expired lock", async () => {
  // Lua: if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end
  expect(releaseResultWithStaleToken).toBe(0);
  expect(currentLockValue).toBe("new-owner-token");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/test-redis-lua.sh && bun test workflows/tests/inventory.test.ts`
Expected: FAIL (`scripts/lua/reserve_stock.lua: No such file or directory` and missing `workflows/tests/inventory.test.ts`).

- [ ] **Step 3: Implement `scripts/lua/reserve_stock.lua` and update `scripts/test-redis-lua.sh` (`GREEN`)**

1. Create `scripts/lua/reserve_stock.lua`:
   - Loop `i = 1, #KEYS`: `local raw = redis.call("GET", KEYS[i])`; if `raw == false` return `{ err = "SKU_NOT_FOUND" }`.
   - Parse `tonumber(raw)` and `tonumber(ARGV[i])`; if either is `nil` return `{ err = "INVALID_NUMBER" }`.
   - Scale to integer grams: `local qty_g = math.floor(qty_kg * 1000 + 0.5)`; if `qty_g < 100` return `{ err = "MIN_ORDER_0_1_KG" }`.
   - Compute `local cur_g = math.floor(cur_kg * 1000 + 0.5)`; if `cur_g < qty_g` return `{ err = "INSUFFICIENT_STOCK" }`.
   - After all `N` keys pass validation, loop `i = 1, #KEYS`, `SET` `string.format("%.2f", (cur_g - qty_g) / 1000)`, and return the array of updated `"%.2f"` strings.
2. Update `scripts/test-redis-lua.sh` to load and test `scripts/lua/reserve_stock.lua` against Redis on `16379` for all 5 cases above while keeping the `active_codes` ZSET Nil Bulk test intact.
3. Implement `workflows/tests/inventory.test.ts` verifying sorted `lock:inventory:{sku}` acquisition, token-checked Lua lock release (including stale-token `0` guard), `orders:pending_expiry` + `active_codes` updates, and single `PENDING_PAYMENT` commit write.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/test-redis-lua.sh && bun test workflows/tests/inventory.test.ts`
Expected: PASS (`ALL LUA REGRESSION CHECKS PASSED.` and all `inventory.test.ts` tests green).

- [ ] **Step 5: Commit**

```bash
git add scripts/lua/reserve_stock.lua scripts/test-redis-lua.sh workflows/tests/inventory.test.ts
git commit -m "feat(bc2): add integer-gram reserve_stock.lua CAS and sorted mutex tests (RKB-06)"
```

---

### Task 3: Expiry & Cancellation 4-Step Atomic Rollback & PAID CAS Guard (`RKB-08`)

**Files:**
- Create: `scripts/lua/rollback_order.lua`
- Create: `workflows/wf06-expiry-rollback.json`
- Test: `workflows/tests/expiry.test.ts`

**Interfaces:**
- Consumes: `TECH-005` keys (`orders:pending_expiry`, `order:{order_id}:status`, `order:{order_id}:meta`, `active_codes:{subtotal_idr}`, `stock:{sku}`), `tg-mock` (`http://127.0.0.1:8081`).
- Produces:
  - `scripts/lua/rollback_order.lua`: Atomic Step 1 CAS (`order:{order_id}:status == "PENDING_PAYMENT"` -> target `"EXPIRED"` | `"CANCELLED"`, else `{ err = "ABORTED_ALREADY_PAID" }` or `{ err = "ABORTED_ALREADY_TERMINAL" }`), Step 2 integer-gram `stock:{sku}` restoration (`"%.2f"`) + `ZREM orders:pending_expiry`, Step 3 `ZREM active_codes:{subtotal_idr}`.
  - `workflows/wf06-expiry-rollback.json`: Dual-trigger (60s cron `ZRANGEBYSCORE orders:pending_expiry -inf now` + `cancel:{order_id}` callback with `answerCallbackQuery < 3,000 ms`), `chat_id` ownership check, `lock:order:{order_id}` (`PX 10000`), sorted `lock:inventory:{sku}` (`PX 5000`), `Pesanan_B2B` update, and Step 4 HTML `sendMessage` with `reorder:{order_id}` (`<= 64` UTF-8 bytes).

- [ ] **Step 1: Write the failing tests (`RED`)**

In `workflows/tests/expiry.test.ts`:
```ts
import { expect, test } from "bun:test";

test("Step 1 CAS aborts rollback on PAID or already-terminal orders with zero stock mutation", async () => {
  // ORD-2002 status=PAID, stock:RKB-ARG-CIKAS="47.50" -> ABORTED_ALREADY_PAID, stock remains "47.50"
  // ORD-2009 status=EXPIRED or CANCELLED -> ABORTED_ALREADY_TERMINAL, stock unchanged
  expect(paidResult.outcome).toBe("ABORTED_ALREADY_PAID");
  expect(stockAfterPaidRace).toBe("47.50");
  expect(terminalResult.outcome).toBe("ABORTED_ALREADY_TERMINAL");
});

test("60s expiry cron completes 4-step rollback and sends HTML reorder button <= 64 bytes", async () => {
  // ORD-2003 PENDING_PAYMENT (1.0 kg RKB-ARG-CIKAS, code 77), stock="47.50" -> "48.50"
  // Removed from orders:pending_expiry & active_codes:{subtotal_idr}; tg-mock receives HTML + reorder:ORD-2003
  expect(restoredStock).toBe("48.50");
  expect(codeScoreAfter).toBeNull();
  expect(Buffer.byteLength(reorderCallbackData, "utf8")).toBeLessThanOrEqual(64);
});

test("manual cancel verifies chat_id ownership, ACKs < 3000 ms, and treats query-too-old 400 as no-op", async () => {
  // Forged chat_id != meta.chat_id -> rejected, status remains PENDING_PAYMENT
  // Valid owner click -> answerCallbackQuery < 3000 ms, status=CANCELLED
  // Stale callback returning 400 "query is too old" -> rollback still completes without error alert
  expect(forgedCancelStatus).toBe("PENDING_PAYMENT");
  expect(ackMs).toBeLessThan(3000);
  expect(staleCallbackOutcome).toBe("CANCELLED");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workflows/tests/expiry.test.ts`
Expected: FAIL (`scripts/lua/rollback_order.lua` and `workflows/wf06-expiry-rollback.json` do not exist).

- [ ] **Step 3: Implement `scripts/lua/rollback_order.lua` and `workflows/wf06-expiry-rollback.json` (`GREEN`)**

1. Create `scripts/lua/rollback_order.lua`:
   - Step 1 CAS: read `order:{order_id}:status`; if `"PAID"` return `{ err = "ABORTED_ALREADY_PAID" }`; if `~= "PENDING_PAYMENT"` return `{ err = "ABORTED_ALREADY_TERMINAL" }`. Set `order:{order_id}:status` to `target_status` (`"EXPIRED"` or `"CANCELLED"`).
   - Step 2 Stock & Index: for each `(stock:{sku}, qty_kg)` pair, parse `cur_g = math.floor(tonumber(raw) * 1000 + 0.5)` and `qty_g = math.floor(tonumber(qty_kg) * 1000 + 0.5)`, `SET` `string.format("%.2f", (cur_g + qty_g) / 1000)`, and `ZREM orders:pending_expiry {order_id}`.
   - Step 3 Code Release: `ZREM active_codes:{subtotal_idr} {unique_code}` and return restored `"%.2f"` balances.
2. Create `workflows/wf06-expiry-rollback.json`:
   - Dual triggers: 60s Schedule Trigger (`ZRANGEBYSCORE orders:pending_expiry -inf <now>`) and `cancel:{order_id}` callback handler (`callback_query.message.chat.id == order_meta.chat_id` check, `answerCallbackQuery < 3,000 ms` treating HTTP `400` `"query is too old"` as idempotent no-op).
   - Acquire `lock:order:{order_id}` (`PX 10000`) and sorted `lock:inventory:{sku}` (`PX 5000`), invoke `rollback_order.lua`, update `Pesanan_B2B` (`EXPIRED` / `CANCELLED`), and dispatch Step 4 `sendMessage` (`parse_mode: "HTML"`, `&` -> `<` -> `>` escaped, `[🔄 Pesan Ulang Sekarang]` with `reorder:{order_id}` `<= 64` UTF-8 bytes) to `tg-mock` (`8081`).

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test workflows/tests/expiry.test.ts`
Expected: PASS (all `expiry.test.ts` assertions green).

- [ ] **Step 5: Commit**

```bash
git add scripts/lua/rollback_order.lua workflows/wf06-expiry-rollback.json workflows/tests/expiry.test.ts
git commit -m "feat(bc2): add 4-step atomic rollback_order.lua and WF-06 expiry workflow (RKB-08)"
```

---

## Final Gate Verification (Before Feature Graduation)

```bash
uv run --project hermes pytest hermes/tests/test_slots.py
./scripts/test-redis-lua.sh
bun test workflows/tests/intake.test.ts workflows/tests/inventory.test.ts workflows/tests/expiry.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
```
