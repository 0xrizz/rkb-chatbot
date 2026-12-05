---
title: Dynamic QRIS Dangling Root Wrangler Cleanup Draft Specification
feature_slug: dynamic-qris
target: rkb-chatbot
tier: subfeature
bounded_context: PaymentSettlement
prd_ref: "PRD.md#us-04"
approved_dossiers:
  - TECH-034-remove-dangling-root-wrangler.md
status: living
author: architect
created_date: 2026-12-05
updated_date: 2026-12-05
version: 1.0.4
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-05
---
# Living Spec: Dynamic QRIS Dangling Root Wrangler Cleanup

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/dynamic-qris/spec.draft.md`
> Graduates to `docs/specs/dynamic-qris/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature dynamic-qris --json`

---

## 1. Purpose & Problem Framing

### Capability Purpose
Remove the dangling root `workers/wrangler.jsonc` pointing to non-existent `src/index.ts` so Cloudflare Workers deployment and dry-run tooling operate solely on per-worker configs under `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc`.

### Problem Statement
- **Trigger**: Running `wrangler` from `workers/` without `--config`.
- **Current Behavior**: `workers/wrangler.jsonc` (`"main": "src/index.ts"`) still exists on disk and references a non-existent entrypoint.
- **Impact**: Accidental root `wrangler` invocations fail or confuse deploy/dry-run scripts.

### Proposed Solution
Delete `workers/wrangler.jsonc` while keeping `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` intact.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Clean Per-Worker Wrangler Configuration
- **Actor**: `Edge Deployer / CI`
- **Why this priority**: Eliminates dangling entrypoint configuration in `workers/`.
- **Independent Test**: `test ! -f workers/wrangler.jsonc` and `edge/cli.ts check --json`.
- **Acceptance Scenarios**:
  1. **Given** `workers/wrangler.jsonc` is removed, **When** edge checks and per-worker dry-runs execute, **Then** all 3 per-worker configs remain valid with zero dangling root config.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Remove Dangling Root `workers/wrangler.jsonc`
`workers/wrangler.jsonc` SHALL NOT exist on disk; per-worker configs SHALL reside exclusively in `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc`.

```gherkin
Scenario: Dangling root workers/wrangler.jsonc is removed
  Given per-worker configs exist in workers/src/qris, workers/src/pdf, and workers/src/email-ingest
  When workers/wrangler.jsonc is deleted
  Then workers/wrangler.jsonc does not exist on disk
  And edge/cli.ts check passes
```
