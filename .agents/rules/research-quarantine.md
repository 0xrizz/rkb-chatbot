---
trigger: always_on
description: "Quarantine RSH-*.md and GRILL-*.md files inside Session Brain and block repository writes."
---

# Research Quarantine

Keep all `RSH-*.md` research notes and `GRILL-*.md` grilling reports inside Session Brain (`<appDataDir>/brain/<conversation-id>/`). Never create, edit, or commit `RSH-*.md` or `GRILL-*.md` inside repository paths (`.scratch/**`, `dossiers/**`, `docs/specs/**`, or other target directories).

## Guard and Validation Enforcement

- `mise x bun -- .agents/scripts/sdd/cli.ts guard pre-tool` blocks `write_file` and `edit_file` calls targeting `RSH-*.md` or `GRILL-*.md` across `.scratch/**`, `dossiers/**`, and `docs/specs/**`.
- `mise x bun -- .agents/scripts/sdd/cli.ts validate` scans `.scratch/**`, `dossiers/**`, and `docs/specs/**` and rejects any `RSH-*.md` or `GRILL-*.md` files present in repository directories.

## Superseding Legacy Target Instructions

This rule supersedes legacy target `AGENTS.md` instructions (`ADV-RKB-02`) that directed agents to commit `RSH-*.md` into `dossiers/`. Repository `dossiers/` directories hold only accepted `TECH-XXX` technical design dossiers.
