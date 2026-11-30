import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CliEnvelope } from "../../../sdd/artifacts/lib/envelope.ts";
import {
  type BannedApiRule,
  type EdgeCheckData,
  matchBannedSpecifier,
  runEdgeCheck,
} from "../cli.ts";

const CLI_PATH = path.resolve(import.meta.dir, "../cli.ts");
const PRELOAD_PATH = path.resolve(import.meta.dir, "./preload.ts");

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root: string, relPath: string, content: string): void {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
}

async function runCliSubprocess(
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", "--preload", PRELOAD_PATH, CLI_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("matchBannedSpecifier", () => {
  test("matches all 13 banned specifiers and subpaths without false-positive prefix matches", () => {
    const expected: Record<string, Exclude<BannedApiRule, "WORKERS_DIR_ABSENT">> = {
      puppeteer: "BANNED_HEADLESS_BROWSER",
      "puppeteer/lib/esm/puppeteer": "BANNED_HEADLESS_BROWSER",
      "puppeteer-core": "BANNED_HEADLESS_BROWSER",
      playwright: "BANNED_HEADLESS_BROWSER",
      "playwright/test": "BANNED_HEADLESS_BROWSER",
      canvas: "BANNED_NATIVE_PDF_OR_IMAGE",
      "node-canvas": "BANNED_NATIVE_PDF_OR_IMAGE",
      sharp: "BANNED_NATIVE_PDF_OR_IMAGE",
      pdfkit: "BANNED_NATIVE_PDF_OR_IMAGE",
      "html-pdf": "BANNED_NATIVE_PDF_OR_IMAGE",
      wkhtmltopdf: "BANNED_NATIVE_PDF_OR_IMAGE",
      "node:fs": "BANNED_NODE_OS_API",
      "node:fs/promises": "BANNED_NODE_OS_API",
      fs: "BANNED_NODE_OS_API",
      "fs/promises": "BANNED_NODE_OS_API",
      "node:child_process": "BANNED_NODE_OS_API",
      child_process: "BANNED_NODE_OS_API",
    };

    for (const [spec, rule] of Object.entries(expected)) {
      expect(matchBannedSpecifier(spec)).toBe(rule);
    }

    expect(matchBannedSpecifier("pdf-lib")).toBeNull();
    expect(matchBannedSpecifier("postal-mime")).toBeNull();
    expect(matchBannedSpecifier("fs-extra")).toBeNull();
    expect(matchBannedSpecifier("sharpener")).toBeNull();
    expect(matchBannedSpecifier("canvas-confetti")).toBeNull();
  });
});

describe("runEdgeCheck AST scanner", () => {
  test("passes clean pdf-lib and postal-mime Workers and skips isTypeOnly imports/exports", () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "workers/src/index.ts",
      [
        'import { PDFDocument } from "pdf-lib";',
        'import PostalMime from "postal-mime";',
        'import type { Stats } from "node:fs";',
        'export type { Dirent } from "fs";',
        "export async function handle(): Promise<void> { void PDFDocument; void PostalMime; }",
      ].join("\n"),
    );
    writeFixture(root, "workers/node_modules/puppeteer/index.js", 'require("fs");');
    writeFixture(root, "workers/.wrangler/tmp.ts", 'import "sharp";');
    writeFixture(root, "workers/dist/bundle.mjs", 'import "playwright";');

    const env = runEdgeCheck({ rootDir: root, workersDir: "workers", strict: false });
    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(env.errors).toEqual([]);
    expect(env.data?.scanned_files).toBe(1);
    expect(env.data?.findings).toEqual([]);
  });

  test("detects all 13 banned specifiers across import, export, require, dynamic import, and subpaths", () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "workers/a.ts",
      [
        'import puppeteer from "puppeteer";',
        'import core from "puppeteer-core";',
        'import { chromium } from "playwright/test";',
        'export * from "canvas";',
        'export { createCanvas } from "node-canvas";',
      ].join("\n"),
    );
    writeFixture(
      root,
      "workers/b.mts",
      [
        'const sharp = require("sharp");',
        "const pdf = require(`pdfkit`);",
        'const htmlPdf = await import("html-pdf");',
        "const wk = await import(`wkhtmltopdf`);",
      ].join("\n"),
    );
    writeFixture(
      root,
      "workers/c.cjs",
      [
        'const fs1 = require("node:fs");',
        'const fs2 = require("fs/promises");',
        'const cp1 = require("node:child_process");',
        'const cp2 = require("child_process");',
        'import("node:fs/promises");',
      ].join("\n"),
    );

    const env = runEdgeCheck({ rootDir: root, workersDir: "workers", strict: false });
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.data?.scanned_files).toBe(3);
    expect(env.data?.findings.length).toBe(14);
    expect(env.errors.length).toBe(14);
    expect(env.errors.every((e) => e.code === "E_BANNED_API")).toBe(true);

    const first = env.data!.findings[0]!;
    expect(first.file).toBe("workers/a.ts");
    expect(first.line).toBe(1);
    expect(first.column).toBeGreaterThan(1);
    expect(first.specifier).toBe("puppeteer");
    expect(first.rule).toBe("BANNED_HEADLESS_BROWSER");
  });

  test("handles greenfield workers/ absence: warning exit 0 by default, error exit 1 with --strict", () => {
    const root = makeTempRoot();

    const defaultEnv = runEdgeCheck({ rootDir: root, workersDir: "workers", strict: false });
    expect(defaultEnv.ok).toBe(true);
    expect(defaultEnv.exit_code).toBe(0);
    expect(defaultEnv.warnings).toEqual(["WORKERS_DIR_ABSENT"]);
    expect(defaultEnv.data).toEqual({
      workers_dir: "workers",
      scanned_files: 0,
      strict: false,
      findings: [],
    });

    const strictEnv = runEdgeCheck({ rootDir: root, workersDir: "workers", strict: true });
    expect(strictEnv.ok).toBe(false);
    expect(strictEnv.exit_code).toBe(1);
    expect(strictEnv.errors).toEqual([
      {
        code: "WORKERS_DIR_ABSENT",
        message: "Workers directory does not exist",
        path: "workers",
      },
    ]);
  });

  test("emits E_AST_PARSE with exit_code 1 when TypeScript parseDiagnostics are present", () => {
    const root = makeTempRoot();
    writeFixture(root, "workers/broken.ts", "import { from 'pdf-lib'; const x = ;");

    const env = runEdgeCheck({ rootDir: root, workersDir: "workers", strict: false });
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors.length).toBe(1);
    expect(env.errors[0]?.code).toBe("E_AST_PARSE");
    expect(env.errors[0]?.path).toBe("workers/broken.ts");
  });

  test("passes clean .tsx JSX file without false E_AST_PARSE", () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "workers/app.tsx",
      'export function App() { return <div className="ok">hello</div>; }\n',
    );

    const env = runEdgeCheck({ rootDir: root, workersDir: "workers", strict: false });
    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(env.data?.scanned_files).toBe(1);
    expect(env.data?.findings).toEqual([]);
  });

  test("emits E_IO with exit_code 1 when --workers-dir is a regular file or file is unreadable", () => {
    const root = makeTempRoot();
    writeFixture(root, "workers-file", "not a directory");

    const fileAsDirEnv = runEdgeCheck({ rootDir: root, workersDir: "workers-file", strict: false });
    expect(fileAsDirEnv.ok).toBe(false);
    expect(fileAsDirEnv.exit_code).toBe(1);
    expect(fileAsDirEnv.errors[0]?.code).toBe("E_IO");
    expect(fileAsDirEnv.errors[0]?.path).toBe("workers-file");

    if (process.getuid?.() !== 0) {
      const root2 = makeTempRoot();
      writeFixture(root2, "workers/locked.ts", 'import "pdf-lib";');
      const lockedPath = path.join(root2, "workers/locked.ts");
      fs.chmodSync(lockedPath, 0o000);
      try {
        const ioEnv = runEdgeCheck({ rootDir: root2, workersDir: "workers", strict: false });
        expect(ioEnv.ok).toBe(false);
        expect(ioEnv.exit_code).toBe(1);
        expect(ioEnv.errors[0]?.code).toBe("E_IO");
        expect(ioEnv.errors[0]?.path).toBe("workers/locked.ts");
      } finally {
        fs.chmodSync(lockedPath, 0o644);
      }
    }
  });
});

describe("edge CLI subprocess execution", () => {
  test("--help exits 0 and prints usage", async () => {
    const res = await runCliSubprocess(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Usage: edge <subcommand>");
  });

  test("check --json returns CliEnvelope<EdgeCheckData> for custom --workers-dir", async () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "custom-workers/main.ts",
      'import { PDFDocument } from "pdf-lib"; void PDFDocument;',
    );

    const res = await runCliSubprocess([
      "check",
      "--json",
      "--root",
      root,
      "--workers-dir",
      "custom-workers",
    ]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as CliEnvelope<EdgeCheckData>;
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("edge check");
    expect(parsed.data?.workers_dir).toBe("custom-workers");
    expect(parsed.data?.scanned_files).toBe(1);
  });

  test("check without --json prints human summary to stdout/stderr", async () => {
    const root = makeTempRoot();
    const okRes = await runCliSubprocess(["check", "--root", root]);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdout).toContain("WORKERS_DIR_ABSENT");

    const failRes = await runCliSubprocess(["check", "--root", root, "--strict"]);
    expect(failRes.exitCode).toBe(1);
    expect(failRes.stderr).toContain("WORKERS_DIR_ABSENT");
  });

  test("unknown subcommand and invalid flags exit 2 with E_USAGE", async () => {
    const badSub = await runCliSubprocess(["bogus", "--json"]);
    expect(badSub.exitCode).toBe(2);
    const badSubJson = JSON.parse(badSub.stdout) as CliEnvelope<EdgeCheckData>;
    expect(badSubJson.errors[0]?.code).toBe("E_USAGE");

    const badFlag = await runCliSubprocess(["check", "--unknown-flag", "--json"]);
    expect(badFlag.exitCode).toBe(2);
    const badFlagJson = JSON.parse(badFlag.stdout) as CliEnvelope<EdgeCheckData>;
    expect(badFlagJson.errors[0]?.code).toBe("E_USAGE");

    const missingVal = await runCliSubprocess(["check", "--root", "--json"]);
    expect(missingVal.exitCode).toBe(2);
  });

  test("check --json exits 1 with E_BANNED_API when Workers code imports banned package", async () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "workers/bad.ts",
      'import { readFileSync } from "node:fs"; void readFileSync;',
    );

    const res = await runCliSubprocess(["check", "--json", "--root", root]);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout) as CliEnvelope<EdgeCheckData>;
    expect(parsed.ok).toBe(false);
    expect(parsed.exit_code).toBe(1);
    expect(parsed.errors[0]?.code).toBe("E_BANNED_API");
    expect(parsed.data?.findings[0]?.specifier).toBe("node:fs");
  });
});
