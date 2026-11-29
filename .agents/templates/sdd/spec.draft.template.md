---
title: "<Feature Name> Draft Specification"
feature_slug: "<feature-slug>"
target: rkb-chatbot
tier: "<macro | subfeature | atomic_component>"
bounded_context: "<bounded-context-slug>"
prd_ref: "PRD.md#<section-anchor>"
approved_dossiers: []
status: draft
author: "<Author Name / Agent>"
created_date: "<YYYY-MM-DD>"
updated_date: "<YYYY-MM-DD>"
---

# Draft Spec: <Feature Name>

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/<feature-slug>/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/<feature-slug>/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature <feature-slug> --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
<!-- MUST be >= 50 characters. State what capability this feature introduces or modifies for rkb-chatbot. -->
<Describe the end-user or system capability in 2-4 concrete sentences without referencing implementation file paths.>

### Problem Statement
- **Trigger**: <What event, webhook, user action, or operational failure exposes the gap?>
- **Current Behavior**: <What happens today in rkb-chatbot?>
- **Impact**: <Who is affected (WA user, Admin, Operator, Downstream Hermes/LLM) and what breaks (timeouts, duplicate replies, lost state)?>

### Proposed Solution
<Describe the observable behavioral change from the outside in: inputs, state transitions, external side effects, and failure boundaries.>

> **rkb-chatbot Worked Mini-Example (Pola A Fast-ACK Ingress)**:
> - **Capability Purpose**: Decouple WhatsApp Cloud API webhook acknowledgment from downstream LLM turn execution so Meta never retries due to 5-second webhook timeouts.
> - **Problem Statement**: Synchronous LLM calls exceed Meta's webhook SLA, triggering duplicate deliveries and double-billed replies.
> - **Proposed Solution**: Ingress validates HMAC-SHA256, acquires a Redis CAS idempotency lease, enqueues a turn job to Hermes (`rkb_internal`), and returns HTTP `200 OK` within `<= 200 ms`.

---

## 2. User Scenarios & Priorities

<!-- Order stories by priority (P1 = critical MVP slice, P2 = high-value follow-up, P3 = hardening/nice-to-have). -->

### Story 1 (P1): <Primary User or System Flow>
- **Actor**: `<WA End User | Admin Operator | Webhook Ingress | Hermes Worker>`
- **Why this priority**: <Explain why P1 cannot be deferred and what core risk it eliminates.>
- **Independent Test**: <Describe how this story can be verified standalone at a public seam without P2/P3.>
- **Acceptance Scenarios**:
  1. **Given** <precondition>, **When** <public trigger>, **Then** <observable outcome>.
  2. **Given** <duplicate or boundary condition>, **When** <trigger>, **Then** <idempotent or safe outcome>.
  3. **Given** <auth or schema failure>, **When** <trigger>, **Then** <fail-closed rejection without side effects>.

### Story 2 (P2): <Secondary Flow or Recovery Path>
- **Actor**: `<Actor>`
- **Why this priority**: <Why P2 depends on or extends P1.>
- **Independent Test**: <How to test P2 independently using fixtures or contract mocks.>
- **Acceptance Scenarios**:
  1. **Given** <precondition>, **When** <trigger>, **Then** <observable outcome>.
  2. **Given** <transient dependency failure>, **When** <retry occurs>, **Then** <bounded recovery outcome>.

### Story 3 (P3): <Observability, Audit, or Graceful Degradation>
- **Actor**: `<Operator | Telemetry Consumer>`
- **Why this priority**: <Operational visibility or edge hardening.>
- **Independent Test**: <How to verify logs, metrics, or fallback behavior.>
- **Acceptance Scenarios**:
  1. **Given** <degraded dependency>, **When** <trigger>, **Then** <bounded fallback outcome>.
  2. **Given** <completed turn>, **When** <telemetry is emitted>, **Then** <`trace_id` and latency metrics are recorded>.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**:
  - How duplicate `wamid` / `message_id` retries are absorbed without re-running side effects.
  - How out-of-order status webhooks (e.g., `read` arriving before `delivered`) are ignored or reconciled.
- **Dependency Unavailability**:
  - Behavior when Redis is unreachable (fail closed with `503` vs degrade; never double-dispatch).
  - Behavior when Postgres or Hermes `rkb_internal` is unreachable or times out.
- **Malformed or Oversized Payload**:
  - Rejection HTTP status (`400` / `401` / `413`), structured error shape, and zero partial state mutation.
- **Concurrency & Race Conditions**:
  - Simultaneous webhook retries hitting different worker instances for the same `wamid`.
  - Lease expiry edge case if downstream processing exceeds the Redis CAS TTL.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

<!--
  Use EARS sentence patterns + RFC 2119 keywords (SHALL, MUST, SHALL NOT, SHOULD).
  Keep each requirement statement <= 500 characters.
  EARS Patterns:
    - Ubiquitous:   "The <system> SHALL <response>."
    - Event-Driven: "When <trigger>, the <system> SHALL <response>."
    - State-Driven: "While <state>, the <system> SHALL <response>."
    - Unwanted:     "If <unwanted condition>, then the <system> SHALL <mitigation>."
    - Optional:     "Where <feature flag/config>, the <system> SHALL <response>."
  CRITICAL: Every `#### Scenario: <Name>` heading MUST match its nested `Scenario: <Name>` line verbatim.
-->

## ADDED Requirements

### Requirement: [REQ-001] <Short Normative Title>
When `<observable trigger>`, the `<bounded context / service>` SHALL `<observable behavior>` within `<latency/bound>`.

#### Scenario: <Observable behavior name>
```gherkin
Background:
  Given the rkb-chatbot runtime is initialized with valid configuration
  And the Redis idempotency store is reachable

Scenario: <Observable behavior name>
  Given <precondition>
  When <trigger or public interface call>
  Then <expected observable outcome>
  And <state invariant holds>
```

### Requirement: [REQ-002] <Parameterized Boundary Matrix>
If `<unwanted condition or invalid input>`, then the `<bounded context / service>` SHALL `<reject or degrade safely>` without mutating persisted state.

#### Scenario: <Parameterized rejection matrix>
```gherkin
Scenario Outline: <Parameterized rejection matrix>
  Given an inbound request with "<condition>"
  When the public ingress seam processes the request
  Then the response status is <http_status>
  And the error code is "<error_code>"
  And no job is dispatched to Hermes

  Examples:
    | condition            | http_status | error_code          |
    | invalid_hmac         | 401         | AUTH_INVALID_SIG    |
    | duplicate_message_id | 200         | IDEMPOTENT_REPLAY   |
    | payload_too_large    | 413         | PAYLOAD_LIMIT_EXCEED|
```

> **rkb-chatbot Worked Mini-Example (Redis CAS + Hermes Dispatch)**:
> - **Requirement [REQ-101]**: When a verified Meta webhook delivers `wamid`, the ingress service SHALL execute `SET rkb:idem:<wamid> <trace_id> NX EX 86400` and dispatch to Hermes `rkb_internal` only if the CAS lock is acquired.
>
> ```gherkin
> Scenario: Concurrent duplicate webhook delivery acquires single CAS lease
>   Given two concurrent POST /webhook requests with identical wamid "wamid.xyz789"
>   When both requests reach the ingress service simultaneously
>   Then exactly one request acquires Redis key "rkb:idem:wamid.xyz789"
>   And exactly one TurnDispatchJob is enqueued to Hermes rkb_internal
>   And both requests return HTTP 200
> ```

## MODIFIED Requirements

### Requirement: [REQ-003] <Modified Existing Behavior Title>
<!-- State the full updated EARS requirement replacing the prior behavior. -->
While `<system state>`, the `<bounded context>` SHALL `<updated observable behavior>` instead of `<legacy behavior>`.

#### Scenario: <Updated behavior scenario name>
```gherkin
Scenario: <Updated behavior scenario name>
  Given <precondition under new contract>
  When <trigger>
  Then <new observable outcome>
```

## REMOVED Requirements
<!--
  Only list requirements retired by this feature.
  NOTE: If no requirements are removed, replace this section body with "None."
  and remove placeholder blocks before graduation.
-->

### Requirement: [REQ-004] <Retired Behavior Title>
- **Reason**: <Why this capability is obsolete, unsafe, or superseded.>
- **Migration**: <How existing callers, configs, or stored keys transition safely.>

## RENAMED Requirements
- **FROM**: `[REQ-OLD] <Previous Requirement Name>` -> **TO**: `[REQ-NEW] <New Requirement Name>` (<reason for rename>)

---

## 4. Key Entities & State Invariants

<!-- Keep entities technology-agnostic at the domain level; bind concrete schemas in dossiers/TECH-XXX.md. -->

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `<EntityA>` | `<natural_or_uuid_key>` | `pending -> active -> completed \| failed` | `<e.g., Terminal states are immutable>` |
| `<EntityB>` | `<composite_key>` | `acquired -> released \| expired` | `<e.g., TTL > 0 and single-owner CAS>` |

### State Transition Guardrails
- **Monotonic Transitions**: Terminal states (`completed`, `failed`, `dead_letter`) SHALL NOT transition back to `pending` or `running`.
- **Ownership & Leases**: Every distributed lock or CAS lease MUST declare an explicit TTL and a deterministic owner token (`trace_id`).
- **Auditability**: Every state transition crossing a bounded context MUST emit a structured event with `trace_id` and `timestamp`.

> **rkb-chatbot Worked Mini-Example**:
> - `IdempotencyLease` (`rkb:idem:<wamid>`):
>   - States: `unclaimed -> leased -> acked | expired`
>   - Invariant: TTL MUST be `>= 86400s`; a leased `wamid` SHALL NOT trigger a second `rkb_internal` turn.
> - `TurnDispatchJob` (`job_id`):
>   - States: `queued -> running -> delivered | dead_letter`
>   - Invariant: Every `queued` job MUST carry `trace_id`, `tenant_id`, and `wamid`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Webhook Fast-ACK latency (`p99`) | `<= 200 ms` | Contract + load benchmark |
| `SC-002` | Duplicate delivery suppression | `100%` (0 double-dispatches) | Concurrency integration test |
| `SC-003` | Scenario & requirement pass rate | `100%` of `REQ-NNN` covered | `bun test` at public seams |
| `SC-004` | Structured error & trace propagation | `100%` requests carry `trace_id` | Log assertion in contract suite |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-01-<topic>.md` — <summary of architectural decision>
- **Bounded Surfaces Modified**:
  - `<module-or-bounded-context-1>`: <responsibility and public contract boundary>
  - `<module-or-bounded-context-2>`: <responsibility and public contract boundary>
  - Omit raw implementation code and internal helper names from prose; keep exact `scope_paths` in Phase 2 `tickets/`.
- **Cross-Boundary Interactions**:
  - Ingress -> State Store: <e.g., Redis atomic CAS with explicit TTL and key namespace>
  - Ingress -> Async Worker: <e.g., Hermes `rkb_internal` payload envelope with `trace_id`>
- **Public-Seam Testing Decisions**:
  - Test **external behavior** at public seams only (HTTP ingress, queue consumer boundary, CLI entrypoint); avoid asserting private helper internals.
  - Aim for one primary public-seam test suite per user story priority (`P1`, `P2`, `P3`).
  - **Prior Art**: `<existing test file or harness pattern in target repo>`.

**Prototype Snippet Predicate**:
**If** a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, Zod/TypeScript type shape, or Redis Lua CAS script) -> inline only the decision-rich snippet below and note its prototype origin. Do NOT paste a full working demo.

```ts
// Example decision-rich type shape (trim to contract essentials)
export type AckOutcome =
  | { status: "accepted"; jobId: string; traceId: string }
  | { status: "duplicate"; existingTraceId: string }
  | { status: "rejected"; code: "AUTH_INVALID_SIG" | "PAYLOAD_LIMIT_EXCEED" };

export interface TurnDispatchJob {
  jobId: string;
  traceId: string;
  tenantId: string;
  wamid: string;
  receivedAtIso: string;
}
```

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- <Assumption 1: e.g., Meta webhook signatures use `X-Hub-Signature-256` with the configured app secret.>
- <Assumption 2: Redis supports atomic `SET key val NX EX ttl` across single-primary or cluster hash-tag.>

### Open Clarifications (Strictly <= 3 Markers)
<!--
  Cap at <= 3 `[NEEDS CLARIFICATION: ...]` markers.
  All markers MUST be resolved in Phase 1 `issues/` + `dossiers/TECH-XXX.md` before Phase 2 `tickets/` begin.
-->
1. `[NEEDS CLARIFICATION: <Specific ambiguous behavior, threshold, or fallback rule?>]`
2. `[NEEDS CLARIFICATION: <Optional second open question, or remove if resolved>]`
3. `[NEEDS CLARIFICATION: <Optional third open question, or remove if resolved>]`

### Out of Scope
- <Explicit capability excluded from this draft and deferred to a sibling feature or future PRD phase.>
- <Non-goal 1: e.g., Multi-region active-active Redis replication.>
- <Non-goal 2: e.g., Synchronous streaming replies inside the Meta webhook handler.>

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Write requirements using EARS triggers + RFC 2119 `SHALL`/`MUST` (`<= 500` chars). | Write vague prose like "The system should handle webhooks fast and reliably." |
| Match `#### Scenario: <Name>` and nested `Scenario: <Name>` verbatim. | Rename the Gherkin `Scenario:` line or omit the `#### Scenario:` heading. |
| Keep `[NEEDS CLARIFICATION: ...]` to `<= 3` concrete, answerable questions. | Leave open-ended TBD placeholders or 10+ unresolved design questions. |
| Reference `dossiers/TECH-XXX-*.md` and test at public seams. | Paste raw implementation files or couple tests to private helper methods. |
| Use `bun run .agents/scripts/sdd/cli.ts ...` for all SDD CLI commands. | Reference external harness binaries or non-existent local paths. |

---

## 9. Pre-Validation Self-Check Checklist

Before creating Phase 2 `tickets/` or running graduation, verify every item:
- [ ] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`, and `approved_dossiers` populated once Phase 1 resolves.
- [ ] `Capability Purpose` is `>= 50` characters and describes observable behavior without raw file paths.
- [ ] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [ ] Every requirement uses EARS + RFC 2119 (`SHALL`/`MUST`), is `<= 500` characters, and has >= 1 Gherkin scenario.
- [ ] Every `#### Scenario: <Name>` matches its nested ` ```gherkin ` `Scenario: <Name>` verbatim.
- [ ] `Key Entities & State Invariants` and `Success Criteria (SC-NNN)` are populated with measurable thresholds.
- [ ] `[NEEDS CLARIFICATION: ...]` count is `<= 3` (and `0` before Phase 2 implementation begins).
- [ ] Zero references to external harness binaries or non-target paths; all SDD commands use `bun run .agents/scripts/sdd/cli.ts ...`.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` passes with zero errors.
- [ ] `bun run .agents/scripts/sdd/cli.ts frontier --feature <feature-slug> --json` confirms Phase 1 `issues/` are resolved before Phase 2 `tickets/` start.
