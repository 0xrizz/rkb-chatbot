#!/usr/bin/env bun
/**
 * Pre-renders Mermaid diagrams from non-spec Markdown files into standalone
 * themed SVG assets under `docs/assets/diagrams/` using `obsidianmd/pele`.
 *
 * Usage:
 *   bun run scripts/render-diagram/index.ts              # Render SVGs only
 *   bun run scripts/render-diagram/index.ts --embed      # Render SVGs and embed <img> + <details>
 *   bun run scripts/render-diagram/index.ts --out <dir>  # Override output directory
 */
import { renderAllDiagrams } from "./render.ts";

function printHelp(): void {
  console.log(`Usage: bun run scripts/render-diagram/index.ts [options]

Options:
  --embed       Render SVGs and embed <img> + <details> Mermaid source in Markdown
  --out <dir>   Override SVG output directory (default: docs/assets/diagrams)
  --help, -h    Show this help message

Environment:
  PELE_PATH     Path to pele dist/pele.js (hint: /home/rizz/.bun/install/cache/pele@1.13.0@@@1/dist/pele.js)`);
}

function parseArgs(argv: string[]): { embed: boolean; outDir?: string; help: boolean } {
  let embed = false;
  let outDir: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--embed") {
      embed = true;
    } else if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing directory argument for --out.");
      }
      outDir = next;
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { embed, outDir, help };
}

async function main(): Promise<void> {
  const { embed, outDir, help } = parseArgs(process.argv.slice(2));
  if (help) {
    printHelp();
    return;
  }

  const summary = await renderAllDiagrams({ embed, outDir });
  console.log(
    `Rendered ${summary.rendered} SVG diagrams to ${summary.outDir} (embed=${summary.embed}).`,
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
