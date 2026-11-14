---
title: "[Feature Name] Living Specification"
feature_slug: "<feature-slug>"
bounded_context: "<bounded-context-slug>"
status: living
version: "1.0.0"
verified_commit: "<git-sha-or-tag>"
last_updated: "YYYY-MM-DD"
---

# Living Spec: [Feature Name]

> [!NOTE]
> **Lifecycle Status: LIVING**  
> This document is the authoritative Single Source of Truth (SSOT) for the as-built architecture and runtime contracts of this feature. Amendments require formal PR review, passing test suites, and updated verification metadata.

---

## 1. Commercial Capability

### 1.1 Capability Summary
<!-- High-level statement of the production capability provided to customers, baristas, or automated systems. -->

### 1.2 User Journeys & Commercial Value
<!-- Trace primary user flows. Reference domain terminology in root GLOSSARY.md. -->

### 1.3 Companion Documents & Domain Context
- **Business Context**: `docs/business-context/<context-slug>.md`
- **Architectural Decision Records**: `docs/adr/ADR-<NNNN>-<slug>.md`

---

## 2. As-Built Invariants

The following invariants are strictly enforced by runtime assertions, database constraints, and automated test suites:

| Invariant ID | Description | Enforcement Mechanism |
| :--- | :--- | :--- |
| `INV-01` | Transactional idempotency across duplicate inbound events. | Redis key lock / Unique constraint |
| `INV-02` | Zero-loss state preservation on egress disconnects. | Ephemeral buffer / Redlock mutex |
| `INV-03` | Strict schema validation at trust boundaries. | Pydantic / Zod runtime validation |

---

## 3. Component Interfaces & Seams

### 3.1 Public Ingress & API Contracts
<!-- Authoritative endpoints, event schemas, and input parameters. -->

```typescript
export interface FeatureCommandContract {
  readonly transactionId: string;
  readonly entityId: string;
  readonly timestamp: string;
  readonly payload: Record<string, unknown>;
}
```

### 3.2 Internal Seams & Topology
<!-- Describe component boundaries and interfaces between orchestrators, co-processors, and stores. -->

```mermaid
graph LR
  Client[Ingress Gateway] -->|Dispatches Command| Service[Domain Service]
  Service -->|Validates Invariants| Store[(State Store / Redis)]
  Service -->|Publishes Notification| Egress[Egress Channel]
```

---

## 4. Automated Test Suite Matrix

The following test suites verify and guard the invariants defined in Section 2:

| Test Suite / Path | Target Scope | Command | Passing Invariant |
| :--- | :--- | :--- | :--- |
| `tests/unit/<feature-slug>.spec.ts` | Unit & Domain Logic | `npm run test:unit` | `INV-02`, `INV-03` |
| `tests/integration/<feature-slug>.test.ts` | End-to-end flow | `npm run test:integration` | `INV-01` |
| `docs/superpowers/plans/verify-<feature-slug>.sh` | Regression harness | `./verify-<feature-slug>.sh` | All Invariants |

---

## 5. Error Handling & Operational Runbooks

### 5.1 Error Taxonomy
| Error Code | HTTP / Wire Code | Trigger Condition | Automated Remediation |
| :--- | :--- | :--- | :--- |
| `ERR_INVALID_PAYLOAD` | 400 Bad Request | Schema validation failure | Return structured error; do not retry |
| `ERR_LOCK_TIMEOUT` | 409 Conflict | Concurrent transaction conflict | Exponential backoff (max 3 retries) |
| `ERR_UPSTREAM_FAILURE` | 503 Unavailable | Co-processor or gateway down | Circuit breaker trip; route to fallback |

### 5.2 Operational Runbook
<!-- Step-by-step diagnostic and remediation guide for on-call engineers. -->
1. **Diagnosis**: Check log streams for error code markers.
2. **Mitigation**: Verify Redis connectivity and tunnel uptime.
3. **Recovery**: Replay dead-letter queue records once upstream recovers.

---

## 6. Provenance & Graduation History

- **Originating Draft Spec**: Graduated from `.scratch/<feature-slug>/spec.draft.md`.
- **Graduated Research Dossiers**:
  - [`dossiers/RSH-<slug>.md`](dossiers/RSH-<slug>.md)
- **Graduated Technical Dossiers**:
  - [`dossiers/TECH-<slug>.md`](dossiers/TECH-<slug>.md)
- **Verification Sign-Off**:
  - Verified Commit SHA: `<git-sha-or-tag>`
  - Sign-off Date: `YYYY-MM-DD`
