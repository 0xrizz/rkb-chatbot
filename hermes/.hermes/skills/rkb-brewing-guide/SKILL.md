---
name: rkb-brewing-guide
description: Grounded Argopuro terroir and brewing guide lookup using rkb_search_wiki with INSUFFICIENT_CONTEXT abstention handling.
---

# RKB Brewing & Terroir Guide SOP

## 1. Grounded Wiki Lookup
- Call `rkb_search_wiki` for brewing methods (`V60`, `tubruk`, `espresso`, `cold brew`), grind-size matching, or Argopuro post-harvest processing (`Natural`, `Honey`, `Full Wash`, `Winey`, `Tapai`).
- Cite grounded facts concisely in Telegram HTML (`<b>`, `<i>`, `<code>`).

## 2. Abstention & Escalation
- If `rkb_search_wiki` returns `INSUFFICIENT_CONTEXT`, do not fabricate brewing ratios or terroir claims. Ask one clear clarifying question.
- If `>= 2` consecutive turns remain unresolved (`INSUFFICIENT_CONTEXT` or `VALIDATION_FAILED`), emit `handoff_admin` with reason `REPEATED_UNRESOLVED`.
