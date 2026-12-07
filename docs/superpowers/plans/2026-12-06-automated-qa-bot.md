# Automated Live QA Bot Harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an isolated, offline-testable live QA harness in `scripts/qa-live/` that drives `@stagingrkbchatbot` through `UF1`–`UF6` via GramJS MTProto, triggers `WF-04` QRIS settlement, verifies `%PDF-` invoices on both Telegram and Gmail, and emits secret-redacted JSON/Markdown reports.

**Architecture:** `scripts/qa-live/` is a self-contained Bun package (`telegram` GramJS only) decoupled from root and `workers/` dependencies. All external boundaries (`TelegramTransport`, `fetch` for Gmail REST v1 and `WF-04`) accept injected seams so default `bun test` runs 100% offline, while live execution in `run-qa.ts` fails closed unless `QA_LIVE_RUN === "1"`.

**Tech Stack:** Bun (`bun test`), TypeScript, `telegram` (GramJS MTProto), native `fetch()` (Google OAuth2 + Gmail REST API v1 + n8n `WF-04`).

**Spec:** `.scratch/automated-qa-bot/spec.draft.md` and `.scratch/automated-qa-bot/dossiers/TECH-044-automated-qa-bot-gramjs-gmail.md`

## Global Constraints

- `scripts/qa-live/` has its own `package.json` & `bun.lock` (`telegram` GramJS only; zero `googleapis`, zero `vitest`, zero `happy-dom`).
- Gmail REST API v1 (`gmail.readonly` OAuth2 refresh token) via standard `fetch()`.
- `run-qa.ts` MUST fail closed unless `QA_LIVE_RUN === "1"`, and default `(cd scripts/qa-live && bun test)` MUST run 100% offline with injected mocks.
- Never print or persist raw secrets (`TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `access_token`, `SETTLEMENT_SECRET`) in logs or reports.
- `auth-setup.ts` helps generate `TELEGRAM_SESSION_STRING` and `GMAIL_REFRESH_TOKEN` locally.
- Zero modifications to `hermes/**`, `bot/**`, `workers/**`, `workflows/**`, `scripts/lua/**`, root `package.json`, or `tests/e2e/**`.

## Review Focus

1. `loadQaEnv()` receiving non-numeric `TELEGRAM_API_ID` or missing `SETTLEMENT_SECRET` when `TELEGRAM_API_HASH` is set — must throw naming the invalid/missing key without echoing any raw secret value.
2. `parseQrisAmountIdr()` receiving formatted IDR captions (`"Total Tagihan: Rp 1.042"`, `"Rp 999"`, `"Rp 1.100"`) — must accept only integers `1010..1099` and fail closed with `QA_QRIS_PARSE_FAILED` otherwise.
3. `GmailQaClient.pollPdfAttachment()` receiving URL-safe base64 (`-` and `_`, unpadded) or non-PDF bytes — must normalize base64url before decoding and fail with `QA_PDF_INVALID` if bytes do not start with `%PDF-`.
4. `TelegramQaClient.sendAndWaitReply()` when `NewMessage` push misses or `FloodWaitError` fires — must fall back to `getMessages(bot, { minId, limit: 10 })` and fail fast with `QA_TG_FLOOD_WAIT` when `seconds > 60`.
5. `runQaSuite()` when `UF4` fails QRIS parsing or `UF3` throws — must abort `UF5` (zero `WF-04` calls) and emit a partial `QaLiveReport` (`overallStatus: "FAIL"`) with all secrets redacted.

---

### Task 1: QA Live Scaffold, Env Loader & Auth Setup (`TKT-018`)

**Files:**
- Create: `scripts/qa-live/package.json`
- Create: `scripts/qa-live/tsconfig.json`
- Create: `scripts/qa-live/src/env.ts`
- Create: `scripts/qa-live/auth-setup.ts`
- Test: `scripts/qa-live/tests/env.test.ts`

**Interfaces:**
- Consumes: `Record<string, string | undefined>` (`process.env` / `.env.qa.local`)
- Produces:
  - `QaEnvConfig` interface in `scripts/qa-live/src/env.ts`
  - `loadQaEnv(env?: Record<string, string | undefined>): QaEnvConfig`
  - `isLiveRunEnabled(env?: Record<string, string | undefined>): boolean`
  - `collectSecretValues(config: Partial<QaEnvConfig>): string[]`
  - `buildGoogleAuthUrl(clientId: string, redirectUri: string): string` and `exchangeGoogleAuthCode(...)` in `scripts/qa-live/auth-setup.ts`

- [ ] **Step 1: Write the failing test**

Create `scripts/qa-live/tests/env.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { collectSecretValues, isLiveRunEnabled, loadQaEnv } from "../src/env";

const VALID_ENV: Record<string, string> = {
  TELEGRAM_API_ID: "123456",
  TELEGRAM_API_HASH: "secret-tg-hash-xyz",
  TELEGRAM_SESSION_STRING: "secret-tg-session-abc",
  GMAIL_CLIENT_ID: "client-id.apps.googleusercontent.com",
  GMAIL_CLIENT_SECRET: "secret-gmail-cs-123",
  GMAIL_REFRESH_TOKEN: "secret-gmail-rt-456",
  N8N_BASE_URL: "https://n8n-staging.example.com",
  SETTLEMENT_SECRET: "secret-settle-789",
  QA_CUSTOMER_NAME: "QA Tester",
  QA_CUSTOMER_EMAIL: "qa@example.com",
  QA_CUSTOMER_ADDRESS: "Jalan Siwalankerto No. 100, Surabaya",
};

describe("TKT-018: QA env loader & live gate", () => {
  test("loads valid config with default botUsername and fromFilter", () => {
    const cfg = loadQaEnv(VALID_ENV);
    expect(cfg.telegramApiId).toBe(123456);
    expect(cfg.telegramBotUsername).toBe("stagingrkbchatbot");
    expect(cfg.gmailFromFilter).toBe("invoice@rkb-chatbot-hobby.my.id");
    expect(collectSecretValues(cfg)).toEqual([
      "secret-tg-hash-xyz",
      "secret-tg-session-abc",
      "secret-gmail-cs-123",
      "secret-gmail-rt-456",
      "secret-settle-789",
    ]);
  });

  test("rejects missing SETTLEMENT_SECRET without echoing TELEGRAM_API_HASH", () => {
    const { SETTLEMENT_SECRET: _, ...missing } = VALID_ENV;
    let caught: Error | undefined;
    try {
      loadQaEnv(missing);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).toContain("SETTLEMENT_SECRET");
    expect(caught?.message).not.toContain("secret-tg-hash-xyz");
  });

  test("rejects non-numeric TELEGRAM_API_ID without leaking secrets", () => {
    expect(() =>
      loadQaEnv({ ...VALID_ENV, TELEGRAM_API_ID: "not-a-number" }),
    ).toThrow("TELEGRAM_API_ID");
  });

  test("isLiveRunEnabled requires exact QA_LIVE_RUN === '1'", () => {
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "1" })).toBe(true);
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "0" })).toBe(false);
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "true" })).toBe(false);
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "" })).toBe(false);
    expect(isLiveRunEnabled({})).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/env.test.ts)`
Expected: FAIL because `scripts/qa-live/src/env.ts` and `scripts/qa-live/package.json` do not exist yet.

- [ ] **Step 3: Implement `package.json`, `tsconfig.json`, `src/env.ts`, and `auth-setup.ts`**

1. Create `scripts/qa-live/package.json` (`"name": "rkb-qa-live"`, `"private": true`, `"type": "module"`, `"scripts": { "test": "bun test", "qa:live": "bun run run-qa.ts", "auth:setup": "bun run auth-setup.ts" }`, `"dependencies": { "telegram": "^2.26.22" }`, `"devDependencies": { "@types/bun": "latest" }`) and run `(cd scripts/qa-live && bun install)` to generate `scripts/qa-live/bun.lock`.
2. Create `scripts/qa-live/tsconfig.json` with `"strict": true`, `"target": "ES2022"`, `"module": "ESNext"`, `"moduleResolution": "bundler"`, `"noEmit": true`.
3. Implement `scripts/qa-live/src/env.ts`:
   - Export `QaEnvConfig` (`telegramApiId: number`, `telegramApiHash: string`, `telegramSessionString: string`, `telegramBotUsername: string`, `gmailClientId: string`, `gmailClientSecret: string`, `gmailRefreshToken: string`, `gmailFromFilter: string`, `n8nBaseUrl: string`, `settlementSecret: string`, `qaCustomerName: string`, `qaCustomerEmail: string`, `qaCustomerAddress: string`).
   - Implement `loadQaEnv(env = process.env)`: validate all 11 required keys (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `N8N_BASE_URL`, `SETTLEMENT_SECRET`, `QA_CUSTOMER_NAME`, `QA_CUSTOMER_EMAIL`, `QA_CUSTOMER_ADDRESS`); parse `TELEGRAM_API_ID` as positive integer; default `TELEGRAM_BOT_USERNAME` to `"stagingrkbchatbot"` and `GMAIL_FROM_FILTER` to `"invoice@rkb-chatbot-hobby.my.id"`; throw `Error` listing missing/invalid key names only (never values).
   - Implement `isLiveRunEnabled(env = process.env): boolean` returning `env.QA_LIVE_RUN === "1"`.
   - Implement `collectSecretValues(config: Partial<QaEnvConfig>): string[]` returning non-empty secret strings in deterministic order (`telegramApiHash`, `telegramSessionString`, `gmailClientSecret`, `gmailRefreshToken`, `settlementSecret`).
4. Implement `scripts/qa-live/auth-setup.ts`:
   - Export `GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"`.
   - Export `buildGoogleAuthUrl(clientId: string, redirectUri: string): string` with `response_type=code`, `access_type=offline`, `prompt=consent`, `scope=GMAIL_READONLY_SCOPE`.
   - Export `exchangeGoogleAuthCode(params, fetchFn = fetch)` POSTing `application/x-www-form-urlencoded` to `https://oauth2.googleapis.com/token`.
   - Guard interactive CLI main with `if (import.meta.main)` to run GramJS `StringSession` login and Gmail OAuth2 code exchange, writing `.env.qa.local` only when invoked directly.

- [ ] **Step 4: Run test and static checks to verify pass**

Run: `(cd scripts/qa-live && bun test tests/env.test.ts)`
Expected: PASS (4/4 tests).
Run: `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: Exit code `0`, no disallowed dependencies in root or `workers/`.

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/package.json scripts/qa-live/bun.lock scripts/qa-live/tsconfig.json scripts/qa-live/src/env.ts scripts/qa-live/auth-setup.ts scripts/qa-live/tests/env.test.ts
git commit -m "feat(qa-live): scaffold isolated package, env loader, and auth setup (TKT-018)"
```

---

### Task 2: GramJS MTProto, Gmail REST & WF-04 Adapters (`TKT-019`)

**Files:**
- Create: `scripts/qa-live/src/telegram-client.ts`
- Create: `scripts/qa-live/src/gmail-client.ts`
- Create: `scripts/qa-live/src/wf04-client.ts`
- Test: `scripts/qa-live/tests/adapters.test.ts`

**Interfaces:**
- Consumes: `QaEnvConfig` from `scripts/qa-live/src/env.ts`
- Produces:
  - `QaError` (`code: QaErrorCode`, `message: string`, `retryAfterSeconds?: number`) in `scripts/qa-live/src/wf04-client.ts` (or shared export re-exported cleanly)
  - `parseQrisAmountIdr(caption: string): number` and `Wf04SettlementClient` (`triggerSettlement(amountIdr: number, refId: string): Promise<{ status: number; body: string }>`) in `scripts/qa-live/src/wf04-client.ts`
  - `GmailQaClient` (`refreshAccessToken(): Promise<string>`, `pollPdfAttachment(opts?: { timeoutMs?: number; pollIntervalMs?: number }): Promise<Buffer>`) in `scripts/qa-live/src/gmail-client.ts`
  - `TelegramTransport` interface & `TelegramQaClient` (`sendAndWaitReply(text: string, opts?: { timeoutMs?: number }): Promise<TelegramMessage>`, `clickButton(msgId: number, buttonText: string, opts?: { timeoutMs?: number }): Promise<TelegramMessage>`, `downloadPdfMedia(msg: TelegramMessage): Promise<Buffer>`) in `scripts/qa-live/src/telegram-client.ts`

- [ ] **Step 1: Write the failing test**

Create `scripts/qa-live/tests/adapters.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { GmailQaClient } from "../src/gmail-client";
import { TelegramQaClient, type TelegramTransport } from "../src/telegram-client";
import { Wf04SettlementClient, parseQrisAmountIdr } from "../src/wf04-client";

const BASE_CONFIG = {
  telegramApiId: 123456,
  telegramApiHash: "tg-hash",
  telegramSessionString: "tg-session",
  telegramBotUsername: "stagingrkbchatbot",
  gmailClientId: "cid",
  gmailClientSecret: "csecret",
  gmailRefreshToken: "rtoken",
  gmailFromFilter: "invoice@rkb-chatbot-hobby.my.id",
  n8nBaseUrl: "https://n8n.example.com",
  settlementSecret: "settle-secret",
  qaCustomerName: "QA",
  qaCustomerEmail: "qa@example.com",
  qaCustomerAddress: "Surabaya",
};

describe("TKT-019: QRIS parser & WF-04 client", () => {
  test("parses Rp 1.042 and posts x-settlement-secret to WF-04", async () => {
    const amount = parseQrisAmountIdr("Total Tagihan: Rp 1.042\nBerlaku 30 menit");
    expect(amount).toBe(1042);

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = new Wf04SettlementClient(BASE_CONFIG, mockFetch);
    const res = await client.triggerSettlement(amount, "qa-live-run1");
    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://n8n.example.com/webhook/settlement-matching");
    expect(capturedHeaders["x-settlement-secret"]).toBe("settle-secret");
    expect(capturedBody.amount_paid).toBe(1042);
    expect(capturedBody.settlement_ref_id).toBe("qa-live-run1");
  });

  test("rejects QRIS amounts outside 1010..1099 with QA_QRIS_PARSE_FAILED", () => {
    expect(() => parseQrisAmountIdr("Total: Rp 999")).toThrow(/QA_QRIS_PARSE_FAILED/);
    expect(() => parseQrisAmountIdr("Total: Rp 1.100")).toThrow(/QA_QRIS_PARSE_FAILED/);
    expect(() => parseQrisAmountIdr("No price here")).toThrow(/QA_QRIS_PARSE_FAILED/);
  });
});

describe("TKT-019: Gmail REST v1 client", () => {
  test("decodes URL-safe base64 attachment and verifies %PDF- header", async () => {
    const pdfRaw = Buffer.from("%PDF-1.4\n1 0 obj\n", "utf8");
    const base64url = pdfRaw.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
      }
      if (url.endsWith("/messages?q=from%3Ainvoice%40rkb-chatbot-hobby.my.id&maxResults=5")) {
        return new Response(JSON.stringify({ messages: [{ id: "msg-1" }] }), { status: 200 });
      }
      if (url.endsWith("/messages/msg-1")) {
        return new Response(
          JSON.stringify({
            payload: { parts: [{ mimeType: "application/pdf", body: { attachmentId: "att-1" } }] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/messages/msg-1/attachments/att-1")) {
        return new Response(JSON.stringify({ data: base64url }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    const pdf = await gmail.pollPdfAttachment({ timeoutMs: 200, pollIntervalMs: 10 });
    expect(pdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });

  test("fails with QA_GMAIL_AUTH_FAILED on 400 invalid_grant", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    await expect(gmail.refreshAccessToken()).rejects.toThrow(/QA_GMAIL_AUTH_FAILED/);
  });

  test("fails with QA_PDF_INVALID when attachment lacks %PDF- magic bytes", async () => {
    const badB64Url = Buffer.from("NOT_A_PDF", "utf8").toString("base64url");
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
      }
      if (url.includes("/messages?")) {
        return new Response(JSON.stringify({ messages: [{ id: "msg-1" }] }), { status: 200 });
      }
      if (url.endsWith("/messages/msg-1")) {
        return new Response(
          JSON.stringify({
            payload: { parts: [{ mimeType: "application/pdf", body: { attachmentId: "att-1" } }] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: badB64Url }), { status: 200 });
    };
    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    await expect(gmail.pollPdfAttachment({ timeoutMs: 200, pollIntervalMs: 10 })).rejects.toThrow(/QA_PDF_INVALID/);
  });
});

describe("TKT-019: Telegram GramJS adapter", () => {
  test("falls back to getMessages when NewMessage misses and fails fast on FloodWait > 60s", async () => {
    const transport: TelegramTransport = {
      sendMessage: async () => ({ id: 10, text: "/start" }),
      waitNewMessage: async () => null,
      getMessages: async (_bot, minId) => [{ id: minId + 1, text: "Halo! Pilih menu" }],
      clickButton: async () => ({ id: 12, text: "QRIS" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };
    const tg = new TelegramQaClient(transport, "stagingrkbchatbot");
    const reply = await tg.sendAndWaitReply("/start", { timeoutMs: 20 });
    expect(reply.text).toContain("Halo!");

    const floodTransport: TelegramTransport = {
      ...transport,
      sendMessage: async () => {
        const err = new Error("A wait of 65 seconds is required") as Error & { seconds: number };
        err.name = "FloodWaitError";
        err.seconds = 65;
        throw err;
      },
    };
    const floodTg = new TelegramQaClient(floodTransport, "stagingrkbchatbot");
    await expect(floodTg.sendAndWaitReply("/start")).rejects.toThrow(/QA_TG_FLOOD_WAIT/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: FAIL because `src/wf04-client.ts`, `src/gmail-client.ts`, and `src/telegram-client.ts` do not exist.

- [ ] **Step 3: Implement `src/wf04-client.ts`, `src/gmail-client.ts`, and `src/telegram-client.ts`**

1. `scripts/qa-live/src/wf04-client.ts`:
   - Export `QaErrorCode` (`"QA_LIVE_GATE_DISABLED" | "QA_TG_FLOOD_WAIT" | "QA_TG_TIMEOUT" | "QA_QRIS_PARSE_FAILED" | "QA_WF04_REJECTED" | "QA_GMAIL_AUTH_FAILED" | "QA_PDF_INVALID"`).
   - Export `QaError extends Error` formatting `[${code}] ${message}`.
   - Implement `parseQrisAmountIdr(caption: string): number`: match `/Rp\s*1\.?0(\d{2})/i`, parse integer `1000 + Number(digits)`, assert `1010 <= amount && amount <= 1099`; otherwise throw `new QaError("QA_QRIS_PARSE_FAILED", ...)`.
   - Implement `Wf04SettlementClient(config: QaEnvConfig, fetchFn: typeof fetch = fetch)`:
     - `triggerSettlement(amountIdr: number, refId: string)`: guard `1010 <= amountIdr && amountIdr <= 1099`; `POST ${config.n8nBaseUrl.replace(/\/$/, "")}/webhook/settlement-matching` with `x-settlement-secret: config.settlementSecret`, `15_000 ms` `AbortSignal.timeout`, and JSON `{ amount_paid: amountIdr, settlement_ref_id: refId, timestamp: new Date().toISOString() }`. Throw `QaError("QA_WF04_REJECTED", ...)` if `!res.ok`.
2. `scripts/qa-live/src/gmail-client.ts`:
   - Implement `GmailQaClient(config: QaEnvConfig, fetchFn: typeof fetch = fetch)`:
     - `refreshAccessToken()`: `POST https://oauth2.googleapis.com/token` with `client_id`, `client_secret`, `refresh_token`, `grant_type=refresh_token` (`10_000 ms` timeout). On `!res.ok`, throw `QaError("QA_GMAIL_AUTH_FAILED", "Gmail OAuth2 token refresh failed; re-run auth-setup.ts")`.
     - `pollPdfAttachment({ timeoutMs = 60_000, pollIntervalMs = 2_000 } = {})`: query `messages?q=${encodeURIComponent(`from:${config.gmailFromFilter}`)}&maxResults=5`, inspect `payload.parts` recursively for `application/pdf` + `body.attachmentId`, fetch `/attachments/${attachmentId}`, normalize base64url (`-` -> `+`, `_` -> `/`, pad `=`), decode `Buffer.from(..., "base64")`, and assert `buf.subarray(0, 5).toString("utf8") === "%PDF-"` (else throw `QaError("QA_PDF_INVALID", ...)`).
3. `scripts/qa-live/src/telegram-client.ts`:
   - Export `TelegramMessage` (`id: number`, `text: string`, `hasMedia?: boolean`, `buttons?: string[]`) and `TelegramTransport` interface (`sendMessage`, `waitNewMessage`, `getMessages`, `clickButton`, `downloadMedia`).
   - Implement `TelegramQaClient(transport: TelegramTransport, botUsername: string)`:
     - Wrap transport calls with `FloodWaitError` detection (`seconds <= 60` -> sleep `seconds * 1000` and retry once; `seconds > 60` -> throw `QaError("QA_TG_FLOOD_WAIT", ...)`).
     - `sendAndWaitReply(text, { timeoutMs = 30_000 } = {})`: send message, await `waitNewMessage` up to `timeoutMs`, fall back to `getMessages(botUsername, sent.id)` if null, throw `QaError("QA_TG_TIMEOUT", ...)` if still empty.
     - `clickButton(msgId, buttonText, opts?)`: invoke `transport.clickButton` with `FloodWaitError` guard.
     - `downloadPdfMedia(msg)`: call `transport.downloadMedia(msg)` and assert `%PDF-` magic header (`QA_PDF_INVALID` on mismatch).
   - Provide `createGramJsTransport(config: QaEnvConfig): Promise<TelegramTransport>` for live mode only (lazy-instantiating `TelegramClient` + `StringSession` with `floodSleepThreshold = 60`).

- [ ] **Step 4: Run test and static checks to verify pass**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: PASS (6/6 tests).
Run: `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: Exit code `0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/src/wf04-client.ts scripts/qa-live/src/gmail-client.ts scripts/qa-live/src/telegram-client.ts scripts/qa-live/tests/adapters.test.ts
git commit -m "feat(qa-live): add GramJS, Gmail REST v1, and WF-04 adapters (TKT-019)"
```

---

### Task 3: `UF1`–`UF6` Runner, CLI Gate & Redacted Report (`TKT-020`)

**Files:**
- Create: `scripts/qa-live/src/report.ts`
- Create: `scripts/qa-live/src/runner.ts`
- Create: `scripts/qa-live/run-qa.ts`
- Test: `scripts/qa-live/tests/runner.test.ts`

**Interfaces:**
- Consumes: `loadQaEnv`, `isLiveRunEnabled`, `collectSecretValues`, `QaEnvConfig` (`TKT-018`); `TelegramQaClient`, `GmailQaClient`, `Wf04SettlementClient`, `parseQrisAmountIdr`, `QaError` (`TKT-019`)
- Produces:
  - `QaStepStatus`, `QaStepResult`, `QaLiveReport` in `scripts/qa-live/src/report.ts`
  - `redactSecrets(text: string, secrets: readonly string[]): string`
  - `formatJsonReport(report: QaLiveReport, secrets?: readonly string[]): string`
  - `formatMarkdownReport(report: QaLiveReport, secrets?: readonly string[]): string`
  - `runQaSuite(deps: QaRunnerDeps, config: QaEnvConfig): Promise<QaLiveReport>` in `scripts/qa-live/src/runner.ts`
  - `runCli(env?: Record<string, string | undefined>, depsFactory?: (cfg: QaEnvConfig) => Promise<QaRunnerDeps>): Promise<{ exitCode: number; status: "PASS" | "FAIL" | "QA_LIVE_GATE_DISABLED"; report?: QaLiveReport }>` in `scripts/qa-live/run-qa.ts`

- [ ] **Step 1: Write the failing test**

Create `scripts/qa-live/tests/runner.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { runCli } from "../run-qa";
import { formatJsonReport, formatMarkdownReport, redactSecrets } from "../src/report";
import { runQaSuite, type QaRunnerDeps } from "../src/runner";

const TEST_CFG = {
  telegramApiId: 123456,
  telegramApiHash: "raw-tg-hash-secret",
  telegramSessionString: "raw-tg-session-secret",
  telegramBotUsername: "stagingrkbchatbot",
  gmailClientId: "cid",
  gmailClientSecret: "raw-gmail-secret",
  gmailRefreshToken: "raw-gmail-refresh",
  gmailFromFilter: "invoice@rkb-chatbot-hobby.my.id",
  n8nBaseUrl: "https://n8n.example.com",
  settlementSecret: "raw-settlement-secret",
  qaCustomerName: "QA Tester",
  qaCustomerEmail: "qa@example.com",
  qaCustomerAddress: "Jalan Siwalankerto No. 100",
};

function makeHappyDeps(): QaRunnerDeps {
  let msgSeq = 100;
  return {
    telegram: {
      sendAndWaitReply: async (text) => {
        msgSeq += 1;
        if (text === "/start") return { id: msgSeq, text: "Selamat datang!" };
        if (text === "/status") return { id: msgSeq, text: "Tidak ada pesanan aktif." };
        if (text === "/menu") return { id: msgSeq, text: "1. RKB-ARG-TESTER\n9. Argopuro" };
        if (text.includes("Gayo")) return { id: msgSeq, text: "Maaf, kami hanya menyediakan kopi Argopuro." };
        if (text.includes("V60")) return { id: msgSeq, text: "Dicatat, preferensi V60." };
        if (text === "/reset_preferensi") return { id: msgSeq, text: "Preferensi direset." };
        if (text.includes("Konfirmasi") || text.includes("Jalan")) {
          return { id: msgSeq, text: "Ringkasan Pesanan", buttons: ["Konfirmasi & Bayar", "Ubah Data", "Batalkan"] };
        }
        if (text === "/batal") return { id: msgSeq, text: "Pesanan dibatalkan (CANCELLED)." };
        return { id: msgSeq, text: "OK Rp 1.000 Argopuro" };
      },
      clickButton: async (_id, btn) => {
        msgSeq += 1;
        if (btn === "Konfirmasi & Bayar") {
          return { id: msgSeq, text: "Total Tagihan: Rp 1.042\nBerlaku 30 menit", hasMedia: true };
        }
        return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
      },
      downloadPdfMedia: async () => Buffer.from("%PDF-1.4\ntg-invoice"),
    },
    gmail: {
      pollPdfAttachment: async () => Buffer.from("%PDF-1.4\ngmail-invoice"),
    },
    wf04: {
      triggerSettlement: async () => ({ status: 200, body: '{"ok":true}' }),
    },
  };
}

describe("TKT-020: UF1-UF6 runner, CLI gate & redacted report", () => {
  test("runQaSuite passes UF1-01..UF6-01 offline and emits valid QaLiveReport", async () => {
    const report = await runQaSuite(makeHappyDeps(), TEST_CFG);
    expect(report.overallStatus).toBe("PASS");
    expect(report.parsedQrisAmountIdr).toBe(1042);
    expect(report.telegramPdfBytes).toBeGreaterThan(5);
    expect(report.gmailPdfBytes).toBeGreaterThan(5);
    expect(report.steps.map((s) => s.id)).toEqual([
      "UF1-01", "UF1-02", "UF2-01", "UF2-02", "UF2-03", "UF2-04", "UF2-05", "UF2-06",
      "UF3-01", "UF4-01", "UF5-01", "UF5-02", "UF6-01",
    ]);

    const md = formatMarkdownReport(report);
    expect(md).toContain("| UF1-01 |");
    expect(md).toContain("| UF6-01 |");
  });

  test("aborts UF5 on QRIS parse failure and redacts secrets from JSON & Markdown", async () => {
    let wf04Called = false;
    const deps = makeHappyDeps();
    deps.telegram.clickButton = async () => ({ id: 200, text: "QRIS tanpa nominal" });
    deps.wf04.triggerSettlement = async () => {
      wf04Called = true;
      return { status: 200, body: "ok" };
    };
    deps.telegram.sendAndWaitReply = async (text) => {
      if (text === "/batal") {
        throw new Error(`leak ${TEST_CFG.settlementSecret} and ${TEST_CFG.telegramSessionString} access_token=tok123`);
      }
      return { id: 101, text: "OK" };
    };

    const report = await runQaSuite(deps, TEST_CFG);
    expect(wf04Called).toBe(false);
    expect(report.overallStatus).toBe("FAIL");

    const secrets = [
      TEST_CFG.telegramApiHash,
      TEST_CFG.telegramSessionString,
      TEST_CFG.gmailClientSecret,
      TEST_CFG.gmailRefreshToken,
      TEST_CFG.settlementSecret,
    ];
    const json = formatJsonReport(report, secrets);
    const md = formatMarkdownReport(report, secrets);
    for (const s of secrets) {
      expect(json).not.toContain(s);
      expect(md).not.toContain(s);
    }
    expect(redactSecrets("access_token=abc", [])).not.toContain("abc");
  });

  test("runCli skips live execution unless QA_LIVE_RUN === '1'", async () => {
    let factoryCalled = false;
    const factory = async () => {
      factoryCalled = true;
      return makeHappyDeps();
    };
    const r1 = await runCli({ QA_LIVE_RUN: "" }, factory);
    const r2 = await runCli({ QA_LIVE_RUN: "0" }, factory);
    expect(r1.status).toBe("QA_LIVE_GATE_DISABLED");
    expect(r1.exitCode).toBe(0);
    expect(r2.status).toBe("QA_LIVE_GATE_DISABLED");
    expect(factoryCalled).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/runner.test.ts)`
Expected: FAIL because `src/report.ts`, `src/runner.ts`, and `run-qa.ts` do not exist.

- [ ] **Step 3: Implement `src/report.ts`, `src/runner.ts`, and `run-qa.ts`**

1. `scripts/qa-live/src/report.ts`:
   - Export `QaStepStatus`, `QaStepResult`, `QaLiveReport` matching `TECH-044` Section 3.4 JSON Schema (`unevaluatedProperties: false` — only defined keys emitted).
   - Implement `redactSecrets(text: string, secrets: readonly string[]): string`: replace every non-empty secret string with `"[REDACTED]"` and scrub `access_token[=:]\s*["']?[^\s"'&]+` patterns.
   - Implement `formatJsonReport(report: QaLiveReport, secrets: readonly string[] = []): string`: serialize `report` and pass through `redactSecrets`.
   - Implement `formatMarkdownReport(report: QaLiveReport, secrets: readonly string[] = []): string`: render summary header + Markdown table (`| Step ID | Name | Status | Latency (ms) | Detail / Error |`) and pass through `redactSecrets`.
2. `scripts/qa-live/src/runner.ts`:
   - Export `QaRunnerDeps` (`telegram`, `gmail`, `wf04` minimal interfaces matching `TelegramQaClient`, `GmailQaClient`, `Wf04SettlementClient`).
   - Implement `runQaSuite(deps: QaRunnerDeps, config: QaEnvConfig): Promise<QaLiveReport>`:
     - Execute `UF1-01`..`UF6-01` sequentially, wrapping each step in a helper `runStep(id, name, fn)` that measures `latencyMs >= 0` and catches errors into `{ status: "FAIL", error: redactSecrets(err.message, secrets) }` without aborting report emission.
     - On `UF4-01`, call `parseQrisAmountIdr(qrisMsg.text)`; if `UF4-01` fails, mark `UF5-01` and `UF5-02` as `"SKIP"` (never calling `deps.wf04.triggerSettlement`).
     - On `UF5-01`/`UF5-02`, trigger `WF-04`, download Telegram PDF and poll Gmail PDF, verify `%PDF-` bytes, and record `telegramPdfBytes` and `gmailPdfBytes`.
     - Compute `overallStatus`: `"PASS"` iff no step has `status === "FAIL"`, else `"FAIL"`.
3. `scripts/qa-live/run-qa.ts`:
   - Export `runCli(env = process.env, depsFactory?)`: check `isLiveRunEnabled(env)`; if `false`, return `{ exitCode: 0, status: "QA_LIVE_GATE_DISABLED" }` immediately with zero network calls.
   - When `true`, call `loadQaEnv(env)`, construct live `TelegramQaClient`, `GmailQaClient`, `Wf04SettlementClient` (or use injected `depsFactory`), run `runQaSuite`, print redacted Markdown + JSON summary, and return `{ exitCode: report.overallStatus === "PASS" ? 0 : 1, status: report.overallStatus, report }`.
   - Guard CLI execution with `if (import.meta.main)`.

- [ ] **Step 4: Run full offline test suite and static checks**

Run: `(cd scripts/qa-live && bun test)`
Expected: PASS (all tests across `env.test.ts`, `adapters.test.ts`, `runner.test.ts`, 0 network calls).
Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json && mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: Exit code `0` for both.

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/src/report.ts scripts/qa-live/src/runner.ts scripts/qa-live/run-qa.ts scripts/qa-live/tests/runner.test.ts
git commit -m "feat(qa-live): add UF1-UF6 runner, QA_LIVE_RUN gate, and redacted report (TKT-020)"
```
