import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { resolvePeleIcon } from "./icons.ts";
import { buildThemeStyle, injectTheme, loadExcalifontBase64, toTitle } from "./theme.ts";

export type PeleRenderOptions = {
  icons?: (name: string) => string | null;
};

export type PeleRenderResult = {
  svg: string;
  width?: number;
  height?: number;
  type?: string;
};

export type PeleModule = {
  render: (src: string, options?: PeleRenderOptions) => PeleRenderResult;
};

export type RenderOptions = {
  embed?: boolean;
  outDir?: string;
  files?: string[];
  diagramNames?: Record<string, string[]>;
  themeStyle?: string;
  render?: (src: string, options?: PeleRenderOptions) => PeleRenderResult;
};

export type RenderSummary = {
  rendered: number;
  outDir: string;
  embed: boolean;
  files: string[];
};

const PELE_CACHE_HINT = "/home/rizz/.bun/install/cache/pele@1.13.0@@@1/dist/pele.js";

export const DIAGRAM_NAMES: Record<string, string[]> = {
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

export async function loadPele(fallbackPath?: string): Promise<PeleModule> {
  const candidates: string[] = [];
  if (process.env.PELE_PATH) {
    candidates.push(process.env.PELE_PATH);
  }
  candidates.push("pele");
  if (fallbackPath) {
    candidates.push(fallbackPath);
  } else {
    candidates.push(PELE_CACHE_HINT);
  }

  for (const candidate of candidates) {
    try {
      return (await import(candidate)) as PeleModule;
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    `Could not load 'pele'. Set PELE_PATH=/path/to/pele/dist/pele.js (cached hint: ${PELE_CACHE_HINT}) or install it temporarily with \`bun add --no-save pele\`.`,
  );
}

export function walkMarkdown(dir: string): string[] {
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

export async function renderAllDiagrams(opts: RenderOptions = {}): Promise<RenderSummary> {
  const embed = opts.embed ?? false;
  const outDir = opts.outDir ?? "docs/assets/diagrams";
  const diagramNames = opts.diagramNames ?? DIAGRAM_NAMES;
  const render = opts.render ?? (await loadPele()).render;
  const themeStyle = opts.themeStyle ?? buildThemeStyle(loadExcalifontBase64());
  const files = opts.files ?? ["README.md", ...walkMarkdown("docs").sort()];

  mkdirSync(outDir, { recursive: true });

  const written: string[] = [];
  const blockRe = /```mermaid\n([\s\S]*?)```/g;

  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const names = diagramNames[file];

    let idx = 0;
    const updated = raw.replace(blockRe, (match, mermaidSrc: string) => {
      const slug = names?.[idx] ?? `${file.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${idx + 1}`;
      idx++;
      const title = toTitle(slug);
      const { svg } = render(mermaidSrc, { icons: resolvePeleIcon });
      const themed = injectTheme(svg, slug, title, themeStyle);
      const outPath = join(outDir, `${slug}.svg`);
      writeFileSync(outPath, `${themed}\n`, "utf8");
      written.push(outPath);

      if (!embed) return match;

      let relSvg = relative(dirname(file), outPath).replace(/\\/g, "/");
      if (!relSvg.startsWith(".")) relSvg = `./${relSvg}`;
      return `<img src="${relSvg}" alt="${title}" />\n\n<details>\n<summary>Mermaid source</summary>\n\n\`\`\`mermaid\n${mermaidSrc.trimEnd()}\n\`\`\`\n\n</details>`;
    });

    if (embed && idx > 0 && updated !== raw) {
      writeFileSync(file, updated, "utf8");
    }
  }

  return {
    rendered: written.length,
    outDir,
    embed,
    files: written,
  };
}
