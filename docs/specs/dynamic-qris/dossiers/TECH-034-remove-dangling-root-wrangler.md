---
id: TECH-034
title: "Remove Dangling Root workers/wrangler.jsonc"
category: technical-spec
status: accepted
domain: "dynamic-qris"
date: "2026-12-05"
decision_makers:
  - architect
  - user
governing_tickets:
  - RKB-125
supersedes: []
---

# TECH-034: Remove Dangling Root `workers/wrangler.jsonc`

## 1. Context, Scope & One-Way Door Approval
- **Context**: `workers/wrangler.jsonc:1-5` points to `"main": "src/index.ts"`, which does not exist. Per `[REQ-014-02]`, per-worker configs live in `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc`.
- **`[One-Way Door]` Human Approval**: Approved by user during `/grilling` (`F8: A`, `F12: A`) for `workers/**`.

## 2. Contract & Implementation Seams
- Delete `workers/wrangler.jsonc`.
- Preserve `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` and `workers/tests/`.
- **Verification Seam**: `test ! -f workers/wrangler.jsonc && mise x bun -- .agents/scripts/edge/cli.ts check --json`.
