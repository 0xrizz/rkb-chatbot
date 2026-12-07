I'm using the writing-plans skill to create the implementation plan.

# Telegram Bot Gateway & UI Templates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Synchronize the `bot/` Telegram gateway (`grammy ^1.35.1` / `1.48.0` on Bun) with Hermes `:8642` (`Bearer API_SERVER_KEY`, `X-Hermes-Session-Id`, `HermesWireEnvelope`), centralize Telegram HTML templates and `editInPlace` interactive flows, enforce callback/chunking/error-boundary guardrails, and reactivate `services.bot` in Docker Compose.

**Architecture:** `services.bot` (`bot/`, port `3000`) sits on `rkb_internal` (`172.28.10.0/24`) in front of `n8n` (`:5678`) and `hermes` (`:8642`), owning `/webhook/tg` ingress (`idemp:tg:{update_id}` `NX EX 900`), Telegram HTML/keyboard rendering, and `grind_size` intake gating while delegating checkout (`WF-07`), cancellation (`WF-06`), and settlement (`WF-04`) to `n8n`.

**Tech Stack:** Bun (`bun test`, `tsc --noEmit`), TypeScript (strict), `grammy` (`1.48.0`), `@grammyjs/auto-retry`, Redis (`BunRedisStore`), Docker Compose (`rkb_internal`).

**Spec:** `.scratch/bot-telegram/spec.draft.md` and `.scratch/bot-telegram/dossiers/TECH-039-bot-telegram-ui-templates.md` (`TKT-008`..`TKT-011`).

## Global Constraints

- Zero `tsc --noEmit -p bot/tsconfig.json` errors; zero `happy-dom`, `vitest`, `drizzle`, or `d1`.
- `answerCallbackQuery` MUST execute `< 3,000 ms` **before** Redis/n8n/Hermes I/O; `400 Bad Request: query is too old` is caught as a non-fatal warning.
- Every `callback_data` MUST be `<= 64` UTF-8 bytes; never throw an uncaught `RangeError` into the webhook loop.
- Hermes `reply` is pre-formatted Telegram HTML and MUST NOT be passed through `escapeTelegramHtml` (no double escaping).
- `chunkTelegramHtml` MUST preserve `openTags` across chunks `<= 4096` chars even when `current.length <= reopenPrefix(openTags).length`.
- `bot/` holds zero Tier 2 settlement authority (never mutates Redis stock, ZSET payment codes, or Google Sheets).
- `hermes:8642` stays isolated on `rkb_internal` (`172.28.10.0/24`, never `app_internal`, never exposed publicly).
- `tests/e2e/**` is locked to `planner` / `architect` only; implementers never edit outside ticket `scope_paths`.

## Review Focus

- **Infinite loop / empty flush in `chunkTelegramHtml` when `current.length <= reopenPrefix(openTags).length` or on oversized single tokens:** Must advance deterministically without dropping closing/reopening tags — pinned in Task 1.
- **Double HTML escaping of Hermes `reply` (`<b>Argopuro</b>` becoming `&lt;b&gt;Argopuro&lt;/b&gt;`):** `parseHermesWireEnvelope` and `bot.ts` must preserve Hermes HTML verbatim while still escaping dynamic catalog/user fields in `templates.ts` — pinned in Task 2 and Task 3.
- **Non-JSON fallback when Hermes `:8642` returns plain text (`WF-08` style) or malformed JSON:** `parseHermesWireEnvelope` must fall back to `{ reply: rawContent, domain_status: "OK", rkb_ux: null, order_draft: null, handoff_admin: null }` without throwing — pinned in Task 2.
- **Stale callback `400 Bad Request: query is too old` and `400 Bad Request: message is not modified` on `editMessageText`:** Both must be caught cleanly without crashing `handleUpdate` or triggering `bot.catch` — pinned in Task 3.
- **`grind_size` change resetting `brewing_method_confirmed` to `false`:** Selecting or changing any ground option (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) must require `brewing_method_confirmed: true` before `WF-07` checkout delegation, while `"Whole Bean"` may proceed directly — pinned in Task 3.

---

### Task 1: Bot Typecheck Baseline, Tag-Safe HTML Chunking & Global Error Boundary (`TKT-008`)

**Files:**
- Modify: `bot/tsconfig.json`
- Modify: `bot/src/html.ts`
- Modify: `bot/src/index.ts`
- Modify: `bot/tests/html.test.ts`

**Interfaces:**
- Consumes: `bot/src/bot.ts` (`createRkbBot`)
- Produces:
  - `chunkTelegramHtml(html: string, maxLen?: number): string[]`
  - `escapeTelegramHtml(input: string): string`
  - `assertCallbackData(data: string): string`
  - `safeCallbackData(data: string): string | null` (returns `null` instead of throwing when `> 64` UTF-8 bytes)
  - `bot.catch(...)` global error boundary in `bot/src/index.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// Add to bot/tests/html.test.ts
import { expect, test } from "bun:test";
import { chunkTelegramHtml, safeCallbackData } from "../src/html";

test("chunkTelegramHtml preserves openTags across chunks with narrow maxLen", () => {
  const input = "<b><i>" + "a".repeat(30) + "</i></b>";
  const chunks = chunkTelegramHtml(input, 18);
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(18);
    expect(chunk.startsWith("<b><i>")).toBe(true);
    expect(chunk.endsWith("</i></b>")).toBe(true);
  }
});

test("safeCallbackData returns null when UTF-8 bytes exceed 64", () => {
  expect(safeCallbackData("detail:RKB-ARG-CIKAS")).toBe("detail:RKB-ARG-CIKAS");
  expect(safeCallbackData("order:" + "x".repeat(60))).toBeNull();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd bot && bun test tests/html.test.ts)`
Expected: FAIL (`safeCallbackData` not exported / `chunkTelegramHtml` narrow `maxLen` edge case).

- [ ] **Step 3: Implement `html.ts` chunking fix, `safeCallbackData`, `tsconfig.json`, and `bot.catch` in `index.ts`**

1. In `bot/src/html.ts`:
   - Add `safeCallbackData(data: string): string | null` returning `null` if `Buffer.byteLength(data, "utf8") > 64`.
   - Harden `chunkTelegramHtml(html: string, maxLen = 4096): string[]` so that when `current.length + token.length + nextSuffixLen > maxLen`, if `current.length > reopenPrefix(openTags).length` it flushes `current + closingSuffix(openTags)` and resets `current = reopenPrefix(openTags)`, and if a single token still exceeds available space it splits/truncates safely without infinite looping.
2. In `bot/src/index.ts`:
   - Wire `bot.catch((err) => { ... })` logging `update_id` and error class/message without crashing `Bun.serve`.
3. In `bot/tsconfig.json`:
   - Ensure strict compilation settings match `bun-types` and `grammy` (`1.48.0`); note any remaining `UserFromGetMe` / `PrivateChat` errors in `bot.ts` / `routing.test.ts` / `webhook.test.ts` are resolved when `bot.ts` is updated in `TKT-010` (or via type compatibility in `tsconfig.json` if within `scope_paths`).

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd bot && bun test tests/html.test.ts)`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add bot/src/html.ts bot/src/index.ts bot/tests/html.test.ts bot/tsconfig.json
git commit -m "fix(bot): harden tag-safe HTML chunking and wire global bot.catch boundary"
```

---

### Task 2: Bot Hermes `:8642` Authenticated Wire & `HermesWireEnvelope` Sync (`TKT-009`)

**Files:**
- Modify: `bot/src/config.ts`
- Modify: `bot/src/clients.ts`
- Create: `bot/tests/clients.test.ts`

**Interfaces:**
- Consumes: `BotConfig` (`bot/src/config.ts`)
- Produces:
  - `BotConfig.apiServerKey: string` (from `API_SERVER_KEY`) and default `hermesTimeoutMs = 45000`
  - `HermesWireEnvelope` (`reply`, `domain_status`, `rkb_ux`, `order_draft`, `handoff_admin`)
  - `parseHermesWireEnvelope(rawContent: string): HermesWireEnvelope`
  - `callHermes(config: BotConfig, input: { chatId: number; sessionVersion: number; text: string }, fetchFn?: typeof fetch): Promise<HermesWireEnvelope>` (keeping `callHermesChat` as thin backward-compatible wrapper if needed)

- [ ] **Step 1: Write the failing tests**

```ts
// bot/tests/clients.test.ts
import { expect, test } from "bun:test";
import { callHermes, parseHermesWireEnvelope } from "../src/clients";
import { loadBotConfig } from "../src/config";

test("loadBotConfig defaults hermesTimeoutMs to 45000 and reads API_SERVER_KEY", () => {
  const cfg = loadBotConfig({ API_SERVER_KEY: "secret-key-123" });
  expect(cfg.apiServerKey).toBe("secret-key-123");
  expect(cfg.hermesTimeoutMs).toBe(45000);
});

test("callHermes sends Bearer auth + X-Hermes-Session-Id and preserves HTML", async () => {
  const cfg = loadBotConfig({ API_SERVER_KEY: "secret-key-123" });
  let capturedHeaders: Headers | undefined;
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: "<b>Argopuro</b> Cikasur tersedia.",
                domain_status: "OK",
                rkb_ux: { editInPlace: false, microCta: [{ label: "Detail", callback_data: "detail:RKB-ARG-CIKAS" }] },
                order_draft: null,
                handoff_admin: null,
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const env = await callHermes(cfg, { chatId: 1001, sessionVersion: 2, text: "halo" }, mockFetch);
  expect(capturedHeaders?.get("Authorization")).toBe("Bearer secret-key-123");
  expect(capturedHeaders?.get("X-Hermes-Session-Id")).toBe("rkb:tg:1001:v2");
  expect(env.reply).toBe("<b>Argopuro</b> Cikasur tersedia.");
  expect(env.domain_status).toBe("OK");
});

test("parseHermesWireEnvelope falls back safely on plain-text reply", () => {
  const env = parseHermesWireEnvelope("Halo kak, ada yang bisa dibantu?");
  expect(env).toEqual({
    reply: "Halo kak, ada yang bisa dibantu?",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd bot && bun test tests/clients.test.ts)`
Expected: FAIL (`callHermes` / `parseHermesWireEnvelope` not exported; `apiServerKey` missing).

- [ ] **Step 3: Update `bot/src/config.ts` and `bot/src/clients.ts`**

1. In `bot/src/config.ts`:
   - Add `apiServerKey: string` (`env.API_SERVER_KEY ?? ""`) to `BotConfig` and `loadBotConfig`.
   - Change default `hermesTimeoutMs` from `10000` to `45000`.
2. In `bot/src/clients.ts`:
   - Define `HermesWireEnvelope`, `RkbUxPayload`, `OrderDraft`, `HandoffAdminPayload` matching `TECH-039` Section 3.4.
   - Implement `parseHermesWireEnvelope(rawContent: string): HermesWireEnvelope`: try `JSON.parse`, validate object shape (`reply`, `domain_status`), or fall back to plain-text `reply` (`domain_status: "OK"`, `rkb_ux: null`, `order_draft: null`, `handoff_admin: null`).
   - Implement `callHermes`: `POST ${config.hermesBaseUrl}/v1/chat/completions` with `Authorization: Bearer ${config.apiServerKey}` (when non-empty), `X-Hermes-Session-Id: rkb:tg:${input.chatId}:v${input.sessionVersion}`, and `AbortSignal.timeout(config.hermesTimeoutMs)`.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd bot && bun test tests/clients.test.ts)`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add bot/src/config.ts bot/src/clients.ts bot/tests/clients.test.ts
git commit -m "feat(bot): sync :8642 Hermes wire client with Bearer auth and HermesWireEnvelope"
```

---

### Task 3: Centralized UI Templates, `editInPlace` Flows & Callback Guardrails (`TKT-010`)

**Files:**
- Create: `bot/src/templates.ts`
- Modify: `bot/src/bot.ts`
- Create: `bot/tests/bot.test.ts`

**Interfaces:**
- Consumes: `callHermes`, `HermesWireEnvelope` (`bot/src/clients.ts`), `safeCallbackData`, `chunkTelegramHtml`, `escapeTelegramHtml` (`bot/src/html.ts`), `loadActiveCatalog`, `RedisStore` (`bot/src/redis.ts`)
- Produces:
  - `bot/src/templates.ts`: `renderCatalogMenu`, `renderProductDetail`, `renderBrewGuide`, `renderOrderSummary`, `renderAdminHandoffCard`
  - `bot/src/bot.ts`: pre-I/O `answerCallbackQuery` (`query is too old` caught as warning), `detail:<SKU>`, `brew:<SKU>`, `order:<SKU>:<0.1|0.2|1>`, `grind_size` + `brewing_method_confirmed` intake gate, `editInPlace` via `editMessageText` (catching `message is not modified`), and `handoff_admin` forwarding to `ADMIN_CHAT_ID`.

- [ ] **Step 1: Write the failing tests**

```ts
// bot/tests/bot.test.ts
import { expect, test } from "bun:test";
import { renderProductDetail, renderAdminHandoffCard } from "../src/templates";

test("renderProductDetail uses harga_100g_idr, live stock, and <= 64-byte callbacks", () => {
  const { html, keyboard } = renderProductDetail({
    sku: "RKB-ARG-CIKAS",
    nama_produk: "Argopuro Cikasur",
    harga_100g_idr: 45000,
    stockKg: 5,
  });
  expect(html).toContain("45.000");
  expect(html).toContain("5");
  for (const row of keyboard.inline_keyboard) {
    for (const btn of row) {
      if ("callback_data" in btn && btn.callback_data) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }
    }
  }
});

test("renderAdminHandoffCard escapes untrusted summary text", () => {
  const html = renderAdminHandoffCard(1001, {
    reason: "SETTLEMENT_OR_DISPUTE",
    summary: "Refund <script>alert(1)</script>",
  });
  expect(html).toContain("SETTLEMENT_OR_DISPUTE");
  expect(html).not.toContain("<script>");
});
```

Add `createRkbBot` callback tests in `bot/tests/bot.test.ts` verifying:
- `answerCallbackQuery` is called **before** Redis/n8n HTTP calls, and `"400 Bad Request: query is too old"` does not throw.
- `detail:RKB-ARG-CIKAS` calls `editMessageText` (`editInPlace`).
- Selecting `Giling Sedang` resets `brewing_method_confirmed` to `false` and blocks `WF-07` checkout until `brewing_method_confirmed === true` (whereas `"Whole Bean"` is allowed).
- Hermes `reply` `"<b>Argopuro</b>"` is sent with `parse_mode: "HTML"` without `&lt;b&gt;` escaping.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd bot && bun test tests/bot.test.ts)`
Expected: FAIL (`Cannot find module '../src/templates'`)

- [ ] **Step 3: Implement `bot/src/templates.ts` and update `bot/src/bot.ts`**

1. Create `bot/src/templates.ts` exporting `renderCatalogMenu`, `renderProductDetail`, `renderBrewGuide`, `renderOrderSummary`, and `renderAdminHandoffCard`, escaping all dynamic product/user strings via `escapeTelegramHtml` and guarding every button with `safeCallbackData` (`<= 64` UTF-8 bytes).
2. Update `bot/src/bot.ts`:
   - Fix `UserFromGetMe` import if needed for `grammy` `1.48.0` so `tsc --noEmit` passes.
   - Add `safeAnswerCallbackQuery(ctx)` helper called at the top of every `bot.callbackQuery(...)` handler before Redis/n8n/Hermes I/O, catching `400 Bad Request: query is too old` as `console.warn`.
   - Add `safeEditOrReply(ctx, html, keyboard)` calling `ctx.editMessageText` and ignoring `400 Bad Request: message is not modified` (falling back to `replyHtml` if message is uneditable).
   - Wire `detail:<SKU>`, `brew:<SKU>`, `grind:<option>`, `brew_confirm:true`, and `checkout:confirm` enforcing `grind_size` + `brewing_method_confirmed` before `invokeWf07Checkout`.
   - In `bot.on("message:text")`, call `callHermes`, render `env.reply` directly without `escapeTelegramHtml`, honor `env.rkb_ux.editInPlace` / `microCta`, and forward `env.handoff_admin` cards to `config.adminChatIds`.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd bot && bun test tests/bot.test.ts)`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add bot/src/templates.ts bot/src/bot.ts bot/tests/bot.test.ts
git commit -m "feat(bot): add centralized Telegram UI templates, editInPlace, and callback guardrails"
```

---

### Task 4: Reactivate `services.bot` in Docker Compose Dev & Preprod (`TKT-011`)

**Files:**
- Modify: `docker-compose.dev.yml`
- Modify: `docker-compose.preprod.yml`

**Interfaces:**
- Consumes: `bot/Dockerfile`, `hermes:8642`, `n8n:5678`, `redis:6379`
- Produces: Active `services.bot` on `rkb_internal` (`172.28.10.0/24`) with `API_SERVER_KEY`, `HERMES_TIMEOUT_MS=45000`, `ADMIN_CHAT_ID`, and `TELEGRAM_WEBHOOK_SECRET` env wiring.

- [ ] **Step 1: Verify current compose baseline (RED)**

Run: `docker compose -f docker-compose.dev.yml config --services && docker compose -f docker-compose.preprod.yml config --services`
Expected: `bot` is absent or commented out in compose services.

- [ ] **Step 2: Add/reactivate `services.bot` in `docker-compose.dev.yml` and `docker-compose.preprod.yml`**

Define `services.bot` building `./bot`, exposing/listening on internal port `3000`, attached exclusively to `rkb_internal` (never `app_internal`), referencing `${TELEGRAM_BOT_TOKEN}`, `${TELEGRAM_WEBHOOK_SECRET}`, `${API_SERVER_KEY}`, `HERMES_BASE_URL=http://hermes:8642`, `HERMES_TIMEOUT_MS=45000`, `N8N_BASE_URL=http://n8n:5678`, `${ADMIN_CHAT_ID}`, and `REDIS_URL=redis://redis:6379/0` (or `rkb-redis:6379`), while keeping `hermes:8642` internal-only on `rkb_internal`.

- [ ] **Step 3: Validate compose topologies (GREEN)**

Run: `docker compose -f docker-compose.dev.yml config -q && docker compose -f docker-compose.preprod.yml config -q`
Expected: Exit code `0` with zero errors.

- [ ] **Step 4: Commit**

```bash
git add docker-compose.dev.yml docker-compose.preprod.yml
git commit -m "chore(compose): reactivate services.bot on rkb_internal for dev and preprod"
```
