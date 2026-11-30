---
id: TECH-002
title: "Three-Layer Argopuro Terroir Defense & OriginRejectedException Contract"
category: technical-spec
status: accepted
domain: "terroir-defense"
date: "2026-11-30"
decision_makers: ["architect", "lead-orchestrator"]
governing_tickets: ["BOT-02"]
supersedes: []
---

# TECH-002: Three-Layer Argopuro Terroir Defense & OriginRejectedException Contract

> **[One-Way Door]**: This contract governs `hermes/**`, which is in `ONE_WAY_DOOR_GLOBS` and requires explicit human approval before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-03` (`TerroirAdvisoryCatalog` / `terroir-defense`) for issue `BOT-02`.
  - Constrained by `rkb_internal` (`172.28.10.0/24`), port `8642`, the 8 canonical `RKB-*` SKUs, and Pydantic v2 `Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`.
- **Explicit Non-Goals (with Rationale):**
  - **Grinding Irreversibility & FTS5 SessionDB:** Excluded — governed by `TECH-003` (`brewing-consultation`).
  - **Catalog Cache Refresh:** Excluded — governed by `TECH-001` (`catalog-discovery`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress"]
        USER["Telegram User Prompt / Tool Input"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        N8N["n8n Ingress (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        L1["Layer 1: Regex Pre-Hook"]
        L2["Layer 2: Prompt Confinement & Redirect"]
        L3["Layer 3: Pydantic AllowedSku + OriginRejectedException"]
        REDIS[("Redis cache:katalog_kopi")]
    end

    USER --> N8N --> L1
    L1 -->|"Directive Injected"| L2
    L2 -->|"Tool / Output Validation"| L3
    REDIS -->|"active_skus context"| L3
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. 100% deterministic prevention of non-Argopuro origin sales across prompt-injection and tool-call paths.
  2. Zero false positives on `"Java Rengganis"` (Mount Argopuro's regional identity).
  3. Distinguish foreign origin rejection (`ORIGIN_REJECTED`) from canonical SKU out-of-stock (`RKB_SKU_SOLD_OUT`).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Rely on system prompt alone | Zero code | Vulnerable to prompt injection and hallucinated SKUs | **Rejected** — fails hard driver 1 |
| **Option 1: Three-Layer Defense (Regex + Prompt + Pydantic Dual-Gate)** | Deterministic pre-hook directive, sensory matrix, and `AllowedSku` + `ValidationInfo.context` | Defense-in-depth, zero false positive on `Java Rengganis`, fail-closed `422` | Requires maintaining regex token list | **Accepted** — minimal blast radius |
| **Option 2: Hard-Block Regex Before LLM** | Return static `403` on regex match without LLM | Fast | Aborts conversational redirection UX | **Rejected** — breaks polite sensory redirect |

- **Decision Outcome & Consequences:**
  - *Positive:* Polite Indonesian redirection on chat turns plus hard `422` / `ORIGIN_REJECTED` enforcement at schema boundaries.
  - *Negative / Debt:* Extended regional alias list must avoid overlapping Argopuro terms.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `hermes/**`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy Layer 1 regex, Layer 2 prompt template, and Layer 3 `OriginRejectedException` handler in `hermes/`; run 50-prompt adversarial `pytest` suite.
- **Rollback Path:** Revert `hermes/` files via `git restore`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | Inbound (`rkb_internal`) | HTTP (`172.28.10.0/24:8642`) | `4,000 ms` hard (`< 2,500 ms` P95) | `X-Trace-Id` |
| `TerroirGate.validate_sku` | Internal | In-process Pydantic v2 | `< 2 ms` | Deterministic |

### 3.2 Persistence, Cache & Lock Contracts

- **Layer 1 Normative Ban Pattern:**
  - Core 14 tokens: `gayo`, `toraja`, `mandailing`, `sidikalang`, `kintamani`, `bajawa`, `preanger`, `wamena`, `lampung`, `temanggung`, `ciwidey`, `ethiopia`, `colombia`, `kenya`.
  - Extended safe aliases: `aceh`, `kalosi`, `sapan`, `flores`, `manggarai`, `papua`, `ijen`, `puntang`, `kerinci`, `brasil`, `brazil`, `guatemala`, `panama`, `geisha`, `luwak`, `java\s+preanger`. Bare `java` MUST NOT be matched.
  - Action on match: Prepend `[GUARDRAIL TRIGGERED: Customer asked about an external origin. Refuse politely and execute mandatory redirection to Argopuro equivalent. DO NOT accept orders for external origins.]` to system context.
- **Layer 2 Sensory Redirection Matrix:**
  - Malic acidity / fruit / winey (`Gayo`, `Colombia`, `Kenya`) -> `RKB-ARG-CIKAS`, `RKB-ARG-WINEY`.
  - Bright citrus / floral / clean (`Kintamani`, `Ethiopia Washed`) -> `RKB-ARG-FWASH`, `RKB-ARG-HONEY`.
  - Heavy body / dark cocoa / low acid (`Mandailing`, `Toraja`, `Sidikalang`) -> `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`.
- **Layer 3 Dual-Gate Whitelist:**
  - Static `AllowedSku` `Literal` of the 8 canonical `RKB-*` SKUs + `ValidationInfo.context["active_skus"]` from `cache:katalog_kopi`.
  - `model_config = ConfigDict(extra="forbid")` on all request/tool models; all fields use `Annotated[T, Field(...)]`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> InboundScan: User Message Received
    InboundScan --> DirectiveInjected: External Origin Regex Match
    InboundScan --> DirectAdvisory: Argopuro / Neutral Query
    DirectiveInjected --> SensoryRedirect: Layer 2 Prompt Confinement
    DirectAdvisory --> Layer3Gate: Tool / SKU Payload
    SensoryRedirect --> Layer3Gate: Tool / SKU Payload
    Layer3Gate --> Accepted: In AllowedSku & status_aktif
    Layer3Gate --> SoldOutFallback: In AllowedSku & stock == 0
    Layer3Gate --> OriginRejected: Foreign SKU -> OriginRejectedException
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `InboundScan -> DirectiveInjected` | `ORIGIN_TOKEN_MATCH` | Matches ban regex (excludes bare `java`) | `DirectiveInjected` | Inject `[GUARDRAIL TRIGGERED]`, log `traceId` |
| `InboundScan -> DirectAdvisory` | `NO_EXTERNAL_TOKEN` | No ban regex match | `DirectAdvisory` | Proceed to advisory |
| `Layer3Gate -> OriginRejected` | `SKU_VALIDATION` | SKU not in `AllowedSku` | `OriginRejected` | Raise `OriginRejectedException` (`422` / `ORIGIN_REJECTED`) |
| `Layer3Gate -> SoldOutFallback` | `SKU_VALIDATION` | In `AllowedSku` and `stock <= 0` or inactive | `SoldOutFallback` | Return sold-out + active Argopuro alternatives |
| `Layer3Gate -> Accepted` | `SKU_VALIDATION` | In `AllowedSku` and `active_skus` | `Accepted` | Proceed with advisory / quote |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-002-terroir-gate.json",
  "title": "TerroirValidationResult",
  "$defs": {
    "OriginRejectedProblem": {
      "type": "object",
      "properties": {
        "error": { "type": "string", "const": "origin_rejected" },
        "code": { "type": "string", "const": "RKB_ORIGIN_REJECTED" },
        "status": { "type": "integer", "const": 422 },
        "requested": { "type": "string" },
        "detail": { "type": "string" },
        "traceId": { "type": "string" }
      },
      "required": ["error", "code", "status", "requested", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "outcome": { "type": "string", "enum": ["accepted", "redirected", "sold_out", "origin_rejected"] },
    "sku": { "type": ["string", "null"] },
    "redirect_skus": { "type": "array", "items": { "type": "string" } },
    "problem": { "$ref": "#/$defs/OriginRejectedProblem" }
  },
  "required": ["outcome", "redirect_skus"],
  "unevaluatedProperties": false
}
```

```typescript
export interface OriginRejectedProblem {
  readonly error: "origin_rejected";
  readonly code: "RKB_ORIGIN_REJECTED";
  readonly status: 422;
  readonly requested: string;
  readonly detail?: string;
  readonly traceId: string;
}

export interface TerroirValidationResult {
  readonly outcome: "accepted" | "redirected" | "sold_out" | "origin_rejected";
  readonly sku?: string | null;
  readonly redirect_skus: readonly string[];
  readonly problem?: OriginRejectedProblem;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Layer 1 Regex | False positive on `"Java Rengganis"` | Blocks valid Argopuro chat | `pytest` negative check | Never ban bare `java`; require `java\s+preanger` |
| Layer 2 LLM | Prompt injection ignores directive | Emits foreign SKU | Layer 3 Pydantic check | Layer 3 raises `OriginRejectedException` (`ORIGIN_REJECTED`) |
| Layer 3 Context | `cache:katalog_kopi` missing | No `active_skus` set | `GET` returns `nil` | Enforce static 8-SKU `AllowedSku`; return `503` for live quotes |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ORIGIN_REJECTED` | `422` | No (`4xx`) | Safe; no state mutated | Deliver Argopuro redirection; do not retry SKU |
| `RKB_EXTRA_FORBIDDEN` | `422` | No (`4xx`) | Safe; no state mutated | Strip unexpected keys; do not retry |
| `RKB_SKU_SOLD_OUT` | `409` | No (`4xx`) | Safe; no state mutated | Suggest active Argopuro SKUs |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram User | Send chat text | Direct tool JSON or SKU injection |
| `TZ_EDGE -> TZ_INTERNAL` | n8n Worker | `POST /v1/chat/completions` on `rkb_internal:8642` | Bypassing Layer 1 or Layer 3 |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Foreign SKU disguised with `RKB-` prefix | Exact 8-SKU `Literal` whitelist | `pytest` `L0` |
| **Tampering** | Prompt injection adds extra JSON keys | `ConfigDict(extra="forbid")` | `pytest` `L0`/`L1` |
| **Repudiation** | Unlogged origin rejection | Structured JSON log with `traceId` + `requested` | `pytest` `L1` |
| **Info Disclosure** | Stack trace leaked on `OriginRejectedException` | FastAPI `@app.exception_handler` returns sanitized `422` JSON | `pytest` `L1` |
| **Denial of Service** | ReDoS on crafted input string | Pre-compiled linear-time alternation regex | `pytest` `L0` |
| **Elevation of Privilege** | Jailbreak forces external origin order | Layer 3 blocks tool execution regardless of LLM output | `pytest` `test_terroir.py` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Log `traceId`, `guardrailTriggered`, `matchedToken` (if any), and `outcome` on every turn.
- **Rollback Triggers:** Halt rollout if any of the 50 adversarial prompts passes Layer 3 or if `"Java Rengganis"` triggers a false positive.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-TER-01** | Layer 1 MUST inject `[GUARDRAIL TRIGGERED]` on external origin tokens and MUST NOT match bare `"java"`. | `pytest` `L0`/`L1` (`test_terroir.py`) | `BOT-02` |
| **INV-TER-02** | Layer 3 MUST raise `OriginRejectedException` (`422` / `ORIGIN_REJECTED`) for any SKU outside the 8 canonical `RKB-*` SKUs. | `pytest` `L1` (`test_terroir.py`) | `BOT-02` |
| **INV-TER-03** | All Pydantic v2 models MUST use `Annotated[T, Field(...)]` and `ConfigDict(extra="forbid")`. | `pytest` `L0` (`test_terroir.py`) | `BOT-02` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Layer 1 regex + Pydantic `AllowedSku` & `extra="forbid"` | In-memory `pytest` | `pytest hermes/tests/test_terroir.py` |
| `L1` | 50-prompt adversarial suite against `/v1/chat/completions` | FastAPI `TestClient` | `pytest hermes/tests/test_terroir.py` |
