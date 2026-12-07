# QA Live Remediation (`TKT-021` & `TKT-022`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate the 6 live staging protocol, freshness, and state-machine defects in `scripts/qa-live/` so `UF1`–`UF6` execute deterministically against `WF-02`, `WF-04`, `WF-05`, `WF-06`, and `WF-07`.

**Architecture:** Harden the three external adapters (`wf04-client.ts`, `gmail-client.ts`, `telegram-client.ts`) under `TKT-021` to enforce `RKB_SETTLEMENT_PAID`, `after:<runStartEpoch>` + `invoice-*.pdf` Gmail isolation, and GramJS `btn.click({})` / `EditedMessage` / ascending `minId` semantics. Then update `runner.ts` under `TKT-022` to reset preferences at suite start, use `60_000 ms` AI turn timeouts, and drive `WF-02` intake state-aware.

**Tech Stack:** Bun (`bun:test`), TypeScript, GramJS (`telegram`), Gmail REST API v1 (`fetch`), `WF-04` settlement webhook.

**Spec:** `.scratch/automated-qa-bot/dossiers/TECH-045-qa-live-flow-and-gramjs-hardening.md`, `.scratch/automated-qa-bot/tickets/TKT-021-qa-live-gramjs-gmail-wf04-hardening.md`, `.scratch/automated-qa-bot/tickets/TKT-022-qa-live-state-aware-runner-and-timeouts.md`

## Global Constraints

- Strictly bound edits to `scripts/qa-live/src/` and `scripts/qa-live/tests/`; never touch `ONE_WAY_DOOR_GLOBS` (`workflows/**`, `hermes/**`, `workers/**`, `scripts/lua/**`, `docker-compose*.yml`) or `tests/e2e/**`.
- Zero new runtime dependencies (keep `telegram` GramJS + native `fetch()`).
- Enforce `ExecutionLease` `scope_paths` and `RED -> GREEN -> REFACTOR` transitions via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase`.
- Use scoped `(cd scripts/qa-live && bun test ...)` only; never run aggregate `mise run test` or `mise run lint`.
- Preserve `QaLiveReport` schema compatibility and secret redaction via `redactSecrets()`.

## Review Focus

- `WF-04` returns HTTP `200` with non-JSON or malformed body -> `Wf04SettlementClient.triggerSettlement` must throw `QA_WF04_REJECTED` instead of `SyntaxError` (pinned in Task 1).
- Gmail message list returns an older `invoice-*.pdf` from a different `orderId` when `orderId` is provided -> `GmailQaClient.pollPdfAttachment` must skip non-matching `orderId` messages and keep polling (pinned in Task 2).
- `TelegramQaClient.clickButton` receives an `EditedMessage` whose `id` equals `msgId` even when `preClickMinId > msgId` -> `startWaitNewMessage` must still match `editTargetMsgId === msgId` (pinned in Task 3).
- `driveWf02Intake` encounters an unexpected prompt or infinite loop in `UF2-05` -> bounded `<= 6` turn guard must fail fast with `QA_TG_TIMEOUT` (pinned in Task 4).
- `UF3-01` surfaces `Konfirmasi Metode Seduh` after clicking `Konfirmasi & Bayar QRIS` -> runner must confirm brew method before awaiting QRIS media (pinned in Task 4).

---

### Task 1: Harden `Wf04SettlementClient` (`TKT-021` Slice 1)

**Files:**
- Modify: `scripts/qa-live/src/wf04-client.ts:53-81`
- Test: `scripts/qa-live/tests/adapters.test.ts:22-53`

**Interfaces:**
- Consumes: `QaEnvConfig`, `FetchLike`, `QaError`
- Produces: `Wf04SettlementResponse`, `Wf04SettlementClient.triggerSettlement(amountIdr: number, refId: string): Promise<{ status: number; body: string }>`

- [ ] **Step 1: Write failing tests for trailing slashes, `RKB_SETTLEMENT_SILENT_DROP` on HTTP 200, and non-JSON HTTP 200**

Update `scripts/qa-live/tests/adapters.test.ts:34` mock response to `{ code: "RKB_SETTLEMENT_PAID" }` and add:

```ts
  test("normalizes multiple trailing slashes and rejects RKB_SETTLEMENT_SILENT_DROP or non-JSON on HTTP 200", async () => {
    let capturedUrl = "";
    const silentDropFetch: FetchLike = async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ code: "RKB_SETTLEMENT_SILENT_DROP", outcome: "unmatched" }), {
        status: 200,
      });
    };
    const cfg = { ...BASE_CONFIG, n8nBaseUrl: "https://n8n.example.com///" };
    const client = new Wf04SettlementClient(cfg, silentDropFetch);
    await expect(client.triggerSettlement(1042, "qa-drop")).rejects.toThrow(/QA_WF04_REJECTED/);
    expect(capturedUrl).toBe("https://n8n.example.com/webhook/settlement-matching");

    const badJsonClient = new Wf04SettlementClient(BASE_CONFIG, async () => new Response("<html>ok</html>", { status: 200 }));
    await expect(badJsonClient.triggerSettlement(1042, "qa-html")).rejects.toThrow(/QA_WF04_REJECTED/);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: FAIL because `n8nBaseUrl.replace(/\/$/, "")` leaves `//` and `HTTP 200` `RKB_SETTLEMENT_SILENT_DROP` resolves instead of throwing `QA_WF04_REJECTED`.

- [ ] **Step 3: Update `Wf04SettlementClient.triggerSettlement` in `scripts/qa-live/src/wf04-client.ts`**

Export `Wf04SettlementResponse` (`{ readonly status?: string; readonly code: "RKB_SETTLEMENT_PAID" | "RKB_SETTLEMENT_SILENT_DROP"; readonly outcome?: string; readonly order_id?: string }`). Normalize URL with `this.config.n8nBaseUrl.replace(/\/+$/, "")`. After checking `!res.ok`, parse `body` with `JSON.parse` inside `try/catch` and throw `new QaError("QA_WF04_REJECTED", ...)` if parsing fails or `parsed.code !== "RKB_SETTLEMENT_PAID"`.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/src/wf04-client.ts scripts/qa-live/tests/adapters.test.ts
git commit -m "fix(qa-live): enforce RKB_SETTLEMENT_PAID and slash normalization in wf04-client"
```

---

### Task 2: Harden `GmailQaClient` Run Isolation & Non-PDF Skipping (`TKT-021` Slice 2)

**Files:**
- Modify: `scripts/qa-live/src/gmail-client.ts:4-22,69-128`
- Test: `scripts/qa-live/tests/adapters.test.ts:55-117`

**Interfaces:**
- Consumes: `QaEnvConfig`, `FetchLike`, `QaError`
- Produces: `GmailPollOptions`, `GmailQaClient.pollPdfAttachment(opts?: GmailPollOptions): Promise<Buffer>`

- [ ] **Step 1: Write failing tests for `after:<runStartEpoch>`, `invoice-*.pdf` / `orderId` matching, and non-PDF skipping**

Update `scripts/qa-live/tests/adapters.test.ts:65` to expect `after%3A` in the list URL and `filename: "invoice-ORD-1.pdf"` in the mock Gmail part. Add:

```ts
  test("queries after:runStartEpoch, matches invoice-<orderId>.pdf, and skips non-PDF messages until deadline", async () => {
    const pdfRaw = Buffer.from("%PDF-1.4\nvalid", "utf8");
    let pollCount = 0;
    let capturedQuery = "";
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
      }
      if (url.includes("/messages?")) {
        capturedQuery = url;
        pollCount += 1;
        return new Response(
          JSON.stringify({ messages: pollCount === 1 ? [{ id: "msg-notice" }] : [{ id: "msg-other" }, { id: "msg-inv" }] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/messages/msg-notice")) {
        return new Response(JSON.stringify({ payload: { parts: [{ mimeType: "text/plain" }] } }), { status: 200 });
      }
      if (url.endsWith("/messages/msg-other")) {
        return new Response(
          JSON.stringify({
            payload: { parts: [{ mimeType: "application/pdf", filename: "invoice-ORD-OLD.pdf", body: { attachmentId: "att-old" } }] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/messages/msg-inv")) {
        return new Response(
          JSON.stringify({
            payload: { parts: [{ mimeType: "application/pdf", filename: "invoice-ORD-9.pdf", body: { attachmentId: "att-9" } }] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/attachments/att-9")) {
        return new Response(JSON.stringify({ data: pdfRaw.toString("base64url") }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    const pdf = await gmail.pollPdfAttachment({ timeoutMs: 250, pollIntervalMs: 10, runStartEpoch: 1700000000, orderId: "ORD-9" });
    expect(capturedQuery).toContain(encodeURIComponent("from:invoice@rkb-chatbot-hobby.my.id after:1700000000"));
    expect(pdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: FAIL because `GmailQaClient.pollPdfAttachment` omits `after:` and ignores `orderId` / `filename`.

- [ ] **Step 3: Implement `GmailPollOptions` and hardened `pollPdfAttachment` in `scripts/qa-live/src/gmail-client.ts`**

Add `export interface GmailPollOptions { readonly timeoutMs?: number; readonly pollIntervalMs?: number; readonly runStartEpoch?: number; readonly orderId?: string }`. Extend `GmailPart` with `filename?: string` and `headers?: Array<{ name?: string; value?: string }>`. Update `findPdfAttachmentId(part, orderId, subjectOrSnippet)` to require `mimeType === "application/pdf"`, `filename` matching `/^invoice-.*\.pdf$/i`, and (when `orderId` is provided) `orderId` appearing in `filename` or message `Subject`/`snippet`. Default `runStartEpoch` to `Math.floor(Date.now() / 1000) - 60` and build `q = from:${this.config.gmailFromFilter} after:${runStartEpoch}`. When an attachment fetch fails or lacks `%PDF-` magic bytes, `continue` to the next message/poll instead of throwing prematurely; only throw `QA_PDF_INVALID` after the polling deadline expires.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/src/gmail-client.ts scripts/qa-live/tests/adapters.test.ts
git commit -m "fix(qa-live): isolate Gmail polling with after:epoch and invoice-*.pdf matching"
```

---

### Task 3: Harden `TelegramQaClient` & `createGramJsTransport` (`TKT-021` Slice 3)

**Files:**
- Modify: `scripts/qa-live/src/telegram-client.ts:1-28,78-172,174-356`
- Test: `scripts/qa-live/tests/adapters.test.ts:119-174`

**Interfaces:**
- Consumes: `TelegramClient`, `NewMessage`, `EditedMessage` (`telegram/events/EditedMessage`), `QaEnvConfig`, `QaError`
- Produces: `TelegramTransport`, `TelegramQaClient` (`waitForMediaReply`, `clickButton`, `sendAndWaitReply`), `createGramJsTransport`, `sortMessagesAsc` (or inline ascending sort)

- [ ] **Step 1: Write failing tests for ascending `id` selection, `3_000 ms` media poll default, `btn.click({})`, and `EditedMessage`**

Add tests in `scripts/qa-live/tests/adapters.test.ts`:

```ts
  test("selects earliest reply > minId when getMessages returns newest-first and defaults media pollIntervalMs to 3000", async () => {
    const observedTimeouts: number[] = [];
    const transport: TelegramTransport = {
      sendMessage: async () => ({ id: 10, text: "/order" }),
      waitNewMessage: async (_bot, _minId, timeoutMs) => {
        observedTimeouts.push(timeoutMs);
        return null;
      },
      getMessages: async () => [
        { id: 15, text: "Newest" },
        { id: 11, text: "Earliest" },
      ],
      clickButton: async () => ({ id: 12, text: "OK" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };
    const tg = new TelegramQaClient(transport, "stagingrkbchatbot");
    const reply = await tg.sendAndWaitReply("/order", { timeoutMs: 20 });
    expect(reply.id).toBe(11);

    const mediaTransport: TelegramTransport = {
      ...transport,
      getMessages: async () => [{ id: 12, text: "QRIS", hasMedia: true }],
    };
    const mediaTg = new TelegramQaClient(mediaTransport, "stagingrkbchatbot");
    await mediaTg.waitForMediaReply(10, { timeoutMs: 5_000 });
    expect(observedTimeouts[1]).toBe(3_000);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: FAIL because `getMessages` is not sorted ascending (returns `id: 15`) and `waitForMediaReply` defaults `pollIntervalMs` to `1_000`.

- [ ] **Step 3: Implement GramJS & adapter fixes in `scripts/qa-live/src/telegram-client.ts`**

1. Import `EditedMessage, type EditedMessageEvent` from `"telegram/events/EditedMessage"`.
2. Update `GramJsRawMessage.buttons` `click` signature to `click?: (opts?: Record<string, unknown>) => Promise<unknown>`.
3. Sort `getMessages` results ascending by `id` (`[...messages].sort((a, b) => a.id - b.id)`) in `TelegramQaClient.sendAndWaitReply`, `TelegramQaClient.waitForMediaReply`, `createGramJsTransport.sendAndWait`, `createGramJsTransport.getMessages`, and `createGramJsTransport.clickButton` fallback.
4. Default `pollIntervalMs` in `TelegramQaClient.waitForMediaReply` to `3_000`; also implement `waitForMediaReply(bot, minId, opts)` on `createGramJsTransport` using a single `NewMessage({ chats: [bot], incoming: true })` listener across `timeoutMs` paired with `3_000 ms` `getMessages` fallback polling.
5. Update `startWaitNewMessage(bot, initialMinId, timeoutMs, editTargetMsgId?: number)` in `createGramJsTransport` to register both `NewMessage` and `EditedMessage` handlers, settling when `msg.id > minId` (for `NewMessage` or `EditedMessage`) OR `editTargetMsgId !== undefined && msg.id === editTargetMsgId` (for `EditedMessage`), and cleaning up both handlers on settle/cancel/timeout.
6. In `createGramJsTransport.clickButton`: fetch latest chat message (`getMessages(bot, { limit: 1 })`) to compute `preClickMinId = Math.max(msgId, latestChatId)`, pass `(bot, preClickMinId, timeoutMs, msgId)` to `startWaitNewMessage`, and call `await btn.click({})`.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd scripts/qa-live && bun test tests/adapters.test.ts)`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/src/telegram-client.ts scripts/qa-live/tests/adapters.test.ts
git commit -m "fix(qa-live): harden GramJS click({}), EditedMessage, minId ordering, and 3s media poll"
```

---

### Task 4: State-Aware `WF-02` Runner, `60_000 ms` AI Timeouts & `Order B` Cleanup (`TKT-022`)

**Files:**
- Modify: `scripts/qa-live/src/runner.ts:1-217`
- Test: `scripts/qa-live/tests/runner.test.ts:1-222`

**Interfaces:**
- Consumes: `TelegramQaClient`, `GmailQaClient.pollPdfAttachment(GmailPollOptions)`, `Wf04SettlementClient`, `QaEnvConfig`
- Produces: `runQaSuite(deps: QaRunnerDeps, config: QaEnvConfig): Promise<QaLiveReport>`

- [ ] **Step 1: Write failing tests in `scripts/qa-live/tests/runner.test.ts`**

Update `makeHappyDeps()` in `scripts/qa-live/tests/runner.test.ts`:
- `wf04.triggerSettlement` returns `{ status: 200, body: '{"code":"RKB_SETTLEMENT_PAID"}' }`.
- Capture `timeoutMs` passed to `sendAndWaitReply` and `opts` passed to `gmail.pollPdfAttachment` in `HappyDepsState`.
- Assert in the happy-path test that `/reset_preferensi` is sent before `UF2` turns, `UF2-02` & `UF2-03` receive `timeoutMs: 60_000`, and `gmail.pollPdfAttachment` receives `runStartEpoch`.
- Add 3 new tests:
  1. Pre-populated session where `/order RKB-ARG-TESTER 100g` immediately returns `Konfirmasi Pesanan` with `Konfirmasi & Bayar QRIS` passes `UF2-05` without sending redundant `Nama`/`Email`/`Alamat` prompts.
  2. `UF2-05` / `UF3-01` handles `Konfirmasi Metode Seduh` button dynamically and fails fast (`QA_TG_TIMEOUT`) if `driveWf02Intake` exceeds 6 turns.
  3. `UF5-01` fails immediately when `wf04.triggerSettlement` throws `QaError("QA_WF04_REJECTED", ...)`.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd scripts/qa-live && bun test tests/runner.test.ts)`
Expected: FAIL because `runner.ts` sends freeform `"Pesan 1 RKB-ARG-TESTER..."`, lacks initial `/reset_preferensi`, omits `timeoutMs: 60_000`, and does not pass `runStartEpoch` to `gmail.pollPdfAttachment`.

- [ ] **Step 3: Update `runQaSuite` in `scripts/qa-live/src/runner.ts`**

1. Capture `const runStartEpoch = Math.floor(Date.now() / 1000) - 5;` at the top of `runQaSuite`.
2. Send `await deps.telegram.sendAndWaitReply("/reset_preferensi");` at suite initialization (wrapped in `try/catch` or as initial setup before `UF1-01`).
3. Pass `{ timeoutMs: 60_000 }` to `sendAndWaitReply` in `UF2-02`, `UF2-03`, and `UF2-05`.
4. Add `driveWf02Intake(initialReply: TelegramMessage): Promise<TelegramMessage>` inside `runQaSuite` (looping `<= 6` turns):
   - If `reply.buttons?.some((b) => b.includes("Konfirmasi & Bayar"))`, return `reply`.
   - If `reply.buttons?.some((b) => /konfirmasi metode seduh|whole bean|lanjut/i.test(b))`, click that button (`Whole Bean` / `Konfirmasi Metode Seduh` / `Lanjut`).
   - Else if `/(1\/3|nama)/i.test(reply.text)`, send `config.qaCustomerName`.
   - Else if `/(2\/3|email)/i.test(reply.text)`, send `config.qaCustomerEmail`.
   - Else if `/(3\/3|alamat)/i.test(reply.text)`, send `config.qaCustomerAddress`.
   - Else throw `new QaError("QA_TG_TIMEOUT", ...)`.
   - If loop finishes without `"Konfirmasi & Bayar"`, throw `new QaError("QA_TG_TIMEOUT", "UF2 intake exceeded 6 turns")`.
5. `UF2-05`: Send `/order RKB-ARG-TESTER 100g` (`{ timeoutMs: 60_000 }`) and assign `summaryMsg = await driveWf02Intake(initial)`.
6. `UF2-06`: Click `"Ubah Data"` on `summaryMsg.id`, then assign `summaryMsg = await driveWf02Intake(editReply)`.
7. `UF3-01`: Click `"Konfirmasi & Bayar"` on `summaryMsg.id`; if reply has `"Konfirmasi Metode Seduh"` / `"Whole Bean"` / `"Lanjut"` button, click it and then `"Konfirmasi & Bayar"` if needed; if `reply.hasMedia === false && deps.telegram.waitForMediaReply`, await `waitForMediaReply(reply.id)`.
8. `UF5-02`: Extract optional `orderId` from `postSettlementMsg.text` (`/(RKB-[A-Z0-9-]+|ORD-[A-Z0-9-]+)/i`) and call `deps.gmail.pollPdfAttachment({ runStartEpoch, ...(orderId ? { orderId } : {}) })`.
9. `UF6-01`: Send `/order RKB-ARG-TESTER 100g`, drive via `driveWf02Intake`, click `"Konfirmasi & Bayar"` (and `waitForMediaReply` if `hasMedia === false`), send `/batal`, click `"Ya, Batalkan"`, and assert cancellation text.

- [ ] **Step 4: Run all `qa-live` tests and static checks**

Run:
```bash
(cd scripts/qa-live && bun test)
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --feature automated-qa-bot --json
```
Expected: All `scripts/qa-live` tests PASS, `audit` and `edge/cli.ts check` PASS, and `sdd/cli.ts validate` exits `0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/qa-live/src/runner.ts scripts/qa-live/tests/runner.test.ts
git commit -m "fix(qa-live): state-aware WF-02 driver, 60s AI timeouts, and runStartEpoch isolation"
```
