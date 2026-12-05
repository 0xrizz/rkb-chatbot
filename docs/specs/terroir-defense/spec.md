---
title: Terroir Defense Hardening Draft Specification
feature_slug: terroir-defense
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-07"
approved_dossiers:
  - TECH-030-terroir-exempt-and-ban-tokens.md
status: living
author: architect
created_date: 2026-12-05
updated_date: 2026-12-05
version: 1.0.2
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-05
---
# Living Spec: Terroir Defense Hardening

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/terroir-defense/spec.draft.md`
> Graduates to `docs/specs/terroir-defense/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature terroir-defense --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Eliminate mixed-prompt origin bypasses and close missing external-origin ban coverage in the terroir defense plugin so every message mentioning non-Argopuro Indonesian or international coffee origins is rejected fail-closed before LLM inference.

### Problem Statement
- **Trigger**: A user sends a mixed prompt containing both an Argopuro term and a forbidden origin (e.g., `"Ada Gayo? Saya juga suka Argopuro"`), or asks for `Ethiopia` or `Java Preanger`.
- **Current Behavior**: `_EXEMPT_RE` short-circuits `_has_forbidden_origin` to `False` whenever `argopuro`, `rengganis`, `cikasur`, or `banjarsengon` appears anywhere in the text, and `FORBIDDEN_ORIGINS` lacks `ethiopia` and `java\s+preanger`.
- **Impact**: External origins bypass `pre_llm_call` (`ORIGIN_REJECTED`) and reach the LLM, violating RKB's strict single-origin Argopuro guardrail.

### Proposed Solution
Replace the blanket `_EXEMPT_RE` short-circuit with a phrase-scoped `"java rengganis"` exemption (since bare `"java"` is already excluded from `FORBIDDEN_ORIGINS`), and add `r"\bethiopia\b"` and `r"\bjava\s+preanger\b"` to `FORBIDDEN_ORIGINS`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Mixed-Prompt Origin Rejection & Phrase-Scoped Exemption
- **Actor**: `Hermes rkb_terroir Plugin`
- **Why this priority**: Prevents trivial jailbreaks where users append `"Argopuro"` to an external origin query.
- **Independent Test**: `pytest hermes/tests/test_rkb_terroir.py`.
- **Acceptance Scenarios**:
  1. **Given** a prompt `"Ada Gayo? Saya juga suka Argopuro"`, **When** `rkb_terroir` `pre_llm_call` inspects it, **Then** it rejects with `ORIGIN_REJECTED`.
  2. **Given** a prompt `"Ada Java Rengganis?"`, **When** `rkb_terroir` `pre_llm_call` inspects it, **Then** it allows the turn (`Java Rengganis` is an Argopuro alias).
  3. **Given** a prompt asking for `"Ethiopia"` or `"Java Preanger"`, **When** `rkb_terroir` `pre_llm_call` inspects it, **Then** it rejects with `ORIGIN_REJECTED`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Phrase-Scoped Exemption & Complete Ban Tokens
`rkb_terroir` SHALL NOT short-circuit `_has_forbidden_origin` on standalone `argopuro`/`rengganis`/`cikasur`/`banjarsengon` tokens; it SHALL exempt only the phrase `"java rengganis"` and SHALL include `r"\bethiopia\b"` and `r"\bjava\s+preanger\b"` in `FORBIDDEN_ORIGINS`.

```gherkin
Scenario: Mixed prompt with Argopuro and Gayo is rejected fail-closed
  Given rkb_terroir enforces phrase-scoped exemption
  When a user sends "Ada Gayo? Saya juga suka Argopuro"
  Then pre_llm_call returns ORIGIN_REJECTED
```
