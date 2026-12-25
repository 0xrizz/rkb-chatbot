import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const DEFAULT_CHROME_CANDIDATES = [
  "/home/rizz/.local/bin/google-chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;

export interface CaptureOptions {
  readonly html: string;
  readonly outPath: string;
  readonly width?: number;
  readonly height?: number;
  readonly deviceScaleFactor?: number;
  readonly timeoutMs?: number;
  readonly chromeBin?: string;
}

export interface CaptureResult {
  readonly outPath: string;
  readonly chromeBin: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export function resolveChromeBin(
  env: Record<string, string | undefined> = process.env,
  existsFn: (path: string) => boolean = existsSync,
): string {
  const configured = env.CHROME_BIN?.trim();
  if (configured) {
    if (!existsFn(configured)) {
      throw new Error(
        `CHROME_BIN is set to "${configured}", but the file does not exist. Set CHROME_BIN to an executable Chrome/Chromium binary.`,
      );
    }
    return configured;
  }

  for (const candidate of DEFAULT_CHROME_CANDIDATES) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `No headless Chrome/Chromium binary found. Install Chrome or set CHROME_BIN=/path/to/google-chrome (checked: ${DEFAULT_CHROME_CANDIDATES.join(", ")}).`,
  );
}

export function captureHtmlToPng(opts: CaptureOptions): CaptureResult {
  const chromeBin = opts.chromeBin ?? resolveChromeBin();
  const width = opts.width ?? 1280;
  const height = opts.height ?? 660;
  const deviceScaleFactor = opts.deviceScaleFactor ?? 2;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const outPath = resolve(opts.outPath);

  mkdirSync(dirname(outPath), { recursive: true });

  const tempHtmlPath = join(tmpdir(), `rkb-render-artifact-${process.pid}-${Date.now()}.html`);
  writeFileSync(tempHtmlPath, opts.html, "utf8");

  try {
    const proc = Bun.spawnSync(
      [
        chromeBin,
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--hide-scrollbars",
        `--force-device-scale-factor=${deviceScaleFactor}`,
        `--window-size=${width},${height}`,
        "--virtual-time-budget=2000",
        `--screenshot=${outPath}`,
        `file://${tempHtmlPath}`,
      ],
      {
        timeout: timeoutMs,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    if (proc.exitCode !== 0) {
      const stderr = new TextDecoder().decode(proc.stderr).trim();
      const detail = stderr ? `\n${stderr.slice(0, 600)}` : "";
      throw new Error(
        `Headless Chrome exited with code ${String(proc.exitCode)} using "${chromeBin}".${detail}`,
      );
    }

    if (!existsSync(outPath)) {
      throw new Error(`Headless Chrome exited 0 but did not write output PNG: ${outPath}`);
    }

    const bytes = statSync(outPath).size;
    if (bytes === 0) {
      throw new Error(`Rendered PNG is empty: ${outPath}`);
    }

    return {
      outPath,
      chromeBin,
      width: width * deviceScaleFactor,
      height: height * deviceScaleFactor,
      bytes,
    };
  } finally {
    rmSync(tempHtmlPath, { force: true });
  }
}
