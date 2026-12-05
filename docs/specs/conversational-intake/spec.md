---
title: Conversational Intake Grind Size & Confirmation Draft Specification
feature_slug: conversational-intake
target: rkb-chatbot
tier: subfeature
bounded_context: ConversationalIntake
prd_ref: "PRD.md#us-02"
approved_dossiers:
  - TECH-031-grind-size-first-class-intake.md
status: living
author: architect
created_date: 2026-12-05
updated_date: 2026-12-05
version: 1.0.4
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-05
---
# Living Spec: Conversational Intake Grind Size & Confirmation

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/conversational-intake/spec.draft.md`
> Graduates to `docs/specs/conversational-intake/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature conversational-intake --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Elevate `grind_size` to a first-class `order_draft` attribute equal to `sku` and `tier`/weight, and enforce `brewing_method_confirmed` before checkout when ground coffee (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) is selected.

### Problem Statement
- **Trigger**: A customer orders roasted coffee and specifies or omits a grind preference (`Whole Bean`, `Giling Kasar`, `Giling Sedang`, `Giling Halus`).
- **Current Behavior**: `hermes/SOUL.md:50` extracts `{ sku, tier, customer_name, customer_email, shipping_address, confirmed }` without `grind_size` or `brewing_method_confirmed`, and `WF-02` does not gate checkout on grind selection/confirmation.
- **Impact**: Roasted beans can be sent to checkout without knowing whether to ship whole bean or grind, risking irreversible grinding mistakes.

### Proposed Solution
Update `hermes/SOUL.md` `order_draft` schema and prompt contract to require `grind_size` and `brewing_method_confirmed` (resetting `brewing_method_confirmed` to `false` whenever `grind_size` changes), and enforce `grind_size` + `brewing_method_confirmed` validation in `workflows/wf02-intake.json` before checkout dispatch.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): First-Class `grind_size` & `brewing_method_confirmed` in `order_draft`
- **Actor**: `Telegram End User` / `Hermes` / `WF-02`
- **Why this priority**: Prevents unconfirmed or missing grind specifications from reaching `WF-07` checkout.
- **Independent Test**: `pytest hermes/tests/test_wire_integration.py` and `bun test workflows/tests/intake.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** a customer selects `RKB-ARG-CIKAS` `200g` and `Giling Sedang`, **When** Hermes emits `order_draft`, **Then** `grind_size: "Giling Sedang"` is populated and `brewing_method_confirmed` is `false` until the customer confirms their brewing method / irreversible grind choice.
  2. **Given** `brewing_method_confirmed: true` for `Giling Sedang`, **When** the customer changes `grind_size` to `Giling Halus`, **Then** `brewing_method_confirmed` resets to `false`.
  3. **Given** `grind_size: "Whole Bean"`, **When** checkout is confirmed, **Then** `WF-02` allows checkout without requiring irreversible-grind confirmation.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] First-Class `grind_size` & Irreversibility Gate in `SOUL.md` & `WF-02`
`hermes/SOUL.md` `order_draft` SHALL include `grind_size` (`Whole Bean | Giling Kasar | Giling Sedang | Giling Halus`) and `brewing_method_confirmed` (boolean, resetting to `false` when `grind_size` changes), and `WF-02` SHALL block checkout dispatch when `grind_size` is missing or when ground coffee has `brewing_method_confirmed !== true`.

```gherkin
Scenario: Ground coffee order requires brewing_method_confirmed before checkout
  Given order_draft has sku "RKB-ARG-CIKAS", tier "200g", and grind_size "Giling Sedang"
  When brewing_method_confirmed is false
  Then WF-02 does not dispatch WF-07 checkout
  And prompts for brewing method / grind confirmation
```
