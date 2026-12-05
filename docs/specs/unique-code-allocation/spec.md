---
title: Unique Code Allocation & Rollback L3 Lua Harness Parity Draft Specification
feature_slug: unique-code-allocation
target: rkb-chatbot
tier: subfeature
bounded_context: PaymentSettlement
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-035-redis-lua-harness-direct-load.md
status: living
author: architect
created_date: 2026-12-05
updated_date: 2026-12-05
version: 1.0.3
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-05
---
# Living Spec: Unique Code Allocation & Rollback L3 Lua Harness Parity

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/unique-code-allocation/spec.draft.md`
> Graduates to `docs/specs/unique-code-allocation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature unique-code-allocation --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Update `scripts/test-redis-lua.sh` to directly load and execute `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` against ephemeral Redis on port `16379` so L3 Lua harness verification exercises the real production Lua scripts.

### Problem Statement
- **Trigger**: Running `mise run test:redis:lua` (`scripts/test-redis-lua.sh`).
- **Current Behavior**: `scripts/test-redis-lua.sh:160-188` runs an inline `10..99` snippet for `active_codes` and does not invoke `alloc_paycode.lua`, `release_paycode.lua`, or `rollback_order.lua`.
- **Impact**: L3 shell harness can pass even if the actual `.lua` files under `scripts/lua/` regress.

### Proposed Solution
Replace the inline snippet in `scripts/test-redis-lua.sh` with direct `redis-cli -p 16379 --eval` / `SCRIPT LOAD` invocations of `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` covering primary `[10..99]`, overflow `[100..999]`, score-guarded release, and atomic expiry/cancel stock+paycode rollback.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Direct L3 Verification of Production Lua Scripts
- **Actor**: `L3 Redis Lua Test Harness (scripts/test-redis-lua.sh)`
- **Why this priority**: Eliminates drift between `scripts/lua/*.lua` and L3 shell verification.
- **Independent Test**: `mise run test:redis:lua`.
- **Acceptance Scenarios**:
  1. **Given** ephemeral Redis on port `16379`, **When** `scripts/test-redis-lua.sh` executes, **Then** it directly loads and asserts `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` and passes with exit code `0`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Direct `.lua` File Execution in `scripts/test-redis-lua.sh`
`scripts/test-redis-lua.sh` SHALL directly load and test `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, and `scripts/lua/rollback_order.lua` against ephemeral Redis `16379`.

```gherkin
Scenario: L3 Redis Lua harness exercises production Lua files directly
  Given ephemeral redis-server is running on port 16379
  When scripts/test-redis-lua.sh runs
  Then it loads and tests scripts/lua/alloc_paycode.lua, scripts/lua/release_paycode.lua, and scripts/lua/rollback_order.lua
  And exits with status 0
```
