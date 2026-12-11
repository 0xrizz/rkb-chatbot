---
id: TECH-074
title: "Barista Anti-Slop Style, Kak Pronoun Lock, Bot Template Cleanup & Evals"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-10"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-003"
  - "TKT-006"
  - "TKT-007"
  - "TKT-008"
supersedes: []
---

# TECH-074: Barista Anti-Slop Style, `"Kak"` Pronoun Lock, `bot/src/templates.ts` Cleanup & Evals

> **[One-Way Door Approval Required]**: Modifies `hermes/**` (`hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/**`, `hermes/tests/**`) and `bot/src/templates.ts`. Approved via `/grilling` (`Q5`, `Q7`, `Q8` locked `2026-12-10`).

## 1. Context, Scope & Non-Goals

- **Context**: Empirical analysis of 17 Kaggle dialogue datasets + Indonesian CS patterns + `antislop` audit showed:
  1. Customers in Indonesian CS expect `"Kak"` (`83.19%`), `Empathy -> Clarify -> Solve`, `15–35` words for quick clarification, and `45–75` words for consultative recommendations.
  2. When customers call the bot `"min"`/`"admin"`/`"mimin"`, the bot must NOT echo `"Min"`/`"Admin"`/`"Mimin"` back as the customer's name; it must address the customer as `"Kak"` and self-refer as `"aku"`/`"mimin"`.
  3. Em dashes (`—`) appear in `bot/src/templates.ts:79,145` and risk appearing in Hermes replies.
- **Non-Goals**: Do not alter Telegram callback_data encoding, HTML escaping, or Redis/order state in `bot/`.

## 2. Architecture Decisions

1. **Concise `SOUL.md` + 3 Focused Skills (`hermes/.hermes/skills/`)**:
   - `SOUL.md`: Concise always-on core (Argopuro terroir exclusivity, raw JSON + `rkb_ux` contract, Turn-1 parallel tool routing, `max_turns: 5`, `"Kak"` customer address vs `"aku"`/`"mimin"` self-reference, zero em dash `—`, `handoff_admin` triggers, `rkb_memory` epoch isolation).
   - Maintain 3 focused skills:
     - `rkb-brewing-guide/SKILL.md`: Method/grind/water/Compass/degassing SOP.
     - `rkb-consultative-sales/SKILL.md`: `Empathy -> Clarify -> Solve`, slot-filling (`Alat seduh -> Hitam/Susu -> Rasa -> Gilingan`), Rule of One soft cross-sell, zero-fabrication.
     - `rkb-barista-style/SKILL.md`: Anti-slop Indonesian register, `"Kak"` pronoun lock, `15-35` / `45-75` word budgets, zero em dash (`—`).
2. **Bounded `bot/src/templates.ts` Cleanup**:
   - Replace `—` on line `79` (` — ${formatIdr(priceVal)}/100g` -> `: ${formatIdr(priceVal)}/100g` or `, ${formatIdr(priceVal)}/100g`) and line `145` (`Panduan Seduh — ${name}` -> `Panduan Seduh: ${name}`).
   - Add unit test in `bot/tests/templates.test.ts` asserting zero `—` in rendered catalog/brew-guide HTML.
3. **Regression Evals (`hermes/tests/fixtures/`)**:
   - Add cases to `golden.jsonl` and `adversarial.jsonl` covering: `"min"`/`"mimin"` customer input -> `"Kak"` reply (never `"Min"` as customer address), zero em dash (`—`), `handoff_admin` triggers, `brewing_method_confirmed` reset on grind change, and `TECH-070` brace extraction.

## 3. Verification

- `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_evals.py`
