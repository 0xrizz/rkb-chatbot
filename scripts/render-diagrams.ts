#!/usr/bin/env bun
/**
 * Pre-renders Mermaid diagrams from non-spec Markdown files into standalone
 * themed SVG assets under `docs/assets/diagrams/` using `obsidianmd/pele`.
 *
 * Usage:
 *   bun run scripts/render-diagrams.ts          # Render SVGs only
 *   bun run scripts/render-diagrams.ts --embed  # Render SVGs and embed ![](...) + <details> in Markdown
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

type PeleModule = {
  render: (src: string) => { svg: string; width?: number; height?: number; type?: string };
};

async function loadPele(): Promise<PeleModule> {
  try {
    return (await import("pele")) as PeleModule;
  } catch {
    const fallback = process.env.PELE_PATH ?? "/tmp/pele-inspect/node_modules/pele/dist/pele.js";
    try {
      return (await import(fallback)) as PeleModule;
    } catch {
      console.error(
        "Could not load 'pele'. Install it temporarily (e.g. `bun add --no-save pele`) or set PELE_PATH=/path/to/pele/dist/pele.js.",
      );
      process.exit(1);
    }
  }
}

const THEME_STYLE = `<style>
  svg.pele {
    background: transparent !important;
    --pele-bg: transparent;
    --pele-fg: #f4f4f5;
    --pele-muted: #a1a1aa;
    --pele-line: #71717a;
    --pele-surface: #18181b;
    --pele-surface-alt: #27272a;
    --pele-border: #3f3f46;
    --pele-accent: #3b82f6;
    --pele-series-1: #3b82f6;
    --pele-series-2: #eab308;
    --pele-radius: 6px;
    --pele-font: 'Virgil', 'Caveat', 'Architects Daughter', 'Segoe Print', 'Chalkboard SE', 'Comic Neue', cursive, sans-serif;
    font-family: var(--pele-font) !important;
  }
  svg.pele text, svg.pele tspan {
    font-family: var(--pele-font) !important;
  }
  /* Edge & sequence labels: dark monochrome pill so text stays readable on transparent canvas */
  svg.pele .pele-edge-label rect,
  svg.pele .pele-label-bg {
    fill: #18181b !important;
    stroke: #3f3f46 !important;
    stroke-width: 0.75px;
  }
  svg.pele .pele-edge-label text,
  svg.pele .pele-seq-msg text,
  svg.pele .pele-message-text {
    fill: #f4f4f5 !important;
  }
  /* Blue accent: clusters, system participants, primary markers */
  svg.pele .pele-cluster rect {
    fill: rgba(24, 24, 27, 0.72) !important;
    stroke: #3b82f6 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-actor-participant rect {
    fill: #18181b !important;
    stroke: #3b82f6 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-cluster-label,
  svg.pele .pele-cluster-title {
    fill: #93c5fd !important;
  }
  /* Yellow accent: human actors, decision diamonds, alt/opt frames, notes */
  svg.pele .pele-actor-actor rect,
  svg.pele .pele-shape-diamond polygon,
  svg.pele .pele-frame rect,
  svg.pele .pele-note rect {
    stroke: #eab308 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-note rect {
    fill: #27272a !important;
  }
  svg.pele .pele-frame-kind,
  svg.pele .pele-frame-label,
  svg.pele .pele-note text {
    fill: #fde047 !important;
  }
  svg.pele .pele-marker {
    fill: #3b82f6 !important;
  }
</style>`;

const DIAGRAM_NAMES: Record<string, string[]> = {
  "README.md": ["system-overview"],
  "docs/PRD.md": ["prd-two-tier-architecture"],
  "docs/agents/spec-driven-development.md": ["sdd-lifecycle-flow"],
  "docs/architecture/c4-context-container.md": [
    "c4-l1-system-context",
    "c4-l2-container-architecture",
  ],
  "docs/architecture/c4-components.md": [
    "c4-l3-hermes-components",
    "c4-l3-workers-components",
    "c4-l3-workflows-components",
  ],
  "docs/architecture/data-flows.md": [
    "flow-ingress-consultation",
    "flow-checkout-qris",
    "flow-settlement-delivery",
    "flow-expiry-rollback",
  ],
  "docs/architecture/deployment-topology.md": ["deploy-local-dev", "deploy-preprod-edge"],
  "docs/architecture/domain-design-proposal.md": [
    "proposal-ddd-01-context-map",
    "proposal-ddd-02-catalog-aggregate",
    "proposal-ddd-03-order-aggregate",
    "proposal-ddd-04-order-state-machine",
    "proposal-ddd-05-settlement-aggregate",
    "proposal-ddd-06-invoice-aggregate",
    "proposal-ddd-07-two-tier-sequence",
    "proposal-ddd-08-sdd-lifecycle",
  ],
  "docs/architecture/local-dev-tools-proposal.md": [
    "proposal-local-dev-01-stack",
    "proposal-local-dev-02-workflow",
  ],
};

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (
        full.startsWith("docs/specs") ||
        full.startsWith("docs/archive") ||
        full.startsWith("docs/superpowers") ||
        full.startsWith("docs/assets")
      ) {
        continue;
      }
      out.push(...walkMarkdown(full));
    } else if (full.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

function injectTheme(svg: string): string {
  const idx = svg.indexOf(">");
  if (idx === -1) return svg;
  return `${svg.slice(0, idx + 1)}\n${THEME_STYLE}\n${svg.slice(idx + 1)}`;
}

function toTitle(slug: string): string {
  return slug
    .split("-")
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
}

async function main() {
  const embed = process.argv.includes("--embed");
  const { render } = await loadPele();
  const outDir = "docs/assets/diagrams";
  mkdirSync(outDir, { recursive: true });

  const files = ["README.md", ...walkMarkdown("docs").sort()];
  let rendered = 0;

  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    // Match either standalone ```mermaid blocks or already-embedded ![...](...)\n\n<details>...\n```mermaid...```\n</details>
    const names = DIAGRAM_NAMES[file];
    const blockRe =
      /(?:(?:!\[[^\]]*\]\([^)]*assets\/diagrams\/[^)]+\.svg\)|<img\s+src="[^"]*assets\/diagrams\/[^"]+\.svg"[^>]*\/?>)\s*\n+(?:<details>\s*\n*<summary>Mermaid source<\/summary>\s*\n+)?)*```mermaid\n([\s\S]*?)```(?:\s*\n+<\/details>)*/g;

    let idx = 0;
    const updated = raw.replace(blockRe, (_match, mermaidSrc: string) => {
      const slug = names?.[idx] ?? `${file.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${idx + 1}`;
      idx++;
      const { svg } = render(mermaidSrc);
      const themed = injectTheme(svg);
      const outPath = join(outDir, `${slug}.svg`);
      writeFileSync(outPath, `${themed}\n`, "utf8");
      rendered++;

      if (!embed) return _match;

      let relSvg = relative(dirname(file), outPath).replace(/\\/g, "/");
      if (!relSvg.startsWith(".")) relSvg = `./${relSvg}`;
      const title = toTitle(slug);
      return `<img src="${relSvg}" alt="${title}" />\n\n<details>\n<summary>Mermaid source</summary>\n\n\`\`\`mermaid\n${mermaidSrc.trimEnd()}\n\`\`\`\n\n</details>`;
    });

    if (embed && idx > 0 && updated !== raw) {
      writeFileSync(file, updated, "utf8");
    }
  }

  console.log(`Rendered ${rendered} SVG diagrams to ${outDir} (embed=${embed}).`);
}

main();
