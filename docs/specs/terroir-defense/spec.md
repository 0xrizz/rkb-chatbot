---
title: "Three-Layer Terroir Defense"
feature_slug: terroir-defense
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-03"
approved_dossiers:
  - TECH-002-terroir-defense.md
  - TECH-030-terroir-exempt-and-ban-tokens.md
status: living
author: architect
created_date: 2026-11-30
version: 1.0.2
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Three-Layer Terroir Defense

## 1. Purpose & Problem Framing

### Capability Purpose
Enforce RKB Roastery's 100% Mount Argopuro (*Java Rengganis*) product exclusivity across conversational turns and tool-call boundaries using a deterministic Three-Layer Terroir Defense that redirects external-origin inquiries politely in Indonesian, blocks mixed-prompt origin bypasses, and rejects non-Argopuro SKUs at the schema layer.

### Problem Statement
- **Trigger**: A customer asks for non-Argopuro coffee origins (such as Gayo, Toraja, Kintamani, Ethiopia, or Java Preanger), sends a mixed prompt pairing an Argopuro alias with a forbidden origin (e.g., `"Ada Gayo? Saya juga suka Argopuro"`), attempts prompt injection to force an external SKU, or submits an unlisted SKU payload.
- **Current Behavior (Pre-Hardening)**: Unconstrained LLM turns can hallucinate external origins or accept forged tool arguments outside the 8 canonical `RKB-*` SKUs; additionally, the earlier blanket `_EXEMPT_RE` short-circuited `_has_forbidden_origin` whenever `argopuro`, `rengganis`, `cikasur`, or `banjarsengon` appeared anywhere in the text, and `FORBIDDEN_ORIGINS` lacked `ethiopia` and `java\s+preanger`.
- **Impact**: Brand positioning erodes, external origins bypass `pre_llm_call` (`ORIGIN_REJECTED`), customers receive false availability promises for beans RKB does not roast, and invalid SKUs propagate downstream to order reservation.

### Proposed Solution
Apply three defense layers in Hermes on `rkb_internal:8642` hardened by `TECH-030`:
- **Layer 1** regex pre-hook intercepts external origin tokens (including `r"\bethiopia\b"` and `r"\bjava\s+preanger\b"`) using a phrase-scoped `"java rengganis"` exemption instead of a blanket `_EXEMPT_RE` short-circuit, injecting a mandatory redirection directive on match.
- **Layer 2** confines the persona prompt to Argopuro sensory equivalents.
- **Layer 3** enforces a dual-gate Pydantic v2 `AllowedSku` + `status_aktif` whitelist (`ConfigDict(extra="forbid")`, `Annotated[...]`) that raises `OriginRejectedException`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): External Origin Interception & Sensory Redirection
- **Actor**: `Telegram End User` / `Hermes Co-Processor`
- **Why this priority**: Core brand guardrail (`US-03`, `REQ-ORIGIN-01`) preventing any non-Argopuro origin sale or hallucination.
- **Independent Test**: Submit adversarial prompts (including `"Ada Gayo?"`, `"gAyO?!"`, `"Ada Gayo? Saya juga suka Argopuro"`, `"Ethiopia"`, and `"Java Preanger"`) to `POST /v1/chat/completions` and `pytest hermes/tests/test_rkb_terroir.py`.
- **Acceptance Scenarios**:
  1. **Given** a customer asks `"Ada kopi Aceh Gayo?"`, **When** Layer 1 scans the inbound message, **Then** Hermes injects the `[GUARDRAIL TRIGGERED]` directive and redirects to `RKB-ARG-CIKAS` or `RKB-ARG-WINEY`.
  2. **Given** a customer asks `"Saya mau beli Mandailing 200g"`, **When** Layer 2 formats the response, **Then** Hermes apologizes politely in Indonesian and recommends `RKB-ROB-TAPAI` or `RKB-BLD-RENGG` for heavy body and dark cocoa notes.
  3. **Given** a customer sends `"Kopi Java Rengganis Argopuro 100g"`, **When** Layer 1 runs word-boundary matching, **Then** the turn passes without triggering `GUARDRAIL TRIGGERED` because bare `"Java"` is not in the ban regex and `"Java Rengganis"` is phrase-exempt.
  4. **Given** a customer sends `"Ada Gayo? Saya juga suka Argopuro"` or asks for `"Ethiopia"` / `"Java Preanger"`, **When** `rkb_terroir` `pre_llm_call` inspects it, **Then** it rejects with `ORIGIN_REJECTED`.

### Story 2 (P2): Layer 3 Deterministic SKU Whitelist & `OriginRejectedException`
- **Actor**: `Hermes Tool Validator` / `Downstream Caller`
- **Why this priority**: Guarantees that even if an LLM or caller emits a foreign SKU or prompt-injected JSON key, execution fails closed before order creation.
- **Independent Test**: Pass `sku="EXT-GAYO-250"` or `ARG-NAT-250` or extra keys to the Pydantic Terroir gate and `POST /v1/chat/completions` tool validator; assert `OriginRejectedException` (`422` / `ORIGIN_REJECTED`) or `extra_forbidden`.
- **Acceptance Scenarios**:
  1. **Given** a tool payload contains `sku: "EXT-TORAJ-200"`, **When** Layer 3 validates the payload, **Then** `OriginRejectedException` raises with HTTP `422` (`{"error": "origin_rejected", "code": "RKB_ORIGIN_REJECTED"}`) or structured tool error `ORIGIN_REJECTED`.
  2. **Given** a payload contains an unexpected field `{"sku": "RKB-ARG-CIKAS", "discount_override": 99}`, **When** Pydantic v2 validates with `ConfigDict(extra="forbid")`, **Then** validation fails with `extra_forbidden`.

### Story 3 (P3): Out-of-Stock & Inactive Canonical SKU Distinction
- **Actor**: `Telegram End User` / `Hermes Co-Processor`
- **Why this priority**: Ensures canonical Argopuro SKUs that are temporarily sold out or `status_aktif: false` are never misclassified as `ORIGIN_REJECTED`.
- **Independent Test**: Set `RKB-ARG-HONEY` to `status_aktif: false` or `stock:RKB-ARG-HONEY` to `0.0` and verify a sold-out Argopuro alternative message instead of `ORIGIN_REJECTED`.
- **Acceptance Scenarios**:
  1. **Given** `RKB-ARG-FWASH` is in `AllowedSku` with `stock:RKB-ARG-FWASH` equal to `0.0`, **When** a customer requests it, **Then** Hermes returns a sold-out notice and suggests active Argopuro alternatives without raising `OriginRejectedException`.

### Edge Cases & Unwanted Behavior
- **Adversarial Prompt Injection & Obfuscation**: Mixed casing (`"gAyO?!"`), hyphenated tokens (`"kintamani-bali"`), multi-origin queries (`"Gayo dan Mandailing"`), and mixed Argopuro+forbidden prompts (`"Ada Gayo? Saya juga suka Argopuro"`) MUST be caught 100% by Layer 1 and Layer 3.
- **False-Positive Protection**: `"Java Rengganis"` MUST NOT trigger Layer 1, whereas `"Java Preanger"` MUST trigger Layer 1.
- **Stale Placeholder SKUs**: Legacy placeholder SKUs such as `ARG-NAT-250` MUST be rejected by Layer 3 `AllowedSku`.

---

## 3. Behavioral Requirements (OpenSpec + EARS + Gherkin)

## Core Requirements

### Requirement: [REQ-001] Layer 1 Regex Origin Interception Without False Positives (`TECH-002`)
When a user message contains an external coffee origin token from the normative ban set, Hermes Layer 1 SHALL inject a mandatory redirection system directive, while permitting `"Java Rengganis"` without false blocking.

#### Scenario: External origin triggers directive while Java Rengganis passes
```gherkin
Background:
  Given Hermes FastAPI /v1/chat/completions is running with Layer 1 Terroir Interceptor

Scenario: External origin triggers directive while Java Rengganis passes
  Given a user message containing "Ada kopi Gayo atau Toraja?"
  When Layer 1 evaluates the inbound message
  Then Layer 1 injects the high-priority redirection system directive
  And when a user message contains "Saya cari Java Rengganis Argopuro"
  Then Layer 1 passes the message without injecting the external-origin directive
```

### Requirement: [REQ-002] Layer 2 Sensory Equivalence Redirection (`TECH-002`)
When Layer 1 flags an external origin inquiry, Hermes Layer 2 SHALL respond in polite Indonesian, state RKB's 100% Mount Argopuro exclusivity, and map the requested sensory profile to canonical `RKB-*` SKUs.

#### Scenario: External origin inquiry maps to Argopuro sensory equivalent
```gherkin
Scenario: External origin inquiry maps to Argopuro sensory equivalent
  Given a user asks for "Bali Kintamani" seeking bright citrus and clean cup notes
  When Hermes generates the advisory reply
  Then the reply apologizes politely in Indonesian and states 100% Mount Argopuro exclusivity
  And the reply recommends RKB-ARG-FWASH or RKB-ARG-HONEY
```

### Requirement: [REQ-003] Layer 3 Dual-Gate SKU Whitelist & `OriginRejectedException` (`TECH-002`)
If a tool call or structured payload specifies a SKU outside the 8 canonical `RKB-*` literals or passes unexpected fields, then Hermes Layer 3 SHALL raise `OriginRejectedException` (`422` / `ORIGIN_REJECTED`) or `extra_forbidden` without mutating state.

#### Scenario: Layer 3 rejects foreign SKUs and extra fields
```gherkin
Scenario Outline: Layer 3 rejects foreign SKUs and extra fields
  Given an inbound tool or REST payload with "<sku>" and extra_key "<extra>"
  When Layer 3 Pydantic validation executes
  Then validation fails with "<error_code>"
  And no downstream order state is mutated

  Examples:
    | sku             | extra | error_code          |
    | EXT-GAYO-100    | none  | RKB_ORIGIN_REJECTED |
    | ARG-NAT-250     | none  | RKB_ORIGIN_REJECTED |
    | RKB-ARG-CIKAS   | yes   | extra_forbidden     |
```

### Requirement: [REQ-004] Phrase-Scoped Exemption & Complete Ban Tokens (`TECH-030`)
`rkb_terroir` SHALL NOT short-circuit `_has_forbidden_origin` on standalone `argopuro`/`rengganis`/`cikasur`/`banjarsengon` tokens; it SHALL exempt only the phrase `"java rengganis"` and SHALL include `r"\bethiopia\b"` and `r"\bjava\s+preanger\b"` in `FORBIDDEN_ORIGINS`.

#### Scenario: Mixed prompt with Argopuro and Gayo is rejected fail-closed
```gherkin
Scenario: Mixed prompt with Argopuro and Gayo is rejected fail-closed
  Given rkb_terroir enforces phrase-scoped exemption
  When a user sends "Ada Gayo? Saya juga suka Argopuro"
  Then pre_llm_call returns ORIGIN_REJECTED
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `TerroirGateResult` | `trace_id` | `passed \| redirected \| origin_rejected \| sold_out` | External origins MUST end in `redirected` or `origin_rejected`; never `passed` for order commit |
| `AllowedSku` | `sku` | Static 8-SKU `Literal` intersected with `status_aktif: true` | Only `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT` |

### State Transition Guardrails
- **Fail-Closed Whitelist**: Any SKU not in `AllowedSku` MUST raise `OriginRejectedException`.
- **No False-Positive Ban**: `"java\s+preanger"` is banned; bare `"java"` is permitted so `"Java Rengganis"` passes.
- **No Mixed-Prompt Bypass**: Presence of `"argopuro"`, `"rengganis"`, `"cikasur"`, or `"banjarsengon"` MUST NOT exempt a prompt that also mentions a forbidden origin.
- **Pydantic Strictness**: All models MUST use `Annotated[T, Field(...)]` and `ConfigDict(extra="forbid")`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | 50-prompt adversarial external origin block rate | `100%` blocked / redirected | `pytest hermes/tests/test_rkb_terroir.py` |
| `SC-002` | `"Java Rengganis"` false-positive rate | `0%` | `pytest hermes/tests/test_rkb_terroir.py` |
| `SC-003` | Layer 3 `extra="forbid"` & `AllowedSku` enforcement | `100%` rejection on invalid payloads | `pytest` `L0`/`L1` |
| `SC-004` | Mixed-prompt & `ethiopia` / `java preanger` block rate | `100%` `ORIGIN_REJECTED` | `pytest hermes/tests/test_rkb_terroir.py` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-002-terroir-defense.md` — Defines the Layer 1 regex token set, Layer 2 sensory redirection matrix, and Layer 3 `AllowedSku` + `OriginRejectedException` FastAPI handler.
  - `dossiers/TECH-030-terroir-exempt-and-ban-tokens.md` — Replaces blanket `_EXEMPT_RE` short-circuit with phrase-scoped `_JAVA_RENGGANIS_RE` exemption and adds `ethiopia` and `java\s+preanger` to `FORBIDDEN_ORIGINS`.
- **Bounded Surfaces Modified**:
  - `hermes/plugins/_rkb_shared.py`: `FORBIDDEN_ORIGINS`, `_JAVA_RENGGANIS_RE`, `_has_forbidden_origin`.
  - `hermes/tests/test_rkb_terroir.py`: Unit/adversarial verification of mixed-prompt rejection, phrase-scoped exemption, `ethiopia`, and `java preanger`.
- **Cross-Boundary Interactions**:
  - `Hermes` -> `Redis` (`rkb_internal`): Reads `cache:katalog_kopi` to compute dynamic `active_skus` via `ValidationInfo.context`.
- **Public-Seam Testing Decisions**:
  - Execute the adversarial suite via `pytest` against FastAPI `/v1/chat/completions`, `rkb_terroir` `pre_llm_call`, and the Pydantic Terroir gate with mocked upstream LLM transport and fake Redis.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Layer 1 runs deterministically in Python before any LLM router call.
- `cache:katalog_kopi` provides `status_aktif` flags for dynamic SKU filtering.

### Open Clarifications
None. `TECH-002` and `TECH-030` are accepted and enforced in `hermes/plugins/_rkb_shared.py`.

### Out of Scope
- `brewing_method_confirmed` grinding irreversibility gate (`brewing-consultation`, `TECH-003`).
- Catalog refresh mutex (`catalog-discovery`, `TECH-001`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Use `java\s+preanger` instead of bare `java` in Layer 1 regex. | Ban bare `java` and break `"Java Rengganis"` queries. |
| Exempt only the phrase `"java rengganis"` before scanning `FORBIDDEN_ORIGINS`. | Short-circuit `_has_forbidden_origin` on standalone `"argopuro"`. |
| Separate `ORIGIN_REJECTED` (foreign origin) from sold-out Argopuro SKUs. | Raise `OriginRejectedException` when `stock:{sku} == 0` for a canonical `RKB-*` SKU. |
| Enforce `Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`. | Use legacy `ARG-NAT-250` placeholder SKUs or bare `Field(...)`. |

---

## 9. Verification Checklist

- [x] Frontmatter has canonical keys (`status: living`, `version: 1.0.2`, `last_updated`, `verified_commit`) and lists all accepted dossiers.
- [x] `Capability Purpose` is `>= 50` characters without implementation file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Requirements use EARS + RFC 2119 (`<= 500` chars) with matching `#### Scenario:` and `Scenario:` names.
- [x] Implementation verified against `hermes/plugins/_rkb_shared.py` and `hermes/tests/test_rkb_terroir.py`.
