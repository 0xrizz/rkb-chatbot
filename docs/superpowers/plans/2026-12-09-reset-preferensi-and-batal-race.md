# Deterministic `/reset_preferensi`, Single-Message QRIS Checkout & QA `/batal` Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate the `UF2-04` `/reset_preferensi` >30s Hermes stall, eliminate the `UF6-01` post-QRIS `"Pesanan diterima!"` race in `bot/` and `scripts/qa-live/`, align `UF2-04`/`UF6-01` timeouts to `60_000 ms`, deploy `bot/` to EC2, graduate both SDD features, and re-run live QA.

**Architecture:** `bot/src/bot.ts` registers `bot.command("reset_preferensi", ...)` before `bot.on("message:text", ...)` and in `PUBLIC_COMMANDS` to atomically `INCR rkb:epoch:{chatId}` and `DEL draft:{chatId}` + `rkb:pref:{chatId}` in `< 50 ms` without calling Hermes `:8642`, and removes the trailing `"Pesanan diterima!"` `replyHtml` after `WF-07` returns `200` in `submitCheckout`. Independently in `scripts/qa-live/`, `TelegramQaClient.sendAndWaitReply` gains an optional `match` predicate so `UF6-01` `/batal` drains trailing `"Pesanan diterima!"` messages within `60_000 ms` while `UF2-04` and `UF6-01` `/order` align to `timeoutMs: 60_000`.

**Tech Stack:** TypeScript, Bun (`bun test`, `tsc --noEmit`), `grammY`, `ioredis` (`RedisStore`), GramJS (`telegram`), `mise`.

**Spec:**
- `.scratch/bot-telegram/spec.draft.md` & `.scratch/bot-telegram/dossiers/TECH-060-reset-preferensi-and-single-qris-checkout.md`
- `.scratch/automated-qa-bot/spec.draft.md` & `.scratch/automated-qa-bot/dossiers/TECH-061-qa-live-batal-matcher-and-timeout-alignment.md`

## Global Constraints

- Zero One-Way Door paths (`scripts/lua/**`, `workflows/**`, `hermes/**`, `workers/**`, `docker-compose*.yml`) may be modified.
- `bot/src/redis.ts` already provides `incr(key)` and `del(key)`; do not add new `RedisStore` methods.
- Never edit `tests/e2e/**` under `implementer` or `patch-subagent` `ExecutionLease`.
- All unit tests in `bot/tests/` and `scripts/qa-live/tests/` MUST remain 100% offline using injected mocks.
- Never add fixed `sleep()` before `/batal`; use bounded deadline-aware filtering (`remainingMs > 0`).
- Use granular verification commands only (`mise run lint` and `mise run test` are prohibited).

## Review Focus

- `/reset_preferensi` when `ctx.chat?.id` is undefined: handler returns early without throwing or mutating Redis.
- `/reset_preferensi` when `rkb:epoch:{chatId}` does not exist yet: `redis.incr("rkb:epoch:42")` initializes to `1`, and subsequent free-text turn sends `X-Hermes-Session-Id: rkb:tg:42:v1`.
- `submitCheckout` when `invokeWf07Checkout` returns non-`200` (`500`): busy fallback `replyHtml` still fires and `draft:{chatId}` is preserved.
- `UF6-01` `/batal` when bot returns `"Tidak ada pesanan aktif untuk dibatalkan."` (explicit error): `isTrailingCheckoutAck` is `false`, so matcher stops immediately and fails fast instead of waiting 60s.
- `UF6-01` `/batal` when only `"Pesanan diterima!"` arrives until deadline expires: `TelegramQaClient.sendAndWaitReply` throws `QaError("QA_TG_TIMEOUT", ...)`.

---

## Phase A (`lead-orchestrator`)

### Task 1 (`bot-telegram/TKT-001`): Deterministic `/reset_preferensi` Command & Epoch Rotation

**Files:**
- Modify: `bot/src/bot.ts:52-58`, `bot/src/bot.ts:690-702`
- Test: `bot/tests/bot.test.ts`, `bot/tests/routing.test.ts:142-146`

**Interfaces:**
- Consumes: `RedisStore.incr(key: string): Promise<number>`, `RedisStore.del(key: string): Promise<number>`, `clearOrderDraft(redis, chatId)` (`bot/src/bot.ts`), `replyHtml(ctx, html, keyboard?)` (`bot/src/bot.ts`).
- Produces: `PUBLIC_COMMANDS` entry `{ command: "reset_preferensi", description: "Reset preferensi seduh & sesi AI" }` and `bot.command("reset_preferensi", ...)` handler in `createRkbBot`.

- [ ] **Step 1: Write failing tests in `bot/tests/bot.test.ts` and update `PUBLIC_COMMANDS` expectation in `bot/tests/routing.test.ts`**

In `bot/tests/routing.test.ts:145`, update the expected `defaultCmds` array to include `"reset_preferensi"`:
```ts
expect(defaultCmds).toEqual(["start", "menu", "order", "status", "batal", "reset_preferensi"]);
```

In `bot/tests/bot.test.ts`, add tests covering `/reset_preferensi`:
```ts
  test("/reset_preferensi atomically increments rkb:epoch:{chatId}, deletes draft and rkb:pref, and never calls Hermes", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "rkb:epoch:42": "1",
        "draft:42": JSON.stringify({ sku: "RKB-ARG-CIKAS", tier: "100g", confirmed: false }),
        "rkb:pref:42": JSON.stringify({ brew: "V60" }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: string[] = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({
        method: url.split("/").pop() ?? "",
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      downstreamCalls.push(`${url}|${headers["X-Hermes-Session-Id"] ?? ""}`);
      return new Response(JSON.stringify({ reply: "Halo!", session_id: "rkb:tg:42:v2" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeTextUpdate(10, 42, "/reset_preferensi"));

    expect(kv.get("rkb:epoch:42")).toBe("2");
    expect(kv.has("draft:42")).toBe(false);
    expect(kv.has("rkb:pref:42")).toBe(false);
    expect(downstreamCalls.length).toBe(0);
    expect(tgCalls.some((c) => c.method === "sendMessage" && String(c.body.text).includes("reset"))).toBe(true);

    await bot.handleUpdate(makeTextUpdate(11, 42, "Halo kopi"));
    expect(downstreamCalls.length).toBe(1);
    expect(downstreamCalls[0]).toContain("rkb:tg:42:v2");
  });

  test("/reset_preferensi initializes missing rkb:epoch:{chatId} to 1 for next free-text turn", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();
    const downstreamHeaders: string[] = [];
    const tgFetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 99, type: "private" } } }))) as unknown as typeof fetch;
    const downstreamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      downstreamHeaders.push(headers["X-Hermes-Session-Id"] ?? "");
      return new Response(JSON.stringify({ reply: "OK", session_id: "rkb:tg:99:v1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(20, 99, "/reset_preferensi"));
    expect(kv.get("rkb:epoch:99")).toBe("1");

    await bot.handleUpdate(makeTextUpdate(21, 99, "Rekomendasi kopi"));
    expect(downstreamHeaders).toEqual(["rkb:tg:99:v1"]);
  });
```

- [ ] **Step 2: Run tests to verify RED**

Run: `(cd bot && bun test tests/bot.test.ts tests/routing.test.ts)`
Expected: FAIL (`rkb:epoch:42` remains `"1"`, `downstreamCalls.length` is `1` because `/reset_preferensi` fell through to `bot.on("message:text")`, and `defaultCmds` lacks `"reset_preferensi"`).

- [ ] **Step 3: Implement `PUBLIC_COMMANDS` entry and `bot.command("reset_preferensi", ...)` in `bot/src/bot.ts`**

1. In `bot/src/bot.ts:52-58`, append `{ command: "reset_preferensi", description: "Reset preferensi seduh & sesi AI" }` to `PUBLIC_COMMANDS`.
2. In `bot/src/bot.ts`, register `bot.command("reset_preferensi", async (ctx) => { ... })` **before** `bot.on("message:text", ...)` (around line 700), without calling `next()`:
   - Guard `const chatId = ctx.chat?.id; if (!chatId) return;`
   - `await redis.incr(\`rkb:epoch:${chatId}\`);`
   - `await clearOrderDraft(redis, chatId);`
   - `await redis.del(\`rkb:pref:${chatId}\`);`
   - `await replyHtml(ctx, "Preferensi seduh dan sesi percakapan telah di-reset. Silakan mulai konsultasi baru atau ketik /menu.");`

- [ ] **Step 4: Run tests to verify GREEN**

Run: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (`0` errors).

- [ ] **Step 5: Commit Task 1**

```bash
git add bot/src/bot.ts bot/tests/bot.test.ts bot/tests/routing.test.ts
git commit -m "feat(bot): add deterministic /reset_preferensi command and epoch rotation"
```

---

### Task 2 (`bot-telegram/TKT-002`, `blocked_by: [TKT-001]`): Single-Message QRIS Checkout Confirmation

**Files:**
- Modify: `bot/src/bot.ts:411-419`
- Test: `bot/tests/routing.test.ts:530-575`

**Interfaces:**
- Consumes: `invokeWf07Checkout`, `clearOrderDraft(redis, chatId)`, `replyHtml(ctx, html)` (`bot/src/bot.ts`).
- Produces: `submitCheckout` (`bot/src/bot.ts:374-419`) emitting `0` trailing `replyHtml` calls when `res.ok === true`.

- [ ] **Step 1: Write failing assertions in `bot/tests/routing.test.ts`**

In `bot/tests/routing.test.ts:530-575` (`"checkout:confirm forwards draft.qty_kg, grind_size, and buyer metadata to WF-07 /webhook/checkout"`), capture `tgCalls` in `tgFetch` and assert:
1. `store.get("draft:42")` is `null` after `checkout:confirm` (draft cleared).
2. `tgCalls.filter((c) => c.method === "sendMessage").length` is `0` (zero trailing `"Pesanan diterima!"` `replyHtml` messages).

Also add a companion test in `bot/tests/routing.test.ts` verifying that when `WF-07` returns HTTP `500`, `submitCheckout` still sends the busy fallback `replyHtml` and preserves `draft:42`:
```ts
  test("checkout:confirm sends busy fallback and preserves draft when WF-07 returns 500", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "draft:42": JSON.stringify({
          sku: "RKB-ARG-CIKAS",
          tier: "200g",
          qty_kg: 0.5,
          grind_size: "Giling Sedang",
          brewing_method_confirmed: true,
          customer_name: "Budi Santoso",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro No. 12, Jember",
          confirmed: false,
        }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;
    const downstreamFetch = (async () =>
      new Response(JSON.stringify({ ok: false }), { status: 500 })) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeCallbackUpdate(14, 42, "checkout:confirm"));

    expect(kv.has("draft:42")).toBe(true);
    expect(
      tgCalls.some((c) => c.method === "sendMessage" && String(c.body.text).includes("checkout sedang sibuk")),
    ).toBe(true);
  });
```

- [ ] **Step 2: Run tests to verify RED**

Run: `(cd bot && bun test tests/routing.test.ts)`
Expected: FAIL (`sendMessage` count is `1` because `submitCheckout` still sends `"Pesanan diterima!"`).

- [ ] **Step 3: Remove trailing `"Pesanan diterima!"` `replyHtml` in `bot/src/bot.ts:412-418`**

In `bot/src/bot.ts:411-419`, keep `await clearOrderDraft(redis, chatId);` and remove lines `412-418` (`summary` formatting and `await replyHtml(ctx, \`<b>Pesanan diterima!</b>...\`)`).

- [ ] **Step 4: Run tests to verify GREEN**

Run: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (`0` errors).

- [ ] **Step 5: Commit Task 2**

```bash
git add bot/src/bot.ts bot/tests/routing.test.ts
git commit -m "fix(bot): remove redundant Pesanan diterima message after WF-07 QRIS checkout"
```

---

### Task 3 (`automated-qa-bot/TKT-001`, parallel-safe with Task 1/2): `UF6-01` `/batal` Reply Filtering & `60s` Turn Timeout Alignment

**Files:**
- Modify: `scripts/qa-live/src/telegram-client.ts:15-28`, `scripts/qa-live/src/telegram-client.ts:79-107`
- Modify: `scripts/qa-live/src/runner.ts:18-25`, `scripts/qa-live/src/runner.ts:90-104`, `scripts/qa-live/src/runner.ts:263-266`, `scripts/qa-live/src/runner.ts:380-404`
- Test: `scripts/qa-live/tests/runner.test.ts`

**Interfaces:**
- Consumes: `TelegramTransport`, `TelegramMessage`, `QaError` (`scripts/qa-live/src/telegram-client.ts`, `scripts/qa-live/src/wf04-client.ts`).
- Produces:
  - `TelegramQaClient.sendAndWaitReply(text: string, opts?: { timeoutMs?: number; match?: (msg: TelegramMessage) => boolean }): Promise<TelegramMessage>`
  - `isTrailingCheckoutAck(text: string): boolean` exported from `scripts/qa-live/src/runner.ts`

- [ ] **Step 1: Write failing tests in `scripts/qa-live/tests/runner.test.ts`**

Add tests in `scripts/qa-live/tests/runner.test.ts`:
1. `UF2-04` (`/reset_preferensi`) and `UF6-01` (`/order RKB-ARG-TESTER 100g` and `/batal`) pass `{ timeoutMs: 60_000 }` (`>= 60_000`) to `sendAndWaitReply` (asserting via `state.sendCalls`).
2. `TelegramQaClient.sendAndWaitReply("/batal", { timeoutMs: 60_000, match: (m) => !isTrailingCheckoutAck(m.text) })` with a mock `TelegramTransport` where `waitNewMessage` yields `{ id: 101, text: "Pesanan diterima!\nID: ORD-1" }` first and `{ id: 102, text: "Pesanan diajukan untuk dibatalkan." }` second: sends `/batal` exactly once and resolves to `#102`.
3. Same `TelegramQaClient.sendAndWaitReply` fails fast on explicit error `"Tidak ada pesanan aktif untuk dibatalkan."` (does not skip it) and throws `QA_TG_TIMEOUT` if only `"Pesanan diterima!"` arrives before deadline.
4. `runQaSuite` `UF6-01` passes when `deps.telegram.sendAndWaitReply` filters using `opts?.match` and skips `"Pesanan diterima!"` before `"Pesanan diajukan untuk dibatalkan."`.

- [ ] **Step 2: Run tests to verify RED**

Run: `(cd scripts/qa-live && bun test tests/runner.test.ts)`
Expected: FAIL (`isTrailingCheckoutAck` not exported, `opts?.match` ignored, `UF2-04` / `UF6-01` `timeoutMs` is `undefined`).

- [ ] **Step 3: Implement `match` predicate in `telegram-client.ts` and `isTrailingCheckoutAck` + `60_000 ms` timeouts in `runner.ts`**

1. In `scripts/qa-live/src/telegram-client.ts`:
   - Update `sendAndWaitReply(text: string, opts?: { timeoutMs?: number; match?: (msg: TelegramMessage) => boolean }): Promise<TelegramMessage>`.
   - In the `sendMessage` + `waitNewMessage` + `getMessages` path:
     - Compute `deadline = Date.now() + timeoutMs` and `cursorId = sent.id`.
     - Loop while `Date.now() < deadline`: call `waitNewMessage(this.botUsername, cursorId, Math.max(1, deadline - Date.now()))`.
     - If `waited && waited.id > cursorId`: if `!opts?.match || opts.match(waited)`, return `waited`; otherwise set `cursorId = waited.id` and continue.
     - If `waited === null`: break to `getMessages(this.botUsername, cursorId, 10)` fallback, sort ascending by `id`, find first `m.id > cursorId && (!opts?.match || opts.match(m))`, return if found else throw `QaError("QA_TG_TIMEOUT", ...)`.
   - In the `this.transport.sendAndWait` path: pass `timeoutMs` as before; if `opts?.match && reply && !opts.match(reply)`, throw `QaError("QA_TG_TIMEOUT", ...)`.
2. In `scripts/qa-live/src/runner.ts`:
   - Export `isTrailingCheckoutAck(text: string): boolean { return /^\s*Pesanan diterima!/i.test(text); }`.
   - Update `sendAndWaitReply` signature in `runner.ts` to accept `opts?: { timeoutMs?: number; match?: (msg: TelegramMessage) => boolean }` and forward `opts` to `deps.telegram.sendAndWaitReply`.
   - Line 264 (`UF2-04`): `await sendAndWaitReply("/reset_preferensi", { timeoutMs: 60_000 })`.
   - Line 381 (`UF6-01` `/order`): `await sendAndWaitReply("/order RKB-ARG-TESTER 100g", { timeoutMs: 60_000 })`.
   - Line 389 (`UF6-01` `/batal`): `await sendAndWaitReply("/batal", { timeoutMs: 60_000, match: (msg) => !isTrailingCheckoutAck(msg.text) })`.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (`0` errors).

- [ ] **Step 5: Commit Task 3**

```bash
git add scripts/qa-live/src/telegram-client.ts scripts/qa-live/src/runner.ts scripts/qa-live/tests/runner.test.ts
git commit -m "fix(qa-live): filter trailing Pesanan diterima ack on /batal and align 60s timeouts"
```

---

### Phase A Verification Gate

- [ ] **Step 1: Run `bot/` and `scripts/qa-live/` unit & typecheck gates**

```bash
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
```
Expected: All tests pass, `0` TypeScript errors.

- [ ] **Step 2: Run repository lint and TDD layered verification (`L0`, `L1`, `L2`)**

```bash
mise run lint:code
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2
```
Expected: `lint:code`, `L0`, `L1`, and `L2` all exit `0`.

---

## Phase B: Deploy, SDD Graduation & Live Re-Run

### Task 4: Sync `bot/` to EC2 & Rebuild/Restart `rkb-bot-prod`

**Files:**
- Remote target: `15.134.61.50:/opt/rkb/app/` (no local repo edits)

- [ ] **Step 1: Sync `bot/` to EC2 `15.134.61.50:/opt/rkb/app/`**

Run `rsync` (or `scp`) for `bot/` to `15.134.61.50:/opt/rkb/app/bot/` using the operator SSH key, excluding `node_modules`.

- [ ] **Step 2: Rebuild and restart `rkb-bot-prod` on EC2**

On EC2 (`15.134.61.50`), run `docker compose -f /opt/rkb/app/docker-compose.prod.yml up -d --build --force-recreate bot` (or matching prod compose service name for `rkb-bot-prod`) and verify `docker ps` + `curl -sf http://127.0.0.1:3000/health` returns `{"ok":true,"service":"rkb-bot","mode":"webhook"}`.

---

### Task 5: Graduate SDD Features, Validate, Commit & Re-Run Live QA

**Files:**
- Graduate: `.scratch/bot-telegram/` -> `docs/specs/bot-telegram/`
- Graduate: `.scratch/automated-qa-bot/` -> `docs/specs/automated-qa-bot/`

- [ ] **Step 1: Mark tickets resolved and graduate both SDD features**

Update ticket statuses (`bot-telegram/TKT-001`, `bot-telegram/TKT-002`, `automated-qa-bot/TKT-001`) to `status: resolved`, then run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature bot-telegram --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature automated-qa-bot --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json
```
Expected: `"ok": true` on both graduations and `sdd validate`.

- [ ] **Step 2: Commit graduated SDD specs, dossiers, and resolved tickets**

```bash
git add docs/specs/bot-telegram docs/specs/automated-qa-bot .scratch/
git commit -m "docs(sdd): graduate bot-telegram and automated-qa-bot specs"
```

- [ ] **Step 3: Re-run Live QA (`QA_LIVE_RUN=1`)**

```bash
QA_LIVE_RUN=1 bun --env-file=.env.qa.local run scripts/qa-live/run-qa.ts
```
Expected: `UF1-01`..`UF6-01` all `PASS` (`overallStatus: "PASS"`), with `/reset_preferensi` completing in `< 50 ms` (`UF2-04`) and `/batal` completing cleanly (`UF6-01`).
