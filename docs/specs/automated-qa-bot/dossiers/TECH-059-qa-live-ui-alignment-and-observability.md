---
id: TECH-059
title: "QA Live UI Alignment, Per-Step Traceability, and Persistent Run Observability"
category: technical-spec
status: accepted
domain: "automated-qa-bot"
date: "2026-12-09"
decision_makers:
  - "architect"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
  - "TKT-002"
supersedes: []
---

# TECH-059: QA Live UI Alignment, Per-Step Traceability, and Persistent Run Observability

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield extension to `scripts/qa-live/` (extending `TECH-044`, `TECH-045`, `TECH-056`) originating from `ISS-001`.
  - Zero One-Way Door paths touched (`bot/**`, `workflows/**`, `hermes/**`, `workers/**`, `scripts/lua/**` remain untouched).
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `bot/` UI Templates or Handlers:** *Rationale:* Production `bot/src/templates.ts` and `bot/src/bot.ts` are authoritative; QA harness adapts to `bot/`.
  - **Mandatory SSH or Live Network in Unit Tests:** *Rationale:* `bun test` MUST remain 100% offline and deterministic via injected seams.

```mermaid
flowchart TD
    subgraph TZ_LOCAL["Trust Zone: Local QA Runner (scripts/qa-live)"]
        CLI["run-qa.ts (runCli)"]
        RUNNER["runner.ts (runQaSuite)"]
        ARTIFACTS["artifacts.ts (persistRunArtifacts)"]
        SYSLOGS["system-logs.ts (collectSystemLogs)"]
    end

    subgraph TZ_PUBLIC["Trust Zone: Public / External"]
        TG["@rkbjemberchatbot (MTProto)"]
        N8N["WF-04 (HTTPS)"]
        GMAIL["Gmail API (Read-Only)"]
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
    SYSLOGS -->|"ssh tail (non-blocking)"| DOCKER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Exact alignment with `bot/src/templates.ts` (`renderOrderSummary`) and `bot/src/bot.ts` (`promptForCheckoutStep`, `handleCancel`).
  2. 100% offline determinism for `(cd scripts/qa-live && bun test)`.
  3. Zero raw secrets in `report.json`, `report.md`, `events.jsonl`, or `system-logs.txt`.
  4. Non-blocking EC2 system log collection on `FAIL` when `QA_SYSTEM_LOG_SSH_HOST` is set.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep legacy string assertions and stdout-only output | Zero code changes | Fails on `@rkbjemberchatbot`; no trace/log artifacts | **Rejected** — fails Drivers 1 & observability goals |
| **Option 1: Harness UI Alignment + Redacted Artifact Bundle + Opt-In SSH Collector** | Update `runner.ts` matchers, emit `QaTraceEvent[]` + `errors[]`, persist to `logs/qa-live/<ts>-<runId>/`, opt-in `ssh` tail on `FAIL` | Satisfies all 4 drivers; `bot/` untouched; fully mockable | Adds `artifacts.ts` and `system-logs.ts` | **Accepted** — minimal blast radius |
| **Option 2: Modify `bot/` Templates** | Change `bot/` labels to match old `runner.ts` | No `runner.ts` matcher edits | Touches production `bot/`, violates scope | **Rejected** — out of bounds |

- **Decision Outcome & Consequences:**
  - *Positive:* `UF2-05`, `UF2-06`, `UF3-01`, `UF6-01` match real `@rkbjemberchatbot` responses; every live run produces auditable, redacted artifacts under `logs/qa-live/`.
  - *Negative / Debt:* `logs/` grows locally across live runs (mitigated by `.gitignore` ignoring `logs/`).
  - *Reversibility / One-Way Door Classification:* Reversible; zero One-Way Door paths.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Apply `TKT-001` (UI alignment + structured trace/errors) then `TKT-002` (artifact persistence + `.gitignore` + opt-in SSH collector).
- **Rollback Path:** `git revert` on `scripts/qa-live/` and `.gitignore`; delete local `logs/qa-live/`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `runQaSuite(deps, config)` | Internal | In-process Bun async | `60_000 ms` AI turn / `30_000 ms` cmd | `runId` (`qa-<epoch>`) |
| `persistRunArtifacts(params)` | Local FS | Bun `fs/promises` (`mkdir`, `writeFile`) | `< 100 ms` | `logs/qa-live/<ts>-<runId>/` |
| `collectSystemLogs(sshCfg, secrets)` | Outbound (Opt-In) | `ssh` subprocess (`BatchMode=yes`, `ConnectTimeout=10`) | `15_000 ms` hard timeout | `runId` |

### 3.2 UI Contract Alignment (`bot/src/templates.ts` & `bot/src/bot.ts`)

1. **Checkout Confirm Button:** Match `"🛒 Konfirmasi Checkout"` (and accept legacy `"Konfirmasi & Bayar"` as fallback in `hasConfirmButton` / `clickConfirmButton`).
2. **Summary Grind Line:** Assert `/Gilingan:/i` (or `/Grind Size:/i` fallback) in `assertGrindSizeSummary()`.
3. **Sequential Intake (`driveWf02Intake`):**
   - `awaiting_grind`: click grind button (`Giling Sedang` / `Giling Kasar` / `Giling Halus` / `Whole Bean`), then click `"✅ Konfirmasi Metode Seduh"` (matching `/konfirmasi metode seduh|lanjut/i`) when present.
   - `awaiting_name`: match `/(1\/3|nama lengkap|masukkan.*nama)/i` -> send `config.qaCustomerName`.
   - `awaiting_email`: match `/(2\/3|alamat email|masukkan.*email)/i` -> send `config.qaCustomerEmail`.
   - `awaiting_address`: match `/(3\/3|alamat pengiriman|masukkan.*alamat)/i` -> send `config.qaCustomerAddress`.
4. **`UF2-06` Inline Interaction:** Since `renderOrderSummary(draft)` does not render an `"Ubah Data"` button, `UF2-06` exercises inline summary mutation by clicking `"Ubah Data"` if present OR clicking an alternate grind button (`"Giling Kasar"` / `"Giling Sedang"`) on `summaryMsg`, completing `driveWf02Intake`, and asserting the updated summary contains `Gilingan:` (or `Grind Size:`).
5. **`UF6-01` `/batal` Handling:** After creating `Order B` and clicking confirm, send `/batal`. If `"Ya, Batalkan"` button is present, click it; otherwise accept the direct `bot/src/bot.ts` response matching `/(diajukan untuk dibatalkan|pembatalan diproses|pesanan dibatalkan|cancelled)/i` and fail on `/(tidak ada pesanan|gagal membatalkan|tidak dapat diproses|belum berhasil)/i`.

### 3.3 Persistence, Trace & Error Schemas

```typescript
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
  readonly overallStatus: "PASS" | "FAIL";
  readonly botUsername: string;
  readonly parsedQrisAmountIdr?: number;
  readonly telegramPdfBytes?: number;
  readonly gmailPdfBytes?: number;
  readonly steps: readonly QaStepResult[];
  readonly errors: readonly QaErrorSummary[];
}
```

- **JSON Schema (`QaTraceEvent` & `QaErrorSummary`):** Draft 2020-12 strict objects (`unevaluatedProperties: false`), serialized with `redactSecrets(..., secrets)` before writing to `report.json` or `events.jsonl`.
- **Artifact Directory Layout:** `logs/qa-live/<YYYYMMDDTHHMMSSZ>-<runId>/` containing:
  - `report.json`
  - `report.md`
  - `events.jsonl`
  - `system-logs.txt` (only when `overallStatus === "FAIL"` and `QA_SYSTEM_LOG_SSH_HOST` is non-empty)

### 3.4 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> GateCheck
    GateCheck --> Disabled: QA_LIVE_RUN != "1"
    GateCheck --> Running: QA_LIVE_RUN == "1"
    Running --> Reported: runQaSuite completes
    Reported --> ArtifactsSaved: persistRunArtifacts
    ArtifactsSaved --> SshLogsCollected: FAIL && QA_SYSTEM_LOG_SSH_HOST set
    ArtifactsSaved --> Done: PASS || SSH host unset
    SshLogsCollected --> Done: non-blocking write system-logs.txt
    Disabled --> [*]
    Done --> [*]
```

| Current | Event | Guard | Next | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `GateCheck` | `runCli()` | `QA_LIVE_RUN !== "1"` | `Disabled` | Return exitCode `0`, zero I/O |
| `Running` | `runQaSuite()` | Each step finishes | `Reported` | Record `QaStepResult`, `QaTraceEvent[]`, `QaErrorSummary[]` |
| `Reported` | `persistRunArtifacts()` | `outputDir` enabled | `ArtifactsSaved` | Write redacted `report.json`, `report.md`, `events.jsonl` |
| `ArtifactsSaved` | `collectSystemLogs()` | `overallStatus === "FAIL"` & `QA_SYSTEM_LOG_SSH_HOST` set | `SshLogsCollected` | Tail `rkb-bot-prod`, `rkb-hermes-prod`, `rkb-n8n-prod` into redacted `system-logs.txt` |

## 4. Invariants & Verification Mapping

- **`INV-QA-01`:** `runQaSuite` SHALL align all button/summary assertions with `bot/src/templates.ts` and `bot/src/bot.ts` while retaining offline mock determinism (`L1`: `runner.test.ts`).
- **`INV-QA-02`:** Every step action, reply, error code, and stack/cause SHALL be recorded as redacted `QaTraceEvent` entries and summarized in `report.errors[]` (`L1`: `runner.test.ts`).
- **`INV-QA-03`:** `runCli()` SHALL persist `report.json`, `report.md`, and `events.jsonl` to gitignored `logs/qa-live/<timestamp>-<runId>/` with zero raw secrets (`L1`: `artifacts.test.ts`).
- **`INV-QA-04`:** `collectSystemLogs()` SHALL only execute when `overallStatus === "FAIL"` and `QA_SYSTEM_LOG_SSH_HOST` is set, and SSH failures MUST NOT throw or alter `runCli()` exit code (`L1`: `artifacts.test.ts`).

## 5. Security & STRIDE Threat Model

| Category | Threat | Mitigation |
| :--- | :--- | :--- |
| **Spoofing** | Forged SSH host key or interactive prompt hang | Pass `-o BatchMode=yes -o ConnectTimeout=10` to `ssh`; never prompt on stdin |
| **Tampering** | Raw secrets written to `events.jsonl` or `system-logs.txt` | Pass all serialized JSON, JSONL, Markdown, and SSH output through `redactSecrets(text, secrets)` |
| **Repudiation** | Missing failure context when live QA fails | Persist immutable timestamped `logs/qa-live/<ts>-<runId>/` bundle with per-step `events.jsonl` and `errors[]` |
| **Information Disclosure** | `logs/` committed to git | Add `logs/` to `.gitignore` |
| **Denial of Service** | Hung SSH connection blocks `runCli()` exit | Enforce `15_000 ms` timeout on SSH subprocess; catch all errors non-blocking |
| **Elevation of Privilege** | Command injection via container names or env vars | Hardcode container allowlist `["rkb-bot-prod", "rkb-hermes-prod", "rkb-n8n-prod"]` and pass `ssh` args as array (`Bun.spawn`) |
