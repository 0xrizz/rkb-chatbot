---
id: TECH-056
title: "QA Live Production Cutover & RKB-ARG-TESTER E2E Contract"
category: technical-spec
status: accepted
domain: "automated-qa-bot"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-056: QA Live Production Cutover & RKB-ARG-TESTER E2E Contract

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context `qa-automation` (`scripts/qa-live/`), originating from `ISS-001` to migrate `automated-qa-bot` from staging (`@stagingrkbchatbot`, `https://staging.rkb-chatbot-hobby.my.id`) to production (`@rkbjemberchatbot`, `https://n8n.rkb-chatbot-hobby.my.id`) per Q3/Q5/Q9.
  - Brownfield cutover preserving `TECH-044` and `TECH-045` GramJS/Gmail/WF-04 contracts and `RKB-ARG-TESTER` full E2E checkout + settlement (`UF1`–`UF6`).
  - `scripts/**` is a One-Way Door path (`scripts/qa-live/**` requires `approved_one_way_doors: ["scripts/**"]` on `ExecutionLease`).
- **Explicit Non-Goals (with Rationale):**
  - **Renaming `TELEGRAM_BOT_USERNAME` to `TARGET_BOT_USERNAME`:** Excluded — *Rationale:* `scripts/qa-live/src/env.ts` and `.env.qa.local` already standardize on `TELEGRAM_BOT_USERNAME`; renaming breaks existing operator `.env.qa.local` files.
  - **Parameterizing `QA_ORDER_SKU`:** Excluded — *Rationale:* Production catalog (`docs/specs/catalog-discovery/spec.md`) retains `RKB-ARG-TESTER` (`100g`) as the live test SKU for `UF2-05` and `UF6-01` per Q5.
  - **Modifying `hermes/**`, `bot/**`, `workers/**`, or `workflows/**`:** Excluded — *Rationale:* Production runtime cutover is governed separately by `prod-runtime` (`TECH-048`..`TECH-050`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Operator Host"]
        OP["QA Operator CLI (scripts/qa-live/run-qa.ts)"]
        TG["Telegram MTProto (@rkbjemberchatbot)"]
        GMAIL["Gmail REST API v1 (gmail.readonly)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Cloudflare Tunnel)"]
        CF["cloudflared -> n8n.rkb-chatbot-hobby.my.id"]
        N8N["n8n Production Ingress (:5678 / WF-04)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        SQLITE[("SQLite FTS5 SessionDB")]
    end

    OP -->|"QA_LIVE_RUN=1 + MTProto"| TG
    OP -->|"OAuth2 refresh_token"| GMAIL
    OP -->|"HTTPS POST /webhook/settlement-matching (x-settlement-secret)"| CF
    TG --> CF --> N8N
    N8N -->|"SET idemp:tg:{id} NX EX 900 + XADD"| REDIS
    REDIS -->|"Worker Consume + Lua CAS"| HERMES
    HERMES -->|"Local Read/Write"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Target production bot `@rkbjemberchatbot` by default in `loadQaEnv()` (`DEFAULT_BOT_USERNAME = "rkbjemberchatbot"`) and `.env.qa.example` (`N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`).
  2. Preserve 100% offline determinism under `bun test` (`0` network calls when `QA_LIVE_RUN !== "1"`).
  3. Maintain full E2E `RKB-ARG-TESTER` (`100g`) checkout, `awaiting_grind` / `Grind Size:` verification, `WF-04` settlement (`1010..1099` IDR), dual-channel `%PDF-` verification, and `Order B` `/batal` rollback.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `DEFAULT_BOT_USERNAME = "stagingrkbchatbot"` and `staging.rkb-chatbot-hobby.my.id` | Zero code/test diff | Defaults target decommissioned staging bot; operator error risk | **Rejected** — fails production cutover driver |
| **Option 1: Cutover Defaults + Keep `TELEGRAM_BOT_USERNAME` & `RKB-ARG-TESTER`** | Update `DEFAULT_BOT_USERNAME` to `"rkbjemberchatbot"`, `.env.qa.example` to `n8n.rkb-chatbot-hobby.my.id`, and test fixtures | Minimal blast radius; backwards-compatible env keys; explicit prod default | Staging runs require explicit `TELEGRAM_BOT_USERNAME=stagingrkbchatbot` override | **Accepted** — cleanest production cutover |
| **Option 2: Add `TARGET_BOT_USERNAME` alias + `QA_ORDER_SKU` env** | Introduce new env keys and `.env.qa.prod` profile | Explicit staging/prod split | Unnecessary config surface; breaks `env.ts` simplicity | **Rejected** — over-engineering for single-SKU QA harness |

- **Decision Outcome & Consequences:**
  - *Positive:* Production becomes the safe default (`@rkbjemberchatbot`, `https://n8n.rkb-chatbot-hobby.my.id`) while `TELEGRAM_BOT_USERNAME` remains overridable for ad-hoc staging checks.
  - *Negative / Debt:* Offline unit tests in `scripts/qa-live/tests/{env,adapters,runner}.test.ts` must be updated to assert `"rkbjemberchatbot"` as default.
  - *Reversibility / One-Way Door Classification:* `scripts/**` is a One-Way Door path requiring `approved_one_way_doors: ["scripts/**"]` on the `ExecutionLease` for `TKT-001`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `DEFAULT_BOT_USERNAME` in `scripts/qa-live/src/env.ts`, update `.env.qa.example`, update unit test fixtures in `scripts/qa-live/tests/{env,adapters,runner}.test.ts`, and verify offline `bun test` + `tsc --noEmit`.
- **Rollback Path:** `git restore -- scripts/qa-live/ .env.qa.example` or override `TELEGRAM_BOT_USERNAME=stagingrkbchatbot` and `N8N_BASE_URL=https://staging.rkb-chatbot-hobby.my.id` in `.env.qa.local`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `loadQaEnv(env)` | Internal | In-memory env validation (`QaEnvConfig`) | `< 5 ms` | N/A (pure function) |
| `TelegramQaClient -> @rkbjemberchatbot` | Outbound | MTProto `StringSession` | `30 s` (`60 s` AI turn) | `minId` + `runStartEpoch` |
| `POST /webhook/settlement-matching` | Outbound | HTTPS + `x-settlement-secret` | `< 15 s` | `amount_paid` (`1010..1099`) |
| `GmailQaClient -> gmail.googleapis.com` | Outbound | HTTPS + OAuth2 `gmail.readonly` | `15 s` / poll | `after:<runStartEpoch>` |

- **Contract Stability:** Preserves `QaEnvConfig` field names (`telegramBotUsername`, `n8nBaseUrl`) and `QaLiveReport` schema from `TECH-044` / `TECH-045`.

### 3.2 Persistence, Cache & Lock Contracts

- **Environment & Secret Hygiene:**
  - `DEFAULT_BOT_USERNAME = "rkbjemberchatbot"` in `scripts/qa-live/src/env.ts`.
  - `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id` in `.env.qa.example`.
  - `collectSecretValues()` redacts `telegramApiHash`, `telegramSessionString`, `gmailClientSecret`, `gmailRefreshToken`, and `settlementSecret` from all JSON/Markdown reports.
- **SKU & Order State:**
  - `UF2-05` and `UF6-01` continue issuing `/order RKB-ARG-TESTER 100g` against `@rkbjemberchatbot`, asserting `awaiting_grind`, `Grind Size:`, `1010..1099` IDR QRIS total, `RKB_SETTLEMENT_PAID`, and dual `%PDF-` receipt.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Preflight: loadQaEnv() + QA_LIVE_RUN=1
    Preflight --> Disabled: QA_LIVE_RUN != "1"
    state ActiveRun {
        [*] --> Onboarding_UF1: /start & /menu
        Onboarding_UF1 --> Consultation_UF2: /reset_preferensi + RKB-ARG-TESTER
        Consultation_UF2 --> Checkout_UF3_UF4: awaiting_grind -> Konfirmasi & Bayar
        Checkout_UF3_UF4 --> Settlement_UF5: QRIS 1010..1099 -> WF-04 + Dual PDF
        Settlement_UF5 --> Rollback_UF6: Order B /batal
    }
    Preflight --> ActiveRun: Config Valid
    ActiveRun --> Reported: All Steps Evaluated
    ActiveRun --> Aborted: FloodWait > 60s / Fatal Error
    Disabled --> [*]
    Reported --> [*]
    Aborted --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Preflight` | `CLI_INVOKED` | `QA_LIVE_RUN === "1"` | `Preflight` | Validate `QaEnvConfig` (`rkbjemberchatbot` default) |
| `Preflight -> Disabled` | `GATE_DISABLED` | `QA_LIVE_RUN !== "1"` | `Disabled` | Exit `0` with `QA_LIVE_GATE_DISABLED` |
| `Onboarding_UF1 -> Consultation_UF2` | `UF1_COMPLETE` | `@rkbjemberchatbot` responds | `Consultation_UF2` | Execute `/reset_preferensi` + `/order RKB-ARG-TESTER 100g` |
| `Consultation_UF2 -> Checkout_UF3_UF4` | `GRIND_GATE_OK` | `awaiting_grind` + `Grind Size:` observed | `Checkout_UF3_UF4` | Extract unique QRIS `1010..1099` |
| `Checkout_UF3_UF4 -> Settlement_UF5` | `QRIS_PARSED` | Integer in `1010..1099` | `Settlement_UF5` | `WF-04` `RKB_SETTLEMENT_PAID` + TG & Gmail `%PDF-` |
| `Settlement_UF5 -> Rollback_UF6` | `PDF_VERIFIED` | Both PDFs start with `%PDF-` | `Rollback_UF6` | `Order B` `/batal` verified; emit `QaLiveReport` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-056-qa-prod-env.json",
  "title": "QaProdEnvContract",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^QA_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "telegramBotUsername": { "type": "string", "default": "rkbjemberchatbot", "minLength": 1 },
    "n8nBaseUrl": { "type": "string", "format": "uri", "pattern": "^https://" },
    "gmailFromFilter": { "type": "string", "default": "invoice@rkb-chatbot-hobby.my.id" },
    "orderSku": { "type": "string", "const": "RKB-ARG-TESTER" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["telegramBotUsername", "n8nBaseUrl", "gmailFromFilter", "orderSku"],
  "unevaluatedProperties": false
}
```

```typescript
export interface QaProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `QA_${string}`;
  readonly traceId: string;
}

export interface QaProdEnvContract {
  readonly telegramBotUsername: string; // default: "rkbjemberchatbot"
  readonly n8nBaseUrl: string; // e.g. "https://n8n.rkb-chatbot-hobby.my.id"
  readonly gmailFromFilter: string; // default: "invoice@rkb-chatbot-hobby.my.id"
  readonly orderSku: "RKB-ARG-TESTER";
  readonly error?: QaProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `loadQaEnv()` | Missing or invalid env key | Harness cannot start | Synchronous throw | List key names only; never echo secret values |
| Telegram MTProto | `FloodWaitError` | Step blocked | GramJS exception | Auto-wait if `<= 60 s`; abort step cleanly if `> 60 s` |
| `WF-04` Settlement | `RKB_SETTLEMENT_SILENT_DROP` | Unsettled order | `code !== "RKB_SETTLEMENT_PAID"` | Fail fast with `QA_WF04_REJECTED` |
| Gmail Polling | Stale or non-PDF email | False positive/negative | `after:<runStartEpoch>` + `%PDF-` | Ignore non-PDF emails; fail `UF5-02` if `%PDF-` missing |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP / Exit | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `QA_ENV_INVALID` | Exit `1` | No | Pure validation; zero side effects | Fix `.env.qa.local` keys |
| `QA_TG_TIMEOUT` | Step `FAIL` | Yes | Re-check `minId` before retry | Inspect `@rkbjemberchatbot` / `WF-02` health |
| `QA_WF04_REJECTED` | Step `FAIL` | No (`4xx` / drop) | Do not re-trigger same `amount_paid` | Verify `SETTLEMENT_SECRET` and `N8N_BASE_URL` |
| `QA_GMAIL_TOKEN_EXPIRED` | Step `FAIL` | No (`401`/`400`) | Read-only OAuth2 refresh | Re-run `scripts/qa-live/auth-setup.ts` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | QA Runner | MTProto DM to `@rkbjemberchatbot`, HTTPS `POST` `WF-04` | Direct Redis, SQLite, or `rkb_internal` access |
| `TZ_PUBLIC -> Gmail` | QA Runner | `gmail.readonly` OAuth2 attachment fetch | Sending, modifying, or deleting emails |
| `TZ_EDGE -> TZ_INTERNAL` | Production n8n | `rkb_internal` (`172.28.10.0/24`) scoped commands | Unauthenticated settlement triggers |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized `WF-04` settlement call | `x-settlement-secret` header required | `adapters.test.ts` (`L1`) |
| **Tampering** | Stale Gmail invoice matched across runs | `after:<runStartEpoch>` + `orderId` filter | `adapters.test.ts` (`L1`) |
| **Repudiation** | Unattributed QA run outcome | JSON + Markdown `QaLiveReport` with `runId` | `runner.test.ts` (`L1`) |
| **Info Disclosure** | Secrets leaked in error or report output | `collectSecretValues()` + `redactSecrets()` | `env.test.ts` & `runner.test.ts` (`L1`) |
| **Denial of Service** | Unbounded polling or accidental live run | `QA_LIVE_RUN === "1"` gate + `60 s` FloodWait cap | `env.test.ts` & `runner.test.ts` (`L1`) |
| **Elevation of Privilege** | Harness mutates Google Sheets or code | Zero-Write Sheets + `gmail.readonly` scope | `edge/cli.ts check` (`L0`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Every `QaStepResult` records `stepId`, `status`, `latencyMs`, and redacted `detail`.
  - Never log `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, or `SETTLEMENT_SECRET`.
- **Rollback Triggers:**
  - Halt production QA cutover if offline `bun test` or `tsc --noEmit` fails, or if `lint:security` detects any unredacted secret.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Typecheck & static lint | `bunx tsc --noEmit` + `edge/cli.ts check` | `tdd/cli.ts verify --layer L0` |
| `L1` | Offline unit & adapter tests | `scripts/qa-live` (`bun test`, 0 network) | `(cd scripts/qa-live && bun test)` |
| `L4` | Live production QA run (manual/gated) | `QA_LIVE_RUN=1` against `@rkbjemberchatbot` | Operator-gated `run-qa.ts` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `loadQaEnv()` MUST default `telegramBotUsername` to `"rkbjemberchatbot"` when `TELEGRAM_BOT_USERNAME` is unset. | `L1` `env.test.ts` | `TKT-001` |
| **INV-02** | `.env.qa.example` MUST specify `TELEGRAM_BOT_USERNAME=rkbjemberchatbot` and `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`. | `L0` diff / config check | `TKT-001` |
| **INV-03** | Offline `bun test` MUST execute `0` live network requests and pass 100% with `rkbjemberchatbot` and `RKB-ARG-TESTER` fixtures. | `L1` `adapters.test.ts`, `runner.test.ts` | `TKT-001` |

```bash
bun run .agents/scripts/sdd/cli.ts validate --feature automated-qa-bot --json
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
```
