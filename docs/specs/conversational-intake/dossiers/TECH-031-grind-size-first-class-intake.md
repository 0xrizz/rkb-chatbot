---
id: TECH-031
title: "First-Class grind_size & brewing_method_confirmed Intake Gate"
category: technical-spec
status: accepted
domain: "conversational-intake"
date: "2026-12-05"
decision_makers:
  - architect
  - user
governing_tickets:
  - RKB-117
supersedes: []
---

# TECH-031: First-Class `grind_size` & `brewing_method_confirmed` Intake Gate

## 1. Context, Scope & One-Way Door Approval
- **Context**: `hermes/SOUL.md:50` currently defines `order_draft` as `{ sku, tier, customer_name, customer_email, shipping_address, confirmed }`. Per `/grilling` (`F5`), `grind_size` is promoted to a first-class order attribute equal to `sku` and `tier`/weight, paired with `brewing_method_confirmed`.
- **`[One-Way Door]` Human Approval**: Approved by user during `/grilling` (`F5`, `F12: A`) for `hermes/**` and `workflows/**`.
- **Non-Goals**: Deleting `bot/` (`F9: B` — `bot/` remains in repo as legacy/inactive code).

## 2. Contract & Implementation Seams
- **OrderDraft Schema (`hermes/SOUL.md` + `WF-02`)**:
  - `grind_size`: `"Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus"`
  - `brewing_method_confirmed`: `boolean` (default `false`; MUST reset to `false` whenever `grind_size` changes to a ground option).
  - For `"Whole Bean"`, `brewing_method_confirmed` is not required for checkout; for any `"Giling *"` value, `brewing_method_confirmed === true` is required before `WF-02` dispatches `WF-07`.
- **Workflow Node Budget**: `workflows/wf02-intake.json` MUST remain `<= 25` nodes and `active: false`.
- **Verification Seams**: `hermes/tests/test_wire_integration.py` (`L1`) and `workflows/tests/intake.test.ts` (`L2`).

## 3. Invariants
- `INV-INT-01`: `order_draft` missing `grind_size` MUST NOT dispatch `WF-07` checkout.
- `INV-INT-02`: Ground `grind_size` (`Giling Kasar | Giling Sedang | Giling Halus`) with `brewing_method_confirmed !== true` MUST NOT dispatch `WF-07` checkout.
- `INV-INT-03`: Changing `grind_size` resets `brewing_method_confirmed` to `false`.
