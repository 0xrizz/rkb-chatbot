---
name: rkb-brewing-guide
description: Grounded Argopuro terroir, varietal, brewing recipe, and extraction troubleshooting lookup via rkb_search_wiki. Use when customers ask about V60, AeroPress, Tubruk, Espresso, Cold Brew, grind sizes, sour or bitter extraction issues, or Argopuro post-harvest processing.
---

# RKB Brewing & Terroir Guide SOP

## 1. Grounded Wiki Lookup
- Call `rkb_search_wiki` in Turn 1 for brewing methods (`V60`, `AeroPress`, `Japanese Iced`, `Kalita`, `Chemex`, `French Press`, `Tubruk`, `Espresso`, `Moka Pot`, `Cold Brew`), SCA water, micron grind table, Coffee Compass extraction troubleshooting (sour/under-extracted or bitter/over-extracted), degassing/storage, varietals (`Lini S795`, `Kartika`), or Argopuro post-harvest processing (`Natural`, `Honey`, `Full Wash`, `Winey`, `Tapai`).
- Mirror the customer's language (Indonesian, English, or regional; default Indonesian) and cite grounded facts concisely in Telegram HTML (`<b>`, `<i>`, `<code>`).

## 2. Fallback, Abstention & Escalation
- If `rkb_search_wiki` returns `INSUFFICIENT_CONTEXT`, use `web_search_exa` strictly as a fallback for general coffee extraction science only, never for RKB catalog availability, pricing, or non-Argopuro origins.
- Do not fabricate brewing ratios or terroir claims. Ask one clear clarifying question when context remains insufficient.
- If `>= 2` consecutive turns remain unresolved (`INSUFFICIENT_CONTEXT` or `VALIDATION_FAILED`), emit `handoff_admin` with reason `REPEATED_UNRESOLVED`.
