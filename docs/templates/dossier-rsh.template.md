---
dossier_id: "RSH-<slug>"
feature_slug: "<feature-slug>"
status: approved
synthesized_by: "<Lead Agent / Architect>"
date: "YYYY-MM-DD"
---

# Research Dossier: [RSH-slug] — [Topic / Investigation Subject]

> [!NOTE]
> **Dossier Governance: Research Consensus**  
> This document records verified primary evidence and technical consensus resulting from architectural research. Downstream tickets cite this dossier to shield LLM context windows from sprawling exploratory transcripts.

---

## 1. Research Target

### 1.1 Objective & Scope
<!-- Detail the specific technical question, protocol capability, or third-party service under investigation. -->

### 1.2 Hypotheses Evaluated
<!-- List the architectural options or assumptions evaluated during research. -->

---

## 2. Synthesized Technical Consensus

### 2.1 Core Architectural Decisions
<!-- Summarize the definitive consensus reached. Explain what was selected and why alternatives were rejected. -->

### 2.2 Trade-offs & Limitations
<!-- Document operational trade-offs, rate limits, performance latency profiles, or pricing model constraints. -->

---

## 3. Primary Source Citations & API Evidence

Support all technical claims with verifiable citations and concrete snippets:

### 3.1 Primary Sources
- [Specification / RFC](https://example.com/spec)
- [Official SDK / Provider Documentation](https://example.com/docs)

### 3.2 Verified Wire / Runtime Behavior
```json
{
  "endpoint": "https://api.provider.internal/v1/resource",
  "method": "POST",
  "verified_behavior": "Returns 200 OK with deterministic schema",
  "sample_payload": {
    "status": "success",
    "token": "tok_verified"
  }
}
```

---

## 4. Invariant Impact & Constraints

### 4.1 System Invariant Impacts
<!-- List which domain invariants are created, modified, or retired as a result of this consensus. -->

### 4.2 Guardrails for Downstream Tickets
<!-- Define mandatory constraints that implementer subagents must adhere to. -->
- **Constraint 1**: No plain-text secrets in payloads or logs.
- **Constraint 2**: Timeouts must not exceed defined budget (e.g., 5000ms).
