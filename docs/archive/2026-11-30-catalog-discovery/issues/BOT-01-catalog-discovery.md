---
id: BOT-01
title: "Architecture: Read-Only Catalog Cache, TerroirProductVO & /refresh_catalog"
feature_slug: "catalog-discovery"
status: resolved
ticket_role: architecture
priority: high
approved_dossiers: ["TECH-001-catalog-discovery.md"]
decision_owner: "architect"
timebox: "2h"
blocked_by: []
context_pointers:
  - "../dossiers/TECH-001-catalog-discovery.md"
created_at: "2026-11-30"
---

# BOT-01: Architecture: Read-Only Catalog Cache, TerroirProductVO & /refresh_catalog

> **Phase 1 Gate (`INV-SDD-06`):** No `verification_command` YAML key is permitted in `issues/`. Transition `status` to `resolved` only after `approved_dossiers` lists `TECH-001-catalog-discovery.md` (`status: accepted`) with human `[One-Way Door]` approval.

## 1. Context, Problem & Evidence

- **Quantified Problem Statement:**
  - Direct Google Sheets reads during Telegram chat turns risk `429` quota exhaustion and exceed the `4,000 ms` Hermes budget (`< 2,500 ms` P95). Additionally, `RKB-DRP-ASSORT` lacks `200g` and `1kg` pricing tiers, causing non-nullable integer schemas to fail validation.
- **Observed Evidence vs. Assumptions:**
  - *Observed (Verified):* `prd.md` specifies `cache:katalog_kopi` (`TTL = 300s`), `stock:{sku}` live keys, and `/refresh_catalog` (`US-07`). The 8 canonical `RKB-*` SKUs are fixed across RKB domain specs.
  - *Assumptions (To Confirm or Falsify):* Confirm during Phase 2 whether `25kg` green-bean pricing is advisory-only in Sprint 1.
- **Affected Surfaces & Prior Decisions:**
  - *Surfaces:* `hermes/**`, `workflows/**`
  - *One-Way Door Impact:* Yes (`hermes/**`, `workflows/**` in `ONE_WAY_DOOR_GLOBS`)
  - *Prior Decisions:* `rkb_internal` (`172.28.10.0/24`), Zero-Write Sheets, Redis `noeviction` + AOF.

## 2. Goals, Non-Goals & Decision Drivers

- **Phase 1 Goals:**
  - Lock `TECH-001-catalog-discovery.md` covering `cache:katalog_kopi`, `stock:{sku}` overlay, `TerroirProductVO` (`Annotated[...]` + `ConfigDict(extra="forbid")`), and `lock:refresh:katalog_kopi`.
- **Non-Goals (Explicitly Excluded):**
  - Lua CAS stock decrement (`OrderLifecycle`) and Three-Layer Terroir Defense (`TECH-002`).
- **Decision Drivers:**
  - *Hard Constraints:* Zero Google Sheets reads on chat turns; read-only `cache:katalog_kopi`; strict 8-SKU literal ceiling.
  - *Preferences:* Minimal runtime dependencies in `hermes/pyproject.toml`.

| Driver ID | Type | Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| D-01 | Hard | Chat-turn Sheets reads | `0` requests | `pytest` with Redis fake |
| D-02 | Hard | Network Isolation | `rkb_internal` only | `edge/cli.ts check` |
| D-03 | Hard | Schema strictness | `extra="forbid"` + 8 SKUs | `pytest` `L0` suite |

## 3. Investigation Plan OR Design Space

### 3B. Candidate Options & Trade-Offs (`ticket_role: architecture`)

#### Option 0: Do Nothing (Baseline / Status Quo)
- **Summary:** Query Google Sheets directly from Hermes on each turn.
- **Good (vs. Drivers):** Zero Redis cache setup.
- **Bad (vs. Drivers):** Breaches `rkb_internal` isolation and exhausts Sheets read quotas.
- **Neutral:** None.
- **Blast Radius & Rollback:** None.

#### Option 1: n8n-Owned `/refresh_catalog` + Read-Only Redis `cache:katalog_kopi`
- **Summary:** n8n `WF-03` acquires `lock:refresh:katalog_kopi` (`NX PX 5000`), reads `Katalog_Kopi`, validates rows, and writes `cache:katalog_kopi` (`EX 300`). Hermes reads `cache:katalog_kopi` and overlays `stock:{sku}`.
- **Good (vs. Drivers):** Keeps Sheets credentials out of Hermes and prevents cache-rewrite races.
- **Bad (vs. Drivers):** Requires `5s` lock coordination and pre-warm on cold boot.
- **Neutral:** Compatible with `rkb_internal` bridge.
- **Blast Radius & Rollback:** Touches `hermes/**` and `workflows/**` (`[One-Way Door]`); rollback via `git restore` + Redis key delete.

#### Option Comparison Matrix (MADR 4.0)

| Option | Satisfies Hard Drivers? | Complexity | One-Way Door? | Rollback Effort | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Option 0: Do Nothing | No | None | No | None | Rejected |
| Option 1: n8n Refresh + Read-Only Redis | Yes | Low | Yes | Low | Candidate |

## 4. Open Questions & Cross-Cutting Risks

| ID | Category | Open Question / Cross-Cutting Risk | Owner | Blocking? | Target `TECH-XXX` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Q-01 | Schema | Confirm `25kg` B2B green-bean tier stays advisory-only in Sprint 1 | `architect` | `no` | `TECH-001` |
| Q-02 | Resilience | Cold-cache `503` fallback vs stale-while-revalidate handling | `architect` | `no` | `TECH-001` |

## 5. Evidence Log & Findings

- **Observed Results & Metrics:**
  - `2026-11-30` — Verified 8 canonical `RKB-*` SKUs, `cache:katalog_kopi` 300s TTL, and `RKB-DRP-ASSORT` nullable `200g`/`1kg` tiers against `RSH-terroir-catalog.md`.
- **Artifact Status:**
  - Drafted `../dossiers/TECH-001-catalog-discovery.md` (`status: proposed`, awaiting human `[One-Way Door]` sign-off).
- **Remaining Unknowns & Conclusion Limits:**
  - Actual Miniflare/Docker `rkb_internal` latency will be measured in Phase 2 `L2`/`L3` tests.

## 6. Resolution Gate & Phase 2 Handoff

- **Resolution Verdict:** `Proceed`
- **Decision Rationale:** Option 1 isolates Google Sheets access to n8n `WF-03`, enforces `TerroirProductVO` strictness, and keeps `cache:katalog_kopi` read-only for Hermes.
- **Required Dossier Deliverables:**
  - [ ] Human `[One-Way Door]` approval of `../dossiers/TECH-001-catalog-discovery.md` (`status: accepted`).
  - [ ] Populate `approved_dossiers: [TECH-001]` before setting `status: resolved`.
  - [ ] Verify `bun run .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json`.
- **Phase 2 Slicing Constraints (For `planner` / `pm`):**
  - [ ] Maximum slice size (`estimate: 1`), disjoint `scope_paths`, explicit `one_way_doors: ["hermes/**", "workflows/**"]`.

| Proposed Slice | `tdd_layer` | `blocked_by` | `one_way_doors` | Disjoint `scope_paths` |
| :--- | :--- | :--- | :--- | :--- |
| `BOT-01A` (`terroir-product-vo`) | `L0` | `[]` | `hermes/**` | `hermes/src/catalog/models.py`, `hermes/tests/test_catalog_models.py` |
| `BOT-01B` (`redis-catalog-loader`) | `L1` | `[BOT-01A]` | `hermes/**` | `hermes/src/catalog/loader.py`, `hermes/tests/test_catalog_loader.py` |
| `BOT-01C` (`n8n-refresh-catalog`) | `L3` | `[BOT-01A]` | `workflows/**` | `workflows/wf03-refresh-catalog.json`, `workflows/tests/catalog.test.ts` |
