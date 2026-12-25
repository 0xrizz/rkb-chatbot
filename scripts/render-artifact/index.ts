import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { validateManifest } from "./schema.ts";
import { captureHtmlToPng } from "./screenshot.ts";
import { renderEvalArtifactHtml } from "./template.ts";

const DEFAULT_MANIFEST = "scripts/render-artifact/manifests/eval-hermes-v1-2-0.json";
const DEFAULT_OUT = "docs/assets/screenshots/edd-deepeval-promptfoo.png";

interface CliOptions {
  manifestPath: string;
  outPath: string;
  htmlOnly: boolean;
  help: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let manifestPath = DEFAULT_MANIFEST;
  let outPath = DEFAULT_OUT;
  let htmlOnly = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--html-only") {
      htmlOnly = true;
    } else if (arg === "--manifest") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing path after --manifest");
      manifestPath = next;
      i += 1;
    } else if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing path after --out");
      outPath = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { manifestPath, outPath, htmlOnly, help };
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/render-artifact/index.ts [options]

Options:
  --manifest <path>  Path to eval artifact manifest JSON
                     (default: ${DEFAULT_MANIFEST})
  --out <path>       Output PNG path (or HTML path when --html-only is set)
                     (default: ${DEFAULT_OUT})
  --html-only        Write rendered HTML instead of capturing PNG with Chrome
  --help, -h         Show this help text

Environment:
  CHROME_BIN         Path to headless Chrome/Chromium binary`);
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const manifestAbs = resolve(opts.manifestPath);
  const rawText = readFileSync(manifestAbs, "utf8");
  const manifest = validateManifest(JSON.parse(rawText) as unknown);
  const html = renderEvalArtifactHtml(manifest);

  if (opts.htmlOnly) {
    const outAbs = resolve(opts.outPath);
    mkdirSync(dirname(outAbs), { recursive: true });
    writeFileSync(outAbs, html, "utf8");
    console.log(`Wrote HTML artifact: ${outAbs} (${html.length} bytes)`);
    return;
  }

  const result = captureHtmlToPng({
    html,
    outPath: opts.outPath,
  });
  console.log(
    `Wrote PNG artifact: ${result.outPath} (${result.width}x${result.height}, ${result.bytes} bytes)`,
  );
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`render-artifact failed: ${message}`);
  process.exit(1);
}
