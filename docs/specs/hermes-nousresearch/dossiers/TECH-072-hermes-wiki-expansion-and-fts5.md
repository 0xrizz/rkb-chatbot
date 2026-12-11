---
id: TECH-072
title: "Hermes Knowledge Wiki Expansion & rkb_wiki FTS5 Ranking Hardening"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-10"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
  - "TKT-002"
  - "TKT-003"
supersedes: []
---

# TECH-072: Hermes Knowledge Wiki Expansion & `rkb_wiki` FTS5 Ranking Hardening

> **[One-Way Door Approval Required]**: Modifies `hermes/**` (`hermes/knowledge/**`, `hermes/plugins/rkb_wiki/__init__.py`, `hermes/tests/test_rkb_wiki.py`). Approved via `/grilling` (`Q1`–`Q2` locked `2026-12-10`).

## 1. Context, Scope & Non-Goals

- **Context**: `hermes/knowledge/` currently has only 1 individual SKU entity (`cikasur-honey.md`), 1 concept (`argopuro-terroir.md`), 2 comparisons (`taste-pairing-guide.md`, `wash-vs-honey.md`), and a minimal `brewing-guides.md`. Meanwhile `rkb_wiki/__init__.py:208` indexes `SCHEMA.md` and `index.md` into `wiki_fts`, polluting BM25 results, and `_SYNONYM_MAP` (`__init__.py:34-51`) omits core brewing/origin/roast terms.
- **Non-Goals**: No dynamic pricing, stock, promo, or transaction instructions in `hermes/knowledge/**` (strictly forbidden by `hermes/knowledge/SCHEMA.md:29`).

## 2. Architecture Decisions

1. **Exclude Meta Files in `build_wiki_index`**:
   - In `hermes/plugins/rkb_wiki/__init__.py` (`build_wiki_index`), skip `rel_path in {"SCHEMA.md", "index.md"}` so governance/navigation files never compete in `wiki_fts` BM25 ranking.
2. **Expand `_SYNONYM_MAP`**:
   - Add missing Indonesian/English coffee & brewing synonyms: `aeropress`, `v60`, `espresso`, `mokapot`, `robusta`, `arabika`, `blend`, `winey`, `honey`, `natural`, `wash`, `giling`, `sedang`, `wholebean`, `biji`, `bubuk`, `cikasur`, `tapai`, `rengganis`, `tubruk`, `degassing`, `simpan`.
3. **Knowledge Vault Expansion (`SCHEMA.md` Compliant)**:
   - `hermes/knowledge/brewing-guides.md`: Add `##` sections for AeroPress (`GLD-002`), Japanese Iced Coffee, Kalita Wave / Chemex, French Press, Specialty (`1:15–1:16`) vs Traditional (`1:12–1:14`) Tubruk, SCA water targets (`TDS 150 mg/L`, `93°C ± 3°C`), micron grind table, and Coffee Compass troubleshooting.
   - `hermes/knowledge/concepts/`: Add `roast-degassing-and-storage.md`, `post-harvest-processing.md`, `sca-sensory-and-pairing.md`.
   - `hermes/knowledge/entities/`: Add 8 missing individual SKU pages (`rkb-arg-tapai.md`, `rkb-arg-winey.md`, `rkb-arg-honey.md`, `rkb-arg-fwash.md`, `rkb-rob-tapai.md`, `rkb-bld-rengg.md`, `rkb-drp-assort.md`, `rkb-arg-tester.md`).
   - `hermes/knowledge/comparisons/`: Add `siaf-winey-vs-tapai-moka.md`, `arabika-vs-robusta-vs-blend.md`, `whole-bean-vs-preground-dripbag.md`.
   - Update `hermes/knowledge/index.md` with relative links to all new documents.

## 3. Verification

- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
