#!/usr/bin/env bun
/**
 * Renders RKB architecture & workflow diagrams into standalone dark-grid SVG assets
 * under `docs/assets/diagrams/`.
 *
 * Modes:
 *   --manifests   Render declarative JSON specs from `scripts/render-diagram/manifests/*.json`
 *                 (default when manifests exist).
 *   --mermaid     Render Mermaid blocks from non-spec Markdown files via `pele` fallback.
 *
 * Usage:
 *   bun run scripts/render-diagram/index.ts                         # Render manifests (or mermaid if --embed)
 *   bun run scripts/render-diagram/index.ts --manifests             # Render all JSON manifests
 *   bun run scripts/render-diagram/index.ts --only a,b --out <dir>  # Filter manifests by slug
 *   bun run scripts/render-diagram/index.ts --mermaid --embed       # Legacy pele render + embed
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DiagramSpec, renderGridDiagram } from "./grid.ts";
import { renderAllDiagrams } from "./render.ts";
import { loadExcalifontBase64 } from "./theme.ts";

const DEFAULT_MANIFESTS_DIR = "scripts/render-diagram/manifests";
const DEFAULT_OUT_DIR = "docs/assets/diagrams";

type CliArgs = {
  mode?: "manifests" | "mermaid";
  embed: boolean;
  outDir: string;
  only?: Set<string>;
  help: boolean;
};

function printHelp(): void {
  console.log(`Usage: bun run scripts/render-diagram/index.ts [options]

Options:
  --manifests         Render declarative JSON specs from ${DEFAULT_MANIFESTS_DIR}/*.json
  --mermaid           Render Mermaid blocks via pele fallback
  --only <s1,s2>      Render only manifest specs matching the given slugs
  --embed             (with --mermaid) Embed <img> + <details> Mermaid source in Markdown
  --out <dir>         Override SVG output directory (default: ${DEFAULT_OUT_DIR})
  --help, -h          Show this help message

Environment:
  PELE_PATH           Path to pele dist/pele.js (for --mermaid fallback)`);
}

function parseArgs(argv: string[]): CliArgs {
  let mode: "manifests" | "mermaid" | undefined;
  let embed = false;
  let outDir = DEFAULT_OUT_DIR;
  let only: Set<string> | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--manifests") {
      mode = "manifests";
    } else if (arg === "--mermaid") {
      mode = "mermaid";
    } else if (arg === "--embed") {
      embed = true;
    } else if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing directory argument for --out.");
      outDir = next;
      i++;
    } else if (arg === "--only") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing comma-separated slug list for --only.");
      only = new Set(
        next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, embed, outDir, only, help };
}

function listManifestFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => join(dir, f));
}

function renderManifests(outDir: string, only?: Set<string>): number {
  const files = listManifestFiles(DEFAULT_MANIFESTS_DIR);
  if (files.length === 0) {
    console.log(`No JSON manifests found in ${DEFAULT_MANIFESTS_DIR}/.`);
    return 0;
  }

  mkdirSync(outDir, { recursive: true });
  const excalifontBase64 = loadExcalifontBase64();
  const seenSlugs = new Set<string>();
  let rendered = 0;

  for (const file of files) {
    const spec = JSON.parse(readFileSync(file, "utf8")) as DiagramSpec;
    if (seenSlugs.has(spec.slug)) {
      throw new Error(`Duplicate manifest slug "${spec.slug}" in ${file}.`);
    }
    seenSlugs.add(spec.slug);
    if (only && !only.has(spec.slug)) continue;
    const svg = renderGridDiagram(spec, { excalifontBase64 });
    const outPath = join(outDir, `${spec.slug}.svg`);
    writeFileSync(outPath, `${svg}\n`, "utf8");
    rendered++;
  }

  console.log(`Rendered ${rendered} manifest SVG diagram(s) to ${outDir}.`);
  return rendered;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const mode = args.mode ?? (args.embed ? "mermaid" : "manifests");

  if (mode === "mermaid") {
    const summary = await renderAllDiagrams({ embed: args.embed, outDir: args.outDir });
    console.log(
      `Rendered ${summary.rendered} Mermaid SVG diagrams to ${summary.outDir} (embed=${summary.embed}).`,
    );
    return;
  }

  renderManifests(args.outDir, args.only);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
