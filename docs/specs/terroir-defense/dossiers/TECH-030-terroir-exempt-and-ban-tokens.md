---
id: TECH-030
title: "Phrase-Scoped Terroir Exemption & Ban Token Coverage"
category: technical-spec
status: accepted
domain: "terroir-defense"
date: "2026-12-05"
decision_makers:
  - architect
  - user
governing_tickets:
  - RKB-115
supersedes: []
---

# TECH-030: Phrase-Scoped Terroir Exemption & Ban Token Coverage

## 1. Context, Scope & One-Way Door Approval
- **Context**: `hermes/plugins/rkb_terroir/__init__.py` currently short-circuits `_has_forbidden_origin(text)` to `False` if `_EXEMPT_RE.search(text)` matches (`argopuro`, `rengganis`, `cikasur`, `banjarsengon`), allowing mixed prompts like `"Ada Gayo? Saya juga suka Argopuro"` to bypass `pre_llm_call`. Additionally, `ethiopia` and `java\s+preanger` are missing from `FORBIDDEN_ORIGINS`.
- **`[One-Way Door]` Human Approval**: Approved by user during `/grilling` (`F2: A`, `F3: A`, `F12: A`) for `hermes/**`.
- **Non-Goals**: Modifying `ALLOWED_SKUS` (`RKB-ARG-TESTER` is intentionally retained as the 9th preprod tester SKU per `F4: B`).

## 2. Contract & Implementation Seams
- **File**: `hermes/plugins/rkb_terroir/__init__.py`
  - Remove blanket `_EXEMPT_RE` short-circuit in `_has_forbidden_origin`.
  - Use phrase-scoped `"java rengganis"` exemption (e.g., strip/mask `"java rengganis"` before checking `FORBIDDEN_ORIGINS`, or only exempt when `"java rengganis"` is the sole origin reference; since bare `"java"` is not in `FORBIDDEN_ORIGINS`, masking `"java rengganis"` prevents false positives while catching any co-occurring banned token).
  - Add `r"\bethiopia\b"` and `r"\bjava\s+preanger\b"` to `FORBIDDEN_ORIGINS`.
- **Verification Seam**: `hermes/tests/test_rkb_terroir.py` (`L1`, `pytest`).

## 3. Invariants & STRIDE Summary
- `INV-TER-01`: Any message containing a forbidden origin token MUST trigger `ORIGIN_REJECTED` even if `"Argopuro"` or `"Rengganis"` also appears.
- `INV-TER-02`: `"Java Rengganis"` alone MUST NOT trigger `ORIGIN_REJECTED`.
- `INV-TER-03`: `"Ethiopia"` and `"Java Preanger"` MUST trigger `ORIGIN_REJECTED`.
