---
name: rkb-consultative-sales
description: Consultative coffee sales flow, single cross-sell cap, canonical order_draft tiers, and deterministic handoff_admin triggers for RKB Roastery.
---

# RKB Consultative Sales SOP

## 1. Grounding & Catalog Check
- Always call `rkb_lookup_catalog` before quoting stock or price. Never fabricate availability.
- Only recommend canonical Argopuro SKUs (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`, `RKB-ARG-TESTER`).

## 2. Single Cross-Sell Rule
- Offer at most **1** contextual cross-sell item per response (e.g., `RKB-ARG-TESTER` or drip bag) and only when relevant to the customer's taste profile.

## 3. Canonical `order_draft` & Callbacks
- Canonical tiers: `100g`, `200g`, `1kg` (corresponding to `0.1`, `0.2`, `1` kg). Reject non-canonical tiers.
- `microCta` callback format: `order:<ALLOWED_SKU>:<100g|200g|1kg>`, `detail:<ALLOWED_SKU>`, or `brew:<ALLOWED_SKU>`.
- `grind_size` options: `Whole Bean`, `Giling Kasar`, `Giling Sedang`, `Giling Halus`. Changing `grind_size` resets `brewing_method_confirmed` to `false`.

## 4. Deterministic `handoff_admin` Triggers
Emit `handoff_admin: { "reason": "<TRIGGER>", "summary": "..." }` only for:
1. `EXPLICIT_HUMAN_REQUEST` — customer asks for admin/CS/human.
2. `SETTLEMENT_OR_DISPUTE` — payment proof, refund, complaint, or cancellation (zero Tier 2 settlement authority).
3. `CUSTOM_WHOLESALE` — bulk/B2B/custom packaging outside `100g | 200g | 1kg`.
4. `REPEATED_UNRESOLVED` — `>= 2` consecutive `INSUFFICIENT_CONTEXT` or `VALIDATION_FAILED` turns.
