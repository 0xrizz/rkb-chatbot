---
id: TECH-035
title: "Direct Lua File Loading in scripts/test-redis-lua.sh"
category: technical-spec
status: accepted
domain: "unique-code-allocation"
date: "2026-12-05"
decision_makers:
  - architect
  - user
governing_tickets:
  - RKB-127
supersedes: []
---

# TECH-035: Direct Lua File Loading in `scripts/test-redis-lua.sh`

## 1. Context, Scope & One-Way Door Approval
- **Context**: `scripts/test-redis-lua.sh:160-188` currently tests an inline `10..99` snippet instead of loading `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua`.
- **`[One-Way Door]` Human Approval**: Approved by user during `/grilling` (`F11: A`, `F12: A`) for `scripts/**`.

## 2. Contract & Implementation Seams
- **File**: `scripts/test-redis-lua.sh`
  - Directly load and test `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` against ephemeral Redis `16379`.
  - Pass `shellcheck` and `shfmt` (`mise run lint:code`).
- **Verification Seam**: `mise run test:redis:lua` (`L3`).
