---
name: staging-roadmap
description: Use when drafting a non-executable staging roadmap under .scratch/roadmaps/<slug>/ or screening sprint proposals against the 5 RKB escalation triggers.
---

# Staging Roadmap

Draft and screen non-executable roadmap files (`roadmap.draft.md` and `sprint-XX.draft.md`) under `.scratch/roadmaps/<slug>/` before graduation. Enforce `pm` write-seam authority and keep every staged sprint in `status: draft` with `executable: false`.

Consult [references/staging-manifest-schema.md](references/staging-manifest-schema.md) for the exact `sprint-XX.draft.md` frontmatter schema, concrete `sprint-01.draft.md` example, and the 5 `manifest.ts` escalation trigger IDs.

## PM Mode Write-Seam Lock

- **If** `mode get --json` does not return `pm` -> run `bun run .agents/scripts/sdd/cli.ts mode set pm` before creating or editing any file under `.scratch/roadmaps/<slug>/`.

```bash
bun run .agents/scripts/sdd/cli.ts mode get --json
bun run .agents/scripts/sdd/cli.ts mode set pm
```

**PM Write-Authority Boundaries (`roadmap-governance.md`):**
- **Allowed writes**: `.scratch/roadmaps/**`, `docs/roadmaps/**`.
- **Denied writes (`guard pre-tool`)**: `workflows/**`, `hermes/**`, `workers/**`, `scripts/**`, `issues/**`, `tickets/**` (`production_edits_allowed: false`, `ticket_authoring_authority: false`).

## Non-Executable Staging Invariant (`INV-RM-01`)

`graduate.ts` and `parity.ts` parse `sprint-XX.draft.md` (`/^sprint-.*\.md$/`) and optional `roadmap.draft.md` with YAML frontmatter — never standalone YAML manifest files. Every staged file MUST declare `status: draft` and `executable: false`.

## Five-Trigger Screening Workflow

1. Author `.scratch/roadmaps/<slug>/sprint-01.draft.md` (and optional `roadmap.draft.md`) with required frontmatter (`id`, `roadmap_slug`, `status: draft`, `executable: false`, `tickets`, `feature_slugs`, `escalation_briefs`).
2. Screen every sprint against the exact 5 `manifest.ts` trigger IDs:
   - `redis-keyspace-lua-cas`
   - `google-sheets-schema`
   - `docker-network-rkb-internal`
   - `pola-a-ingress-50ms`
   - `cloudflare-worker-contract`
3. **If** a sprint modifies any of the 5 trigger surfaces -> add an entry to `escalation_briefs` with `status: open` and halt graduation until `architect` resolves it.
4. Preview parser compliance before handoff to `living-sprint-breakdown`:

```bash
bun run .agents/scripts/roadmap/cli.ts graduate <slug> --dry-run --json
```

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "I will create a standalone YAML manifest to summarize the roadmap." | `graduate.ts` and `parity.ts` ignore standalone YAML files. Use `sprint-XX.draft.md` and `roadmap.draft.md`. |
| "I will set `executable: true` in `.scratch/roadmaps/` to test `waves` early." | Staging files must stay `status: draft` and `executable: false`. Promote via `graduate`. |
| "This Redis change is minor, so I will omit `redis-keyspace-lua-cas`." | Any touch on the 5 trigger surfaces requires an `escalation_briefs` entry and `architect` review. |
| "I am in `pm` mode, so I will quickly patch `tickets/` too." | `guard pre-tool` denies `pm` writes to `tickets/`, `issues/`, and runtime code. |

## Red Flags

- Authoring standalone YAML manifests or invented generic trigger names.
- Setting `status: living` or `executable: true` inside `.scratch/roadmaps/<slug>/`.
- Editing `tickets/`, `issues/`, `workflows/**`, `hermes/**`, `workers/**`, or `scripts/**` in `pm` mode.
