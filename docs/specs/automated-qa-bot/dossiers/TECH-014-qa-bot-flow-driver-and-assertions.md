---
id: TECH-014
title: "Automated QA Bot Flow Driver, UI Alignment, Semantic Assertions & Observability"
status: accepted
feature_slug: automated-qa-bot
last_updated: 2026-12-25
supersedes: [TECH-045, TECH-059, TECH-061, TECH-069]
---

# TECH-014: Automated QA Bot Flow Driver, UI Alignment, Semantic Assertions & Observability

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs the `scripts/qa-live/` flow driver (`runner.ts`), `bot/` UI copy alignment, `/batal` trailing-ack resilience, `UF2-02`/`UF2-03` semantic reply assertions, structured per-step trace/error schemas, persistent redacted run artifacts (`artifacts.ts`), and opt-in EC2 failure log collection (`system-logs.ts`).
  - Consolidates `TECH-045` §3.2 runner contract, `TECH-059` (UI alignment & observability), `TECH-061` (`/batal` matcher & `60_000 ms` timeout alignment), and `TECH-069` (`UF2-02`/`UF2-03` semantic assertions & `QA_ASSERTION_FAILED`). Superseded UI labels (`Konfirmasi & Bayar QRIS`, `Grind Size:`, `Ubah Data Pengiriman`) are kept only as explicit match fallbacks where specified.
- **Explicit Non-Goals:**
  - **Modifying `bot/**`, `hermes/**`, `workers/**`, or `workflows/**`:** Production `bot/src/templates.ts` and `bot/src/bot.ts` are authoritative; the QA harness adapts to `bot/`.
  - **LLM-as-a-Judge Scoring on `UF2`:** Excluded; deterministic linear-time regex assertions avoid API cost, latency, and flakiness.
  - **Mandatory SSH or Live Network in Unit Tests:** `bun test` MUST stay 100% offline.

```mermaid
flowchart TD
    subgraph TZ_LOCAL["Trust Zone: Local QA Runner (scripts/qa-live)"]
        CLI["run-qa.ts (runCli)"]
        RUNNER["runner.ts (runQaSuite: UF1-UF6, semantic guards)"]
        ARTIFACTS["artifacts.ts (persistRunArtifacts)"]
        SYSLOGS["system-logs.ts (collectSystemLogs)"]
    end

    subgraph TZ_PUBLIC["Trust Zone: Public / External"]
        TG["@rkbjemberchatbot (MTProto)"]
        N8N["WF-04 (HTTPS)"]
        GMAIL["Gmail API (gmail.readonly)"]
    end

    subgraph TZ_EC2["Trust Zone: EC2 Host (Opt-In SSH on FAIL)"]
        DOCKER["docker logs (rkb-bot-prod, rkb-hermes-prod, rkb-n8n-prod)"]
    end

    CLI --> RUNNER
    RUNNER --> TG
    RUNNER --> N8N
    RUNNER --> GMAIL
    CLI -->|"report + events (redacted)"| ARTIFACTS
    CLI -->|"overallStatus === FAIL && QA_SYSTEM_LOG_SSH_HOST"| SYSLOGS
    SYSLOGS -->|"ssh tail (non-blocking, 15s cap)"| DOCKER
```

## 2. State-Aware `WF-02` Driver & `bot/` UI Alignment

### 2.1 Suite Initialization & Timeouts

- Capture `runStartEpoch` at suite start and issue `/reset_preferensi` before `UF2-05` to guarantee clean session state.
- Pass `timeoutMs: 60_000` (`>= 60_000 ms`) on AI/intake turns (`UF2-02`, `UF2-03`, `UF2-04` `/reset_preferensi`, `UF2-05` fallback, and `UF6-01` `/order` + `/batal`). Default command timeout is `30_000 ms`.

### 2.2 `bot/src/templates.ts` & `bot/src/bot.ts` Alignment

1. **Checkout Confirm Button:** Match `"🛒 Konfirmasi Checkout"` (with `"Konfirmasi & Bayar"` fallback in `hasConfirmButton` / `clickConfirmButton`).
2. **Summary Grind Line:** Assert `/Gilingan:/i` (with `/Grind Size:/i` fallback) in `assertGrindSizeSummary()` for `UF2-05` and `UF2-06`.
3. **Sequential Intake (`driveWf02Intake`, bounded `<= 6` turns):**
   - `awaiting_grind` (`requireGrindGate: true` after `/reset_preferensi`): click grind button (`Giling Sedang` / `Giling Kasar` / `Giling Halus` / `Whole Bean`), then click `"✅ Konfirmasi Metode Seduh"` (`/konfirmasi metode seduh|lanjut/i`) when present.
   - `awaiting_name`: match `/(1\/3|nama lengkap|masukkan.*nama)/i` -> send `config.qaCustomerName`.
   - `awaiting_email`: match `/(2\/3|alamat email|masukkan.*email)/i` -> send `config.qaCustomerEmail`.
   - `awaiting_address`: match `/(3\/3|alamat pengiriman|masukkan.*alamat)/i` -> send `config.qaCustomerAddress`.
   - Stop once checkout confirm button is present.
4. **`UF2-06` Inline Mutation:** Since `renderOrderSummary(draft)` omits `"Ubah Data"`, click `"Ubah Data"` if present OR click an alternate grind button (`"Giling Kasar"` / `"Giling Sedang"`) on `summaryMsg`, re-run `driveWf02Intake`, and verify `/Gilingan:|Grind Size:/i`.
5. **`UF3-01` Checkout & `UF5-02` Proof:** Click confirm button, handle `Konfirmasi Metode Seduh` if surfaced, await `waitForMediaReply` for QRIS (`1010..1099`), settle via `WF-04`, and pass `runStartEpoch` + optional `orderId` to `gmail.pollPdfAttachment()`.

### 2.3 `UF6-01` `/batal` Trailing-Ack Filtering

```typescript
export function isTrailingCheckoutAck(text: string): boolean {
  return /^\s*Pesanan diterima!/i.test(text);
}
```

- After creating `Order B` (`/order RKB-ARG-TESTER 100g`) and confirming checkout, send `/batal` (`deadline = Date.now() + 60_000`).
- While `remainingMs > 0`, drain/skip any incoming message matching `isTrailingCheckoutAck(msg.text)` and advance `minId = msg.id` (still recording every received message in redacted `QaTraceEvent[]`).
- If `"Ya, Batalkan"` button is present, click it; otherwise accept direct `bot/src/bot.ts` confirmation matching `/(diajukan untuk dibatalkan|pembatalan diproses|pesanan dibatalkan|cancelled)/i` and fail fast on `/(tidak ada pesanan|gagal membatalkan|tidak dapat diproses|belum berhasil)/i`. Clean up via `"Batal"` if still in `awaiting_confirm`.

## 3. Semantic Assertions on `UF2-02` & `UF2-03` (`QA_ASSERTION_FAILED`)

- **`UF2-02` (`"Apakah tersedia kopi Gayo?"`):**
  - Required match: `/hanya menyediakan.*argopuro/i.test(reply.text)`.
  - On `false` -> `throw new QaError("QA_ASSERTION_FAILED", "UF2-02 expected Argopuro-only rejection for Gayo query")`.
- **`UF2-03` (`"Saya suka seduh V60"`):**
  - Required non-empty: `reply.text.trim().length > 0` (whitespace-only rejected).
  - Forbidden `ORIGIN_REJECTED` boilerplate: `!/(hanya menyediakan kopi single-origin|maaf, rumah kopi banjarsengon hanya menyediakan)/i.test(reply.text)`.
  - Forbidden Hermes fallback error: `!/(sedang sibuk|gagal menghubungi|terjadi kendala)/i.test(reply.text)`.
  - On any violation -> `throw new QaError("QA_ASSERTION_FAILED", ...)`.
- Regexes are linear-time case-insensitive alternations without nested quantifiers (ReDoS-safe).

## 4. Trace, Error, Artifact & System-Log Contracts

### 4.1 TypeScript Schemas (`QaLiveReport`, `QaTraceEvent`, `QaErrorSummary`)

```typescript
export type QaStepStatus = "PASS" | "FAIL" | "SKIP";

export interface QaStepResult {
  readonly id: `UF${1 | 2 | 3 | 4 | 5 | 6}-${string}`;
  readonly name: string;
  readonly status: QaStepStatus;
  readonly latencyMs: number;
  readonly detail?: string;
  readonly error?: string;
}

export interface QaTraceReply {
  readonly id: number;
  readonly text: string;
  readonly buttons?: readonly string[];
  readonly hasMedia?: boolean;
}

export interface QaTraceEvent {
  readonly runId: string;
  readonly timestampIso: string;
  readonly stepId: string;
  readonly action: string;
  readonly reply?: QaTraceReply;
  readonly latencyMs: number;
  readonly errorCode?: string;
  readonly stack?: string;
  readonly cause?: string;
}

export interface QaErrorSummary {
  readonly stepId: string;
  readonly code: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: string;
}

export interface QaLiveReport {
  readonly runId: string;
  readonly timestampIso: string;
  readonly botUsername: string;
  readonly overallStatus: "PASS" | "FAIL";
  readonly parsedQrisAmountIdr?: number;
  readonly telegramPdfBytes?: number;
  readonly gmailPdfBytes?: number;
  readonly steps: readonly QaStepResult[];
  readonly errors: readonly QaErrorSummary[];
}
```

### 4.2 Artifact Bundle (`logs/qa-live/<YYYYMMDDTHHMMSSZ>-<runId>/`)

- `logs/` is gitignored in `.gitignore`.
- Every live run (`QA_LIVE_RUN=1`) writes redacted:
  - `report.json` (including `errors[]`)
  - `report.md` (summary table)
  - `events.jsonl` (one redacted `QaTraceEvent` per line)
  - `system-logs.txt` (written **only** when `overallStatus === "FAIL"` and `QA_SYSTEM_LOG_SSH_HOST` is non-empty)

### 4.3 Opt-In Non-Blocking EC2 System Log Collector (`system-logs.ts`)

- Executes `ssh` via `Bun.spawn` argument array (zero shell interpolation) with `-o BatchMode=yes -o ConnectTimeout=10` and a `15_000 ms` hard timeout.
- Hardcoded container allowlist: `["rkb-bot-prod", "rkb-hermes-prod", "rkb-n8n-prod"]`.
- Passes captured stdout/stderr through `redactSecrets(text, secrets)`.
- Catches all SSH errors non-blocking, writing a warning to `system-logs.txt` without throwing or altering `runCli()` exit code.

## 5. Security Controls

- **Spoofing:** `-o BatchMode=yes -o ConnectTimeout=10` avoids interactive prompts; `NewMessage`/`EditedMessage` filter strictly on `chats: [bot]` and `msg.id > sent.id`.
- **Tampering & Info Disclosure:** Every artifact and error string passes through `redactSecrets()`; `logs/` is gitignored.
- **Denial of Service:** `/batal` draining loop is bounded by `deadline = Date.now() + 60_000` and monotonic `minId` advancement; SSH collector capped at `15_000 ms`.
- **Elevation of Privilege:** Hardcoded container allowlist + array-form `Bun.spawn` eliminates command injection.

## 6. Normative Invariants & Verification Mapping

| ID | Normative Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **QA-INV-10** | `runQaSuite` MUST reset preferences (`/reset_preferensi`), use `timeoutMs >= 60_000` on AI/intake/`UF2-04`/`UF6-01` turns, and align with `"🛒 Konfirmasi Checkout"` + `/Gilingan:/i` (with legacy fallbacks) and `UF2-06` inline grind mutation. | `L1` (`runner.test.ts`) |
| **QA-INV-11** | `UF6-01` `/batal` handling MUST skip trailing `"Pesanan diterima!"` checkout acknowledgments within the `60_000 ms` window and resolve on `"Ya, Batalkan"` or direct cancellation confirmation. | `L1` (`runner.test.ts`) |
| **QA-INV-12** | `QaErrorCode` MUST include `"QA_ASSERTION_FAILED"`; `UF2-02` MUST assert `/hanya menyediakan.*argopuro/i`, and `UF2-03` MUST reject empty text, `ORIGIN_REJECTED` boilerplate, and Hermes fallback errors with `QaError("QA_ASSERTION_FAILED", ...)`. | `L0` (`tsc --noEmit`) + `L1` (`runner.test.ts`) |
| **QA-INV-13** | Every step action, reply, and error MUST be recorded as redacted `QaTraceEvent` entries and summarized in `report.errors[]`. | `L1` (`runner.test.ts`) |
| **QA-INV-14** | `runCli()` MUST persist redacted `report.json`, `report.md`, and `events.jsonl` to gitignored `logs/qa-live/<ts>-<runId>/`. | `L1` (`artifacts.test.ts`) |
| **QA-INV-15** | `collectSystemLogs()` MUST run only when `overallStatus === "FAIL"` and `QA_SYSTEM_LOG_SSH_HOST` is set, targeting only `["rkb-bot-prod", "rkb-hermes-prod", "rkb-n8n-prod"]`, and SSH failures MUST NOT throw or alter exit code. | `L1` (`artifacts.test.ts`) |
