# Diagram Visual System (`theSeniorDev` × `Excalifont`) Implementation Plan

> **For agentic workers:** Execute via `script-lead-orchestrator` (`script-implementer` + `script-adversarial-reviewer` + `visual-reviewer` per wave) on branch `feat/diagram-visual-system`.

**Goal:** Upgrade all 28 SVG diagrams in `docs/assets/diagrams/` to a cohesive, landscape-locked (`W/H >= 1.33`, zero portrait), visual-first dark grid system inspired by `theSeniorDev` (`fv-q2i-hTis`) while keeping `rkb-chatbot`'s signature `Excalifont` typography and zero runtime coupling.

**Architecture:** Hybrid renderer under `scripts/render-diagram/`:
- New zero-dependency declarative JSON → SVG grid engine (`palette.ts`, `icons.ts`, `grid.ts`, `manifests/*.json`) wired into `scripts/render-diagram/index.ts`.
- Keeps `pele@1.13.0` fallback (`render.ts`) for any unmigrated Mermaid diagram, now also wired to `RenderOptions.icons` from `icons.ts`.
- Strictly workstation-only: zero new npm deps, zero external CDNs, zero edits to `bot/`, `hermes/`, `workers/`, `workflows/`, `docker-compose*.yml`, `docs/adr/`, `docs/specs/`, or `docs/archive/`.
- **Mermaid Sync (`Q14: B`, `Q15: B`):** Update **ONLY** the collapsible `<details>` Mermaid source blocks (never surrounding prose!) across all 9 docs embedding the 28 SVGs (`README.md`, `docs/architecture/{c4-context-container,c4-components,data-flows,deployment-topology,domain-design-proposal,local-dev-tools-proposal}.md`, `docs/agents/spec-driven-development.md`, `docs/PRD.md`) so direction (`LR`), labels, and a 1-line pointer to `scripts/render-diagram/manifests/<slug>.json` stay aligned with the new landscape SVGs.

**Spec:** Session Brain dossiers `RSH-theseniordev-diagram-style.md`, `RSH-current-diagrams-audit.md`, and locked decisions `Q1`–`Q15`.

## Global Visual Contract (`Q1`–`Q13`)

- **Canvas & Frame:** Outer matte `#070707` with subtle `#161616` square grid + faint `+` intersections. Inner rounded landscape card `#121212` (`rx="12"`, stroke `#262626`).
- **Header:** Top-left `Excalifont` title + small muted `monospace` eyebrow (e.g. `C4 · LEVEL 3`, `FLOW · CHECKOUT`). Top-right compact semantic legend pills / badge (no heavy watermark).
- **Aspect Ratio (Zero Portrait):**
  - Default: `1280 × 800` (`16:10`, `W/H = 1.60`)
  - Dense C4 / deploy: `1280 × 900` (`W/H = 1.42`)
  - Wide linear flow: `1280 × 680` (`W/H = 1.88`)
  - Hard invariant: every generated SVG has **`W/H >= 1.33`**.
- **Typography (Dual-Voice):**
  - `Excalifont` (embedded base64 `Excalifont-Regular.woff2` via `theme.ts`) for titles, node labels, and short descriptions.
  - System `monospace` (`ui-monospace, "JetBrains Mono", Menlo, monospace`) for file paths, ports (`:8642`), CLI commands, Redis keys, and eyebrow tags.
- **Palette (Muted Semantic Tints):**
  - `blue` (container/network/context): border `#60A5FA`, fill `rgba(59,130,246,0.12)`
  - `emerald` (user/success/skills/settlement): border `#34D399`, fill `rgba(16,185,129,0.12)`
  - `amber` (payment/QRIS/tools/PDF/Redis): border `#FBBF24`, fill `rgba(245,158,11,0.12)`
  - `purple` (AI/Hermes/agent/subagent): border `#C084FC`, fill `rgba(168,85,247,0.12)`
  - `rose` (guardrail/security/error/circuit breaker): border `#FB7185`, fill `rgba(244,63,94,0.12)`
  - `slate` (neutral/external/dashed boundary): border `#71717A`, fill `rgba(113,113,122,0.10)`
- **Visual-First Balance (No Max-1-Icon Cap):**
  - Concise text: `1–4` word node titles + max `1–2` short `monospace` sublabels (no paragraphs).
  - Flexible rich iconography: combine header icons, per-slot/row mini-icons, icon-only integration trays, and custom SVG motifs (`neural-net`, `agent-loop`, `db-stack`, `qris-grid`, `shield`, `terminal`, `file-pdf`, `mail`, `telegram`, `n8n`, `cloudflare`, `docker`, `redis`, `sheets`, `git-branch`, etc.), stroked in the node's semantic accent color.
  - Whitespace ~25–35%; orthogonal 90° elbow connectors with small arrowheads (curved only for loops).
- **Accessibility & Security:** `<title>`, `<desc>`, `role="img"`, `aria-labelledby`, strict XML escaping on all dynamic strings, zero external URLs.

---

## Wave Plan

### Wave 0: Foundation (`RENDER-GRID-W0`)
**Scope:** `scripts/render-diagram/**`
- Create `scripts/render-diagram/palette.ts` — semantic dark grid tokens (`canvas`, `card`, `border`, 6 muted tints/borders).
- Create `scripts/render-diagram/icons.ts` — 100% offline inline SVG icon & motif registry (`renderIcon(name, x, y, size, color)` + `resolvePeleIcon(name)`).
- Create `scripts/render-diagram/grid.ts` — declarative JSON → SVG renderer supporting:
  - `DiagramSpec` (`slug`, `title`, `eyebrow`, `width`, `height`, `legend`, `groups`, `nodes`, `trays`, `edges`, `notes`)
  - Outer `#070707` grid + `+` intersections, inner `#121212` card, `Excalifont` `@font-face` + `monospace` dual-voice styles
  - Solid/dashed/hatched groups & nodes, inline header/row icons, custom SVG motifs, horizontal icon-only trays
  - Orthogonal 90° elbow & curved-loop connectors with arrowheads and inline pill labels
  - Strict validation: rejects portrait dimensions (`width / height < 1.33`), unknown icon names, out-of-bounds coordinates, missing `<title>` text
  - Strict XML escaping for all text
- Update `scripts/render-diagram/index.ts` — add `--manifests` / default mode rendering all `scripts/render-diagram/manifests/*.json` (while preserving `--mermaid` / `pele` fallback wired with `resolvePeleIcon`).
- Create `scripts/render-diagram/grid.test.ts` — offline unit tests verifying landscape aspect-ratio guard, XML escaping, icon & motif rendering, dual-voice font CSS, orthogonal elbow paths, zero external URLs, and manifest validation.
- **Verify:** `bun test scripts/render-diagram/` passes; `script-adversarial-reviewer` APPROVE.

### Wave 1: 8 Flagship Active Diagrams (`RENDER-GRID-W1`)
**Scope:** `scripts/render-diagram/manifests/**,docs/assets/diagrams/**`
Author accurate, concise declarative manifests (grounded in actual repo docs/architecture) and render:
1. `system-overview.svg` (`1280 × 800`)
2. `c4-l1-system-context.svg` (`1280 × 800`)
3. `c4-l2-container-architecture.svg` (`1280 × 900`)
4. `c4-l3-bot-components.svg` (`1280 × 800`)
5. `c4-l3-hermes-components.svg` (`1280 × 800`)
6. `c4-l3-workers-components.svg` (`1280 × 800`)
7. `c4-l3-workflows-components.svg` (`1280 × 800`)
8. `sdd-lifecycle-flow.svg` (`1280 × 800`)
- **Verify:** Render all 8, verify `W/H >= 1.33` & valid XML, inspect ALL 8 via `visual-reviewer` (temp PNGs in Session Brain scratch), `script-adversarial-reviewer` APPROVE.

### Wave 2: 9 Flow & Deploy Diagrams (`RENDER-GRID-W2`)
**Scope:** `scripts/render-diagram/manifests/**,docs/assets/diagrams/**`
Author manifests and render:
1. `flow-ingress-consultation.svg` (`1280 × 800`)
2. `flow-checkout-qris.svg` (`1280 × 800`)
3. `flow-settlement-matching.svg` (`1280 × 800`)
4. `flow-invoice-delivery.svg` (`1280 × 800`)
5. `flow-expiry-rollback.svg` (`1280 × 680`)
6. `deploy-local-dev.svg` (`1280 × 800`)
7. `deploy-preprod-network.svg` (`1280 × 800`)
8. `deploy-preprod-containers.svg` (`1280 × 900`)
9. `deploy-prod-topology.svg` (`1280 × 900`)
- **Verify:** Render all 9, verify `W/H >= 1.33` & valid XML, inspect representative/all via `visual-reviewer` (temp PNGs in Session Brain scratch), `script-adversarial-reviewer` APPROVE.

### Wave 3: 11 Proposal & PRD Diagrams (`RENDER-GRID-W3`)
**Scope:** `scripts/render-diagram/manifests/**,docs/assets/diagrams/**`
**Hard rule:** Only replace SVG files in `docs/assets/diagrams/`; prose inside `docs/PRD.md` and `docs/architecture/*-proposal.md` stays untouched (only `<details>` Mermaid blocks are synced in Wave 4 per `Q15: B`).
Author manifests and render:
1. `prd-two-tier-architecture.svg` (`1280 × 800`)
2. `proposal-ddd-01-context-map.svg` (`1280 × 800`)
3. `proposal-ddd-02-catalog-aggregate.svg` (`1280 × 800`)
4. `proposal-ddd-03-order-aggregate.svg` (`1280 × 800`)
5. `proposal-ddd-04-order-state-machine.svg` (`1280 × 800`)
6. `proposal-ddd-05-settlement-aggregate.svg` (`1280 × 800`)
7. `proposal-ddd-06-invoice-aggregate.svg` (`1280 × 800`)
8. `proposal-ddd-07-two-tier-sequence.svg` (`1280 × 800`)
9. `proposal-ddd-08-sdd-lifecycle.svg` (`1280 × 800`)
10. `proposal-local-dev-01-stack.svg` (`1280 × 800`)
11. `proposal-local-dev-02-workflow.svg` (`1280 × 800`)
- **Verify:** All **28/28** SVGs pass XML validity, `W/H >= 1.33` (`0` portrait!), `Excalifont` embedded, zero external URLs; `visual-reviewer` inspects Wave 3 samples.

### Wave 4: Collapsible `<details>` Mermaid Sync (`RENDER-GRID-W4`, `Q14: B`, `Q15: B`)
**Scope:** `README.md,docs/PRD.md,docs/agents/spec-driven-development.md,docs/architecture/{c4-context-container,c4-components,data-flows,deployment-topology,domain-design-proposal,local-dev-tools-proposal}.md`
- Update **ONLY** the collapsible `<details>` Mermaid blocks (never surrounding prose!) for all 28 diagrams:
  - Set root direction to `LR` where applicable to match the new landscape SVGs.
  - Keep labels/ports/routes aligned with `scripts/render-diagram/manifests/<slug>.json`.
  - Add a 1-line pointer inside `<summary>` or right above the fenced block noting `Source of truth for SVG: scripts/render-diagram/manifests/<slug>.json`.
- **Verify:** `git diff` confirms zero prose changes outside `<details>` blocks; `script-adversarial-reviewer` runs final `MERGE_BASE..HEAD` review; `bun test scripts/render-diagram/ scripts/render-artifact/` passes; push `feat/diagram-visual-system` and open 1 PR (do NOT merge).
