# Automated QA Bot UI Alignment & Observability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align `scripts/qa-live/` with `bot/src/templates.ts` and `bot/src/bot.ts`, emit structured redacted `QaTraceEvent[]` and `errors[]`, persist run artifacts (`report.json`, `report.md`, `events.jsonl`) to gitignored `logs/qa-live/<timestamp>-<runId>/`, and collect opt-in non-blocking EC2 container tail logs (`system-logs.txt`) on `FAIL`.

**Architecture:** Extend `scripts/qa-live/src/report.ts` and `scripts/qa-live/src/runner.ts` (`TKT-001`) to match `bot/` UI strings (`🛒 Konfirmasi Checkout`, `• Gilingan:`, sequential intake prompts, direct `/batal`) and record per-step redacted trace events and error summaries. Then add `artifacts.ts`, `system-logs.ts`, optional SSH env keys in `env.ts`, `.gitignore` `logs/` entry, and `run-qa.ts` wiring (`TKT-002`) with injected FS/SSH seams so all `bun test` suites remain 100% offline.

**Tech Stack:** Bun (`bun:test`, `Bun.spawn`, `node:fs/promises`), TypeScript (`tsc --noEmit`), existing `scripts/qa-live/` GramJS/Gmail/WF-04 adapters.

**Spec:** `.scratch/automated-qa-bot/spec.draft.md` and `.scratch/automated-qa-bot/dossiers/TECH-059-qa-live-ui-alignment-and-observability.md`

## Global Constraints

- `bot/**`, `workflows/**`, `hermes/**`, `workers/**`, and `scripts/lua/**` MUST NOT be modified.
- `(cd scripts/qa-live && bun test)` MUST remain 100% offline (`0` live Telegram, Gmail, WF-04, or SSH calls).
- Zero raw secrets (`telegramApiHash`, `telegramSessionString`, `gmailClientSecret`, `gmailRefreshToken`, `settlementSecret`, `access_token`) in `report.json`, `report.md`, `events.jsonl`, or `system-logs.txt`.
- `collectSystemLogs()` MUST NOT run when `overallStatus === "PASS"` or `QA_SYSTEM_LOG_SSH_HOST` is unset, and SSH errors MUST NOT throw or alter `runCli()` exit code `1`.
- `ExecutionLease` write-lock discipline: `TKT-001` touches only `scripts/qa-live/src/{runner,report}.ts` and `scripts/qa-live/tests/runner.test.ts`; `TKT-002` (`blocked_by: [TKT-001]`) touches only `scripts/qa-live/src/{env,artifacts,system-logs}.ts`, `scripts/qa-live/run-qa.ts`, `scripts/qa-live/tests/{env,artifacts}.test.ts`, and `.gitignore`.

## Review Focus

- `UF2-06` inline edit without `"Ubah Data"` button (only `renderOrderSummary` grind buttons + `"🛒 Konfirmasi Checkout"`) -> must click alternate grind button (`"Giling Kasar"` or `"Giling Sedang"`), complete intake if prompted, and assert `/Gilingan:|Grind Size:/i`.
- `UF6-01` direct `/batal` reply without `"Ya, Batalkan"` button -> must accept `bot/src/bot.ts` direct reply (`"Pesanan RKB-... telah diajukan untuk dibatalkan."`) and fail on `"Tidak ada pesanan aktif yang dapat dibatalkan."` or `"Gagal membatalkan pesanan."`.
- `QaError` / `Error` with `cause` and secrets in `message`/`stack`/`cause` -> `report.errors[]` and `QaTraceEvent` must redact secrets across `message`, `stack`, `cause`, `action`, and `reply.text`.
- `runCli()` when `QA_LIVE_RUN !== "1"` -> must return `QA_LIVE_GATE_DISABLED` with `exitCode: 0` and write zero files to `logs/qa-live/`.
- `collectSystemLogs()` when `ssh` subprocess times out (`15_000 ms`) or exits non-zero -> must write a redacted non-blocking warning to `system-logs.txt` and preserve `runCli()` `exitCode: 1` and `status: "FAIL"`.

---

### Task 1 (`TKT-001`): Align `qa-live` runner with `bot/` UI templates and emit structured trace events and errors

**Files:**
- Modify: `scripts/qa-live/src/report.ts:1-91`
- Modify: `scripts/qa-live/src/runner.ts:1-298`
- Modify: `scripts/qa-live/tests/runner.test.ts:1-480`

**Interfaces:**
- Consumes: `QaEnvConfig`, `collectSecretValues` (`./env`), `TelegramMessage`, `TelegramQaClient` (`./telegram-client`), `GmailQaClient` (`./gmail-client`), `QaError`, `parseQrisAmountIdr`, `Wf04SettlementClient` (`./wf04-client`).
- Produces:
  - `QaTraceReply`, `QaTraceEvent`, `QaErrorSummary`, updated `QaLiveReport` (`errors: QaErrorSummary[]`) in `scripts/qa-live/src/report.ts`.
  - `QaSuiteResult` (`QaLiveReport & { events: QaTraceEvent[] }`) returned by `runQaSuite(deps: QaRunnerDeps, config: QaEnvConfig): Promise<QaSuiteResult>` in `scripts/qa-live/src/runner.ts`.

- [ ] **Step 1: Write failing tests (`RED`) in `scripts/qa-live/tests/runner.test.ts`**

Add tests covering:
1. `bot/src/templates.ts` & `bot/src/bot.ts` alignment (`UF2-05`, `UF2-06` without `"Ubah Data"`, `UF3-01` with `"🛒 Konfirmasi Checkout"`, `UF6-01` direct `/batal` reply `"Pesanan <code>RKB-123</code> telah diajukan untuk dibatalkan."`).
2. `report.errors[]` and `report.events` (`QaTraceEvent[]`) population on `QaError("QA_WF04_REJECTED", ...)` with `cause` and secrets, asserting all secrets are redacted in `errors[]` and `events[]`, and `formatJsonReport` omits `events` while including `errors`.
3. Keep fallback compatibility tests for `"Konfirmasi & Bayar"` / `"Grind Size:"` / `"Ya, Batalkan"` working.

```ts
test("UF2-05, UF2-06, UF3-01, and UF6-01 pass against bot/src/templates.ts and direct /batal", async () => {
  const { deps, state } = makeBotAlignedDeps();
  const report = await runQaSuite(deps, TEST_CFG);
  expect(report.overallStatus).toBe("PASS");
  expect(report.errors).toEqual([]);
  expect(report.steps.find((s) => s.id === "UF2-05")?.status).toBe("PASS");
  expect(report.steps.find((s) => s.id === "UF2-06")?.status).toBe("PASS");
  expect(report.steps.find((s) => s.id === "UF3-01")?.status).toBe("PASS");
  expect(report.steps.find((s) => s.id === "UF6-01")?.status).toBe("PASS");
  expect(state.clickedButtons).toContain("🛒 Konfirmasi Checkout");
  expect(report.events.some((e) => e.stepId === "UF3-01" && e.action.includes("Konfirmasi Checkout"))).toBe(true);
});

test("failing step populates report.errors[] and redacted QaTraceEvent[]", async () => {
  const { deps } = makeHappyDeps();
  deps.wf04.triggerSettlement = async () => {
    const err = new QaError("QA_WF04_REJECTED", `rejected ${TEST_CFG.settlementSecret}`);
    (err as Error & { cause?: unknown }).cause = new Error(`upstream ${TEST_CFG.telegramSessionString}`);
    throw err;
  };
  const report = await runQaSuite(deps, TEST_CFG);
  expect(report.overallStatus).toBe("FAIL");
  expect(report.errors.some((e) => e.stepId === "UF5-01" && e.code === "QA_WF04_REJECTED")).toBe(true);
  const serialized = JSON.stringify({ errors: report.errors, events: report.events });
  expect(serialized).not.toContain(TEST_CFG.settlementSecret);
  expect(serialized).not.toContain(TEST_CFG.telegramSessionString);
  const jsonOut = formatJsonReport(report, [TEST_CFG.settlementSecret]);
  expect(JSON.parse(jsonOut).events).toBeUndefined();
  expect(JSON.parse(jsonOut).errors.length).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd scripts/qa-live && bun test tests/runner.test.ts)`
Expected: FAIL (`report.errors` / `report.events` undefined, `🛒 Konfirmasi Checkout` / `• Gilingan:` / direct `/batal` not matched).

- [ ] **Step 3: Implement trace & error schemas in `scripts/qa-live/src/report.ts` (`GREEN`)**

Update `scripts/qa-live/src/report.ts`:
- Export `QaTraceReply`, `QaTraceEvent`, `QaErrorSummary` matching `TECH-059` Section 3.3.
- Add `errors: QaErrorSummary[]` to `QaLiveReport`.
- In `formatJsonReport(report: QaLiveReport & { events?: unknown }, secrets: readonly string[] = [])`, strip `events` before `JSON.stringify(..., null, 2)` so `report.json` stays concise and `events.jsonl` holds the trace stream.
- In `formatMarkdownReport`, optionally render a compact `## Errors` section when `report.errors.length > 0` (redacted).

- [ ] **Step 4: Align `scripts/qa-live/src/runner.ts` with `bot/` UI and emit `events[]` + `errors[]` (`GREEN`)**

Update `scripts/qa-live/src/runner.ts`:
1. Export `QaSuiteResult extends QaLiveReport { events: QaTraceEvent[]; }` and update `runQaSuite` return type to `Promise<QaSuiteResult>`.
2. Add a local `recordTrace(event: Omit<QaTraceEvent, "runId" | "timestampIso">)` helper that redacts `action`, `reply.text`, `stack`, and `cause` via `redactSecrets(..., secrets)` before pushing to `events`.
3. Wrap `deps.telegram.sendAndWaitReply` and `deps.telegram.clickButton` inside `runStep` (or track active `stepId`) so every Telegram action + reply + latency is recorded in `events`.
4. Update `hasConfirmButton(m)` to match `b.includes("Konfirmasi Checkout") || b.includes("Konfirmasi & Bayar")`, and add `findConfirmButton(m)` returning the matched button label.
5. Update `driveWf02Intake` prompt regexes for `bot/src/bot.ts#L234-L243`:
   - `awaiting_name`: `/(1\/3|nama lengkap|masukkan.*nama)/i`
   - `awaiting_email`: `/(2\/3|alamat email|masukkan.*email)/i`
   - `awaiting_address`: `/(3\/3|alamat pengiriman|masukkan.*alamat)/i`
6. Update `assertGrindSizeSummary(stepId, msg)` to match `/Gilingan:|Grind Size:/i`.
7. Update `UF2-06`: if `summaryMsg?.buttons?.includes("Ubah Data")`, click `"Ubah Data"` and call `driveWf02Intake`; otherwise click an alternate grind button on `summaryMsg` (e.g. `summaryMsg?.buttons?.find((b) => /giling kasar|giling sedang|giling halus|whole bean/i.test(b) && !b.startsWith("✓")) ?? "Giling Kasar"`), pass through `driveWf02Intake`, and call `assertGrindSizeSummary("UF2-06", summaryMsg)`.
8. Update `UF3-01`: click `findConfirmButton(summaryMsg)` (defaulting to `"🛒 Konfirmasi Checkout"`), handle optional `brewBtn`, and re-click `findConfirmButton(reply)` if still present.
9. Update `UF6-01`: click `findConfirmButton(orderBReply)`, send `/batal`. If `cancelReply.buttons?.includes("Ya, Batalkan")`, click `"Ya, Batalkan"` and check result; otherwise validate `cancelReply.text` directly against `/(diajukan untuk dibatalkan|pembatalan diproses|pesanan dibatalkan|cancelled)/i` and fail on `/(tidak ada pesanan|gagal membatalkan|tidak dapat diproses|belum berhasil)/i`.
10. On step catch in `runStep`, extract `code` (`err instanceof QaError ? err.code : "QA_STEP_ERROR"`), redacted `message`, `stack`, and `cause`, push to `errors[]` and record error `QaTraceEvent`.

- [ ] **Step 5: Run tests & typecheck to verify (`GREEN` / `REFACTOR`)**

Run: `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (`0` failures, `0` type errors).

- [ ] **Step 6: Commit `TKT-001`**

```bash
git add scripts/qa-live/src/report.ts scripts/qa-live/src/runner.ts scripts/qa-live/tests/runner.test.ts
git commit -m "feat(qa-live): align runner with bot templates and emit trace events"
```

---

### Task 2 (`TKT-002`, `blocked_by: [TKT-001]`): Persist redacted QA run artifacts to `logs/qa-live/` and add opt-in EC2 SSH log collector

**Files:**
- Modify: `.gitignore:1-31`
- Modify: `scripts/qa-live/src/env.ts:1-115`
- Create: `scripts/qa-live/src/artifacts.ts`
- Create: `scripts/qa-live/src/system-logs.ts`
- Modify: `scripts/qa-live/run-qa.ts:1-63`
- Modify: `scripts/qa-live/tests/env.test.ts:1-68`
- Create: `scripts/qa-live/tests/artifacts.test.ts`

**Interfaces:**
- Consumes: `QaLiveReport`, `QaTraceEvent`, `formatJsonReport`, `formatMarkdownReport`, `redactSecrets` (`./report`), `runQaSuite`, `QaSuiteResult` (`./runner`).
- Produces:
  - `QaEnvConfig` optional fields: `systemLogSshHost?: string`, `systemLogSshUser?: string`, `systemLogSshKeyPath?: string`, `systemLogTailLines?: number` in `scripts/qa-live/src/env.ts`.
  - `persistRunArtifacts(params: PersistArtifactsParams): Promise<string>` in `scripts/qa-live/src/artifacts.ts`.
  - `collectSystemLogs(params: CollectSystemLogsParams): Promise<string>` in `scripts/qa-live/src/system-logs.ts`.
  - `QaCliOptions { outputBaseDir?: string; spawnFn?: SystemLogSpawnFn }` and `QaCliResult { exitCode: number; status: ...; report?: QaLiveReport; artifactDir?: string }` in `scripts/qa-live/run-qa.ts`.

- [ ] **Step 1: Write failing tests (`RED`) in `scripts/qa-live/tests/env.test.ts` and `scripts/qa-live/tests/artifacts.test.ts`**

1. In `scripts/qa-live/tests/env.test.ts`, add tests for optional `QA_SYSTEM_LOG_SSH_HOST`, `QA_SYSTEM_LOG_SSH_USER`, `QA_SYSTEM_LOG_SSH_KEY_PATH`, `QA_SYSTEM_LOG_TAIL_LINES` (defaulting `200`, rejecting non-positive integers without leaking secrets).
2. In `scripts/qa-live/tests/artifacts.test.ts`, add tests using `mkdtemp` temp directories and injected mock `spawnFn`:
   - `persistRunArtifacts` writes `report.json`, `report.md`, and `events.jsonl` (each line valid JSON `QaTraceEvent`) with all secrets redacted.
   - `collectSystemLogs` runs `ssh` with `BatchMode=yes`, `ConnectTimeout=10`, hardcoded containers `rkb-bot-prod rkb-hermes-prod rkb-n8n-prod`, and writes redacted `system-logs.txt`.
   - `collectSystemLogs` handles SSH non-zero exit / thrown error / timeout non-blocking and writes a redacted warning to `system-logs.txt`.
   - `runCli` with `QA_LIVE_RUN="1"`, `outputBaseDir`, and `QA_SYSTEM_LOG_SSH_HOST`:
     - On `PASS`: writes `report.json`, `report.md`, `events.jsonl`, does NOT invoke `spawnFn`, and `system-logs.txt` does not exist.
     - On `FAIL`: writes `report.json`, `report.md`, `events.jsonl`, invokes `spawnFn` once, writes `system-logs.txt`, and returns `exitCode: 1` even if `spawnFn` throws.
     - On `QA_LIVE_RUN=""`: writes zero directories/files.

- [ ] **Step 2: Run tests to verify they fail (`RED`)**

Run: `(cd scripts/qa-live && bun test tests/env.test.ts tests/artifacts.test.ts)`
Expected: FAIL (`artifacts.ts` and `system-logs.ts` not found, `systemLogSshHost` missing).

- [ ] **Step 3: Update `.gitignore` and `scripts/qa-live/src/env.ts` (`GREEN`)**

1. Add `# QA Live Run Artifacts` + `logs/` to `.gitignore`.
2. In `scripts/qa-live/src/env.ts`, extend `QaEnvConfig` with optional `systemLogSshHost`, `systemLogSshUser`, `systemLogSshKeyPath`, `systemLogTailLines`. Parse `QA_SYSTEM_LOG_TAIL_LINES` (if set, must be positive integer, else add to `invalid` list; default `200` when `QA_SYSTEM_LOG_SSH_HOST` is set).

- [ ] **Step 4: Implement `scripts/qa-live/src/artifacts.ts` and `scripts/qa-live/src/system-logs.ts` (`GREEN`)**

1. `scripts/qa-live/src/artifacts.ts`:
   - `export interface PersistArtifactsParams { baseDir: string; report: QaLiveReport; events: readonly QaTraceEvent[]; secrets: readonly string[]; }`
   - `export async function persistRunArtifacts(params: PersistArtifactsParams): Promise<string>`:
     - Format folder name `<YYYYMMDDTHHMMSSZ>-<runId>` from `report.timestampIso` (stripping `[:-]` and milliseconds).
     - `mkdir(runDir, { recursive: true })`.
     - Write `report.json` via `formatJsonReport(report, secrets)`.
     - Write `report.md` via `formatMarkdownReport(report, secrets)`.
     - Write `events.jsonl` by mapping each `QaTraceEvent` to `redactSecrets(JSON.stringify(ev), secrets)` joined by `"\n"` (plus trailing newline if non-empty).
     - Return `runDir`.
2. `scripts/qa-live/src/system-logs.ts`:
   - Hardcoded `CONTAINER_ALLOWLIST = ["rkb-bot-prod", "rkb-hermes-prod", "rkb-n8n-prod"] as const`.
   - `export type SystemLogSpawnFn = (cmd: string[], timeoutMs: number) => Promise<{ exitCode: number; stdout: string; stderr: string }>;`
   - `export interface CollectSystemLogsParams { sshHost: string; sshUser?: string; sshKeyPath?: string; tailLines?: number; runDir: string; secrets: readonly string[]; spawnFn?: SystemLogSpawnFn; }`
   - Build `ssh` args array (`["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...optional -i keyPath, target, remoteCmd]`) where `remoteCmd` tails each allowlisted container with `--tail <tailLines>`.
   - Enforce `15_000 ms` timeout in default `Bun.spawn` runner; wrap in `try/catch` so SSH errors never throw.
   - Redact output with `redactSecrets(..., secrets)` and write `path.join(runDir, "system-logs.txt")`. Return the written file path.

- [ ] **Step 5: Wire `persistRunArtifacts` and `collectSystemLogs` into `scripts/qa-live/run-qa.ts` (`GREEN`)**

Update `runCli` in `scripts/qa-live/run-qa.ts`:
- Accept optional third parameter `options?: QaCliOptions` (`{ outputBaseDir?: string; spawnFn?: SystemLogSpawnFn }`), defaulting `outputBaseDir` to `path.resolve(import.meta.dir, "../../logs/qa-live")`.
- After `const result = await runQaSuite(deps, config)`:
  - Call `persistRunArtifacts({ baseDir: options?.outputBaseDir ?? defaultBaseDir, report: result, events: result.events, secrets })` to get `artifactDir`.
  - If `result.overallStatus === "FAIL" && config.systemLogSshHost`, call `await collectSystemLogs({ sshHost: config.systemLogSshHost, sshUser: config.systemLogSshUser, sshKeyPath: config.systemLogSshKeyPath, tailLines: config.systemLogTailLines, runDir: artifactDir, secrets, spawnFn: options?.spawnFn })`.
  - Return `{ exitCode: result.overallStatus === "PASS" ? 0 : 1, status: result.overallStatus, report: result, artifactDir }`.

- [ ] **Step 6: Run tests & typecheck to verify (`GREEN` / `REFACTOR`)**

Run: `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (`0` failures, `0` type errors).

- [ ] **Step 7: Commit `TKT-002`**

```bash
git add .gitignore scripts/qa-live/src/env.ts scripts/qa-live/src/artifacts.ts scripts/qa-live/src/system-logs.ts scripts/qa-live/run-qa.ts scripts/qa-live/tests/env.test.ts scripts/qa-live/tests/artifacts.test.ts
git commit -m "feat(qa-live): persist redacted run artifacts and opt-in SSH system logs"
```

---

### Task 3: Full Verification Matrix & SDD Graduation

**Files:**
- Verify: `scripts/qa-live/**`, `.scratch/automated-qa-bot/**`

- [ ] **Step 1: Run `scripts/qa-live` unit tests and TypeScript check**

Run: `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS (`0` failures, `0` type errors).

- [ ] **Step 2: Run lint & layered TDD verification**

Run:
- `mise run lint:code`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2`
Expected: PASS across L0, L1, L2.

- [ ] **Step 3: Mark tickets resolved, graduate SDD feature, and validate**

Run:
- Update `.scratch/automated-qa-bot/tickets/TKT-001.md` and `TKT-002.md` `status: resolved`
- `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature automated-qa-bot --json`
- `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json`
Expected: `"ok": true`, `automated-qa-bot` graduated to `docs/specs/automated-qa-bot/spec.md`.
