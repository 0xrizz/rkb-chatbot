---
title: Brewing Consultation SCA Guide Alignment Draft Specification
feature_slug: brewing-consultation
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-03"
approved_dossiers:
  - TECH-032-brewing-guides-sca-alignment.md
status: living
author: architect
created_date: 2026-12-05
updated_date: 2026-12-05
version: 1.0.2
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-05
---
# Living Spec: Brewing Consultation SCA Guide Alignment

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/brewing-consultation/spec.draft.md`
> Graduates to `docs/specs/brewing-consultation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature brewing-consultation --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Align `hermes/knowledge/brewing-guides.md` with the normative SCA brewing parameters in the `brewing-consultation` living spec so V60 brew time (`2:15-2:30`) and Aeropress ratio (`1:14.3`) match `rkb_search_wiki` consultation answers.

### Problem Statement
- **Trigger**: A user asks Hermes for V60 brew time or Aeropress brew ratio via `rkb_search_wiki`.
- **Current Behavior**: `hermes/knowledge/brewing-guides.md:17, 54` lists V60 brew time as `2:30-2:45` and omits the Aeropress `1:14.3` ratio.
- **Impact**: Barista advice served from `wiki.db` drifts from the `brewing-consultation` specification.

### Proposed Solution
Update `hermes/knowledge/brewing-guides.md` to specify V60 brew time `2:15-2:30` and Aeropress ratio `1:14.3` and verify via `hermes/tests/test_rkb_wiki.py`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): SCA-Aligned V60 & Aeropress Parameters in `wiki.db`
- **Actor**: `Hermes rkb_wiki Plugin`
- **Why this priority**: Ensures deterministic parity between `brewing-consultation` spec and `hermes/knowledge/brewing-guides.md`.
- **Independent Test**: `pytest hermes/tests/test_rkb_wiki.py`.
- **Acceptance Scenarios**:
  1. **Given** `hermes/knowledge/brewing-guides.md` is indexed, **When** `rkb_search_wiki` queries V60 or Aeropress, **Then** V60 brew time is `2:15-2:30` and Aeropress ratio is `1:14.3`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] SCA V60 & Aeropress Parameter Parity
`hermes/knowledge/brewing-guides.md` SHALL specify V60 brew time `2:15-2:30` and Aeropress ratio `1:14.3`.

```gherkin
Scenario: Brewing guides match SCA V60 brew time and Aeropress ratio
  Given hermes/knowledge/brewing-guides.md is updated
  When test_rkb_wiki.py queries V60 and Aeropress guidance
  Then V60 brew time is "2:15-2:30"
  And Aeropress ratio is "1:14.3"
```
