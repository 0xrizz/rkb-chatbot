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

const excalifontPath = "docs/assets/fonts/Excalifont-Regular.woff2";
const excalifontBase64 = readFileSync(excalifontPath).toString("base64");

const THEME_STYLE = `<style><![CDATA[
  @font-face {
    font-family: 'Excalifont';
    src: url('data:font/woff2;base64,${excalifontBase64}') format('woff2');
    font-weight: 100 900;
    font-style: normal;
  }
  svg.pele {
    background: transparent !important;
    --pele-bg: transparent;
    --pele-fg: #f4f4f5;
    --pele-muted: #a1a1aa;
    --pele-line: #a1a1aa;
    --pele-surface: #18181b;
    --pele-surface-alt: #27272a;
    --pele-border: #71717a;
    --pele-accent: #3b82f6;
    --pele-series-1: #3b82f6;
    --pele-series-2: #eab308;
    --pele-radius: 6px;
    --pele-font: 'Excalifont', 'Virgil', 'Caveat', 'Architects Daughter', 'Segoe Print', 'Chalkboard SE', 'Comic Neue', cursive, sans-serif;
    font-family: var(--pele-font) !important;
  }
  svg.pele text, svg.pele tspan {
    font-family: var(--pele-font) !important;
  }
  /* Edge and sequence labels: dark monochrome pill so text stays readable on transparent canvas */
  svg.pele .pele-edge-label rect,
  svg.pele .pele-label-bg {
    fill: #18181b !important;
    stroke: #71717a !important;
    stroke-width: 0.75px;
  }
  svg.pele .pele-edge-label text,
  svg.pele .pele-seq-msg text,
  svg.pele .pele-message-text {
    fill: #f4f4f5 !important;
    paint-order: stroke;
    stroke: #18181b;
    stroke-width: 5px;
    stroke-linejoin: round;
  }
  /* Two-step typographic hierarchy: bold 14-16px titles vs 12px edge/frame labels */
  svg.pele .pele-node > text.pele-label,
  svg.pele .pele-cluster-label,
  svg.pele .pele-cluster-title,
  svg.pele .pele-class > text.pele-label,
  svg.pele .pele-actor-participant text.pele-label {
    font-weight: 600 !important;
  }
  svg.pele .pele-edge-label text,
  svg.pele .pele-frame-label,
  svg.pele .pele-frame-kind {
    font-size: 12px !important;
  }
  /* Blue accent: clusters, system participants */
  svg.pele .pele-cluster rect {
    fill: #18181b !important;
    fill-opacity: 0.92 !important;
    stroke: #3b82f6 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-actor-participant rect {
    fill: #18181b !important;
    stroke: #3b82f6 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-cluster-label,
  svg.pele .pele-cluster-title,
  svg.pele .pele-method {
    fill: #93c5fd !important;
  }
  svg.pele .pele-class .pele-divider {
    stroke: #71717a !important;
  }
  /* Yellow accent: human actors, decision diamonds, alt/opt frames, notes */
  svg.pele .pele-actor-actor circle,
  svg.pele .pele-actor-actor path {
    stroke: #eab308 !important;
    fill: #18181b !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-shape-diamond polygon,
  svg.pele .pele-frame rect,
  svg.pele .pele-note rect {
    stroke: #eab308 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-note rect {
    fill: #27272a !important;
  }
  svg.pele .pele-frame rect[stroke="none"],
  svg.pele .pele-state-end circle:first-child {
    fill: #18181b !important;
  }
  svg.pele .pele-actor text.pele-label,
  svg.pele .pele-frame-label,
  svg.pele .pele-frame-kind {
    paint-order: stroke;
    stroke: #18181b;
    stroke-width: 5px;
    stroke-linejoin: round;
  }
  svg.pele .pele-frame-kind,
  svg.pele .pele-frame-label,
  svg.pele .pele-note text {
    fill: #fde047 !important;
  }
  svg.pele .pele-marker {
    fill: #a1a1aa !important;
  }
]]></style>`;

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
    "c4-l3-bot-components",
  ],
  "docs/architecture/data-flows.md": [
    "flow-ingress-consultation",
    "flow-checkout-qris",
    "flow-settlement-matching",
    "flow-invoice-delivery",
    "flow-expiry-rollback",
  ],
  "docs/architecture/deployment-topology.md": [
    "deploy-local-dev",
    "deploy-preprod-network",
    "deploy-preprod-containers",
    "deploy-prod-topology",
  ],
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

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function injectTheme(svg: string, slug: string, title: string): string {
  const safeTitle = escapeXml(title);
  const titleId = `${slug}-title`;
  const withRole = svg.replace(
    /role="graphics-document document"/,
    `role="img" aria-labelledby="${titleId}"`,
  );
  const idx = withRole.indexOf(">");
  if (idx === -1) return withRole;
  const meta = `<title id="${titleId}">${safeTitle}</title>\n<desc>Pre-rendered architecture diagram for ${safeTitle} (rkb-chatbot).</desc>`;
  return `${withRole.slice(0, idx + 1)}\n${meta}\n${THEME_STYLE}\n${withRole.slice(idx + 1)}`;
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
      const title = toTitle(slug);
      const { svg } = render(mermaidSrc);
      const themed = injectTheme(svg, slug, title);
      const outPath = join(outDir, `${slug}.svg`);
      writeFileSync(outPath, `${themed}\n`, "utf8");
      rendered++;

      if (!embed) return _match;

      let relSvg = relative(dirname(file), outPath).replace(/\\/g, "/");
      if (!relSvg.startsWith(".")) relSvg = `./${relSvg}`;
      return `<img src="${relSvg}" alt="${title}" />\n\n<details>\n<summary>Mermaid source</summary>\n\n\`\`\`mermaid\n${mermaidSrc.trimEnd()}\n\`\`\`\n\n</details>`;
    });

    if (embed && idx > 0 && updated !== raw) {
      writeFileSync(file, updated, "utf8");
    }
  }

  console.log(`Rendered ${rendered} SVG diagrams to ${outDir} (embed=${embed}).`);
}

main();
