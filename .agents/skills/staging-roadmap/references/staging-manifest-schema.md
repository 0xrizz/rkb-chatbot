# Staging Sprint Schema and Escalation Triggers

Reference schema for `staging-roadmap`. Load this file when authoring `.scratch/roadmaps/<slug>/sprint-XX.draft.md` or `roadmap.draft.md` and screening sprint proposals.

## Required Staging Files

Place staging files under `.scratch/roadmaps/<slug>/`:
- `sprint-XX.draft.md` (required, matches `/^sprint-.*\.md$/`, e.g., `sprint-01.draft.md`)
- `roadmap.draft.md` (optional roadmap overview)

Required YAML frontmatter fields on `sprint-XX.draft.md`:
- `id`: sprint identifier (e.g., `sprint-01`)
- `roadmap_slug`: target roadmap slug
- `status`: `draft`
- `executable`: `false`
- `tickets`: array of ticket IDs (and/or `feature_slugs` array)
- `escalation_briefs`: array (empty `[]` when no trigger fires)

## Concrete `sprint-01.draft.md` Example

```yaml
---
id: sprint-01
roadmap_slug: qris-checkout-hardening
status: draft
executable: false
feature_slugs:
  - qris-mutation
tickets:
  - RKB-101
  - RKB-102
escalation_briefs:
  - id: ESC-01
    trigger: redis-keyspace-lua-cas
    status: open
    summary: "Adds idemp:qris:{tx_id} keyspace and Lua CAS lock release"
---

# Sprint 01: QRIS Checkout Hardening

Non-executable staging breakdown. Pending architect resolution on `ESC-01` before graduation.
```

## Five Exact `manifest.ts` Escalation Trigger IDs

Screen every sprint proposal against these 5 exact IDs from `roadmap/lib/manifest.ts`:

1. `redis-keyspace-lua-cas` — Modifies Redis keyspaces, TTL policies, or Lua CAS scripts.
2. `google-sheets-schema` — Modifies Google Sheets column layouts, tabs, or Zero-Write sync contracts.
3. `docker-network-rkb-internal` — Modifies `rkb_internal` (`172.28.10.0/24`) Docker network topology or container routing.
4. `pola-a-ingress-50ms` — Modifies Pola A `< 50 ms` Telegram webhook Fast-ACK ingress paths.
5. `cloudflare-worker-contract` — Modifies Cloudflare Worker V8, EMVCo QRIS, PostalMime email, or `pdf-lib` contracts.

**If** any of these 5 triggers matches a sprint -> add an `escalation_briefs` entry with `status: open` and halt graduation until `architect` resolves it.
