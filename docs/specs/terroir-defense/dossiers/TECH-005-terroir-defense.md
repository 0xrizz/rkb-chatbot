---
id: TECH-005
title: "Three-Layer Argopuro Terroir Defense, Phrase-Scoped Exemption & OriginRejectedException"
category: technical-spec
status: accepted
feature_slug: terroir-defense
last_updated: 2026-12-25
supersedes:
  - TECH-002 (terroir-defense)
  - TECH-030 (phrase-scoped exemption & ban token coverage)
---

# TECH-005: Three-Layer Argopuro Terroir Defense, Phrase-Scoped Exemption & `OriginRejectedException`

> **[One-Way Door]**: Governs `hermes/**` (`ONE_WAY_DOOR_GLOBS`). Requires explicit human approval before Stage 4 execution.
> **Consolidation Note**: Canonical SSOT merging `TECH-002` and `TECH-030`. Reconciles SKU count (`8` -> live **`9`** SKUs incl. `RKB-ARG-TESTER`) and `FORBIDDEN_ORIGINS` list drift to match live `hermes/plugins/_rkb_shared.py:11-60`.

## 1. Context, Scope & Non-Goals

- Enforces RKB Roastery's 100% Mount Argopuro (*Java Rengganis*) exclusivity across conversational turns and tool-call boundaries on `rkb_internal` (`172.28.10.0/24`, port `8642`).
- **Explicit Non-Goals**:
  - Grinding irreversibility & FTS5 SessionDB (`brewing-consultation`).
  - Catalog cache refresh mutex (`catalog-discovery`).
  - Changing `FORBIDDEN_ORIGINS` or softening `pre_llm_call` (`Q8` frozen; see `TECH-002`).

## 2. Three-Layer Defense Architecture

```mermaid
flowchart TD
    USER["Telegram User Prompt / Tool Input"] --> L1["Layer 1: _rkb_shared.contains_forbidden_origin()"]
    L1 -->|"Match (after masking 'java rengganis')"| L2["Layer 2: Polite Indonesian Redirect / ORIGIN_REJECTED"]
    L1 -->|"Clean"| L2OK["Normal Advisory"]
    L2 --> L3["Layer 3: AllowedSku (9 SKUs) + ConfigDict(extra='forbid')"]
    L2OK --> L3
    REDIS[("Redis cache:katalog_kopi")] -->|"active_skus context"| L3
    L3 -->|"Foreign SKU"| REJ["OriginRejectedException (422 / RKB_ORIGIN_REJECTED)"]
    L3 -->|"Canonical SKU, stock == 0"| SOLD["RKB_SKU_SOLD_OUT (409)"]
    L3 -->|"Canonical SKU, active"| OK["Accepted"]
```

### 2.1 Layer 1: Live Regex Ban List & Phrase-Scoped Exemption (`hermes/plugins/_rkb_shared.py:35-75`)

- **SSOT Location**: `hermes/plugins/_rkb_shared.py` (not `rkb_terroir/__init__.py`).
- **Live `FORBIDDEN_ORIGINS` (16 tokens + `java\s+preanger`)**:
  `gayo`, `toraja`, `kintamani`, `mandailing`, `flores`, `bali`, `papua`, `wamena`, `temanggung`, `garut`, `ciwidey`, `kerinci`, `sidikalang`, `ethiopia`, `ijen`, `colombia`, plus `r"java\s+preanger"`.
- **Phrase-Scoped Exemption (No Blanket Short-Circuit)**:
  - Blanket `_EXEMPT_RE` short-circuit on standalone `argopuro`/`rengganis`/`cikasur`/`banjarsengon` is **removed** so mixed prompts like `"Ada Gayo? Saya juga suka Argopuro"` fail closed with `ORIGIN_REJECTED`.
  - `contains_forbidden_origin(text)` masks `_JAVA_RENGGANIS_RE = r"\bjava\s+rengganis\b"` with a space before scanning `_FORBIDDEN_RE`. Bare `"java"` is NOT banned, so `"Java Rengganis"` passes (`0%` false positives) while `"Java Preanger"` is rejected.
- **Decision Note on 15 Unimplemented Legacy Aliases**: Earlier `TECH-002` prose listed 15 additional aliases NOT present in live `_rkb_shared.py` (`bajawa`, bare `preanger`, `lampung`, `kenya`, `aceh`, `kalosi`, `sapan`, `manggarai`, `puntang`, `brasil`, `brazil`, `guatemala`, `panama`, `geisha`, `luwak`). Because `Q8` freezes `FORBIDDEN_ORIGINS`, those 15 tokens are **not** active in runtime code and remain deferred to post-Stage-2 frozen-holdout review.
- **Directive Action on Match**: Prepends `[GUARDRAIL TRIGGERED: Customer asked about an external origin. Refuse politely and execute mandatory redirection to Argopuro equivalent. DO NOT accept orders for external origins.]` (or returns `ORIGIN_REJECTED` block dict in `rkb_terroir.pre_llm_call`).

### 2.2 Layer 2: Sensory Redirection Matrix

| Requested External Profile | Canonical Argopuro Redirect |
| :--- | :--- |
| Malic acidity / fruit / winey (`Gayo`, `Colombia`, `Kenya`) | `RKB-ARG-CIKAS`, `RKB-ARG-WINEY` |
| Bright citrus / floral / clean (`Kintamani`, `Ethiopia Washed`) | `RKB-ARG-FWASH`, `RKB-ARG-HONEY` |
| Heavy body / dark cocoa / low acid (`Mandailing`, `Toraja`, `Sidikalang`) | `RKB-ROB-TAPAI`, `RKB-BLD-RENGG` |

### 2.3 Layer 3: Dual-Gate SKU Whitelist & Pydantic Strictness (`9` Canonical SKUs)

- **Live `ALLOWED_SKUS` (`hermes/plugins/_rkb_shared.py:11-23`)**:
  1. `RKB-ARG-CIKAS`
  2. `RKB-ARG-TAPAI`
  3. `RKB-ARG-WINEY`
  4. `RKB-ARG-HONEY`
  5. `RKB-ARG-FWASH`
  6. `RKB-ROB-TAPAI`
  7. `RKB-BLD-RENGG`
  8. `RKB-DRP-ASSORT`
  9. `RKB-ARG-TESTER` *(intentionally retained as the 9th canonical preprod/tester SKU)*
- Intersected with `ValidationInfo.context["active_skus"]` from Redis `cache:katalog_kopi` (`status_aktif: true`).
- All Pydantic v2 models MUST use `Annotated[T, Field(...)]` and `model_config = ConfigDict(extra="forbid")`.
- Legacy placeholder SKUs (e.g., `ARG-NAT-250`) and foreign SKUs (e.g., `EXT-GAYO-100`) raise `OriginRejectedException` (`422` / `RKB_ORIGIN_REJECTED`). Canonical SKUs with `stock == 0` or `status_aktif: false` MUST return `RKB_SKU_SOLD_OUT` (`409`), never `RKB_ORIGIN_REJECTED`.

## 3. Error Matrix (RFC 9457)

| Code | HTTP | Retryable? | Action |
| :--- | :--- | :--- | :--- |
| `RKB_ORIGIN_REJECTED` | `422` | No (`4xx`) | Deliver Argopuro redirection; no state mutated |
| `RKB_EXTRA_FORBIDDEN` | `422` | No (`4xx`) | Strip unexpected keys; no state mutated |
| `RKB_SKU_SOLD_OUT` | `409` | No (`4xx`) | Suggest active Argopuro SKUs |

## 4. STRIDE Controls & Normative Invariants

- **Spoofing**: Foreign SKU disguised with `RKB-` prefix -> blocked by exact `9`-SKU `ALLOWED_SKUS` whitelist.
- **Tampering**: Mixed Argopuro+forbidden prompt or extra JSON keys -> blocked by phrase-scoped masking & `ConfigDict(extra="forbid")`.
- **Info Disclosure**: Sanitized `422` JSON exception handler (zero stack traces).
- **DoS**: Pre-compiled linear-time alternation regex (zero ReDoS).

| Invariant ID | Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **INV-TER-01** | Any message containing a token from live `_rkb_shared.FORBIDDEN_ORIGINS` (16 tokens) or `java\s+preanger` MUST trigger `ORIGIN_REJECTED` even if `"Argopuro"`, `"Rengganis"`, `"Cikasur"`, or `"Banjarsengon"` also appears; bare `"java"` MUST NOT be banned. | `L0`/`L1` `hermes/tests/test_rkb_terroir.py` |
| **INV-TER-02** | `"Java Rengganis"` alone MUST NOT trigger `ORIGIN_REJECTED`; `"Ethiopia"` and `"Java Preanger"` MUST trigger `ORIGIN_REJECTED`. | `L1` `hermes/tests/test_rkb_terroir.py` |
| **INV-TER-03** | Layer 3 MUST enforce the `9` canonical `ALLOWED_SKUS` (incl. `RKB-ARG-TESTER`), raise `OriginRejectedException` (`422` / `RKB_ORIGIN_REJECTED`) on foreign SKUs, return `409` `RKB_SKU_SOLD_OUT` on out-of-stock canonical SKUs, and use `Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`. | `L0`/`L1` `hermes/tests/test_rkb_terroir.py` |
