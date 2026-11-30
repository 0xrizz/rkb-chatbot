#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import {
  CliCodedError,
  type CliEnvelope,
  type CliError,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "../sdd/lib/envelope.ts";
import { parseGlobalCliArgs, runCli } from "../sdd/lib/runner.ts";

export type BannedApiRule =
  | "BANNED_HEADLESS_BROWSER"
  | "BANNED_NODE_OS_API"
  | "BANNED_NATIVE_PDF_OR_IMAGE"
  | "WORKERS_DIR_ABSENT";

export interface EdgeFinding {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly specifier: string;
  readonly rule: Exclude<BannedApiRule, "WORKERS_DIR_ABSENT">;
  readonly message: string;
}

export interface EdgeCheckData {
  readonly workers_dir: string;
  readonly scanned_files: number;
  readonly strict: boolean;
  readonly findings: readonly EdgeFinding[];
}

export interface EdgeCheckOptions {
  readonly rootDir: string;
  readonly workersDir: string;
  readonly strict: boolean;
}

interface SourceFileWithDiagnostics extends ts.SourceFile {
  readonly parseDiagnostics?: readonly ts.Diagnostic[];
}

const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", ".wrangler", "dist"]);

const BANNED_RULES: ReadonlyArray<{
  readonly rule: Exclude<BannedApiRule, "WORKERS_DIR_ABSENT">;
  readonly packages: readonly string[];
}> = [
  {
    rule: "BANNED_HEADLESS_BROWSER",
    packages: ["puppeteer", "puppeteer-core", "playwright"],
  },
  {
    rule: "BANNED_NATIVE_PDF_OR_IMAGE",
    packages: ["canvas", "node-canvas", "sharp", "pdfkit", "html-pdf", "wkhtmltopdf"],
  },
  {
    rule: "BANNED_NODE_OS_API",
    packages: ["node:fs", "fs", "node:child_process", "child_process"],
  },
];

export function matchBannedSpecifier(
  specifier: string,
): Exclude<BannedApiRule, "WORKERS_DIR_ABSENT"> | null {
  for (const entry of BANNED_RULES) {
    for (const pkg of entry.packages) {
      if (specifier === pkg || specifier.startsWith(`${pkg}/`)) {
        return entry.rule;
      }
    }
  }
  return null;
}

function collectSourceFiles(dirPath: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      results.push(...collectSourceFiles(path.join(dirPath, entry.name)));
    } else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(path.join(dirPath, entry.name));
    }
  }
  return results.sort();
}

function getStringSpecifier(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

export function scanSourceText(
  filePath: string,
  relFile: string,
  sourceText: string,
): { readonly findings: EdgeFinding[]; readonly parseErrors: CliError[] } {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  ) as SourceFileWithDiagnostics;

  const parseDiagnostics = sourceFile.parseDiagnostics;
  if (parseDiagnostics && parseDiagnostics.length > 0) {
    const first = parseDiagnostics[0]!;
    const msg = ts.flattenDiagnosticMessageText(first.messageText, " ");
    return {
      findings: [],
      parseErrors: [
        {
          code: "E_AST_PARSE",
          message: `TypeScript AST parse error: ${msg}`,
          path: relFile,
        },
      ],
    };
  }

  const findings: EdgeFinding[] = [];

  function recordIfBanned(specifier: string, specifierNode: ts.Node): void {
    const rule = matchBannedSpecifier(specifier);
    if (!rule) return;
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(
      specifierNode.getStart(sourceFile),
    );
    findings.push({
      file: relFile,
      line: line + 1,
      column: character + 1,
      specifier,
      rule,
      message: `Banned V8-incompatible specifier '${specifier}' (${rule})`,
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
        recordIfBanned(node.moduleSpecifier.text, node.moduleSpecifier);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        recordIfBanned(node.moduleSpecifier.text, node.moduleSpecifier);
      }
    } else if (ts.isCallExpression(node)) {
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.escapedText === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && node.arguments.length > 0) {
        const arg0 = node.arguments[0];
        const spec = getStringSpecifier(arg0);
        if (spec !== null && arg0) {
          recordIfBanned(spec, arg0);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { findings, parseErrors: [] };
}

export function runEdgeCheck(options: EdgeCheckOptions): CliEnvelope<EdgeCheckData> {
  const rootDir = path.resolve(options.rootDir);
  const workersPath = path.resolve(rootDir, options.workersDir);

  if (!fs.existsSync(workersPath)) {
    const data: EdgeCheckData = {
      workers_dir: options.workersDir,
      scanned_files: 0,
      strict: options.strict,
      findings: [],
    };
    if (options.strict) {
      return errorEnvelope(
        "edge check",
        1,
        [
          {
            code: "WORKERS_DIR_ABSENT",
            message: "Workers directory does not exist",
            path: options.workersDir,
          },
        ],
        data,
      );
    }
    return okEnvelope("edge check", data, ["WORKERS_DIR_ABSENT"]);
  }

  let files: string[];
  try {
    const stat = fs.statSync(workersPath);
    if (!stat.isDirectory()) {
      return errorEnvelope(
        "edge check",
        1,
        [
          {
            code: ERROR_CODES.E_IO,
            message: `Workers path is not a directory: ${options.workersDir}`,
            path: options.workersDir,
          },
        ],
        {
          workers_dir: options.workersDir,
          scanned_files: 0,
          strict: options.strict,
          findings: [],
        },
      );
    }
    files = collectSourceFiles(workersPath);
  } catch (err) {
    return errorEnvelope(
      "edge check",
      1,
      [
        {
          code: ERROR_CODES.E_IO,
          message: err instanceof Error ? err.message : String(err),
          path: options.workersDir,
        },
      ],
      {
        workers_dir: options.workersDir,
        scanned_files: 0,
        strict: options.strict,
        findings: [],
      },
    );
  }

  const allFindings: EdgeFinding[] = [];
  const errors: CliError[] = [];

  for (const filePath of files) {
    const relFile = path.relative(rootDir, filePath).replace(/\\/g, "/");
    let sourceText: string;
    try {
      sourceText = fs.readFileSync(filePath, "utf-8");
    } catch (err) {
      errors.push({
        code: ERROR_CODES.E_IO,
        message: err instanceof Error ? err.message : String(err),
        path: relFile,
      });
      continue;
    }

    const { findings, parseErrors } = scanSourceText(filePath, relFile, sourceText);
    allFindings.push(...findings);
    errors.push(...parseErrors);
  }

  for (const finding of allFindings) {
    errors.push({
      code: "E_BANNED_API",
      message: `${finding.file}:${finding.line}:${finding.column} ${finding.message}`,
      path: finding.file,
    });
  }

  const data: EdgeCheckData = {
    workers_dir: options.workersDir,
    scanned_files: files.length,
    strict: options.strict,
    findings: allFindings,
  };

  if (errors.length > 0) {
    return errorEnvelope("edge check", 1, errors, data);
  }
  return okEnvelope("edge check", data);
}

export function parseCheckArgs(args: readonly string[]): EdgeCheckOptions {
  let rootDir = process.cwd();
  let workersDir = "workers";
  let strict = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json" || token === "--help" || token === "-h") {
      continue;
    } else if (token === "--strict") {
      strict = true;
    } else if (token === "--root") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --root", { exitCode: 2 });
      }
      rootDir = next;
      i += 1;
    } else if (token.startsWith("--root=")) {
      const val = token.slice("--root=".length);
      if (!val) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --root", { exitCode: 2 });
      }
      rootDir = val;
    } else if (token === "--workers-dir") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --workers-dir", {
          exitCode: 2,
        });
      }
      workersDir = next;
      i += 1;
    } else if (token.startsWith("--workers-dir=")) {
      const val = token.slice("--workers-dir=".length);
      if (!val) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --workers-dir", {
          exitCode: 2,
        });
      }
      workersDir = val;
    } else if (token === "--repo-root") {
      i += 1;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for edge check: ${token}`, {
        exitCode: 2,
      });
    }
  }

  return { rootDir, workersDir, strict };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: edge <subcommand> [options]",
      "",
      "Subcommands:",
      "  check [--json] [--root <dir>] [--workers-dir <rel>] [--strict]",
      "        Scan Workers JS/TS AST for V8-incompatible APIs",
      "",
    ].join("\n"),
  );
}

function formatHumanSummary(envelope: CliEnvelope<EdgeCheckData>): string {
  const data = envelope.data;
  if (envelope.ok) {
    const warn = envelope.warnings?.length ? ` (warnings: ${envelope.warnings.join(", ")})` : "";
    return `edge check: OK (${data?.scanned_files ?? 0} files scanned in ${data?.workers_dir ?? "workers"})${warn}\n`;
  }
  const lines = envelope.errors.map(
    (e) => `  [${e.code}] ${e.path ? `${e.path}: ` : ""}${e.message}`,
  );
  return `edge check: FAILED (exit_code=${envelope.exit_code})\n${lines.join("\n")}\n`;
}

async function handleCheck(args: readonly string[]): Promise<CliEnvelope<EdgeCheckData>> {
  const g = parseGlobalCliArgs(args);
  const [sub, ...rest] = g.args;
  if (sub !== "check") {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Unknown subcommand: ${sub || "(none)"}. Expected 'check'.`,
      { exitCode: 2 },
    );
  }
  const options = parseCheckArgs(rest);
  return runEdgeCheck(options);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  let globals;
  try {
    globals = parseGlobalCliArgs(rawArgs);
  } catch (err) {
    if (err instanceof CliCodedError) {
      if (rawArgs.includes("--json")) {
        const env = errorEnvelope("edge", err.exitCode, [{ code: err.code, message: err.message }]);
        process.stdout.write(`${JSON.stringify(env)}\n`);
      } else {
        process.stderr.write(`${err.message}\n`);
      }
      process.exit(err.exitCode);
    }
    throw err;
  }

  if (globals.help && !globals.json) {
    printUsage();
    process.exit(0);
  }

  const sub = globals.args[0];
  const commandName = sub === "check" ? "edge check" : sub ? `edge ${sub}` : "edge";

  if (globals.json) {
    await runCli<EdgeCheckData>(commandName, handleCheck);
    return;
  }

  try {
    const envelope = await handleCheck(rawArgs);
    const summary = formatHumanSummary(envelope);
    if (envelope.exit_code === 0) {
      process.stdout.write(summary);
    } else {
      process.stderr.write(summary);
    }
    process.exit(envelope.exit_code);
  } catch (err) {
    if (err instanceof CliCodedError) {
      process.stderr.write(`[${err.code}] ${err.message}\n`);
      process.exit(err.exitCode);
    }
    process.stderr.write(
      `[${ERROR_CODES.E_INTERNAL}] ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
