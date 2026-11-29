---
title: "<Feature Name> Living Specification"
feature_slug: "<feature-slug>"
target: rkb-chatbot
tier: "<macro | subfeature | atomic_component>"
bounded_context: "<bounded-context-slug>"
component_type: "<service | adapter | workflow | harness>"
status: living
version: "1.0.0"
verified_commit: "<git-sha>"
last_updated: "<YYYY-MM-DD>"
prd_refs: []
approved_dossiers: []
architectural_elements: []
---

# Living Specification: <Feature Name>

> **Lifecycle Status: LIVING**
> Authoritative specification at `docs/specs/<feature-slug>/spec.md` (template source: `.agents/templates/sdd/spec.template.md`).
> Behavioral changes MUST enter through `.scratch/<feature-slug>/spec.draft.md` and graduate via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature <feature-slug> --json`

---

## 1. Purpose, Stakeholders & Scope

### Purpose
<!-- MUST be >= 50 characters. State the verified domain purpose and downstream consumer contract in rkb-chatbot. -->
<Authoritative summary of what `<Feature Name>` guarantees in `rkb-chatbot`, which bounded contexts consume it, and what invariants it upholds.>

### Normative Language (BCP 14)
The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in **BCP 14** (`RFC 2119` and `RFC 8174`) when, and only when, they appear in all capitals, as shown here.

### Stakeholders
| Stakeholder | Role / Interest | Primary Contract Seam |
| :--- | :--- | :--- |
| `WhatsApp End User` | Timely, single-delivery conversational responses | Meta Cloud API Webhook -> Reply |
| `rkb-chatbot Ingress` | Fast-ACK validation and duplicate suppression | `POST /webhook` + Redis CAS |
| `Hermes Runtime` | Stateful LLM turn execution (`rkb_internal`) | Internal job queue / RPC |
| `Platform Operator` | Observability, SLA compliance, safe rollback | Structured logs + health metrics |
| `Security Auditor` | HMAC authenticity and zero secret leakage | Auth middleware + audit logs |

### Scope Boundaries
- **In Scope**:
  - <Primary verified capability 1>
  - <Primary verified capability 2>
  - <Primary verified capability 3>
- **Out of Scope / Delegated**:
  - <Delegated responsibility 1 -> `<sibling-bounded-context>`>
  - <Delegated responsibility 2 -> `<downstream-hermes-worker>`>
  - <Delegated responsibility 3 -> `<external-meta-platform-sla>`>

---

## 2. As-Built Architecture & Interface Contracts

### Runtime Topology (Verified at `<git-sha>`)
```mermaid
flowchart LR
  WA["Meta Cloud API"] -->|"POST /webhook (HMAC)"| Ingress["Fast-ACK Ingress"]
  Ingress -->|"SET NX EX (CAS)"| Redis[("Redis Idempotency")]
  Ingress -->|"Enqueue TurnJob"| Hermes["Hermes rkb_internal"]
  Ingress -->|"HTTP 200 <= 200ms"| WA
```

### State Lifecycle (Idempotency & Dispatch)
```mermaid
stateDiagram-v2
  [*] --> Unclaimed
  Unclaimed --> Leased : "Redis SET NX EX 86400"
  Leased --> Enqueued : "Dispatch to rkb_internal"
  Leased --> Suppressed : "Duplicate wamid (HTTP 200)"
  Enqueued --> [*]
  Suppressed --> [*]
```

### Building Blocks & Interface Registry
| Element / Surface | Architectural Role | Public Contract / Schema | Dossier Reference |
| :--- | :--- | :--- | :--- |
| `<IngressHandler>` | Signature check + Fast-ACK | `POST /webhook` (`AckOutcome`) | `dossiers/TECH-01-<topic>.md` |
| `<IdempotencyStore>` | Single-owner CAS lease | `rkb:idem:<wamid>` (`TTL >= 86400s`) | `dossiers/TECH-01-<topic>.md` |
| `<HermesDispatcher>` | Enqueue turn to `rkb_internal` | `TurnDispatchJob` (`trace_id`, `wamid`) | `dossiers/TECH-02-<topic>.md` |

### Key Decisions & Cross-Cutting Constraints
- **Async Decoupling (Pola A)**: Ingress MUST NOT await LLM completion before acknowledging Meta webhooks (`<= 200 ms` target).
- **Idempotency**: Duplicate deliveries with an existing `rkb:idem:<wamid>` lease MUST return HTTP `200` without re-enqueueing.
- **Trace Propagation**: Every inbound request MUST mint or propagate `trace_id` across Redis keys, Hermes jobs, and logs.
- **Fail-Closed Dependencies**: If Redis is unavailable, ingress MUST return HTTP `503` so Meta retries with backoff rather than risking duplicate LLM turns.

> **rkb-chatbot Worked Interface Contract (Pola A + Hermes `rkb_internal`)**:
> ```ts
> export interface TurnDispatchJob {
>   jobId: string;
>   traceId: string;
>   tenantId: string;
>   wamid: string;
>   receivedAtIso: string;
> }
>
> export type AckOutcome =
>   | { status: "accepted"; jobId: string; traceId: string }
>   | { status: "duplicate"; existingTraceId: string }
>   | { status: "rejected"; code: "AUTH_INVALID_SIG" | "PAYLOAD_LIMIT_EXCEED" };
> ```

---

## 3. Functional Requirements, Behavioral Scenarios & Quality SLAs

### Normative Invariants
1. **INV-01 (Boundary Integrity)**: Ingress MUST verify `X-Hub-Signature-256` before parsing or mutating state.
2. **INV-02 (Single-Flight Dispatch)**: At most one `TurnDispatchJob` SHALL be enqueued per unique `wamid` within the lease window.
3. **INV-SDD-06 (Two-Phase Governance)**: Phase 1 `issues/` and accepted `TECH-XXX` dossiers strictly precede Phase 2 `tickets/`.

### Functional Requirements (EARS + Gherkin)

<!--
  CRITICAL markdown.ts COMPATIBILITY:
  1. Every `#### Scenario: <Name>` MUST match its nested `Scenario: <Name>` verbatim.
  2. NEVER use the word "Removed" in any H1, H2, or H3 heading in this file.
-->

### Requirement: REQ-01 Fast-ACK Webhook Acknowledgment
When a valid Meta webhook payload arrives at `POST /webhook`, the ingress service SHALL verify its HMAC signature, acquire an idempotency lease, enqueue a `TurnDispatchJob`, and return HTTP `200` within `<= 200 ms`.

#### Scenario: Valid webhook acquires Redis CAS lease and returns Fast-ACK
```gherkin
@REQ-01 @L2
Scenario: Valid webhook acquires Redis CAS lease and returns Fast-ACK
  Given the ingress service is initialized with a reachable Redis store
  And a signed Meta webhook payload with unique wamid "wamid.abc123"
  When POST /webhook receives the payload
  Then the response status is 200
  And Redis holds key "rkb:idem:wamid.abc123" with TTL >= 86400
  And exactly 1 TurnDispatchJob is enqueued to Hermes rkb_internal
```

### Requirement: REQ-02 Idempotent Duplicate Suppression
If an inbound webhook carries a `wamid` whose Redis CAS lease already exists, then the ingress service SHALL return HTTP `200` immediately without enqueueing a duplicate `TurnDispatchJob`.

#### Scenario: Duplicate webhook delivery suppresses second Hermes dispatch
```gherkin
@REQ-02 @L2
Scenario: Duplicate webhook delivery suppresses second Hermes dispatch
  Given Redis already holds an active lease for "wamid.abc123"
  When POST /webhook receives a retry for "wamid.abc123"
  Then the response status is 200
  And 0 additional TurnDispatchJob records are enqueued to Hermes rkb_internal
```

### Requirement: REQ-03 Invalid Signature Rejection
If `X-Hub-Signature-256` is missing or fails constant-time HMAC verification, then the ingress service SHALL reject the request with HTTP `401` and perform zero Redis or Hermes mutations.

#### Scenario: Invalid HMAC signature is rejected before state mutation
```gherkin
@REQ-03 @L1
Scenario: Invalid HMAC signature is rejected before state mutation
  Given an inbound webhook payload with an invalid X-Hub-Signature-256 header
  When POST /webhook processes the request
  Then the response status is 401
  And no Redis idempotency key is written
  And no job is dispatched to Hermes rkb_internal
```

### Requirement: REQ-04 Boundary Validation & Degraded Dependency Handling
If an inbound payload exceeds size limits or Redis is unreachable, then the ingress service SHALL return the deterministic error status without dispatching partial work.

#### Scenario: Parameterized boundary and dependency failure matrix
```gherkin
@REQ-04 @L2
Scenario Outline: Parameterized boundary and dependency failure matrix
  Given the ingress runtime is in state "<runtime_state>"
  When POST /webhook receives a "<payload_type>" request
  Then the response status is <http_status>
  And the error code is "<error_code>"
  And 0 TurnDispatchJob records are enqueued to Hermes rkb_internal

  Examples:
    | runtime_state     | payload_type      | http_status | error_code           |
    | healthy           | oversized_body    | 413         | PAYLOAD_LIMIT_EXCEED |
    | healthy           | malformed_json    | 400         | INVALID_JSON_BODY    |
    | redis_unreachable | valid_signed_body | 503         | IDEMPOTENCY_UNAVAIL  |
```

### ISO 25010 Quality Scenarios & SLAs
| Quality Characteristic | Sub-Characteristic | Target Metric / SLA | Measurement Seam |
| :--- | :--- | :--- | :--- |
| Performance Efficiency | Time Behaviour | `POST /webhook` `p99 <= 200 ms` | HTTP ingress benchmark (`L3`) |
| Reliability | Fault Tolerance | `0` double-dispatches under concurrent retries | Redis CAS concurrency suite (`L2`) |
| Security | Authenticity | `100%` invalid HMAC signatures rejected (`401`) | Ingress auth contract test (`L1`) |
| Maintainability | Testability | `100%` of `REQ-NN` mapped in RTM | SDD `validate` + `test` (`L0`) |

---

## 4. Bidirectional Requirements Traceability Matrix (RTM)

| Req ID | Upstream | Element / Dossier | Ticket(s) | Verification Seam (`L0–L4`) | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `REQ-01` | `PRD.md#fast-ack` | `dossiers/TECH-01-fast-ack.md` | `RKB-101` | `L2` Integration (`tests/webhook.test.ts`) | Verified |
| `REQ-02` | `PRD.md#idempotency` | `dossiers/TECH-01-fast-ack.md` | `RKB-102` | `L2` Concurrency (`tests/idempotency.test.ts`) | Verified |
| `REQ-03` | `PRD.md#security` | `dossiers/TECH-01-fast-ack.md` | `RKB-103` | `L1` Contract (`tests/hmac.test.ts`) | Verified |
| `REQ-04` | `PRD.md#resilience` | `dossiers/TECH-02-hermes-dispatch.md` | `RKB-104` | `L2` Fault Injection (`tests/degraded.test.ts`) | Verified |

### Traceability Rules
- **Forward Trace**: Every `PRD.md` requirement or `spec.draft.md` `REQ-NNN` MUST map to >= 1 `TECH-XXX` dossier, >= 1 Phase 2 ticket, and >= 1 `L0–L4` test seam.
- **Backward Trace**: Every implemented test suite in `L1–L3` MUST reference its governing `REQ-NN` tag (`@REQ-01`, `@REQ-02`) so orphan tests are detected.
- **Zero Orphan Scenarios**: Every Gherkin `Scenario:` in `spec.draft.md` MUST survive into Section 3 of `spec.md` unless explicitly retired in the draft's delta section.

---

## 5. Verification Seams, Deviations & Target Advisories

- **Verification Command**: `bun test tests/`

### Verification Pyramid (`L0–L4`)
| Level | Scope | Execution Command / Mechanism | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Schema, SDD, & lint checks | `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` | Mandatory |
| `L1` | Unit & pure contract guards | `bun test tests/unit/` | Mandatory |
| `L2` | Public seam + Redis/Hermes mock | `bun test tests/integration/` | Mandatory |
| `L3` | Latency & concurrency benchmark | `bun test tests/perf/` | Release gate |
| `L4` | Staging smoke / synthetic WA | `bun run scripts/smoke-webhook.ts` | Post-deploy |

### Seam Verification Rules
- **Public-Seam Only**: Assertions MUST target public HTTP, queue, or CLI contracts; never couple tests to private helper internals.
- **Deterministic Fixtures**: `L1` and `L2` suites MUST run offline with deterministic clocks, secrets, and Redis/Hermes test doubles.
- **Scenario Parity**: Every `L2` test file MUST map 1:1 to a `@REQ-NN` tag in Section 3.

### As-Built Deviations & Target Advisories
- **Deviations from Draft**:
  - <Record any intentional variance between `spec.draft.md` and the verified implementation, or `None.`>
- **Target Advisories**:
  - **Redis Eviction Policy**: Redis MUST run with `maxmemory-policy noeviction` so `rkb:idem:*` CAS keys are never evicted before `86400s`.
  - **Hermes Queue Backpressure**: Monitor `rkb_internal` queue depth; scale worker concurrency before `p99` enqueue latency exceeds `50 ms`.
  - **Secret Rotation**: Support dual-secret `X-Hub-Signature-256` verification window during Meta App Secret rotation.

---

## 6. Operations, Glossary & Revision History

### Runbook, Telemetry & Rollback
- **Key Metrics**:
  - `rkb_webhook_ack_duration_ms` (histogram; alert if `p99 > 200 ms` for 5m)
  - `rkb_idem_cas_hits_total` (counter; tracks duplicate suppression rate)
  - `rkb_hermes_dispatch_errors_total` (counter; alert on any sustained non-zero rate)
- **Degraded Mode**:
  - If Redis is unreachable, return HTTP `503` so Meta retries with exponential backoff rather than risking duplicate LLM turns.
  - If Hermes `rkb_internal` queue is saturated, shed non-critical telemetry before dropping ingress ACKs.
- **Incident Triage Steps**:
  1. Filter structured logs by `trace_id` or `wamid` to inspect `AckOutcome` and CAS lease status.
  2. Verify Redis `maxmemory-policy` is `noeviction` and connection pool saturation is below 80%.
  3. Inspect Hermes `rkb_internal` dead-letter queue for poison payloads.
- **Rollback**:
  - Revert deployment to previous `<verified_commit>`; Redis `rkb:idem:*` keys expire naturally after `86400s`.
  - Run `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` if rollback alters spec state.

### Domain Glossary
| Term | Definition |
| :--- | :--- |
| `Pola A Fast-ACK` | Ingress pattern that acknowledges Meta webhooks in `<= 200 ms` while offloading LLM work to Hermes. |
| `wamid` | Unique WhatsApp Cloud API message identifier used as the Redis CAS idempotency key. |
| `rkb_internal` | Internal Hermes worker queue/namespace receiving validated `TurnDispatchJob` payloads. |
| `Redis CAS` | Compare-And-Set atomic lease (`SET key val NX EX ttl`) guaranteeing single-flight turn dispatch. |
| `trace_id` | Correlation identifier propagated from webhook ingress through Redis, Hermes, and logs. |

### Revision History
| Version | Date | Commit | Summary of Change |
| :--- | :--- | :--- | :--- |
| `1.0.0` | `<YYYY-MM-DD>` | `<git-sha>` | Initial living specification graduated from `spec.draft.md`. |
| `1.0.1` | `<YYYY-MM-DD>` | `<git-sha>` | `<Example patch: Added REQ-04 fault-injection matrix and telemetry alerts.>` |

---

## 7. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Living Spec) | `DON'T` (Anti-Pattern / Parser Breakage) |
| :--- | :--- |
| Keep `#### Scenario: <Name>` and nested `Scenario: <Name>` identical. | Alter the Gherkin `Scenario:` title (causes duplicate scenario extraction). |
| Keep H1–H3 headings free of the word "Removed". | Use "Removed" in any H1–H3 heading (triggers `isRemovedSection` in `markdown.ts`). |
| Include `- **Verification Command**: \`...\`` in Section 5. | Omit the verification command line needed by graduation guards. |
| Pin `verified_commit`, Mermaid topology, and RTM rows to real seams. | Leave unverified draft speculation or raw `spec.draft.md` delta headings. |
| Use `bun run .agents/scripts/sdd/cli.ts ...` for all SDD CLI commands. | Reference external harness binaries or non-existent local paths. |

---

## 8. Pre-Graduation Self-Check Checklist

Before graduating `.scratch/<feature-slug>/spec.draft.md` to `docs/specs/<feature-slug>/spec.md`:
- [ ] Frontmatter has `<= 15` lines, `status: living`, `target: rkb-chatbot`, and populated `verified_commit`.
- [ ] Section 1 `Purpose` is `>= 50` chars and includes BCP 14 (`RFC 2119` & `RFC 8174`) reference.
- [ ] Section 2 includes a commit-pinned Mermaid topology diagram and Building Blocks table linking `TECH-XXX` dossiers.
- [ ] Every `#### Scenario: <Name>` matches its nested `Scenario: <Name>` verbatim.
- [ ] Zero H1–H3 headings contain the word "Removed" (`markdown.ts` compatibility).
- [ ] Every `REQ-NN` in Section 3 appears in Section 4 RTM with a verified `L0–L4` seam.
- [ ] `- **Verification Command**: \`...\`` is present in Section 5 and passes cleanly.
- [ ] Section 6 contains runbook metrics, degraded-mode behavior, rollback steps, glossary, and revision history.
- [ ] Zero references to external harness binaries or non-target paths; all SDD commands use `bun run .agents/scripts/sdd/cli.ts ...`.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` passes with zero errors.
