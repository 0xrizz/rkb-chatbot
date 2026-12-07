---
id: TECH-045
title: "QA Live Flow Hardening & GramJS/Gmail/WF-04 Adapter Remediation"
category: technical-spec
status: accepted
domain: "automated-qa-bot"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-010"]
supersedes: []
---

# TECH-045: QA Live Flow Hardening & GramJS/Gmail/WF-04 Adapter Remediation

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Remediation contract for `RKB-010` extending `TECH-044` (`scripts/qa-live/`) after live staging run `qa-1796577739844` surfaced 6 protocol, freshness, and state-machine defects across `telegram-client.ts`, `gmail-client.ts`, `wf04-client.ts`, and `runner.ts`.
  - Brownfield remediation strictly bounded to `scripts/qa-live/**`; zero edits to `ONE_WAY_DOOR_GLOBS` (`workflows/**`, `hermes/**`, `workers/**`, `scripts/lua/**`, `docker-compose*.yml`).
- **Explicit Non-Goals (with Rationale):**
  - **Production Workflow Changes:** No edits to `WF-02`, `WF-04`, `WF-05`, `WF-06`, or `WF-07` — *Rationale:* Production n8n workflows are the system under test; the QA harness must conform to their deterministic contracts.
  - **New Runtime Dependencies:** No `googleapis` or external event libraries — *Rationale:* Preserves `TECH-044` dependency isolation (`telegram` GramJS + native `fetch()`).

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: Local QA Runner (scripts/qa-live)"]
        RUNNER["State-Aware Runner (60s AI turn + WF-02 Driver)"]
        GRAM["TelegramQaClient (click({}), EditedMessage, minId)"]
        GMAIL["GmailQaClient (after:epoch + invoice-*.pdf)"]
        WF04C["Wf04SettlementClient (RKB_SETTLEMENT_PAID)"]
    end

    subgraph TZ_PUBLIC["Trust Zone: External Services"]
        TG_MT["Telegram MTProto (@stagingrkbchatbot)"]
        GMAIL_API["Gmail REST API v1 (gmail.readonly)"]
    end

    subgraph TZ_EDGE["Trust Zone: Staging n8n Ingress"]
        WF04["POST /webhook/settlement-matching"]
    end

    RUNNER --> GRAM -->|"NewMessage + EditedMessage + pre-click minId"| TG_MT
    RUNNER --> WF04C -->|"HTTPS + x-settlement-secret"| WF04
    RUNNER --> GMAIL -->|"q=from:... after:<runStartEpoch>"| GMAIL_API
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Protocol Correctness (Q3, Q6):** Fix GramJS `btn.click({})` crash, capture `EditedMessage` (`UpdateEditMessage`), sort `getMessages` ascending by `id > minId`, capture pre-click `minId`, and use event-driven `waitForMediaReply` with `3s` fallback polling.
  2. **Run Isolation & Fail-Fast Verification (Q4, Q6):** Isolate Gmail queries per run (`after:<runStartEpoch>`) + `orderId` / `invoice-*.pdf` filename match without aborting on non-PDF emails; assert `code === "RKB_SETTLEMENT_PAID"` on `WF-04` responses even on HTTP `200`.
  3. **WF-02 State-Machine Alignment (Q1, Q2, Q5):** Drive `WF-02` deterministically (`/reset_preferensi` at start, `60_000 ms` AI turn timeout, `/order RKB-ARG-TESTER 100g` / `Pesan ARG-TESTER`, dynamic `Nama`/`Email`/`Alamat` & `Konfirmasi Metode Seduh`, `Ubah Data Pengiriman`, `Konfirmasi & Bayar QRIS`, and `Order B` `/batal` + `Batal` cleanup).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `TECH-044` adapters & freeform `UF2-05` | Zero code changes | `btn.click()` crashes; `WF-02` & `WF-04` checks broken | **Rejected** — fails live execution |
| **Option 1: Adapter + State-Aware Runner Hardening** | Remediate 4 modules in `scripts/qa-live/src/` | Satisfies all Q1–Q6 drivers, zero `ONE_WAY_DOOR_GLOBS` edits | Requires updating mock tests in `adapters.test.ts` & `runner.test.ts` | **Accepted** — minimal blast radius |
| **Option 2: Relax `WF-02` / `WF-04` Workflows** | Change n8n workflows to accept freeform text | Fewer runner edits | Violates `workflows/**` One-Way Door & masks bugs | **Rejected** — compromises production contract |

- **Decision Outcome & Consequences:**
  - *Positive:* Reliable live `UF1`–`UF6` runs without `FloodWait` amplification, stale email false positives, or silent-drop stalls.
  - *Negative / Debt:* `TelegramTransport` and `GmailQaClient` signatures add optional `runStartEpoch`/`orderId` parameters (defaulting safely for backward compatibility).
  - *Reversibility / One-Way Door Classification:* Fully reversible (`git restore -- scripts/qa-live`); zero `ONE_WAY_DOOR_GLOBS` touched.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Apply adapter hardening in `TKT-021` (`telegram-client.ts`, `gmail-client.ts`, `wf04-client.ts`), then state-aware runner & timeout updates in `TKT-022` (`runner.ts`).
- **Rollback Path:** `git restore -- scripts/qa-live/src/ scripts/qa-live/tests/` and re-run `(cd scripts/qa-live && bun test)`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Method | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Freshness Key |
| :--- | :--- | :--- | :--- | :--- |
| `TelegramQaClient.sendAndWaitReply(text, opts?)` | Outbound | MTProto `NewMessage` + `EditedMessage` | `30_000 ms` default (`60_000 ms` AI turns) | Pre-send `sent.id` (`earliest > minId`) |
| `TelegramQaClient.clickButton(msgId, buttonText, opts?)` | Outbound | MTProto `btn.click({})` | `30_000 ms` | Pre-click `minId` (`latestChatMsgId`) + `EditedMessage` on `msgId` |
| `TelegramQaClient.waitForMediaReply(minId, opts?)` | Outbound | Event-driven `NewMessage` + `3_000 ms` fallback poll | `30_000 ms` total | `m.id > minId && m.hasMedia !== false` |
| `GmailQaClient.pollPdfAttachment(opts?)` | Outbound | Gmail REST `messages.list` (`q=from:... after:<epoch>`) | `60_000 ms` poll (`2_000 ms` interval) | `runStartEpoch` + `orderId` / `invoice-*.pdf` |
| `Wf04SettlementClient.triggerSettlement(amountIdr, refId)` | Outbound | HTTPS `POST /webhook/settlement-matching` | `15_000 ms` | `settlement_ref_id` + `code === "RKB_SETTLEMENT_PAID"` |

- **Contract Stability:** `TECH-045` preserves `QaLiveReport` (`TECH-044` Section 3.4) and adds internal adapter options (`runStartEpoch`, `orderId`, `timeoutMs`) without breaking existing callers.

### 3.2 Module-Level Remediation Contracts (Q1–Q6)

1. **`telegram-client.ts`:**
   - **Q3 (`btn.click({})`):** Replace `await btn.click()` with `await btn.click({})` so GramJS `MessageButton.click({ sharePhone = false, shareGeo = [0, 0], password })` never throws `TypeError`.
   - **Q3 (`EditedMessage` / `UpdateEditMessage`):** `startWaitNewMessage` MUST register both `NewMessage({ chats: [bot], incoming: true })` and `EditedMessage({ chats: [bot], incoming: true })` (matching `msg.id > minId` for new messages OR `msg.id === editTargetMsgId` for in-place `editMessageText` updates), cleaning up both handlers on settle/cancel/timeout.
   - **Q6 (`earliest > minId`):** `getMessages` fallback MUST sort ascending by `id` (`a.id - b.id`) before selecting `.find((m) => m.id > minId)` so the earliest reply after `minId` is returned rather than the newest.
   - **Q6 (Pre-click `minId`):** Before invoking `btn.click({})`, capture the current latest message ID in the chat (`preClickMinId = max(msgId, latestId)`) and pass `preClickMinId` to `startWaitNewMessage` (with `editTargetMsgId = msgId`).
   - **Q6 (`waitForMediaReply`):** Use a single event-driven `NewMessage` listener across the wait window paired with `3_000 ms` fallback `getMessages` polling (instead of `1_000 ms` listener churn).

2. **`gmail-client.ts`:**
   - **Q4 (`after:<runStartEpoch>`):** Accept `runStartEpoch?: number` (Unix seconds, defaulting to `Math.floor(Date.now() / 1000) - 60` or suite start epoch) and append `after:${runStartEpoch}` to the Gmail `q` query (`from:${gmailFromFilter} after:${runStartEpoch}`).
   - **Q4 (`orderId` & `invoice-*.pdf` matching):** Match attachments whose `filename` matches `/^invoice-.*\.pdf$/i` (and if `orderId` is provided, contains `orderId` in subject/body/filename or `invoice-${orderId}.pdf`).
   - **Q4 (Continue polling on non-PDF):** If a listed message has no matching PDF attachment or an attachment lacks `%PDF-` magic bytes, skip that message/part and continue polling until `deadline` instead of throwing `QA_PDF_INVALID` on the first non-PDF message.

3. **`wf04-client.ts`:**
   - **Q6 (`replace(/\/+$/, "")`):** Normalize `n8nBaseUrl` with `.replace(/\/+$/, "")` to strip one or more trailing slashes.
   - **Q6 (`RKB_SETTLEMENT_PAID` assertion):** Parse JSON response body from `POST /webhook/settlement-matching`; even when `res.ok` (HTTP `200`), throw `QaError("QA_WF04_REJECTED", ...)` if `parsed.code !== "RKB_SETTLEMENT_PAID"` (e.g., `RKB_SETTLEMENT_SILENT_DROP`).

4. **`runner.ts`:**
   - **Q1 (`60_000 ms` AI turns + initial `/reset_preferensi`):** Pass `{ timeoutMs: 60_000 }` on AI/Hermes turns (`UF2-02`, `UF2-03`, `UF2-05` fallback) and send `/reset_preferensi` at suite initialization (before `UF1-01` or immediately after `/start`) to guarantee clean session state.
   - **Q2 & Q5 (State-aware `WF-02` intake driver):**
     - `UF2-05`: Send `/order RKB-ARG-TESTER 100g` (or click `Pesan ARG-TESTER` from `/menu` reply). Loop up to bounded turns (`<= 6`) inspecting bot reply text/buttons:
       - If `Data Pemesan (1/3)` / `nama` prompt -> reply `config.qaCustomerName`.
       - If `Data Pemesan (2/3)` / `email` prompt -> reply `config.qaCustomerEmail`.
       - If `Data Pemesan (3/3)` / `alamat` prompt -> reply `config.qaCustomerAddress`.
       - If `Konfirmasi Metode Seduh` button/prompt -> click `Whole Bean` / `Konfirmasi Metode Seduh` (or `Lanjut`).
       - Stop once `Konfirmasi & Bayar` (`Konfirmasi & Bayar QRIS`) button is present.
     - `UF2-06`: Click `Ubah Data Pengiriman` (or substring `Ubah Data`), complete the 3-step `Nama` -> `Email` -> `Alamat` prompts, and re-verify `Konfirmasi & Bayar QRIS`.
     - `UF3-01`: Click `Konfirmasi & Bayar QRIS` (or `Konfirmasi & Bayar`), handle `Konfirmasi Metode Seduh` if surfaced, and await `waitForMediaReply` for the QRIS photo.
     - `UF5-02`: Pass `runStartEpoch` (captured at suite start) and extracted `orderId` (if present in settlement/invoice text) to `gmail.pollPdfAttachment({ runStartEpoch, orderId })`.
     - `UF6-01`: Create `Order B` via state-aware `/order RKB-ARG-TESTER 100g` + `Konfirmasi & Bayar QRIS`, send `/batal`, click `Ya, Batalkan` (and assert cancellation text), or clean up via `Batal` if still in `awaiting_confirm`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> InitReset: Capture runStartEpoch + /reset_preferensi
    InitReset --> UF1_UF2_Turns: /start, /status, /menu
    UF1_UF2_Turns --> WF02_IntakeDriver: 60s AI turns (UF2-02..UF2-04)
    state WF02_IntakeDriver {
        [*] --> OrderInit: /order RKB-ARG-TESTER 100g or Pesan ARG-TESTER
        OrderInit --> CustomerStep: awaiting_name / email / address
        CustomerStep --> BrewConfirm: Konfirmasi Metode Seduh
        OrderInit --> AwaitingConfirm: Session already populated
        CustomerStep --> AwaitingConfirm: All 3 fields collected
        BrewConfirm --> AwaitingConfirm: Brew confirmed
    }
    WF02_IntakeDriver --> UF2_06_Edit: Click Ubah Data Pengiriman
    UF2_06_Edit --> UF3_01_QRIS: Click Konfirmasi & Bayar QRIS -> waitForMediaReply
    UF3_01_QRIS --> UF5_Settlement: Parse Rp 1.0xx -> WF-04 (RKB_SETTLEMENT_PAID)
    UF5_Settlement --> UF6_Cleanup: TG PDF + Gmail (after:runStartEpoch) -> Order B /batal
    UF6_Cleanup --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `InitReset -> UF1_UF2_Turns` | `SUITE_BOOT` | `QA_LIVE_RUN === "1"` | `UF1_UF2_Turns` | Record `runStartEpoch`; send `/reset_preferensi` |
| `OrderInit -> CustomerStep` | `PROMPT_CUSTOMER_FIELD` | Reply asks `Nama`/`Email`/`Alamat` | `CustomerStep` | Send matching `qaCustomer*` value |
| `CustomerStep -> AwaitingConfirm` | `CONFIRM_KEYBOARD_SEEN` | Reply has `Konfirmasi & Bayar` button | `AwaitingConfirm` | Ready for `UF2-06` `Ubah Data Pengiriman` |
| `UF3_01_QRIS -> UF5_Settlement` | `WF04_POST` | `parsed.code === "RKB_SETTLEMENT_PAID"` | `UF5_Settlement` | Poll TG media + Gmail `after:<runStartEpoch>` |
| `UF5_Settlement -> UF6_Cleanup` | `DUAL_PDF_OK` | Both TG & Gmail buffers start with `%PDF-` | `UF6_Cleanup` | Create Order B, `/batal` + `Ya, Batalkan` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-045-wf04-settlement-response.json",
  "title": "Wf04SettlementResponse",
  "type": "object",
  "properties": {
    "status": { "type": "string" },
    "code": {
      "type": "string",
      "enum": ["RKB_SETTLEMENT_PAID", "RKB_SETTLEMENT_SILENT_DROP"]
    },
    "outcome": { "type": "string" },
    "order_id": { "type": "string" }
  },
  "required": ["code"],
  "unevaluatedProperties": false
}
```

```typescript
export interface Wf04SettlementResponse {
  readonly status?: string;
  readonly code: "RKB_SETTLEMENT_PAID" | "RKB_SETTLEMENT_SILENT_DROP";
  readonly outcome?: string;
  readonly order_id?: string;
}

export interface GmailPollOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly runStartEpoch?: number;
  readonly orderId?: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `telegram-client.ts` | `btn.click()` without `{}` | `TypeError` on `sharePhone` | Unit test calling `clickButton` | Always pass `btn.click({})` |
| `telegram-client.ts` | Bot uses `editMessageText` | `NewMessage` misses reply | `EditedMessage` listener | Listen to `EditedMessage` for `msg.id === targetMsgId` |
| `telegram-client.ts` | `waitForMediaReply` tight loop | `FloodWaitError` RPC spike | Poll interval `< 3s` | Single `NewMessage` listener + `3_000 ms` `getMessages` fallback |
| `gmail-client.ts` | Stale email or non-PDF notice | False `PASS` or premature throw | `after:` missing / non-PDF throw | Query `after:<runStartEpoch>`, match `invoice-*.pdf`, skip non-PDF & keep polling |
| `wf04-client.ts` | HTTP `200` `RKB_SETTLEMENT_SILENT_DROP` | `UF5-01` stalls 30s | `parsed.code !== "RKB_SETTLEMENT_PAID"` | Throw `QaError("QA_WF04_REJECTED")` immediately |

### 4.2 Deterministic Error-Code Matrix

| Code | Source | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `QA_WF04_REJECTED` | `Wf04SettlementClient` | No on `SILENT_DROP` / `4xx`; Yes on `5xx` | Safe; `settlement_ref_id` is idempotent | Fail `UF5-01` immediately; inspect `outcome` |
| `QA_TG_TIMEOUT` | `TelegramQaClient` | Conditional | Safe; `minId` cursor prevents duplicate processing | Inspect `UF2`–`UF6` step & `60s` AI turn budget |
| `QA_PDF_INVALID` | `GmailQaClient` | Poll until `deadline` | Read-only `gmail.readonly` | Verify `SMTP_FROM` & `after:<runStartEpoch>` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_PUBLIC` (Telegram) | QA User Account | `NewMessage` / `EditedMessage` / `btn.click({})` on `@stagingrkbchatbot` | Modifying `workflows/**` or `hermes/**` |
| `TZ_INTERNAL -> TZ_PUBLIC` (Gmail) | OAuth2 `gmail.readonly` | `messages.list` (`after:<runStartEpoch>`) + `attachments.get` | `gmail.send`, `gmail.modify`, deleting emails |
| `TZ_INTERNAL -> TZ_EDGE` (`WF-04`) | QA Runner | `POST /webhook/settlement-matching` (`x-settlement-secret`) | Bypassing `RKB_SETTLEMENT_PAID` check |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Stale email from prior run accepted as current proof | `after:<runStartEpoch>` + `invoice-*.pdf` / `orderId` match | L2 `adapters.test.ts` |
| **Tampering** | Multiple trailing slashes in `N8N_BASE_URL` distort URL | `.replace(/\/+$/, "")` normalization | L2 `adapters.test.ts` |
| **Repudiation** | Silent drop (`RKB_SETTLEMENT_SILENT_DROP`) logged as `PASS` | Strict `code === "RKB_SETTLEMENT_PAID"` assertion | L2 `adapters.test.ts` |
| **Info Disclosure** | Secrets leaked in `QA_WF04_REJECTED` or `runner.ts` errors | `redactSecrets()` on all `QaStepResult.error` strings | L2 `runner.test.ts` |
| **Denial of Service** | `waitForMediaReply` 1s `getMessages` loop triggers `FloodWait` | Event-driven `NewMessage` + `3_000 ms` fallback poll | L2 `adapters.test.ts` |
| **Elevation of Privilege** | Harness edits `ONE_WAY_DOOR_GLOBS` | Scope locked to `scripts/qa-live/**` | `sdd/cli.ts validate` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `QaStepResult` continues emitting `id`, `name`, `status`, `latencyMs`, `detail`, and redacted `error` without exposing secrets.
- **Rollback Triggers:**
  - Any regression in offline `(cd scripts/qa-live && bun test)` or `sdd/cli.ts validate --feature automated-qa-bot --json` blocks merge.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-05** | `TelegramQaClient.clickButton` MUST invoke `btn.click({})`, capture pre-click `minId`, listen to both `NewMessage` and `EditedMessage`, and sort `getMessages` ascending (`earliest > minId`). | `L2` (`adapters.test.ts`) | `RKB-010` |
| **INV-06** | `TelegramQaClient.waitForMediaReply` MUST use an event-driven `NewMessage` listener with `3_000 ms` fallback polling. | `L2` (`adapters.test.ts`) | `RKB-010` |
| **INV-07** | `GmailQaClient.pollPdfAttachment` MUST filter `after:<runStartEpoch>`, match `invoice-*.pdf` (and `orderId` when supplied), and continue polling on non-PDF messages until `deadline`. | `L2` (`adapters.test.ts`) | `RKB-010` |
| **INV-08** | `Wf04SettlementClient.triggerSettlement` MUST normalize trailing slashes with `replace(/\/+$/, "")` and fail fast with `QA_WF04_REJECTED` unless `code === "RKB_SETTLEMENT_PAID"`. | `L2` (`adapters.test.ts`) | `RKB-010` |
| **INV-09** | `runQaSuite` MUST use `60_000 ms` AI turn timeouts, reset preferences at start (`/reset_preferensi`), drive `WF-02` state-aware (`Nama`/`Email`/`Alamat`/`Konfirmasi Metode Seduh`/`Ubah Data Pengiriman`/`Konfirmasi & Bayar QRIS`), and clean up `Order B` via `/batal` + `Batal`. | `L2` (`runner.test.ts`) | `RKB-010` |

### 6.2 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Lint, secret scan, banned-API check | Static (`biome`, `gitleaks`, `edge/cli.ts`) | `mise run lint:code` & `lint:security` |
| `L2` | Offline adapter & state-aware runner tests | Bun test (`scripts/qa-live/tests/{adapters,runner}.test.ts`) | `(cd scripts/qa-live && bun test)` |
| `L4` | Live staging E2E (`QA_LIVE_RUN=1`) | `@stagingrkbchatbot` + Gmail + `WF-04` | Operator gated run |
