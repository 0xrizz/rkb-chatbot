---
id: TECH-044
title: "Automated Live QA Bot Harness (GramJS MTProto + Gmail REST API)"
category: technical-spec
status: accepted
domain: "automated-qa-bot"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-009"]
supersedes: []
---

# TECH-044: Automated Live QA Bot Harness (GramJS MTProto + Gmail REST API)

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Greenfield QA automation harness (`scripts/qa-live/`) governed by `RKB-009` to execute Round 4 live user flows (`UF1`–`UF6`) against `@stagingrkbchatbot`, trigger `WF-04` settlement matching, and verify PDF invoice delivery on both Telegram and Gmail.
  - Zero edits to `hermes/**`, `bot/**`, `workers/**`, `workflows/**`, or `scripts/lua/**` (`ONE_WAY_DOOR_GLOBS` untouched).
- **Explicit Non-Goals (with Rationale):**
  - **Root/Worker Dependency Injection:** `telegram` (GramJS) MUST NOT be added to root `package.json` or `workers/package.json` — *Rationale:* Preserves Cloudflare Worker V8 bundle isolation and `INV-03` sandbox pinning.
  - **`googleapis` SDK:** Heavy Node SDK excluded — *Rationale:* Native `fetch()` covers OAuth2 token refresh and 3 Gmail REST endpoints with zero transitive bloat.
  - **`UF7` Container/Redis CLI Checks:** Excluded from automated runner — *Rationale:* Operator container/log spot-check remains manual on the Docker host.

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: Local QA Runner (scripts/qa-live)"]
        ENV[".env.qa.local (gitignored)"]
        RUNNER["QA Runner (UF1-UF6 + QA_LIVE_RUN=1)"]
        GRAM["GramJS MTProto Adapter"]
        GMAIL["Gmail fetch() Adapter"]
        WF04C["WF-04 Webhook Client"]
    end

    subgraph TZ_PUBLIC["Trust Zone: External Services"]
        TG_MT["Telegram MTProto API (@stagingrkbchatbot)"]
        OAUTH["oauth2.googleapis.com/token"]
        GMAIL_API["gmail.googleapis.com/gmail/v1"]
    end

    subgraph TZ_EDGE["Trust Zone: Staging n8n Ingress"]
        WF04["POST /webhook/settlement-matching"]
    end

    ENV --> RUNNER
    RUNNER --> GRAM -->|"MTProto StringSession"| TG_MT
    RUNNER --> WF04C -->|"HTTPS + x-settlement-secret"| WF04
    RUNNER --> GMAIL -->|"refresh_token"| OAUTH
    GMAIL -->|"Bearer access_token (gmail.readonly)"| GMAIL_API
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Dependency Isolation:** Self-contained `scripts/qa-live/package.json` + `bun.lock` for `telegram` (GramJS) only.
  2. **Deterministic Offline Testing:** All adapters accept injected transport/client seams so `bun test` runs 100% offline unless `QA_LIVE_RUN=1` is set.
  3. **Multi-Channel Proof:** Both Telegram `downloadMedia()` and Gmail `users.messages.attachments.get` MUST validate `%PDF-` binary magic bytes.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Manual Telegram + Gmail QA | Zero code | Slow (`15-25 min`), no JSON/MD report | **Rejected** — fails automation goal |
| **Option 1: Isolated `scripts/qa-live/` + `fetch()`** | Own `package.json` for GramJS; native `fetch()` for Gmail & `WF-04` | Zero root bloat, 100% offline mockable | Requires one-time `auth-setup.ts` | **Accepted** — minimal blast radius |
| **Option 2: Root `package.json` + `googleapis`** | Shared deps + full Google SDK | Fewer `fetch()` lines | Pollutes root deps & lockfile | **Rejected** — violates dependency isolation |

- **Decision Outcome & Consequences:**
  - *Positive:* Clean separation of `scripts/qa-live/` from production runtimes; deterministic offline `bun test`; automated `UF1`–`UF6` report generation matching `docs/qa/field-review-e2e-live.md`.
  - *Negative / Debt:* Operator must run `scripts/qa-live/auth-setup.ts` once to populate `.env.qa.local`.
  - *Reversibility / One-Way Door Classification:* Fully reversible (`rm -rf scripts/qa-live .env.qa.example`); no `ONE_WAY_DOOR_GLOBS` modified.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Add `.env.qa.example`, scaffold `scripts/qa-live/package.json` (`bun install` inside `scripts/qa-live/`), run `auth-setup.ts` to generate `.env.qa.local`, and run `QA_LIVE_RUN=1 bun run qa:live`.
- **Rollback Path:** Delete `scripts/qa-live/` and `.env.qa.example`; `.env.qa.local` is never tracked by git.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `TelegramClient` (`@stagingrkbchatbot`) | Outbound | MTProto (`apiId`, `apiHash`, `StringSession`) | `30 s` / step, `floodSleepThreshold=60` | `message.id` (`minId` cursor) |
| `POST /webhook/settlement-matching` | Outbound | HTTPS + `x-settlement-secret` header | `15 s` request timeout | `settlement_ref_id` (`qa-live-{runId}`) |
| `POST https://oauth2.googleapis.com/token` | Outbound | HTTPS `x-www-form-urlencoded` (`refresh_token`) | `10 s` | Stateless token exchange |
| `GET https://gmail.googleapis.com/gmail/v1/users/me/...` | Outbound | HTTPS `Authorization: Bearer <token>` | `15 s` / poll (`60 s` window) | `message.id` + `attachmentId` |
| `QA_LIVE_RUN=1 bun run qa:live` | CLI | Local process (`scripts/qa-live/run-qa.ts`) | `180 s` total suite budget | `runId` (UUID / ISO timestamp) |

### 3.2 Persistence, Credential & Lock Contracts

- **Credential Storage (`.env.qa.local` + `.env.qa.example`):**
  - Required variables: `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `TELEGRAM_BOT_USERNAME` (default `stagingrkbchatbot`), `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `GMAIL_FROM_FILTER` (default `invoice@rkb-chatbot-hobby.my.id`), `N8N_BASE_URL`, `SETTLEMENT_SECRET`, `QA_CUSTOMER_NAME`, `QA_CUSTOMER_EMAIL`, `QA_CUSTOMER_ADDRESS`.
  - `.env.qa.local` MUST remain gitignored via `.gitignore` (`.env.*`).
  - `auth-setup.ts` provides an interactive CLI wizard: (1) GramJS `client.start()` -> prints/saves `TELEGRAM_SESSION_STRING`, and (2) Google OAuth2 authorization code exchange (`scope=https://www.googleapis.com/auth/gmail.readonly`, `access_type=offline`, `prompt=consent`) -> `GMAIL_REFRESH_TOKEN`.
- **Live Execution Gate:**
  - `run-qa.ts` MUST fail closed with exit code `0` (skipped) or explicit guard message unless `QA_LIVE_RUN === "1"`.
  - `bun test` inside `scripts/qa-live/` MUST inject mock `TelegramTransport` and mock `fetch` and NEVER hit live Telegram, Google, or n8n endpoints.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Preflight: Load .env.qa.local & check QA_LIVE_RUN=1
    state SuiteExecution {
        [*] --> UF1_Onboarding: /start + rapid /status
        UF1_Onboarding --> UF2_CatalogAndHermes: /menu + slang + terroir + memory
        UF2_CatalogAndHermes --> UF3_IntakeForm: Order A RKB-ARG-TESTER 100g
        UF3_IntakeForm --> UF4_CheckoutQRIS: Tap Konfirmasi & Bayar
        UF4_CheckoutQRIS --> UF5_SettlementAndPDF: Parse Rp 1.0xx -> POST WF-04 -> Poll TG + Gmail
        UF5_SettlementAndPDF --> UF6_CancelRollback: Order B -> /batal
    }
    Preflight --> SuiteExecution: Credentials Valid
    Preflight --> Aborted: Missing Env or QA_LIVE_RUN != 1
    SuiteExecution --> Reported: Emit JSON + Markdown Summary
    SuiteExecution --> Failed: Step Timeout / FloodWait > 60s / Assertion Error
    Failed --> Reported: Record Partial Results & Diagnostics
    Aborted --> [*]
    Reported --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Preflight` | `START_QA_RUN` | `QA_LIVE_RUN === "1"` and required env keys present | `SuiteExecution` | Initialize `runId`, redacted logger |
| `UF3 -> UF4` | `CONFIRM_ORDER_A` | 3-button confirmation detected | `UF4_CheckoutQRIS` | Click `Konfirmasi & Bayar`; capture QRIS message |
| `UF4 -> UF5` | `QRIS_AMOUNT_PARSED` | Regex matches `Rp 1.0\d{2}` (`1010..1099`) | `UF5_SettlementAndPDF` | `POST /webhook/settlement-matching`; poll TG & Gmail |
| `UF5 -> UF6` | `DUAL_PDF_VERIFIED` | TG `downloadMedia()` & Gmail attachment start with `%PDF-` | `UF6_CancelRollback` | Create Order B, send `/batal`, assert `CANCELLED` |
| `Any -> Failed` | `STEP_ERROR` | Timeout, `FloodWaitError > 60s`, or `4xx/5xx` | `Reported` | Record failed `TestCaseResult` without secrets |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-044-qa-report.json",
  "title": "QaLiveReport",
  "$defs": {
    "QaStepResult": {
      "type": "object",
      "properties": {
        "id": { "type": "string", "pattern": "^UF[1-6]-\\d{2}$" },
        "name": { "type": "string", "minLength": 1 },
        "status": { "type": "string", "enum": ["PASS", "FAIL", "SKIP"] },
        "latencyMs": { "type": "integer", "minimum": 0 },
        "detail": { "type": "string" },
        "error": { "type": "string" }
      },
      "required": ["id", "name", "status", "latencyMs"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "runId": { "type": "string", "minLength": 1 },
    "timestampIso": { "type": "string", "format": "date-time" },
    "botUsername": { "type": "string", "minLength": 1 },
    "overallStatus": { "type": "string", "enum": ["PASS", "FAIL"] },
    "parsedQrisAmountIdr": { "type": "integer", "minimum": 1010, "maximum": 1099 },
    "telegramPdfBytes": { "type": "integer", "minimum": 0 },
    "gmailPdfBytes": { "type": "integer", "minimum": 0 },
    "steps": {
      "type": "array",
      "items": { "$ref": "#/$defs/QaStepResult" }
    }
  },
  "required": ["runId", "timestampIso", "botUsername", "overallStatus", "steps"],
  "unevaluatedProperties": false
}
```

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

export interface QaLiveReport {
  readonly runId: string;
  readonly timestampIso: string;
  readonly botUsername: string;
  readonly overallStatus: "PASS" | "FAIL";
  readonly parsedQrisAmountIdr?: number;
  readonly telegramPdfBytes?: number;
  readonly gmailPdfBytes?: number;
  readonly steps: readonly QaStepResult[];
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| GramJS MTProto | `FloodWaitError` (`seconds > 60`) | Step stalls / rate-limited | `e instanceof errors.FloodWaitError` | Fail step immediately with `retryAfterSeconds`; do not sleep `> 60s` |
| GramJS `NewMessage` | Missed push update | Reply wait times out | `NewMessage` timeout after `15 s` | Fallback poll via `client.getMessages(bot, { minId, limit: 10 })` |
| QRIS Parser | Nominal outside `1010..1099` or missing | Cannot trigger `WF-04` | Regex returns `null` | Fail `UF4-01` fast; abort `UF5-01` to avoid orphan settlement |
| Gmail OAuth2 | `400`/`401` `invalid_grant` | Cannot poll Gmail inbox | HTTP `4xx` from `oauth2.googleapis.com/token` | Fail `UF5-01` with actionable prompt to re-run `auth-setup.ts` |
| Gmail Attachment | Base64url missing `%PDF-` header | Corrupt invoice proof | Magic bytes check `!= "%PDF-"` | Mark `UF5-02` `FAIL` with MIME part diagnostic |

### 4.2 Deterministic Error-Code Matrix

| Code | Source | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `QA_LIVE_GATE_DISABLED` | Runner | No (`4xx`/Exit) | Safe; no network calls made | Set `QA_LIVE_RUN=1` to run live |
| `QA_TG_FLOOD_WAIT` | GramJS | Conditional (`<= 60s`) | Safe; `minId` prevents duplicate reads | Respect `seconds`; abort if `> 60s` |
| `QA_QRIS_PARSE_FAILED` | Parser | No | Safe; `WF-04` not called | Inspect raw bot QRIS caption |
| `QA_WF04_REJECTED` | `WF-04` | `5xx` Yes / `4xx` No | Reuse same `settlement_ref_id` on `5xx` | Verify `SETTLEMENT_SECRET` on `401` |
| `QA_GMAIL_AUTH_FAILED` | Google OAuth2 | No (`400`/`401`) | Safe; read-only scope | Re-run `auth-setup.ts` for new `refresh_token` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_PUBLIC` (Telegram) | QA User Account | DM `@stagingrkbchatbot`, click buttons, download media | Group spam, modifying bot code, storing raw session in git |
| `TZ_INTERNAL -> TZ_PUBLIC` (Gmail) | OAuth2 `gmail.readonly` | `messages.list`, `messages.get`, `attachments.get` | `gmail.send`, `gmail.modify`, deleting emails |
| `TZ_INTERNAL -> TZ_EDGE` (`WF-04`) | QA Runner | `POST /webhook/settlement-matching` with `x-settlement-secret` | Direct Redis/SQLite/Hermes access |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Stolen `TELEGRAM_SESSION_STRING` or `GMAIL_REFRESH_TOKEN` | Stored only in gitignored `.env.qa.local`; never echoed in reports | `.gitignore` + `lint:security` |
| **Tampering** | Wrong QRIS nominal sent to `WF-04` | Strict integer range check (`1010..1099`) before `POST` | L1 `qris-parser.test.ts` |
| **Repudiation** | Unverifiable manual QA claims | Timestamped `QaLiveReport` JSON + Markdown with `runId` | L1 `report.test.ts` |
| **Info Disclosure** | Secrets or PII printed to stdout/Markdown | Redact `SETTLEMENT_SECRET`, `access_token`, `StringSession` in logs | L1 `report.test.ts` |
| **Denial of Service** | Unbounded polling or `FloodWait` loop | Hard step timeouts (`30 s`), `floodSleepThreshold=60`, `60 s` Gmail poll cap | L1 `runner.test.ts` |
| **Elevation of Privilege** | Over-scoped Gmail token | Strictly request `https://www.googleapis.com/auth/gmail.readonly` | `auth-setup.ts` + L1 test |

## 6. Observability, Invariants & Traceability

- **Structured Output & Redaction:**
  - Runner emits a `QaLiveReport` JSON file and a Markdown table formatted for direct paste into `docs/qa/field-review-e2e-live.md`.
  - Redaction filter strips `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `access_token`, and `SETTLEMENT_SECRET` from all logs and report strings.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `scripts/qa-live/` MUST maintain an isolated `package.json` and MUST NOT add `telegram` to root or `workers/package.json`. | `L0` (`edge/cli.ts check`) | `RKB-009` |
| **INV-02** | Live network execution MUST require `QA_LIVE_RUN=1`; default `bun test` MUST execute 100% offline using mocked transports. | `L1` (`bun test` in `scripts/qa-live`) | `RKB-009` |
| **INV-03** | `UF5` settlement MUST parse `Rp 1.0xx` (`1010..1099`) from the QRIS message, trigger `WF-04` with `x-settlement-secret`, and verify `%PDF-` bytes in both Telegram and Gmail. | `L1` (`runner.test.ts`, `gmail-client.test.ts`) | `RKB-009` |
| **INV-04** | Credentials MUST reside exclusively in gitignored `.env.qa.local` and NEVER be committed or emitted in `QaLiveReport`. | `L0` (`lint:security`) + `L1` (`report.test.ts`) | `RKB-009` |

### 6.2 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Lint, secret scan, banned-API check | Static (`biome`, `gitleaks`, `edge/cli.ts`) | `mise run lint:code` & `lint:security` |
| `L1` | Offline unit tests with mock GramJS & mock `fetch` | Bun test (`scripts/qa-live/tests/*.test.ts`) | `(cd scripts/qa-live && bun test)` |
| `L4` | Live staging E2E (`QA_LIVE_RUN=1`) | `@stagingrkbchatbot` + Gmail + `WF-04` | Manual/operator gated run |
