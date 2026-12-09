---
id: TECH-061
title: "QA Live /batal Reply Filtering & Turn Timeout Alignment"
category: technical-spec
status: accepted
domain: "automated-qa-bot"
date: "2026-12-09"
decision_makers:
  - architect
governing_tickets: []
supersedes: []
---

# TECH-061: QA Live `/batal` Reply Filtering & Turn Timeout Alignment

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield hardening inside `automated-qa-bot` (`scripts/qa-live/src/runner.ts`, `scripts/qa-live/src/telegram-client.ts`, `scripts/qa-live/tests/runner.test.ts`), resolving `ISS-001` from live QA run `qa-1796783247145` (`UF2-04` and `UF6-01`).
  - Zero One-Way Door paths are touched.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `bot/**` or `hermes/**`:** Bot-side `/reset_preferensi` and single-message QRIS checkout are governed separately by `TECH-060`.
  - **Changing `QA_LIVE_RUN=1` Gate or Offline Test Policy:** All unit tests in `scripts/qa-live/tests/` MUST remain 100% offline.

```mermaid
flowchart LR
    subgraph TZ_EDGE["QA Harness (scripts/qa-live/)"]
        RUN["runner.ts (UF2-04, UF6-01)"]
        TG["telegram-client.ts (sendAndWait / waitNewMessage)"]
    end

    subgraph TZ_PUBLIC["Telegram MTProto"]
        BOT["@rkbjemberchatbot"]
    end

    RUN -->|"UF2-04: /reset_preferensi (timeoutMs >= 60_000)"| TG
    RUN -->|"UF6-01: /batal (drain unrelated trailing acks)"| TG
    TG <-->|"MTProto NewMessage / EditedMessage"| BOT
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `UF6-01` MUST NOT fail if an unrelated trailing checkout acknowledgment (e.g., `"Pesanan diterima!"`) arrives after `/batal` is sent but before `/batal`'s actual reply within the timeout window.
  2. `UF2-04` (`/reset_preferensi`) and `UF6-01` (`/order` intake) MUST use `timeoutMs: 60_000` (consistent with `TECH-045` `60_000 ms` AI turn alignment and `bot/`'s `HERMES_TIMEOUT_MS=45_000`).
  3. Existing `TelegramQaClient` mocks in `scripts/qa-live/tests/` (`runner.test.ts`, `artifacts.test.ts`) MUST remain backward-compatible.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep unfiltered `sendAndWaitReply("/batal")` and `30_000 ms` default timeout | Zero edits | Fails on out-of-order Telegram delivery or >30s turns | **Rejected** |
| **Option 1: Predicate-Aware `/batal` Draining + `60_000 ms` Timeout Alignment** | Add optional `match` predicate (or `runner.ts` draining loop using `waitNewMessage(minId, remainingMs)` / `getMessages`) to skip trailing `"Pesanan diterima!"` acks in `UF6-01`, and set `timeoutMs: 60_000` on `UF2-04` & `UF6-01` `/order` | Resilient to out-of-order messages; backward-compatible with `sendAndWait` mocks | Small bounded helper in `runner.ts` / `telegram-client.ts` | **Accepted** |
| **Option 2: Fixed Sleep Before `/batal`** | `await sleep(1000)` after QRIS | Simple | Arbitrary delay; flaky under network jitter | **Rejected** |

- **Decision Outcome & Consequences:**
  - *Positive:* `UF6-01` tolerates both single-message QRIS (`TECH-060`) and any delayed post-checkout ack; `UF2-04` and `UF6-01` align to `60_000 ms`.
  - *Negative / Debt:* None; if `bot/` returns an explicit error (`"Tidak ada pesanan..."` or `"gagal membatalkan"`), the matcher still stops and fails fast without waiting the full 60s.
  - *Reversibility / One-Way Door Classification:* Fully reversible TypeScript change in `scripts/qa-live/`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `scripts/qa-live/src/runner.ts` (and `telegram-client.ts` if optional filter parameter is added) and `scripts/qa-live/tests/runner.test.ts`.
- **Rollback Path:** `git revert` on `scripts/qa-live/`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Step / Helper | Direction | Timeout | Matching / Filtering Rule |
| :--- | :--- | :--- | :--- |
| `UF2-04` (`sendAndWaitReply("/reset_preferensi", { timeoutMs: 60_000 })`) | Outbound -> Inbound | `60_000 ms` | First reply `msg.id > sent.id` |
| `UF6-01` (`/order RKB-ARG-TESTER 100g`) | Outbound -> Inbound | `60_000 ms` | First reply `msg.id > sent.id` |
| `UF6-01` (`/batal`) | Outbound -> Inbound | `60_000 ms` | Drain/skip trailing checkout ack (`/^Pesanan diterima!/i`) while `remainingMs > 0`; settle on cancellation reply (`Ya, Batalkan` button or cancellation/error text) |

### 3.2 Cancellation Reply Matcher Contract

```typescript
export function isTrailingCheckoutAck(text: string): boolean {
  return /^\s*Pesanan diterima!/i.test(text);
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$defs": {
    "SendAndWaitOptions": {
      "type": "object",
      "properties": {
        "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 120000 }
      },
      "unevaluatedProperties": false
    }
  }
}
```

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> WaitCancelReply: Send /batal (deadline = now + 60s)
    WaitCancelReply --> WaitCancelReply: Trailing "Pesanan diterima!" (skip, advance minId)
    WaitCancelReply --> ConfirmButton: Reply has "Ya, Batalkan"
    WaitCancelReply --> Verified: Matches cancellation regex
    WaitCancelReply --> Failed: Non-ack mismatch or timeout
    ConfirmButton --> Verified: Click "Ya, Batalkan" -> matches cancellation regex
```

| Current State | Event | Guard | Next State | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `WaitCancelReply` | Incoming `msg` | `isTrailingCheckoutAck(msg.text)` & `remainingMs > 0` | `WaitCancelReply` | Advance `minId = msg.id`, continue waiting via `waitNewMessage` / `getMessages` |
| `WaitCancelReply` | Incoming `msg` | `msg.buttons?.includes("Ya, Batalkan")` | `ConfirmButton` | Click `"Ya, Batalkan"` |
| `WaitCancelReply` | Incoming `msg` | Matches cancellation regex & no error phrase | `Verified` | Record `UF6-01` `PASS` |
| `WaitCancelReply` | Timeout or error reply | `remainingMs <= 0` or error phrase | `Failed` | Throw `QaError("QA_TG_TIMEOUT", ...)` |

## 4. Security, Failure Modes & Verification Matrix

### 4.1 STRIDE Threat Model

| Category | Trust Zone | Threat | Mitigation |
| :--- | :--- | :--- | :--- |
| **Spoofing** | `TZ_PUBLIC` | Unrelated chat message matching `/batal` | `NewMessage` / `EditedMessage` filtered strictly to `chats: [bot]` and `msg.id > sent.id` |
| **Tampering** | `TZ_EDGE` | Mutating live prod data outside `QA_LIVE_RUN=1` | `QA_LIVE_RUN=1` gate enforced before any MTProto call |
| **Repudiation** | `TZ_EDGE` | Silent skip of trailing acks hiding diagnostics | Every received message in `sendAndWait` / `waitNewMessage` is logged in redacted `QaTraceEvent`s |
| **Information Disclosure** | `TZ_EDGE` | Secrets in `QaError` | Existing `redactSecrets` applied to all `errors[]` and `events.jsonl` |
| **Denial of Service** | `TZ_EDGE` | Infinite loop draining messages | Bounded by `deadline = Date.now() + 60_000` and monotonic `minId` advancement |
| **Elevation of Privilege** | `TZ_EDGE` | N/A | Read/user-level Telegram DM only |

### 4.2 Normative Invariants (`INV-*`) & Verification Matrix

| ID | Normative Requirement (RFC 2119) | Seam & Layer | Verification Command |
| :--- | :--- | :--- | :--- |
| `INV-QA-01` | `UF2-04` (`/reset_preferensi`) and `UF6-01` (`/order`) SHALL specify `timeoutMs: 60_000` (`>= 60_000 ms`). | `L1` (`scripts/qa-live/tests/runner.test.ts`) | `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `INV-QA-02` | `UF6-01` `/batal` handling SHALL skip trailing `"Pesanan diterima!"` checkout acknowledgments within the timeout window and resolve on the subsequent cancellation reply. | `L1` (`scripts/qa-live/tests/runner.test.ts`) | `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` |
