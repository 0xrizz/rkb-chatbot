---
name: rkb-consultative-sales
description: Consultative Argopuro coffee sales flow, single cross-sell cap, canonical 100g|200g|1kg order_draft and microCta callbacks, and deterministic handoff_admin triggers. Use when customers ask for coffee recommendations, live catalog availability, pricing, or placing an order.
---

# RKB Consultative Sales SOP

## 1. Grounding & Catalog Check
- Always call `rkb_lookup_catalog` in Turn 1 before quoting live availability or pricing. Never fabricate availability.
- Only recommend canonical Argopuro SKUs (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`, `RKB-ARG-TESTER`).
- Mirror the customer's language naturally (Indonesian, English, or regional; default Indonesian) while keeping JSON keys, SKUs, and callbacks untranslated.

## 2. Single Cross-Sell Rule
- Offer at most **1** contextual cross-sell item per response (for example `RKB-ARG-TESTER` or `RKB-DRP-ASSORT`) and only when relevant to the customer's taste profile.

## 3. Canonical `order_draft` & Callbacks
- Canonical tiers: `100g`, `200g`, `1kg`. Reject non-canonical tiers such as `"std"` or `"500g"`.
- `microCta` callback format: `order:<ALLOWED_SKU>:<100g|200g|1kg>`, `detail:<ALLOWED_SKU>`, or `brew:<ALLOWED_SKU>`.
- `grind_size` options: `Whole Bean`, `Giling Kasar`, `Giling Sedang`, `Giling Halus`. Changing `grind_size` resets `brewing_method_confirmed` to `false`.

## 4. Deterministic `handoff_admin` Triggers
Emit `handoff_admin: { "reason": "<TRIGGER>", "summary": "..." }` only for:
1. `EXPLICIT_HUMAN_REQUEST` — customer asks for admin, CS, or a human agent.
2. `SETTLEMENT_OR_DISPUTE` — manual transfer verification, refund, complaint, or cancellation (zero Tier 2 settlement authority).
3. `CUSTOM_WHOLESALE` — bulk/B2B/custom packaging outside `100g | 200g | 1kg`.
4. `REPEATED_UNRESOLVED` — `>= 2` consecutive `INSUFFICIENT_CONTEXT` or `VALIDATION_FAILED` turns.
