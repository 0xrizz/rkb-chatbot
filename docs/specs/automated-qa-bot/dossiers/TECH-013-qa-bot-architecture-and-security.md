---
id: TECH-013
title: "Automated QA Bot Architecture, Prod Cutover, Adapters & Security"
status: accepted
feature_slug: automated-qa-bot
last_updated: 2026-12-25
supersedes: [TECH-044, TECH-045, TECH-056]
---

# TECH-013: Automated QA Bot Architecture, Prod Cutover, Adapters & Security

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs the isolated live QA automation harness (`scripts/qa-live/`) executing Round 4 user flows (`UF1`–`UF6`, 13 steps) against production `@rkbjemberchatbot`, triggering `WF-04` (`https://n8n.rkb-chatbot-hobby.my.id`), and verifying dual-channel `%PDF-` invoice delivery across Telegram and Gmail.
  - Strictly bounded to `scripts/qa-live/**`, `.env.qa.example`, and `.gitignore`; zero edits to `hermes/**`, `bot/**`, `workers/**`, `workflows/**`, or `scripts/lua/**` (`ONE_WAY_DOOR_GLOBS`).
  - Consolidates baseline GramJS/Gmail/WF-04 architecture (`TECH-044`), adapter protocol hardening (`TECH-045` §3.2), and production defaults cutover (`TECH-056`). Superseded staging defaults (`@stagingrkbchatbot`, `https://staging.rkb-chatbot-hobby.my.id`) are removed.
- **Explicit Non-Goals:**
  - **Root/Worker Dependency Injection:** `telegram` (GramJS) MUST NOT be added to root `package.json` or `workers/package.json`.
  - **`googleapis` SDK:** Excluded; native `fetch()` handles OAuth2 token refresh and 3 Gmail REST endpoints.
  - **Renaming `TELEGRAM_BOT_USERNAME` or Parameterizing `QA_ORDER_SKU`:** Preserved for `.env.qa.local` backward compatibility; production catalog retains `RKB-ARG-TESTER` (`100g`) as the live test SKU.
  - **`UF7` Container/Redis CLI Checks:** Operator spot-check remains manual on the Docker host.

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: Local QA Runner (scripts/qa-live)"]
        ENV[".env.qa.local (gitignored)"]
        RUNNER["QA Runner (UF1-UF6 + QA_LIVE_RUN=1)"]
        GRAM["TelegramQaClient (click({}), EditedMessage, minId)"]
        GMAIL["GmailQaClient (after:epoch + invoice-*.pdf)"]
        WF04C["Wf04SettlementClient (RKB_SETTLEMENT_PAID)"]
    end

    subgraph TZ_PUBLIC["Trust Zone: External Services"]
        TG_MT["Telegram MTProto (@rkbjemberchatbot)"]
        OAUTH["oauth2.googleapis.com/token"]
        GMAIL_API["gmail.googleapis.com/gmail/v1 (gmail.readonly)"]
    end

    subgraph TZ_EDGE["Trust Zone: Production n8n Ingress"]
        WF04["POST https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching"]
    end

    ENV --> RUNNER
    RUNNER --> GRAM -->|"MTProto StringSession"| TG_MT
    RUNNER --> WF04C -->|"HTTPS + x-settlement-secret"| WF04
    RUNNER --> GMAIL -->|"refresh_token"| OAUTH
    GMAIL -->|"Bearer access_token (gmail.readonly)"| GMAIL_API
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Dependency Isolation:** Self-contained `scripts/qa-live/package.json` + `bun.lock` for `telegram` (GramJS) only; native `fetch()` for Gmail and `WF-04`.
  2. **Deterministic Offline Testing:** All adapters accept injected transport/client seams so `bun test` executes 100% offline with zero live network calls unless `QA_LIVE_RUN === "1"`.
  3. **Production Safe Defaults:** `DEFAULT_BOT_USERNAME = "rkbjemberchatbot"` in `scripts/qa-live/src/env.ts` and `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id` in `.env.qa.example` (explicit env override still honored).
  4. **Protocol & Run-Isolation Hardening:** Fix GramJS `btn.click({})` crash, listen to `EditedMessage` (`UpdateEditMessage`), sort `getMessages` ascending (`earliest > minId`), capture pre-click `minId`, use event-driven `waitForMediaReply` (`3_000 ms` fallback poll), isolate Gmail by `after:<runStartEpoch>` + `invoice-*.pdf` / `orderId`, and assert `code === "RKB_SETTLEMENT_PAID"` on `WF-04`.
- **Reversibility:** Fully reversible within `scripts/qa-live/` and `.env.qa.example`; zero `ONE_WAY_DOOR_GLOBS` modified.

## 3. Interface, Adapter & Credential Contracts

### 3.1 Boundary Interface Matrix

| Interface / Method | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Freshness Key |
| :--- | :--- | :--- | :--- | :--- |
| `loadQaEnv(env)` | Internal | In-memory env validation (`QaEnvConfig`) | `< 5 ms` | Pure function |
| `TelegramQaClient.sendAndWaitReply(text, opts?)` | Outbound | MTProto `NewMessage` + `EditedMessage` (`@rkbjemberchatbot`) | `30_000 ms` default (`60_000 ms` AI turns), `floodSleepThreshold=60` | Pre-send `sent.id` (`earliest > minId`) |
| `TelegramQaClient.clickButton(msgId, buttonText, opts?)` | Outbound | MTProto `btn.click({})` | `30_000 ms` | Pre-click `minId` (`max(msgId, latestId)`) + `EditedMessage` on `msgId` |
| `TelegramQaClient.waitForMediaReply(minId, opts?)` | Outbound | Single `NewMessage` listener + `3_000 ms` fallback poll | `30_000 ms` total | `m.id > minId && m.hasMedia !== false` |
| `GmailQaClient.pollPdfAttachment(opts?)` | Outbound | OAuth2 `refresh_token` (`gmail.readonly`) + Gmail REST `messages.list` | `60_000 ms` poll (`2_000 ms` interval, `15 s` req) | `after:<runStartEpoch>` + `orderId` / `invoice-*.pdf` |
| `Wf04SettlementClient.triggerSettlement(amountIdr, refId)` | Outbound | HTTPS `POST /webhook/settlement-matching` + `x-settlement-secret` | `15_000 ms` | `settlement_ref_id` (`qa-live-{runId}`) + `code === "RKB_SETTLEMENT_PAID"` |
| `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts` | CLI | Local process | `180 s` suite budget | `runId` |

### 3.2 Environment & Secret Storage (`.env.qa.local` + `.env.qa.example`)

- **Required Keys:** `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `TELEGRAM_BOT_USERNAME` (default `"rkbjemberchatbot"`), `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `GMAIL_FROM_FILTER` (default `"invoice@rkb-chatbot-hobby.my.id"`), `N8N_BASE_URL` (example: `"https://n8n.rkb-chatbot-hobby.my.id"`), `SETTLEMENT_SECRET`, `QA_CUSTOMER_NAME`, `QA_CUSTOMER_EMAIL`, `QA_CUSTOMER_ADDRESS`.
- **Optional Keys:** `QA_SYSTEM_LOG_SSH_HOST` (and SSH params for opt-in failure log tailing; see `TECH-014`).
- **Bootstrap (`auth-setup.ts`):** Interactive CLI wizard for (1) GramJS `client.start()` -> `TELEGRAM_SESSION_STRING` and (2) Google OAuth2 code exchange (`scope=https://www.googleapis.com/auth/gmail.readonly`, `access_type=offline`, `prompt=consent`) -> `GMAIL_REFRESH_TOKEN`.
- **Live Gate:** `runCli()` fails closed with exit code `0` (`QA_LIVE_GATE_DISABLED`) and zero network I/O unless `QA_LIVE_RUN === "1"`.
- **Redaction:** `collectSecretValues()` collects `telegramApiHash`, `telegramSessionString`, `gmailClientSecret`, `gmailRefreshToken`, `access_token`, and `settlementSecret` for `redactSecrets()` across all logs, errors, and artifacts.
- **SKU Contract:** `orderSku` is fixed to `"RKB-ARG-TESTER"` (`100g`) for `UF2-05` and `UF6-01`.

### 3.3 Hardened Adapter Contracts

1. **`telegram-client.ts`:**
   - Always call `await btn.click({})` so GramJS `MessageButton.click({ sharePhone = false, shareGeo = [0, 0], password })` never throws `TypeError`.
   - `startWaitNewMessage` registers both `NewMessage({ chats: [bot], incoming: true })` and `EditedMessage({ chats: [bot], incoming: true })` (matching `msg.id > minId` or `msg.id === editTargetMsgId`), cleaning up both handlers on settle/cancel/timeout.
   - `getMessages` fallback sorts ascending (`a.id - b.id`) before `.find((m) => m.id > minId)` to return the earliest reply after `minId`.
   - Before `btn.click({})`, capture `preClickMinId = max(msgId, latestId)` and pass `editTargetMsgId = msgId`.
   - `waitForMediaReply` keeps a single event-driven `NewMessage` listener paired with a `3_000 ms` fallback `getMessages` poll (preventing `FloodWaitError` RPC churn).
2. **`gmail-client.ts`:**
   - Append `after:${runStartEpoch}` (Unix seconds, defaulting to `Math.floor(Date.now() / 1000) - 60` or suite start epoch) to `q=from:${gmailFromFilter} after:${runStartEpoch}`.
   - Match attachment filenames against `/^invoice-.*\.pdf$/i` (and `orderId` in subject/body/filename when supplied).
   - Skip non-PDF messages/parts or attachments lacking `%PDF-` magic bytes and continue polling until `deadline`.
3. **`wf04-client.ts`:**
   - Normalize `n8nBaseUrl` via `.replace(/\/+$/, "")`.
   - Parse JSON response body; even on HTTP `200`, throw `QaError("QA_WF04_REJECTED", ...)` if `parsed.code !== "RKB_SETTLEMENT_PAID"` (e.g., `RKB_SETTLEMENT_SILENT_DROP`).

### 3.4 Shared Adapter Types

```typescript
export type QaErrorCode =
  | "QA_LIVE_GATE_DISABLED"
  | "QA_ENV_INVALID"
  | "QA_TG_FLOOD_WAIT"
  | "QA_TG_TIMEOUT"
  | "QA_QRIS_PARSE_FAILED"
  | "QA_WF04_REJECTED"
  | "QA_GMAIL_AUTH_FAILED"
  | "QA_GMAIL_TOKEN_EXPIRED"
  | "QA_PDF_INVALID"
  | "QA_ASSERTION_FAILED";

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

## 4. Failure Modes & Deterministic Error-Code Matrix

| Code | Source | Retryable? | Idempotency Rule | Mitigation / Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `QA_LIVE_GATE_DISABLED` | Runner | No (Exit `0`) | Zero network calls | Set `QA_LIVE_RUN=1` to execute live |
| `QA_ENV_INVALID` | `loadQaEnv()` | No (Exit `1`) | Pure validation | Report missing key names only; fix `.env.qa.local` |
| `QA_TG_FLOOD_WAIT` | GramJS | Conditional (`<= 60s`) | `minId` prevents duplicate reads | Auto-wait up to `60s`; abort step if `> 60s` |
| `QA_TG_TIMEOUT` | `TelegramQaClient` | Conditional | Re-check `minId` before retry | Inspect `@rkbjemberchatbot` / `60s` AI turn budget |
| `QA_QRIS_PARSE_FAILED` | Parser | No | `WF-04` not invoked | Require integer `1010..1099`; skip `UF5` |
| `QA_WF04_REJECTED` | `Wf04SettlementClient` | `5xx` Yes / `4xx` or drop No | Reuse `settlement_ref_id` on `5xx` | Fail fast on `SILENT_DROP`; verify `SETTLEMENT_SECRET` on `401` |
| `QA_GMAIL_AUTH_FAILED` / `QA_GMAIL_TOKEN_EXPIRED` | Google OAuth2 | No (`400`/`401`) | Read-only scope | Re-run `scripts/qa-live/auth-setup.ts` |
| `QA_PDF_INVALID` | `GmailQaClient` | Poll until `deadline` | Read-only `gmail.readonly` | Skip non-PDF until deadline; verify `%PDF-` magic header |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_PUBLIC` (Telegram) | QA User Account | DM `@rkbjemberchatbot`, `btn.click({})`, download media | Modifying `bot/`/`hermes/`/`workflows/`, storing session in git |
| `TZ_INTERNAL -> TZ_PUBLIC` (Gmail) | OAuth2 `gmail.readonly` | `messages.list`, `messages.get`, `attachments.get` | `gmail.send`, `gmail.modify`, deleting emails |
| `TZ_INTERNAL -> TZ_EDGE` (`WF-04`) | QA Runner | `POST /webhook/settlement-matching` (`x-settlement-secret`) | Direct Redis, SQLite, or `rkb_internal` access |

### 5.2 STRIDE Controls

- **Spoofing:** Credentials confined to gitignored `.env.qa.local`; `x-settlement-secret` required on `WF-04`; `after:<runStartEpoch>` rejects stale Gmail invoices.
- **Tampering:** Strict QRIS integer range (`1010..1099`); `.replace(/\/+$/, "")` URL normalization.
- **Repudiation:** Timestamped `QaLiveReport` JSON/Markdown + `events.jsonl` keyed by `runId`; strict `code === "RKB_SETTLEMENT_PAID"` assertion.
- **Information Disclosure:** `collectSecretValues()` + `redactSecrets()` strip all secrets from reports, errors, and logs.
- **Denial of Service:** `QA_LIVE_RUN=1` gate, `30 s`/`60 s` timeouts, `floodSleepThreshold=60`, event-driven `waitForMediaReply` (`3_000 ms` fallback).
- **Elevation of Privilege:** Strictly `gmail.readonly`; zero `ONE_WAY_DOOR_GLOBS` edits.

## 6. Normative Invariants & Verification Matrix

| ID | Normative Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **QA-INV-01** | `scripts/qa-live/` MUST maintain an isolated `package.json` without adding `telegram` to root or `workers/package.json`. | `L0` (`edge/cli.ts check`) |
| **QA-INV-02** | Live execution MUST require `QA_LIVE_RUN === "1"`; `bun test` MUST run 100% offline with injected mocks. | `L1` (`scripts/qa-live/tests/*.test.ts`) |
| **QA-INV-03** | `loadQaEnv()` MUST default `telegramBotUsername` to `"rkbjemberchatbot"` and `.env.qa.example` MUST specify `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`. | `L1` (`env.test.ts`) |
| **QA-INV-04** | Credentials MUST stay in gitignored `.env.qa.local` and be redacted via `collectSecretValues()` / `redactSecrets()`. | `L0` (`lint:security`) + `L1` (`report.test.ts`, `artifacts.test.ts`) |
| **QA-INV-05** | `TelegramQaClient.clickButton` MUST pass `btn.click({})`, capture pre-click `minId`, listen to `NewMessage` + `EditedMessage`, and sort `getMessages` ascending (`earliest > minId`). | `L1`/`L2` (`adapters.test.ts`) |
| **QA-INV-06** | `TelegramQaClient.waitForMediaReply` MUST use a single event-driven `NewMessage` listener with `3_000 ms` fallback polling. | `L1`/`L2` (`adapters.test.ts`) |
| **QA-INV-07** | `GmailQaClient.pollPdfAttachment` MUST filter `after:<runStartEpoch>`, match `invoice-*.pdf` (and `orderId`), and skip non-PDF messages until `deadline`. | `L1`/`L2` (`adapters.test.ts`) |
| **QA-INV-08** | `Wf04SettlementClient.triggerSettlement` MUST normalize trailing slashes with `replace(/\/+$/, "")` and throw `QA_WF04_REJECTED` unless `code === "RKB_SETTLEMENT_PAID"`. | `L1`/`L2` (`adapters.test.ts`) |
| **QA-INV-09** | `UF5` settlement MUST parse `Rp 1.0xx` (`1010..1099`), invoke `WF-04`, and verify `%PDF-` bytes in both Telegram and Gmail. | `L1`/`L2` (`runner.test.ts`, `adapters.test.ts`) |
