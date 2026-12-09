---
id: TECH-069
title: "QA Live UF2-02 & UF2-03 Semantic Assertions and QA_ASSERTION_FAILED Code"
category: technical-spec
status: accepted
domain: "automated-qa-bot"
date: "2026-12-09"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
supersedes: []
---

# TECH-069: QA Live `UF2-02` & `UF2-03` Semantic Assertions and `QA_ASSERTION_FAILED` Code

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield hardening inside `automated-qa-bot` (`v1.0.3 -> v1.0.4`), governed by `ISS-001`.
  - During live production QA (`2026-12-09T12:25:33Z`, session `rkb:tg:6108970482:v14`), `UF2-03` (`"Saya suka seduh V60"`) returned the `ORIGIN_REJECTED` boilerplate (`186` chars), yet `scripts/qa-live/src/runner.ts` reported `13/13 PASS` because `UF2-02` and `UF2-03` had zero semantic reply assertions.
  - Zero One-Way Door paths (`ONE_WAY_DOOR_GLOBS`) are touched.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `hermes/**` or `bot/**`:** Hermes tier SSOT, UX stripping, and soft fine-tuning are governed separately by `TECH-068`.
  - **Modifying `QA_LIVE_RUN=1` gate or adding live network calls to unit tests:** All tests in `scripts/qa-live/tests/` MUST remain 100% offline.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Telegram MTProto (External)"]
        BOT["@rkbjemberchatbot"]
    end

    subgraph TZ_EDGE["Trust Zone: QA Harness (scripts/qa-live/)"]
        RUN["runner.ts\nUF2-02 & UF2-03 Semantic Guards"]
        ERR["wf04-client.ts\nQaErrorCode (+ QA_ASSERTION_FAILED)"]
        REP["report.ts\nerrors[] & events.jsonl"]
    end

    RUN -->|"UF2-02: Gayo? / UF2-03: V60"| BOT
    BOT -->|"Reply Text"| RUN
    RUN -->|"Mismatch"| ERR
    ERR -->|"QaError(QA_ASSERTION_FAILED)"| REP
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `UF2-03` (`"Saya suka seduh V60"`) MUST fail fast whenever the bot returns empty text, `ORIGIN_REJECTED` boilerplate, or a Hermes fallback error.
  2. `UF2-02` (`"Apakah tersedia kopi Gayo?"`) MUST positively assert Argopuro-only rejection (`/hanya menyediakan.*argopuro/i`) while staying compatible with both production copy and existing offline mocks.
  3. Failures MUST carry a dedicated typed `QaErrorCode` (`"QA_ASSERTION_FAILED"`) rather than overloading timeout or settlement error codes.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep reply-presence-only checks on `UF2-02` and `UF2-03` | Zero edits | Allows `ORIGIN_REJECTED` false-passes (`13/13 PASS`) | **Rejected** — fails Driver 1 & 2 |
| **Option 1: Typed `QA_ASSERTION_FAILED` + Regex Semantic Guards on `UF2-02` & `UF2-03`** | Add `"QA_ASSERTION_FAILED"` to `QaErrorCode` in `wf04-client.ts`; assert `UF2-02` positive rejection regex and `UF2-03` non-empty + negative boilerplate/fallback regexes in `runner.ts` | Deterministic, zero LLM judge cost, 100% offline testable, matches existing mocks | Coupled to Indonesian rejection/fallback phrasing (bounded & explicit) | **Accepted** — minimal, deterministic, zero new deps |
| **Option 2: LLM-as-a-Judge Scoring on `UF2` Replies** | Call an external LLM to grade `UF2-02`/`UF2-03` | Flexible phrasing | Non-deterministic, adds API cost/latency, violates offline simplicity | **Rejected** — over-engineered |

- **Decision Outcome & Consequences:**
  - *Positive:* Closes the exact blind spot that caused Round 2's `13/13` false-pass; surfaces structured `QA_ASSERTION_FAILED` entries in `report.errors[]`.
  - *Negative / Debt:* None; regex patterns are intentionally concise and case-insensitive.
  - *Reversibility / One-Way Door Classification:* Fully reversible TypeScript change under `scripts/qa-live/`; zero `ONE_WAY_DOOR_GLOBS` touched.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Add `"QA_ASSERTION_FAILED"` to `QaErrorCode`, add assertions in `runner.ts` for `UF2-02` and `UF2-03`, and add negative unit tests in `runner.test.ts`.
- **Rollback Path:** `git restore -- scripts/qa-live/src/wf04-client.ts scripts/qa-live/src/runner.ts scripts/qa-live/tests/runner.test.ts`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `runQaSuite` (`UF2-02`, `UF2-03`) | Internal | TypeScript async seam (`TelegramQaClient`) | `60_000 ms` per AI turn | `(runId, stepId)` |
| `QaError("QA_ASSERTION_FAILED", msg)` | Internal | TypeScript `Error` subclass | `< 1 ms` | `(runId, stepId)` |

- **Contract Stability:** Additive union member `"QA_ASSERTION_FAILED"` on `QaErrorCode`; zero breaking changes to existing `QaLiveReport` consumers.

### 3.2 Assertion Regex & Predicate Contracts

- **`UF2-02` (`"Apakah tersedia kopi Gayo?"`)**:
  - Required match: `/hanya menyediakan.*argopuro/i.test(reply.text)`
  - On `false` -> `throw new QaError("QA_ASSERTION_FAILED", "UF2-02 expected Argopuro-only rejection for Gayo query")`
- **`UF2-03` (`"Saya suka seduh V60"`)**:
  - Required non-empty: `reply.text.trim().length > 0`
  - Forbidden `ORIGIN_REJECTED` boilerplate: `!/(hanya menyediakan kopi single-origin|maaf, rumah kopi banjarsengon hanya menyediakan)/i.test(reply.text)`
  - Forbidden Hermes fallback/error: `!/(sedang sibuk|gagal menghubungi|terjadi kendala)/i.test(reply.text)`
  - On any failure -> `throw new QaError("QA_ASSERTION_FAILED", ...)`

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> AwaitReply: Send UF2 Prompt (60s timeout)
    state SemanticGuard {
        [*] --> CheckNonEmpty
        CheckNonEmpty --> CheckPattern: Non-Empty
    }
    AwaitReply --> SemanticGuard: Reply Received
    AwaitReply --> StepFailed: Timeout / MTProto Error
    CheckNonEmpty --> StepFailed: Empty Reply (QA_ASSERTION_FAILED)
    CheckPattern --> StepPassed: UF2-02 Rejection Match OR UF2-03 Clean Advice
    CheckPattern --> StepFailed: Pattern Violation (QA_ASSERTION_FAILED)
    StepPassed --> [*]
    StepFailed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `AwaitReply -> SemanticGuard` | `REPLY_RECEIVED` | Message received within `60_000 ms` | `SemanticGuard` | Record redacted reply in `QaTraceEvent` |
| `CheckNonEmpty -> StepFailed` | `EMPTY_REPLY` | `reply.text.trim().length === 0` | `StepFailed` | Throw `QaError("QA_ASSERTION_FAILED")`; push to `report.errors[]` |
| `CheckPattern -> StepFailed` | `UF2_02_NO_REJECT` | `!/hanya menyediakan.*argopuro/i.test(text)` | `StepFailed` | Throw `QaError("QA_ASSERTION_FAILED")`; push to `report.errors[]` |
| `CheckPattern -> StepFailed` | `UF2_03_FALSE_REJECT_OR_FALLBACK` | Matches `ORIGIN_REJECTED` or fallback error regex | `StepFailed` | Throw `QaError("QA_ASSERTION_FAILED")`; push to `report.errors[]` |
| `CheckPattern -> StepPassed` | `ASSERTIONS_OK` | All step assertions hold | `StepPassed` | Record `PASS` and `latencyMs` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-069-qa-assertion-error.json",
  "title": "QaAssertionFailureEntry",
  "$defs": {
    "Uf2StepId": {
      "type": "string",
      "enum": ["UF2-02", "UF2-03"]
    }
  },
  "type": "object",
  "properties": {
    "stepId": { "$ref": "#/$defs/Uf2StepId" },
    "code": { "const": "QA_ASSERTION_FAILED" },
    "message": { "type": "string", "minLength": 1 }
  },
  "required": ["stepId", "code", "message"],
  "unevaluatedProperties": false
}
```

```typescript
export type QaAssertionErrorCode = "QA_ASSERTION_FAILED";

export interface QaAssertionFailureEntry {
  readonly stepId: "UF2-02" | "UF2-03";
  readonly code: QaAssertionErrorCode;
  readonly message: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| `runner.ts` (`UF2-03`) | Bot returns `ORIGIN_REJECTED` boilerplate | False-pass if unchecked | Negative boilerplate regex | Throw `QaError("QA_ASSERTION_FAILED")` |
| `runner.ts` (`UF2-03`) | Bot returns Hermes fallback error | False-pass on backend outage | Negative fallback regex | Throw `QaError("QA_ASSERTION_FAILED")` |
| `runner.ts` (`UF2-02`) | Bot fails to reject Gayo | Terroir guardrail regression missed | Positive Argopuro-rejection regex | Throw `QaError("QA_ASSERTION_FAILED")` |

### 4.2 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `QA_ASSERTION_FAILED` | N/A (CLI) | No | Read-only assertion on received reply | Mark step `FAIL`, record in `report.errors[]`, exit non-zero |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_PUBLIC` | QA MTProto Client | Read/send DM to `@rkbjemberchatbot` only when `QA_LIVE_RUN=1` | Network calls during offline `bun test` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | False-pass QA report masks broken production bot | Explicit `UF2-02` & `UF2-03` semantic assertions | `L1` `runner.test.ts` |
| **Tampering** | Assertion message mutates or drops error code | Typed `QaError("QA_ASSERTION_FAILED", ...)` | `tsc --noEmit` + `runner.test.ts` |
| **Repudiation** | Unclear failure reason in QA summary | `report.errors[]` records `stepId`, `code`, and message | `L1` `runner.test.ts` |
| **Info Disclosure** | Secrets leaked in assertion error text | Assertion messages include bounded reason only; existing redactor runs on all artifacts | `L1` `artifacts.test.ts` |
| **Denial of Service** | Regex catastrophic backtracking (ReDoS) on long bot replies | Linear-time simple alternation regexes without nested quantifiers | `L1` `runner.test.ts` |
| **Elevation of Privilege** | Offline test accidentally triggers live MTProto calls | `QA_LIVE_RUN=1` gate unchanged; injected mocks only | `L1` `runner.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `QA_ASSERTION_FAILED` errors flow through existing `recordError` / `QaTraceEvent` redaction pipeline (`TECH-059`).
- **Rollback Triggers:**
  - Revert if `bun test` or `bunx tsc --noEmit -p tsconfig.json` fails under `scripts/qa-live/`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Typecheck (`tsc --noEmit`) & lint | In-memory | `(cd scripts/qa-live && bunx tsc --noEmit -p tsconfig.json)` |
| `L1` | Offline unit tests (`runner.test.ts`) with injected mocks | Bun test runner (`0` network calls) | `(cd scripts/qa-live && bun test)` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `QaErrorCode` in `scripts/qa-live/src/wf04-client.ts` MUST include `"QA_ASSERTION_FAILED"`. | `L0` `tsc --noEmit`, `L1` `runner.test.ts` | `TKT-001` |
| **INV-02** | `UF2-02` MUST assert `/hanya menyediakan.*argopuro/i` and throw `QaError("QA_ASSERTION_FAILED", ...)` on mismatch. | `L1` `runner.test.ts` | `TKT-001` |
| **INV-03** | `UF2-03` MUST assert non-empty text, zero `ORIGIN_REJECTED` boilerplate, and zero Hermes fallback errors, throwing `QaError("QA_ASSERTION_FAILED", ...)` on violation. | `L1` `runner.test.ts` | `TKT-001` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature automated-qa-bot --json
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
```
