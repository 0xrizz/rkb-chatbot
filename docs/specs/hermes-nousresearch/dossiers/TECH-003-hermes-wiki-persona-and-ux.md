---
id: TECH-003
title: "Hermes FTS5++ Knowledge Wiki, Raw JSON SOUL.md, Compaction Tuning & Barista UX"
category: technical-spec
status: accepted
feature_slug: hermes-nousresearch
last_updated: 2026-12-25
supersedes:
  - TECH-037 (native hybrid layout, wiki FTS5++ & consultative UX)
  - TECH-065 (raw JSON SOUL wire format & compaction tuning)
  - TECH-072 (wiki expansion & FTS5 ranking hardening)
  - TECH-074 (barista anti-slop style, Kak pronoun lock & templates cleanup)
---

# TECH-003: Hermes FTS5++ Knowledge Wiki, Raw JSON `SOUL.md`, Compaction Tuning & Barista UX

> **[One-Way Door]**: Governs `hermes/.hermes/**`, `hermes/knowledge/**`, `hermes/plugins/rkb_wiki/**`, and `bot/src/templates.ts`.
> **Consolidation Note**: Canonical SSOT merging `TECH-037`, `TECH-065`, `TECH-072`, and `TECH-074`. Reflects the `TECH-068` lift of the legacy 80-line `SOUL.md` cap and `TECH-073` `max_turns: 5` alignment (verified live in `hermes/config.yaml`).

## 1. Native Hybrid Layout (`hermes/.hermes/` -> `/opt/rkb-hermes`)

- `hermes/.hermes/` is copied into `HERMES_HOME=/opt/rkb-hermes` at image build time:
  - `SOUL.md`: Single source of truth for always-on persona, confidentiality, wire contract, and tool steering.
  - `config.yaml`: Byte-identical to `hermes/config.yaml` (`TECH-001`).
  - `skills/`: 3 focused skills conforming to `https://agentskills.io/specification`:
    1. `rkb-brewing-guide/SKILL.md`: Method, grind, water, Coffee Compass, and degassing SOP.
    2. `rkb-consultative-sales/SKILL.md`: `Empathy -> Clarify -> Solve`, slot-filling (`Alat seduh -> Hitam/Susu -> Rasa -> Gilingan`), Rule of One soft cross-sell, zero-fabrication.
    3. `rkb-barista-style/SKILL.md`: Anti-slop Indonesian register, `"Kak"` pronoun lock, `15-35` / `45-75` word budgets, zero em dash (`—`).
  - `hooks/`: `HOOK.yaml` non-blocking gateway telemetry hooks ONLY (`agent:end`, `session:start`). Blocking/context-injection hooks stay in `plugins/` because `HOOK.yaml` cannot block tools or rewrite responses.
- Built-in `memory` (`MEMORY.md`/`USER.md`) stays globally disabled to prevent cross-customer PII leakage.

## 2. SQLite FTS5++ Knowledge Wiki (`rkb_wiki` & `hermes/knowledge/`)

### 2.1 Read-Only FTS5++ Schema & Ranking (`wiki.db`, `?mode=ro`)
- Virtual table:
  `CREATE VIRTUAL TABLE wiki_fts USING fts5(title, breadcrumb, aliases, body, path UNINDEXED, chunk_id UNINDEXED, tokenize = "unicode61 remove_diacritics 0 tokenchars '-_'");`
- **4-Column BM25 Weights**: `ORDER BY bm25(wiki_fts, 8.0, 4.0, 3.0, 1.0)` (SQLite FTS5 returns negative scores; smaller = better match).
- **Meta-File Exclusion**: `build_wiki_index` skips `rel_path in {"SCHEMA.md", "index.md"}` so governance/navigation files never pollute BM25 ranking.
- **Chunking (`H1/H2/H3`)**: Splits Markdown at heading boundaries, merging heading-only fragments with the following paragraph, emitting `{chunk_id, path, breadcrumb, content}` (all 9 canonical SKUs indexed as `## <SKU>` H2 headings for `4x` breadcrumb weight).
- **Query Sanitization & Synonym Expansion**:
  - Sanitizes tokens (`re.findall(r"[0-9A-Za-z_]+", raw)[:12]`) to prevent FTS5 `OperationalError` / injection (`NEAR`, `*`, quotes); caps `limit <= 10`, `< 10 ms` p95.
  - Bilingual EN/ID `_SYNONYM_MAP` covers core coffee/brewing terms (`kopsu`, `tubruk`, `halus`, `kasar`, `ongkir`, `asam`, `pahit`, `aeropress`, `v60`, `espresso`, `mokapot`, `robusta`, `arabika`, `blend`, `winey`, `honey`, `natural`, `wash`, `giling`, `sedang`, `wholebean`, `biji`, `bubuk`, `cikasur`, `tapai`, `rengganis`, `degassing`, `simpan`) while protecting `RKB-*` SKUs from mangling.
- **Abstention Gate (`INSUFFICIENT_CONTEXT`)**: Returns `{"status": "INSUFFICIENT_CONTEXT", "chunks": [], "message": "..."}` on zero rows or weak `bm25()` match (`score > -0.5` with zero exact domain overlap) so Hermes asks a clarifying question or escalates after 2 consecutive abstentions instead of hallucinating.

### 2.2 Knowledge Vault Structure (`SCHEMA.md` Compliant)
- **Zero Commercial/Dynamic Data**: Strictly zero pricing, stock, promo, transaction instructions, or forbidden origins in `hermes/knowledge/**`.
- **Frontmatter & Index Parity**: Every content file carries YAML frontmatter (`title`, `type`, `domain`, `updated`, optional `aliases`, `tags`) and is linked in `index.md`. Root duplicate `argopuro-terroir.md` and `telegram-ui-templates.md` are removed.
- **Expanded Coverage**:
  - `concepts/`: `argopuro-terroir.md`, `roast-degassing-and-storage.md`, `post-harvest-processing.md`, `sca-sensory-and-pairing.md`.
  - `entities/`: `cikasur-honey.md`, `argopuro-sku-profiles.md`, plus individual SKU pages (`rkb-arg-tapai.md`, `rkb-arg-winey.md`, `rkb-arg-honey.md`, `rkb-arg-fwash.md`, `rkb-rob-tapai.md`, `rkb-bld-rengg.md`, `rkb-drp-assort.md`, `rkb-arg-tester.md`).
  - `comparisons/`: `wash-vs-honey.md`, `taste-pairing-guide.md`, `siaf-winey-vs-tapai-moka.md`, `arabika-vs-robusta-vs-blend.md`, `whole-bean-vs-preground-dripbag.md`.
  - `brewing-guides.md`: AeroPress (`GLD-002`), Japanese Iced Coffee, Kalita Wave / Chemex, French Press, Specialty (`1:15-1:16`) vs Traditional (`1:12-1:14`) Tubruk, SCA water targets (`TDS 150 mg/L`, `93°C ± 3°C`), micron grind table, and Coffee Compass troubleshooting.

## 3. Raw JSON `SOUL.md` Wire Format & Compaction Tuning

- **Zero Markdown Fence Priming**: `SOUL.md` specifies raw `{...}` JSON output with **zero** triple-backtick code fences (` ``` `), preventing `coding-china-auto` from mimicking fenced examples when `response_format` is ignored by `v0.23.6`.
- **Live Compaction Configuration (`hermes/config.yaml:50-59`, verified)**:

```yaml
compression:
  enabled: true
  threshold_tokens: 128000
  target_ratio: 0.2
  protect_last_n: 8
  protect_first_n: 1
  hygiene_hard_message_limit: 40
  idle_compact_after_seconds: 0
  micro_compact: false
  proactive_prune_tokens: 6000
```

- Rationale: `bot/` rotates sessions via 24h `rkb:epoch:{chatId}`, so `idle_compact_after_seconds: 0` eliminates wasted idle compaction on retired sessions and `threshold_tokens: 128000` avoids inline `32k` compaction stalls while preserving an extreme-session safety net (`compression.enabled: true`).

## 4. Consultative UX, `"Kak"` Pronoun Lock & `handoff_admin`

- **Barista Anti-Slop Register**:
  - `Empathy -> Clarify -> Solve`; `15-35` words for quick clarification, `45-75` words for consultative recommendations.
  - **`"Kak"` Pronoun Lock**: Address customer strictly as `"Kak"` and self-refer as `"aku"`/`"mimin"`. NEVER echo `"Min"`/`"Admin"`/`"Mimin"` back as the customer's name when the customer calls the bot `"min"`/`"admin"`.
  - **Zero Em Dash (`—`)**: Forbidden in both Hermes replies and `bot/src/templates.ts` (catalog & brew-guide HTML templates use `:` or `,`).
  - **Rule of One Cross-Sell**: Suggest at most 1 contextual item (e.g., `RKB-ARG-TESTER`) per turn when eligible and not declined.
  - **Multilingual Mirroring**: Plain-English `SOUL.md` backbone mirroring customer language (ID/EN/regional).
- **4 Deterministic `handoff_admin` Triggers** (`handoff_admin: { reason, summary, ticket_id?, priority? } | null`):
  1. `EXPLICIT_HUMAN_REQUEST`: Customer asks for human/admin/CS (`admin`, `cs`, `manusia`, `owner`, `orang asli`).
  2. `SETTLEMENT_OR_DISPUTE`: Payment verification, refund, complaint, or cancellation outside Tier 1 authority.
  3. `CUSTOM_WHOLESALE`: Bulk/B2B/custom grind or packaging outside canonical `0.1|0.2|1` tiers.
  4. `REPEATED_UNRESOLVED`: `>= 2` consecutive turns ending in `INSUFFICIENT_CONTEXT` or `VALIDATION_FAILED`.

## 5. Normative Invariants & Verification Mapping

| Invariant ID | Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **INV-WP-01** | `rkb_wiki` MUST query `?mode=ro` FTS5++ with 4-column weighted BM25 (`8.0, 4.0, 3.0, 1.0`), skip `SCHEMA.md`/`index.md`, sanitize tokens (`<= 12`), expand bilingual synonyms, and return `INSUFFICIENT_CONTEXT` below relevance threshold. | `L1` `hermes/tests/test_rkb_wiki.py` |
| **INV-WP-02** | `hermes/knowledge/` MUST have valid frontmatter, `index.md` parity, zero banned commercial terms, and zero forbidden origins. | `L1` `hermes/tests/test_rkb_wiki.py` |
| **INV-WP-03** | `hermes/.hermes/SOUL.md` MUST contain zero triple-backtick fences, zero em dashes (`—`), enforce `"Kak"` pronoun lock, `15-35`/`45-75` word budgets, and `max_turns: 5` parity. | `L1` `hermes/tests/test_lockdown_config.py`, `test_evals.py` |
| **INV-WP-04** | `hermes/config.yaml` and `hermes/.hermes/config.yaml` MUST set `compression.enabled: true`, `threshold_tokens: 128000`, `idle_compact_after_seconds: 0`, `micro_compact: false`, `proactive_prune_tokens: 6000`, `protect_last_n: 8`, `protect_first_n: 1`, `hygiene_hard_message_limit: 40`. | `L1` `hermes/tests/test_lockdown_config.py` |
| **INV-WP-05** | `bot/src/templates.ts` MUST render catalog and brew-guide HTML with zero em dashes (`—`). | `L1` `(cd bot && bun test)` |
| **INV-WP-06** | `handoff_admin` MUST emit one of the 4 enum reasons (`EXPLICIT_HUMAN_REQUEST`, `SETTLEMENT_OR_DISPUTE`, `CUSTOM_WHOLESALE`, `REPEATED_UNRESOLVED`) with concise `summary` (`<= 400` chars). | `L1`/`L2` `test_evals.py` |
