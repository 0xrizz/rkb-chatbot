---
id: TECH-032
title: "Brewing Guides V60 & Aeropress SCA Alignment"
category: technical-spec
status: accepted
domain: "brewing-consultation"
date: "2026-12-05"
decision_makers:
  - architect
  - user
governing_tickets:
  - RKB-120
supersedes: []
---

# TECH-032: Brewing Guides V60 & Aeropress SCA Alignment

## 1. Context, Scope & One-Way Door Approval
- **Context**: `hermes/knowledge/brewing-guides.md:17, 54` currently states V60 brew time `2:30-2:45` and omits Aeropress ratio `1:14.3`.
- **`[One-Way Door]` Human Approval**: Approved by user during `/grilling` (`F10: A`, `F12: A`) for `hermes/**`.

## 2. Contract & Implementation Seams
- **File**: `hermes/knowledge/brewing-guides.md`
  - Set V60 brew time to `2:15-2:30`.
  - Add Aeropress ratio `1:14.3`.
- **Verification Seam**: `hermes/tests/test_rkb_wiki.py` (`L1`, `pytest`).
