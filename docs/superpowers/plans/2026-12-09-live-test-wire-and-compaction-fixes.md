# Live-Test Wire Parsing, Fallback Logging, Timeout Alignment & Hermes Compaction Tuning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate Markdown-fenced JSON leaks (`"Respond bot kotor"`), surface malformed wire-envelope fallbacks via PII-free structured warnings, align `bot/`'s default Hermes timeout to `60000 ms`, remove fence priming from `hermes/SOUL.md`, and tune Hermes compaction (`idle_compact_after_seconds: 0`, `threshold_tokens: 128000`) across two collision-free parallel waves.

**Architecture:** `bot-telegram` (`bot/`) and `hermes-nousresearch` (`hermes/`) touch completely disjoint directories and execute in parallel across two waves. Within `bot/`, `TKT-001` (`bot/src/clients.ts`) and `TKT-003` (`bot/src/bot.ts`) are disjoint in Wave 1, while `TKT-002` (`bot/src/config.ts`, sharing `bot/tests/clients.test.ts` with `TKT-001`) runs in Wave 2. Within `hermes/`, `TKT-002` (`hermes/SOUL.md`) runs in Wave 1 and `TKT-003` (`hermes/config.yaml`, `hermes/.hermes/config.yaml`, sharing `hermes/tests/test_lockdown_config.py` with `TKT-002`) runs in Wave 2.

**Tech Stack:** Bun + TypeScript (`bot/`), Python 3 + `pytest` (`hermes/`), YAML (`hermes/config.yaml`), Markdown (`hermes/SOUL.md`), SDD/TDD CLI (`.agents/scripts/{sdd,tdd,exec}/cli.ts`).

**Spec:**
- `.scratch/bot-telegram/spec.draft.md` & `.scratch/bot-telegram/dossiers/TECH-065-resilient-wire-parsing-and-timeout-alignment.md`
- `.scratch/hermes-nousresearch/spec.draft.md` & `.scratch/hermes-nousresearch/dossiers/TECH-065-hermes-raw-json-soul-and-compaction-tuning.md`

---

## Global Constraints

- **ExecutionLease & `scope_paths`:** Never edit outside the active ticket's `ExecutionLease.scope_paths`.
- **One-Way Door Lease (`hermes/**`):** `hermes-nousresearch` `TKT-002` and `TKT-003` require `approved_one_way_doors: ["hermes/**"]` on the active `ExecutionLease`.
- **Zero Fence Priming & Line Budget:** `hermes/SOUL.md` MUST contain zero ```` ``` ```` Markdown code fences, MUST instruct raw JSON starting with `{` and ending with `}`, and MUST remain `<= 80` lines.
- **Byte-Identical Config Parity:** `hermes/config.yaml` and `hermes/.hermes/config.yaml` MUST remain byte-identical (`diff -u` empty), keep `compression.enabled: true`, `compression.micro_compact: false`, and `compression.proactive_prune_tokens: 6000`, and keep `ROUTER_MODEL=coding-china-auto`.
- **Zero PII in Logs:** `hermes_wire_fallback` `console.warn` MUST log only `{ event: "hermes_wire_fallback", chatId, sessionId, rawLength }` — never `rawReply`, user text, `BOT_TOKEN`, or `API_SERVER_KEY`.
- **Timeout Floor Preserved:** `loadBotConfig` MUST preserve `Math.max(5500, ...)` when `HERMES_TIMEOUT_MS` is a positive finite number.
- **Excluded Stack & Tooling Hygiene:** Zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages; `hermes/` stays free of coding-agent tooling.
- **TDD Phase Locks:** Every task follows `RED -> GREEN -> REFACTOR` via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase`.

---

## Wave Schedule & Collision Matrix

| Wave | Feature | Ticket | `scope_paths` | `blocked_by` | `one_way_doors` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `bot-telegram` | `TKT-001` | `bot/src/clients.ts`, `bot/tests/clients.test.ts` | `[]` | `[]` |
| **Wave 1** | `bot-telegram` | `TKT-003` | `bot/src/bot.ts`, `bot/tests/bot.test.ts` | `[]` | `[]` |
| **Wave 1** | `hermes-nousresearch` | `TKT-002` | `hermes/SOUL.md`, `hermes/tests/test_lockdown_config.py` | `[]` | `["hermes/**"]` |
| **Wave 2** | `bot-telegram` | `TKT-002` | `bot/src/config.ts`, `bot/tests/clients.test.ts` | `["TKT-001"]` | `[]` |
| **Wave 2** | `hermes-nousresearch` | `TKT-003` | `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/tests/test_lockdown_config.py` | `["TKT-002"]` | `["hermes/**"]` |

- **Wave 1 Collision Check:** `{bot/src/clients.ts, bot/tests/clients.test.ts}` $\cap$ `{bot/src/bot.ts, bot/tests/bot.test.ts}` $\cap$ `{hermes/SOUL.md, hermes/tests/test_lockdown_config.py}` $= \emptyset$ (zero collisions; all 3 run in parallel).
- **Wave 2 Collision Check:** `{bot/src/config.ts, bot/tests/clients.test.ts}` $\cap$ `{hermes/config.yaml, hermes/.hermes/config.yaml, hermes/tests/test_lockdown_config.py}` $= \emptyset$ (zero collisions; both run in parallel after their respective Wave 1 blockers resolve).

---

## Review Focus

1. **Unclosed Markdown fence + inner HTML (`TKT-001`):** `parseHermesWireEnvelope` strips only the outer leading fence (`^```[a-zA-Z0-9_-]*\s*`) and optional trailing fence (`\s*```$`) without mutating inner HTML or `<pre>` tags in `reply`.
2. **Prose-wrapped JSON vs genuinely malformed JSON (`TKT-001`):** Outermost `{...}` extraction (`indexOf("{")` to `lastIndexOf("}")`) recovers prose-wrapped envelopes, while `{not valid json` and plain text still return `{ reply: rawContent, domain_status: "OK", rkb_ux: null, order_draft: null, handoff_admin: null }`.
3. **Plain-text silence vs JSON-like fallback warning (`TKT-003`):** `bot.on("message:text")` emits `hermes_wire_fallback` ONLY when `rawReply.trimStart()` starts with ```` ``` ```` or `{` and `parseHermesWireEnvelope` fell back (`envelope.reply === rawReply && envelope.rkb_ux === null && envelope.order_draft === null && envelope.handoff_admin === null`), never on normal plain-text replies, and never logs secrets or raw text.
4. **Invalid/non-positive vs small positive `HERMES_TIMEOUT_MS` (`TKT-002` `bot-telegram`):** Unset, `""`, `"0"`, `"-100"`, or `"abc"` defaults to `60000`, while `"1000"` clamps to `5500` and `"75000"` returns `75000`.
5. **SOUL line ceiling & config byte-parity (`TKT-002` & `TKT-003` `hermes-nousresearch`):** `hermes/SOUL.md` stays `<= 80` lines with all 8 canonical SKUs and `"std"` tier prohibition intact; `hermes/config.yaml` and `hermes/.hermes/config.yaml` remain byte-identical with `idle_compact_after_seconds: 0` and `threshold_tokens: 128000`.

---

## Wave 1 Tasks (Parallel)

### Task 1 (`bot-telegram` `TKT-001`): Resilient Markdown-Fence & Outermost-Brace Wire Envelope Parsing

**Files:**
- Modify: `bot/src/clients.ts:102-139`
- Test: `bot/tests/clients.test.ts:91-163`

**Interfaces:**
- Consumes: `isPlainObject`, `parseRkbUx`, `parseOrderDraft`, `parseHandoffAdmin`, `VALID_DOMAIN_STATUSES` in `bot/src/clients.ts`.
- Produces: `export function parseHermesWireEnvelope(rawContent: string): HermesWireEnvelope` in `bot/src/clients.ts`.

- [ ] **Step 1: Write the failing test (`RED`)**

Add test cases to `bot/tests/clients.test.ts` covering closed ```` ```json ```` fence, unclosed ```` ```json ```` fence (prod chat `7227123826`), prose-wrapped `{...}` object, and preservation of plain-text/malformed fallback:

```ts
test("parseHermesWireEnvelope strips closed and unclosed Markdown fences and recovers prose-wrapped JSON", () => {
  const closedFenced =
    '```json\n{"reply":"<b>Halo</b>","domain_status":"OK","rkb_ux":{"editInPlace":false,"microCta":[{"label":"Cek","callback_data":"detail:RKB-ARG-CIKAS"}]},"order_draft":null,"handoff_admin":null}\n```';
  const envClosed = parseHermesWireEnvelope(closedFenced);
  expect(envClosed.reply).toBe("<b>Halo</b>");
  expect(envClosed.rkb_ux).toEqual({
    editInPlace: false,
    microCta: [{ label: "Cek", callback_data: "detail:RKB-ARG-CIKAS" }],
  });

  const unclosedFenced =
    '```json\n{"reply":"<b>Argopuro</b>","domain_status":"OK","rkb_ux":null,"order_draft":null,"handoff_admin":null}';
  const envUnclosed = parseHermesWireEnvelope(unclosedFenced);
  expect(envUnclosed.reply).toBe("<b>Argopuro</b>");

  const proseWrapped =
    'Berikut rekomendasinya:\n{"reply":"<b>Tapai</b>","domain_status":"OK","rkb_ux":null,"order_draft":null,"handoff_admin":null}\nSemoga membantu!';
  const envProse = parseHermesWireEnvelope(proseWrapped);
  expect(envProse.reply).toBe("<b>Tapai</b>");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd bot && bun test tests/clients.test.ts)`
Expected: FAIL — `expect(envClosed.reply).toBe("<b>Halo</b>")` receives raw fenced string instead of `"<b>Halo</b>"`.

- [ ] **Step 3: Implement resilient `parseHermesWireEnvelope` (`GREEN` / `REFACTOR`)**

Update `parseHermesWireEnvelope(rawContent: string): HermesWireEnvelope` in `bot/src/clients.ts`:
1. Normalize `const trimmed = rawContent.trim();`.
2. If `trimmed.startsWith("```")`, strip opening fence (`/^```[a-zA-Z0-9_-]*\s*/`) and optional trailing fence (`/\s*```$/`) into `unwrapped`.
3. Try `JSON.parse(unwrapped)`; on `SyntaxError`, find `firstBrace = unwrapped.indexOf("{")` and `lastBrace = unwrapped.lastIndexOf("}")` and if `firstBrace !== -1 && lastBrace > firstBrace`, try `JSON.parse(unwrapped.slice(firstBrace, lastBrace + 1))`.
4. If both fail or `!isPlainObject(parsed)` or `typeof parsed.reply !== "string"`, return `fallback`; otherwise return validated `HermesWireEnvelope`.

- [ ] **Step 4: Run test & typecheck to verify it passes**

Run: `(cd bot && bun test tests/clients.test.ts && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (0 failures, 0 `tsc` errors).

- [ ] **Step 5: Commit**

```bash
git add bot/src/clients.ts bot/tests/clients.test.ts
git commit -m "fix(bot): strip markdown fences and extract outermost JSON in parseHermesWireEnvelope"
```

---

### Task 2 (`bot-telegram` `TKT-003`): Emit Structured `hermes_wire_fallback` Warning Without PII

**Files:**
- Modify: `bot/src/bot.ts:874-876`
- Test: `bot/tests/bot.test.ts:741-824`

**Interfaces:**
- Consumes: `parseHermesWireEnvelope(rawContent: string): HermesWireEnvelope`, `sessionId`, `chatId` in `bot/src/bot.ts`.
- Produces: Structured `console.warn({ event: "hermes_wire_fallback", chatId, sessionId, rawLength })` in `createRkbBot` `message:text` handler.

- [ ] **Step 1: Write the failing test (`RED`)**

Add tests to `bot/tests/bot.test.ts` verifying:
1. When Hermes returns HTTP 200 with `"```json\n{not valid json"`, `console.warn` is called with `{ event: "hermes_wire_fallback", chatId: 7227123826, sessionId: "rkb:tg:7227123826:v0", rawLength: raw.length }`, zero secrets (`SECRET_BOT_TOKEN`, `secret-api-server-key`), zero raw reply/user text, and `cb:failures:hermes` is NOT incremented.
2. When Hermes returns HTTP 200 with plain text `"Halo kak, ada yang bisa dibantu?"`, `console.warn` is NOT called with `event: "hermes_wire_fallback"`.

```ts
test("malformed fenced Hermes output emits hermes_wire_fallback warning without PII or breaker increment", async () => {
  const config = makeConfig({
    TELEGRAM_BOT_TOKEN: "999999:SECRET_BOT_TOKEN",
    API_SERVER_KEY: "secret-api-server-key",
  });
  const { store, kv } = makeInMemoryRedis();
  const malformedPayload = "```json\n{not valid json_SECRET_REPLY_MARKER";

  const tgFetch = (async () =>
    new Response(
      JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;

  const downstreamFetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: malformedPayload } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  const origWarn = console.warn;
  const warnLogs: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args);
  };

  try {
    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    const promptBody = "USER_PROMPT_PII_MARKER";
    await bot.handleUpdate(makeTextUpdate(501, 7227123826, promptBody));

    const fallbackWarn = warnLogs
      .map((entry) => entry[0] as Record<string, unknown>)
      .find((item) => item?.event === "hermes_wire_fallback");
    expect(fallbackWarn).toEqual({
      event: "hermes_wire_fallback",
      chatId: 7227123826,
      sessionId: "rkb:tg:7227123826:v0",
      rawLength: malformedPayload.length,
    });
    const serialized = JSON.stringify(warnLogs);
    expect(serialized).not.toContain("SECRET_REPLY_MARKER");
    expect(serialized).not.toContain(promptBody);
    expect(serialized).not.toContain("SECRET_BOT_TOKEN");
    expect(serialized).not.toContain("secret-api-server-key");
    expect(kv.get("cb:failures:hermes")).toBeUndefined();
  } finally {
    console.warn = origWarn;
  }
});

test("normal plain-text Hermes reply does not emit hermes_wire_fallback warning", async () => {
  const config = makeConfig();
  const { store } = makeInMemoryRedis();
  const tgFetch = (async () =>
    new Response(
      JSON.stringify({ ok: true, result: { message_id: 2, date: 0, chat: { id: 7227123826, type: "private" } } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;
  const downstreamFetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "Halo kak, ada yang bisa dibantu?" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  const origWarn = console.warn;
  const warnLogs: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args);
  };

  try {
    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(502, 7227123826, "halo"));
    const fallbackWarn = warnLogs
      .map((entry) => entry[0] as Record<string, unknown>)
      .find((item) => item?.event === "hermes_wire_fallback");
    expect(fallbackWarn).toBeUndefined();
  } finally {
    console.warn = origWarn;
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd bot && bun test tests/bot.test.ts)`
Expected: FAIL — `fallbackWarn` is `undefined`.

- [ ] **Step 3: Implement structured `hermes_wire_fallback` warning (`GREEN` / `REFACTOR`)**

In `bot/src/bot.ts` right after `const rawReply = result.reply ?? ""; const envelope = parseHermesWireEnvelope(rawReply);`:
Check `const trimmedReply = rawReply.trimStart();`. If `(trimmedReply.startsWith("```") || trimmedReply.startsWith("{")) && envelope.reply === rawReply && envelope.rkb_ux === null && envelope.order_draft === null && envelope.handoff_admin === null`, emit:
```ts
console.warn({
  event: "hermes_wire_fallback",
  chatId,
  sessionId,
  rawLength: rawReply.length,
});
```

- [ ] **Step 4: Run test & typecheck to verify it passes**

Run: `(cd bot && bun test tests/bot.test.ts && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (0 failures, 0 `tsc` errors).

- [ ] **Step 5: Commit**

```bash
git add bot/src/bot.ts bot/tests/bot.test.ts
git commit -m "fix(bot): emit PII-free hermes_wire_fallback warning on JSON-like fallback"
```

---

### Task 3 (`hermes-nousresearch` `TKT-002`): Remove Markdown JSON Fence from `hermes/SOUL.md` and Enforce Raw JSON Wire Format

**Files:**
- Modify: `hermes/SOUL.md:30-48`
- Test: `hermes/tests/test_lockdown_config.py:287-324`

**Interfaces:**
- Consumes: `hermes/SOUL.md` sections and canonical SKU/tier/`order_draft` contracts.
- Produces: Fence-free `hermes/SOUL.md` (`<= 80` lines) + updated `_validate_soul_document(root)` in `hermes/tests/test_lockdown_config.py`.

- [ ] **Step 1: Write the failing test (`RED`)**

In `hermes/tests/test_lockdown_config.py` inside `_validate_soul_document(root)`:
Add assertions verifying zero Markdown code fences (`"```" not in content`) and explicit raw JSON instruction (`"{"` and `"}"` start/end guidance):

```python
    assert "```" not in content, "SOUL.md must not prime the LLM with Markdown code fences"
    assert "tanpa" in content.lower() and "markdown" in content.lower()
    assert "'{' " in content or "'{'" in content or "dimulai dengan `{`" in content
    assert "'}'" in content or "diakhiri dengan `}`" in content
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL — `AssertionError: SOUL.md must not prime the LLM with Markdown code fences`.

- [ ] **Step 3: Update `hermes/SOUL.md` to raw JSON wire format (`GREEN` / `REFACTOR`)**

In `hermes/SOUL.md` under `## Format Respons Wire` (`#L30-L47`):
1. Remove the ```` ```json ```` opening fence and ```` ``` ```` closing fence around the `WF-02` JSON example.
2. Explicitly state in the `WF-02` instruction that output MUST be raw JSON starting with `{` and ending with `}`, with zero Markdown code fences (` ``` `) and zero surrounding prose.
3. Preserve all 8 canonical SKUs, `reply`, `domain_status`, `rkb_ux`, `order_draft` fields, `100g | 200g | 1kg`, `"std"` prohibition, `order:<ALLOWED_SKU>:<100g|200g|1kg> | detail:<ALLOWED_SKU> | brew:<ALLOWED_SKU>`, and keep total line count `<= 80`.

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git add hermes/SOUL.md hermes/tests/test_lockdown_config.py
git commit -m "fix(hermes): remove markdown json fence from SOUL.md and enforce raw JSON wire output"
```

---

## Wave 2 Tasks (Parallel, After Wave 1 Dependencies Resolve)

### Task 4 (`bot-telegram` `TKT-002`): Align Default `HERMES_TIMEOUT_MS` to `60000` ms

**Blocked by:** `TKT-001` (shares `bot/tests/clients.test.ts`).

**Files:**
- Modify: `bot/src/config.ts:27-31`
- Test: `bot/tests/clients.test.ts:5-14`

**Interfaces:**
- Consumes: `loadBotConfig(env?: Record<string, string | undefined>): BotConfig` in `bot/src/config.ts`.
- Produces: `hermesTimeoutMs` defaulting to `60000` (with `Math.max(5500, ...)` floor preserved).

- [ ] **Step 1: Write the failing test (`RED`)**

Update `bot/tests/clients.test.ts:5-14` to assert `60000` default for unset, empty, non-finite, and `<= 0` values, plus `5500` floor and `75000` override:

```ts
test("loadBotConfig defaults hermesTimeoutMs to 60000 and trims API_SERVER_KEY", () => {
  const cfg = loadBotConfig({ API_SERVER_KEY: "  secret-key-123  " });
  expect(cfg.apiServerKey).toBe("secret-key-123");
  expect(cfg.hermesTimeoutMs).toBe(60000);

  const emptyCfg = loadBotConfig({});
  expect(emptyCfg.apiServerKey).toBe("");
  expect(emptyCfg.hermesTimeoutMs).toBe(60000);

  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "" }).hermesTimeoutMs).toBe(60000);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "0" }).hermesTimeoutMs).toBe(60000);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "abc" }).hermesTimeoutMs).toBe(60000);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "1000" }).hermesTimeoutMs).toBe(5500);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "75000" }).hermesTimeoutMs).toBe(75000);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd bot && bun test tests/clients.test.ts)`
Expected: FAIL — `expect(cfg.hermesTimeoutMs).toBe(60000)` received `45000`.

- [ ] **Step 3: Update `loadBotConfig` default timeout (`GREEN` / `REFACTOR`)**

In `bot/src/config.ts:27-31`, change fallback `45000` to `60000` while keeping `Math.max(5500, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 60000)`.

- [ ] **Step 4: Run test & typecheck to verify it passes**

Run: `(cd bot && bun test tests/clients.test.ts && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (0 failures, 0 `tsc` errors).

- [ ] **Step 5: Commit**

```bash
git add bot/src/config.ts bot/tests/clients.test.ts
git commit -m "fix(bot): align default HERMES_TIMEOUT_MS to 60000ms"
```

---

### Task 5 (`hermes-nousresearch` `TKT-003`): Tune Hermes Compaction (`idle_compact_after_seconds=0`, `threshold_tokens=128000`) in Lockstep

**Blocked by:** `TKT-002` (shares `hermes/tests/test_lockdown_config.py`).

**Files:**
- Modify: `hermes/config.yaml:51-60`
- Modify: `hermes/.hermes/config.yaml:51-60`
- Test: `hermes/tests/test_lockdown_config.py:142-152`

**Interfaces:**
- Consumes: `hermes/config.yaml` and `hermes/.hermes/config.yaml` `compression` block.
- Produces: Option A compaction tuning (`enabled: true`, `threshold_tokens: 128000`, `idle_compact_after_seconds: 0`, `micro_compact: false`, `proactive_prune_tokens: 6000`) + updated `test_lockdown_config.py` `SC-007` assertions.

- [ ] **Step 1: Write the failing test (`RED`)**

In `hermes/tests/test_lockdown_config.py:142-152`, update `comp["threshold_tokens"]` and `comp["idle_compact_after_seconds"]` assertions:

```python
    comp = cfg["compression"]
    assert comp["enabled"] is True
    assert comp["threshold_tokens"] == 128000
    assert comp["target_ratio"] == 0.2
    assert comp["protect_last_n"] == 8
    assert comp["protect_first_n"] == 1
    assert comp["hygiene_hard_message_limit"] == 40
    assert comp["idle_compact_after_seconds"] == 0
    assert comp["micro_compact"] is False
    assert comp["proactive_prune_tokens"] == 6000
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL — `assert 32000 == 128000`.

- [ ] **Step 3: Update `hermes/config.yaml` and `hermes/.hermes/config.yaml` in lockstep (`GREEN` / `REFACTOR`)**

In both `hermes/config.yaml` and `hermes/.hermes/config.yaml` (`compression` section):
- Set `threshold_tokens: 128000`
- Set `idle_compact_after_seconds: 0`
- Keep `enabled: true`, `micro_compact: false`, `proactive_prune_tokens: 6000`.
Verify byte parity: `diff -u hermes/config.yaml hermes/.hermes/config.yaml` returns empty output and exit code `0`.

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git add hermes/config.yaml hermes/.hermes/config.yaml hermes/tests/test_lockdown_config.py
git commit -m "fix(hermes): disable idle compaction and raise threshold_tokens to 128000"
```

---

## Final Verification & SDD Graduation

After Wave 2 completes, run the full verification and graduation gate:

```bash
# 1. Bot tests & typecheck
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)

# 2. Python suite (hermes/)
mise run test:python

# 3. Code lint & static analysis
mise run lint:code

# 4. Layered TDD verification
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2

# 5. SDD validation & graduation (after all tickets marked resolved)
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature bot-telegram --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json
```
