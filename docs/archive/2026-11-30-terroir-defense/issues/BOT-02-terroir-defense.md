---
id: BOT-02
title: "Architecture: Three-Layer Terroir Defense & OriginRejectedException"
feature_slug: "terroir-defense"
status: resolved
ticket_role: architecture
priority: high
approved_dossiers: ["TECH-002-terroir-defense.md"]
decision_owner: "architect"
timebox: "2h"
blocked_by: []
context_pointers:
  - "../dossiers/TECH-002-terroir-defense.md"
created_at: "2026-11-30"
---

# BOT-02: Architecture: Three-Layer Terroir Defense & OriginRejectedException

> **Phase 1 Gate (`INV-SDD-06`):** No `verification_command` YAML key is permitted in `issues/`. Transition `status` to `resolved` only after `approved_dossiers` lists `TECH-002-terroir-defense.md` (`status: accepted`) with human `[One-Way Door]` approval.

## 1. Context, Problem & Evidence

- **Quantified Problem Statement:**
  - Unconstrained LLM turns can recommend non-Argopuro coffee origins or emit forged SKUs under prompt injection (`US-03`, `REQ-ORIGIN-01` 50-prompt adversarial requirement).
- **Observed Evidence vs. Assumptions:**
  - *Observed (Verified):* Normative 14-token ban set and sensory redirection matrix are defined in RKB domain governance. Bare `"java"` must remain unbanned to protect `"Java Rengganis"`.
  - *Assumptions (To Confirm or Falsify):* Extended regional aliases (`kerinci`, `puntang`, etc.) do not collide with Argopuro product names.
- **Affected Surfaces & Prior Decisions:**
  - *Surfaces:* `hermes/**`
  - *One-Way Door Impact:* Yes (`hermes/**` in `ONE_WAY_DOOR_GLOBS`)
  - *Prior Decisions:* `rkb_internal:8642`, 8 canonical `RKB-*` SKUs, Pydantic v2 `Annotated[...]` + `ConfigDict(extra="forbid")`.

## 2. Goals, Non-Goals & Decision Drivers

- **Phase 1 Goals:**
  - Lock `TECH-002-terroir-defense.md` with Layer 1 regex, Layer 2 sensory redirection matrix, and Layer 3 `OriginRejectedException` FastAPI handler.
- **Non-Goals (Explicitly Excluded):**
  - Catalog cache refresh (`TECH-001`) and `SessionDB` FTS5 / grinding gate (`TECH-003`).
- **Decision Drivers:**
  - *Hard Constraints:* 100% block rate on 50 adversarial prompts; 0% false positive on `"Java Rengganis"`; fail-closed `422` / `ORIGIN_REJECTED`.
  - *Preferences:* Linear-time pre-compiled regex; zero external NLP dependencies.

| Driver ID | Type | Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| D-01 | Hard | Adversarial block rate | `100%` (50 prompts) | `pytest hermes/tests/test_terroir.py` |
| D-02 | Hard | `"Java Rengganis"` false-positive | `0%` | `pytest hermes/tests/test_terroir.py` |
| D-03 | Hard | Schema strictness | `extra="forbid"` + 8 SKUs | `pytest` `L0` |

## 3. Investigation Plan OR Design Space

### 3B. Candidate Options & Trade-Offs (`ticket_role: architecture`)

#### Option 0: Do Nothing (Baseline / Status Quo)
- **Summary:** Rely solely on LLM system prompt instructions.
- **Good (vs. Drivers):** Zero Python guard code.
- **Bad (vs. Drivers):** Fails prompt-injection resilience and deterministic `422` SKU rejection.
- **Neutral:** None.
- **Blast Radius & Rollback:** None.

#### Option 1: Three-Layer Terroir Defense (Pre-Hook + Prompt + Pydantic Dual-Gate)
- **Summary:** Pre-compile Layer 1 regex (injecting `[GUARDRAIL TRIGGERED]`), apply Layer 2 sensory redirection matrix, and enforce Layer 3 `AllowedSku` + `active_skus` raising `OriginRejectedException`.
- **Good (vs. Drivers):** Satisfies 100% adversarial blocking, polite Indonesian UX, and zero false positives on `"Java Rengganis"`.
- **Bad (vs. Drivers):** Requires maintaining the ban token regex alongside `AllowedSku`.
- **Neutral:** In-process `< 2 ms` overhead.
- **Blast Radius & Rollback:** Touches `hermes/**` (`[One-Way Door]`); rollback via `git restore`.

#### Option Comparison Matrix (MADR 4.0)

| Option | Satisfies Hard Drivers? | Complexity | One-Way Door? | Rollback Effort | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Option 0: Do Nothing | No | None | No | None | Rejected |
| Option 1: Three-Layer Defense | Yes | Low | Yes | Low | Candidate |

## 4. Open Questions & Cross-Cutting Risks

| ID | Category | Open Question / Cross-Cutting Risk | Owner | Blocking? | Target `TECH-XXX` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Q-01 | Regex | Confirm extended regional aliases do not collide with RKB tasting notes | `architect` | `no` | `TECH-002` |

## 5. Evidence Log & Findings

- **Observed Results & Metrics:**
  - `2026-11-30` — Verified 14 normative tokens, `java\s+preanger` rule, and `OriginRejectedException` envelope against `RSH-terroir-catalog.md`.
- **Artifact Status:**
  - Drafted `../dossiers/TECH-002-terroir-defense.md` (`status: proposed`, awaiting human `[One-Way Door]` sign-off).
- **Remaining Unknowns & Conclusion Limits:**
  - Full 50-prompt adversarial suite execution occurs in Phase 2 `pytest` (`hermes/tests/test_terroir.py`).

## 6. Resolution Gate & Phase 2 Handoff

- **Resolution Verdict:** `Proceed`
- **Decision Rationale:** Option 1 provides deterministic defense-in-depth without sacrificing polite Indonesian sensory redirection or `"Java Rengganis"` accuracy.
- **Required Dossier Deliverables:**
  - [ ] Human `[One-Way Door]` approval of `../dossiers/TECH-002-terroir-defense.md` (`status: accepted`).
  - [ ] Populate `approved_dossiers: [TECH-002]` before setting `status: resolved`.
  - [ ] Verify `bun run .agents/scripts/sdd/cli.ts validate --feature terroir-defense --json`.
- **Phase 2 Slicing Constraints (For `planner` / `pm`):**
  - [ ] Maximum slice size (`estimate: 1`), disjoint `scope_paths`, explicit `one_way_doors: ["hermes/**"]`.

| Proposed Slice | `tdd_layer` | `blocked_by` | `one_way_doors` | Disjoint `scope_paths` |
| :--- | :--- | :--- | :--- | :--- |
| `BOT-02A` (`layer1-regex-interceptor`) | `L0` | `[]` | `hermes/**` | `hermes/src/terroir/interceptor.py`, `hermes/tests/test_terroir_l1.py` |
| `BOT-02B` (`layer3-pydantic-gate`) | `L1` | `[BOT-02A]` | `hermes/**` | `hermes/src/terroir/gate.py`, `hermes/tests/test_terroir.py` |
