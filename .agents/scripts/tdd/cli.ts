import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  CliCodedError,
  type CliEnvelope,
  type CliError,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "../sdd/lib/envelope.ts";
import {
  type CommandRunner,
  createBunCommandRunner,
  executeCli,
  parseGlobalCliArgs,
  runCli,
} from "../sdd/lib/runner.ts";

// ---------------------------------------------------------------------------
// Public Schemas (TECH-001, TECH-002, TECH-003)
// ---------------------------------------------------------------------------

export type TddAuditRule =
  | "VACUOUS_ASSERTION"
  | "OVER_MOCKING"
  | "SOURCE_GREP"
  | "MISSING_RED_EVIDENCE"
  | "EMPTY_OR_SKIPPED_TEST";

export interface TddAuditFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: TddAuditRule;
  readonly message: string;
}

export interface TddAuditData {
  readonly scanned_files: number;
  readonly red_evidence_verified: boolean;
  readonly findings: readonly TddAuditFinding[];
}

export type VerifyLayer = "L0" | "L1" | "L2" | "L3" | "L4";
export type VerifyQuadrant = "Q1" | "Q2" | "Q3" | "Q4";
export type StepStatus = "passed" | "failed" | "skipped_missing_target" | "dry_run";

export interface TddVerifyStep {
  readonly layer: VerifyLayer;
  readonly quadrant: VerifyQuadrant;
  readonly command: readonly string[];
  readonly status: StepStatus;
  readonly exit_code: number;
  readonly duration_ms: number;
}

export interface TddVerifyData {
  readonly requested_layer: VerifyLayer | "all";
  readonly dry_run: boolean;
  readonly steps: readonly TddVerifyStep[];
}

export type RedFailureMarker = "AssertionError" | "FAILED" | "NON_ZERO_TEST_EXIT";

export interface RedEvidenceEntry {
  readonly line_number: number;
  readonly timestamp: string;
  readonly ticket_id?: string;
  readonly tool_name?: string;
  readonly command?: string;
  readonly exit_code?: number;
  readonly failure_marker: RedFailureMarker;
  readonly excerpt: string;
}

export interface TelemetrySummaryData {
  readonly file: string;
  readonly ticket_id?: string;
  readonly lines_scanned: number;
  readonly malformed_lines: number;
  readonly peak_rss_mb: number;
  readonly red_evidence: readonly RedEvidenceEntry[];
}

// ---------------------------------------------------------------------------
// File & Glob Resolution
// ---------------------------------------------------------------------------

const DEFAULT_TS_GLOBS = [
  "workers/**/*.test.ts",
  ".agents/scripts/**/*.test.ts",
  "tests/**/*.ts",
] as const;

const DEFAULT_PY_GLOBS = ["hermes/tests/**/*.py", "tests/**/*.py"] as const;

const GREENFIELD_TARGET_DIRS = ["workers", "hermes/tests", "tests/e2e"] as const;

function isExcludedPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized.includes("/node_modules/") || normalized.includes("/.git/");
}

function splitStaticGlobPrefix(pattern: string): { cwd: string; glob: string } {
  const normalized = pattern.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const staticParts: string[] = [];
  let i = 0;
  for (; i < parts.length; i++) {
    const seg = parts[i]!;
    if (/[*?[\]{}]/.test(seg)) {
      break;
    }
    staticParts.push(seg);
  }
  const cwd = staticParts.length > 0 ? staticParts.join("/") || "/" : "/";
  const glob = parts.slice(i).join("/") || "*";
  return { cwd, glob };
}

export function resolveGlobPatterns(repoRoot: string, patterns: readonly string[]): string[] {
  const found = new Set<string>();
  const resolvedRoot = path.resolve(repoRoot);

  for (const rawPattern of patterns) {
    if (path.isAbsolute(rawPattern)) {
      if (existsSync(rawPattern)) {
        const st = statSync(rawPattern);
        if (st.isFile() && !isExcludedPath(rawPattern)) {
          found.add(path.resolve(rawPattern));
          continue;
        }
        if (st.isDirectory()) {
          const glob = new Bun.Glob("**/*");
          for (const entry of glob.scanSync({ cwd: rawPattern, absolute: true, onlyFiles: true })) {
            if (!isExcludedPath(entry)) {
              found.add(path.resolve(entry));
            }
          }
          continue;
        }
      }
      const { cwd, glob: subGlob } = splitStaticGlobPrefix(rawPattern);
      if (existsSync(cwd)) {
        const glob = new Bun.Glob(subGlob);
        for (const entry of glob.scanSync({ cwd, absolute: true, onlyFiles: true })) {
          if (!isExcludedPath(entry)) {
            found.add(path.resolve(entry));
          }
        }
      }
      continue;
    }

    const candidate = path.resolve(resolvedRoot, rawPattern);
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      if (!isExcludedPath(candidate)) {
        found.add(candidate);
      }
      continue;
    }

    if (!existsSync(resolvedRoot)) {
      continue;
    }
    const glob = new Bun.Glob(rawPattern);
    for (const entry of glob.scanSync({ cwd: resolvedRoot, absolute: true, onlyFiles: true })) {
      if (!isExcludedPath(entry)) {
        found.add(path.resolve(entry));
      }
    }
  }

  return [...found].sort();
}

function isTypeScriptFile(filePath: string): boolean {
  return /\.(ts|tsx|mts|cts)$/i.test(filePath);
}

function isPythonFile(filePath: string): boolean {
  return /\.py$/i.test(filePath);
}

// ---------------------------------------------------------------------------
// TypeScript AST Scanner (TECH-002 §3)
// ---------------------------------------------------------------------------

function getLineNumber(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function isLiteralNode(node: ts.Expression): boolean {
  if (
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node)
  ) {
    return true;
  }
  if (
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(node.operand)
  ) {
    return true;
  }
  if (ts.isIdentifier(node) && node.text === "undefined") {
    return true;
  }
  return false;
}

function getCalleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const left = getCalleeName(expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  return undefined;
}

function isTestInvocation(node: ts.CallExpression): { isTest: boolean; isSkipped: boolean } {
  const name = getCalleeName(node.expression);
  if (!name) return { isTest: false, isSkipped: false };
  if (name === "xit" || name === "xtest" || name === "it.skip" || name === "test.skip") {
    return { isTest: true, isSkipped: true };
  }
  if (
    name === "it" ||
    name === "test" ||
    name === "it.only" ||
    name === "test.only" ||
    name === "it.concurrent" ||
    name === "test.concurrent"
  ) {
    return { isTest: true, isSkipped: false };
  }
  return { isTest: false, isSkipped: false };
}

function extractCallbackNode(call: ts.CallExpression): ts.ConciseBody | undefined {
  for (const arg of call.arguments) {
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
      return arg.body;
    }
  }
  return undefined;
}

function hasTicketReference(text: string): boolean {
  return /[A-Z]+-\d+/.test(text);
}

function hasLeadingTicketComment(
  sourceText: string,
  sourceFile: ts.SourceFile,
  node: ts.CallExpression,
): boolean {
  const targets: ts.Node[] = [node];
  if (node.parent && ts.isExpressionStatement(node.parent)) {
    targets.push(node.parent);
  }
  for (const target of targets) {
    const ranges = ts.getLeadingCommentRanges(sourceText, target.getFullStart());
    if (!ranges) continue;
    for (const r of ranges) {
      const comment = sourceText.slice(r.pos, r.end);
      if (hasTicketReference(comment)) {
        return true;
      }
    }
  }
  void sourceFile;
  return false;
}

function unwrapExpectCall(
  expr: ts.Expression,
):
  | { expectCall: ts.CallExpression; matcherName: string; matcherCall: ts.CallExpression }
  | undefined {
  if (!ts.isCallExpression(expr)) return undefined;
  if (!ts.isPropertyAccessExpression(expr.expression)) return undefined;
  const matcherName = expr.expression.name.text;
  let inner: ts.Expression = expr.expression.expression;
  while (
    ts.isPropertyAccessExpression(inner) &&
    (inner.name.text === "not" || inner.name.text === "resolves" || inner.name.text === "rejects")
  ) {
    inner = inner.expression;
  }
  if (
    ts.isCallExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === "expect"
  ) {
    return { expectCall: inner, matcherName, matcherCall: expr };
  }
  return undefined;
}

function extractTestStem(filePath: string): string {
  const base = path.basename(filePath);
  return base.replace(/\.(test|spec)\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/i, "");
}

function extractSpecifierStem(specifier: string): string {
  const normalized = specifier.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  return base.replace(/\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/i, "");
}

function isReadFileCall(node: ts.CallExpression): boolean {
  const callee = getCalleeName(node.expression);
  if (
    callee === "readFileSync" ||
    callee === "fs.readFileSync" ||
    callee === "fs.promises.readFile" ||
    callee === "promises.readFile"
  ) {
    return true;
  }
  return (
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "text" &&
    ts.isCallExpression(node.expression.expression) &&
    getCalleeName(node.expression.expression.expression) === "Bun.file"
  );
}

function isGrepSignal(node: ts.Node): boolean {
  if (ts.isNewExpression(node)) {
    return getCalleeName(node.expression) === "RegExp";
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    return node.expression.name.text === "match" || node.expression.name.text === "includes";
  }
  return false;
}

function hasSourcePathLiteralNode(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return /\.(ts|md)(?:$|\b)/i.test(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    return /\.(ts|md)\b/i.test(node.getText(sourceFile));
  }
  return false;
}

export function scanTypeScriptSource(filePath: string, sourceText: string): TddAuditFinding[] {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const findings: TddAuditFinding[] = [];
  const testStem = extractTestStem(filePath);

  const mockCalls: ts.CallExpression[] = [];
  const topLevelReadCalls: ts.CallExpression[] = [];
  let topLevelHasGrepMatcher = false;
  let topLevelHasSourcePathLiteral = false;

  const LITERAL_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);
  const EXISTENCE_MATCHERS = new Set(["toBeDefined", "toBeTruthy"]);
  const MOCK_CALLEES = new Set(["mock.module", "vi.mock", "jest.mock"]);

  function visit(node: ts.Node, insideTestBody: boolean): void {
    if (!insideTestBody) {
      if (hasSourcePathLiteralNode(node, sourceFile)) {
        topLevelHasSourcePathLiteral = true;
      }
      if (isGrepSignal(node)) {
        topLevelHasGrepMatcher = true;
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression);

      // 1. Test invocations (EMPTY_OR_SKIPPED_TEST + sole-assertion VACUOUS_ASSERTION + scoped SOURCE_GREP)
      const testInfo = isTestInvocation(node);
      if (testInfo.isTest) {
        if (testInfo.isSkipped) {
          const titleArg = node.arguments[0];
          const titleText =
            titleArg &&
            (ts.isStringLiteral(titleArg) || ts.isNoSubstitutionTemplateLiteral(titleArg))
              ? titleArg.text
              : "";
          if (
            !hasTicketReference(titleText) &&
            !hasLeadingTicketComment(sourceText, sourceFile, node)
          ) {
            findings.push({
              file: filePath,
              line: getLineNumber(sourceFile, node),
              rule: "EMPTY_OR_SKIPPED_TEST",
              message:
                "Skipped test must reference a ticket ID (e.g. [A-Z]+-\\d+) in title or preceding comment",
            });
          }
        } else {
          const body = extractCallbackNode(node);
          if (body) {
            if (ts.isBlock(body) && body.statements.length === 0) {
              findings.push({
                file: filePath,
                line: getLineNumber(sourceFile, node),
                rule: "EMPTY_OR_SKIPPED_TEST",
                message: "Test callback body is empty (zero statements)",
              });
            } else {
              // Check for sole-assertion existence check and scoped SOURCE_GREP inside this test callback
              const expectNodes: { line: number; matcherName: string }[] = [];
              const testReadCalls: ts.CallExpression[] = [];
              let testHasGrep = false;
              let testHasSourceLiteral = false;

              const walkBody = (inner: ts.Node): void => {
                if (hasSourcePathLiteralNode(inner, sourceFile)) {
                  testHasSourceLiteral = true;
                }
                if (isGrepSignal(inner)) {
                  testHasGrep = true;
                }
                if (ts.isCallExpression(inner)) {
                  const innerTest = isTestInvocation(inner);
                  if (innerTest.isTest) return; // Don't cross into nested test blocks
                  const unwrapped = unwrapExpectCall(inner);
                  if (unwrapped) {
                    expectNodes.push({
                      line: getLineNumber(sourceFile, unwrapped.expectCall),
                      matcherName: unwrapped.matcherName,
                    });
                  }
                  if (isReadFileCall(inner)) {
                    testReadCalls.push(inner);
                  }
                }
                ts.forEachChild(inner, walkBody);
              };
              walkBody(body);

              if (expectNodes.length === 1 && EXISTENCE_MATCHERS.has(expectNodes[0]!.matcherName)) {
                findings.push({
                  file: filePath,
                  line: expectNodes[0]!.line,
                  rule: "VACUOUS_ASSERTION",
                  message: `Sole assertion in test is existence check .${expectNodes[0]!.matcherName}()`,
                });
              }

              if (testReadCalls.length > 0 && testHasGrep && testHasSourceLiteral) {
                findings.push({
                  file: filePath,
                  line: getLineNumber(sourceFile, testReadCalls[0]!),
                  rule: "SOURCE_GREP",
                  message:
                    "Test reads .ts/.md source file and checks text with match/RegExp/includes instead of testing behavior",
                });
              }
            }
          }
        }
      }

      // 2. Literal-to-literal VACUOUS_ASSERTION
      const unwrapped = unwrapExpectCall(node);
      if (unwrapped && LITERAL_MATCHERS.has(unwrapped.matcherName)) {
        const expectArg = unwrapped.expectCall.arguments[0];
        const matcherArg = unwrapped.matcherCall.arguments[0];
        if (expectArg && matcherArg && isLiteralNode(expectArg) && isLiteralNode(matcherArg)) {
          findings.push({
            file: filePath,
            line: getLineNumber(sourceFile, unwrapped.expectCall),
            rule: "VACUOUS_ASSERTION",
            message: `Vacuous literal-to-literal assertion expect(...).${unwrapped.matcherName}(...)`,
          });
        }
      }

      // 3. OVER_MOCKING
      if (callee && MOCK_CALLEES.has(callee)) {
        mockCalls.push(node);
        const firstArg = node.arguments[0];
        if (
          firstArg &&
          (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))
        ) {
          const spec = firstArg.text;
          if (
            (spec.startsWith(".") || spec.startsWith("/")) &&
            testStem.length > 0 &&
            extractSpecifierStem(spec) === testStem
          ) {
            findings.push({
              file: filePath,
              line: getLineNumber(sourceFile, node),
              rule: "OVER_MOCKING",
              message: `Mocking primary module under test '${spec}'`,
            });
          }
        }
      }

      // 4. Top-level / helper SOURCE_GREP tracking (outside test callbacks)
      if (!insideTestBody && isReadFileCall(node)) {
        topLevelReadCalls.push(node);
      }
    }

    const nextInsideTestBody =
      insideTestBody || (ts.isCallExpression(node) && isTestInvocation(node).isTest);
    ts.forEachChild(node, (child) => visit(child, nextInsideTestBody));
  }

  visit(sourceFile, false);

  if (mockCalls.length > 3) {
    findings.push({
      file: filePath,
      line: getLineNumber(sourceFile, mockCalls[3]!),
      rule: "OVER_MOCKING",
      message: `File has ${mockCalls.length} module mock calls (threshold: 3)`,
    });
  }

  if (topLevelReadCalls.length > 0 && topLevelHasGrepMatcher && topLevelHasSourcePathLiteral) {
    findings.push({
      file: filePath,
      line: getLineNumber(sourceFile, topLevelReadCalls[0]!),
      rule: "SOURCE_GREP",
      message:
        "Test reads .ts/.md source file and checks text with match/RegExp/includes instead of testing behavior",
    });
  }

  return findings;
}

export function scanTypeScriptFiles(files: readonly string[]): TddAuditFinding[] {
  const findings: TddAuditFinding[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    findings.push(...scanTypeScriptSource(file, content));
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Python AST Scanner via CommandRunner (TECH-002 §4)
// ---------------------------------------------------------------------------

export const PYTHON_AST_INSPECTOR = `
import ast, json, re, sys

TICKET_RE = re.compile(r"[A-Z]+-\\d+")
SOURCE_EXT_RE = re.compile(r"\\.(py|md)\\b", re.IGNORECASE)

def is_constant_truthy(node):
    if isinstance(node, ast.Constant):
        return bool(node.value)
    if isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
        left, right = node.left, node.comparators[0]
        if isinstance(left, ast.Constant) and isinstance(right, ast.Constant):
            op = node.ops[0]
            if isinstance(op, (ast.Eq, ast.Is)):
                return left.value == right.value
    return False

def is_not_none_assert(stmt):
    if not isinstance(stmt, ast.Assert):
        return False
    t = stmt.test
    return (
        isinstance(t, ast.Compare)
        and isinstance(t.left, ast.Name)
        and len(t.ops) == 1
        and isinstance(t.ops[0], ast.IsNot)
        and len(t.comparators) == 1
        and isinstance(t.comparators[0], ast.Constant)
        and t.comparators[0].value is None
    )

def is_skip_decorator(dec):
    target = dec.func if isinstance(dec, ast.Call) else dec
    names = []
    cur = target
    while isinstance(cur, ast.Attribute):
        names.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        names.append(cur.id)
    dotted = ".".join(reversed(names))
    return dotted in ("pytest.mark.skip", "unittest.skip")

def skip_has_reason(dec):
    if not isinstance(dec, ast.Call):
        return False
    for kw in dec.keywords:
        if kw.arg == "reason" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
            if kw.value.value.strip():
                return True
    if dec.args and isinstance(dec.args[0], ast.Constant) and isinstance(dec.args[0].value, str):
        if dec.args[0].value.strip():
            return True
    return False

def is_patch_call_or_dec(node):
    target = node.func if isinstance(node, ast.Call) else node
    if isinstance(target, ast.Name):
        return target.id == "patch"
    if isinstance(target, ast.Attribute):
        return target.attr == "patch"
    return False

def has_source_grep_signals(nodes):
    has_read = False
    has_grep = False
    has_source_path = False
    for node in nodes:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if SOURCE_EXT_RE.search(node.value):
                has_source_path = True
        if isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Attribute) and func.attr in ("read_text", "read"):
                has_read = True
            if isinstance(func, ast.Attribute) and func.attr in ("search", "match") and isinstance(func.value, ast.Name) and func.value.id == "re":
                has_grep = True
        if isinstance(node, ast.Compare):
            if any(isinstance(op, (ast.In, ast.NotIn)) for op in node.ops):
                has_grep = True
    return has_read and has_grep and has_source_path

def scan_file(path):
    with open(path, "r", encoding="utf-8") as f:
        src = f.read()
    tree = ast.parse(src, filename=path)
    findings = []
    patch_calls = 0

    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            if is_patch_call_or_dec(node):
                patch_calls += 1
        if isinstance(node, ast.Assert):
            if is_constant_truthy(node.test):
                findings.append({"file": path, "line": node.lineno, "rule": "VACUOUS_ASSERTION", "message": "Vacuous constant assertion"})
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
            patch_decs = [d for d in node.decorator_list if is_patch_call_or_dec(d)]
            if len(patch_decs) > 3:
                findings.append({"file": path, "line": node.lineno, "rule": "OVER_MOCKING", "message": f"Function {node.name} has {len(patch_decs)} @patch decorators (max 3)"})
            for d in node.decorator_list:
                if is_skip_decorator(d) and not skip_has_reason(d):
                    findings.append({"file": path, "line": d.lineno, "rule": "EMPTY_OR_SKIPPED_TEST", "message": "Skipped test lacks non-empty reason"})
            if has_source_grep_signals(ast.walk(node)):
                findings.append({"file": path, "line": node.lineno, "rule": "SOURCE_GREP", "message": f"Test {node.name} reads .py/.md source file and checks text with regex/in instead of testing behavior"})
            stmts = list(node.body)
            if stmts and isinstance(stmts[0], ast.Expr) and isinstance(stmts[0].value, ast.Constant) and isinstance(stmts[0].value.value, str):
                stmts = stmts[1:]
            if not stmts:
                findings.append({"file": path, "line": node.lineno, "rule": "EMPTY_OR_SKIPPED_TEST", "message": f"Test {node.name} has docstring-only or empty body"})
            elif len(stmts) == 1:
                only = stmts[0]
                if isinstance(only, ast.Pass) or (isinstance(only, ast.Expr) and isinstance(only.value, ast.Constant) and only.value.value is Ellipsis):
                    findings.append({"file": path, "line": only.lineno, "rule": "EMPTY_OR_SKIPPED_TEST", "message": f"Test {node.name} body is only pass or ..."})
                elif is_not_none_assert(only):
                    findings.append({"file": path, "line": only.lineno, "rule": "VACUOUS_ASSERTION", "message": f"Sole statement in {node.name} is 'assert <name> is not None'"})

    if patch_calls > 5:
        findings.append({"file": path, "line": 1, "rule": "OVER_MOCKING", "message": f"File has {patch_calls} patch() calls (max 5)"})
    return findings

out = []
for p in sys.argv[1:]:
    out.extend(scan_file(p))
print(json.dumps(out))
`.trim();

export async function scanPythonFiles(
  files: readonly string[],
  runner: CommandRunner,
  cwd: string,
): Promise<{ findings: TddAuditFinding[]; error?: CliError }> {
  if (files.length === 0) {
    return { findings: [] };
  }

  let result;
  try {
    result = await runner.run(["python3", "-c", PYTHON_AST_INSPECTOR, ...files], cwd);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("ENOENT") || msg.includes("not found")) {
      return {
        findings: [],
        error: {
          code: "PYTHON_UNAVAILABLE",
          message: `python3 runtime is unavailable to scan ${files.length} Python test file(s): ${msg}`,
        },
      };
    }
    return {
      findings: [],
      error: {
        code: "PYTHON_SCAN_FAILED",
        message: `Failed to execute python3 AST scanner: ${msg}`,
      },
    };
  }

  if (
    result.exitCode === 127 ||
    (result.exitCode !== 0 && /enoent|not found/i.test(result.stderr))
  ) {
    return {
      findings: [],
      error: {
        code: "PYTHON_UNAVAILABLE",
        message: "python3 runtime is unavailable (exit 127 / ENOENT)",
      },
    };
  }

  if (result.exitCode !== 0) {
    return {
      findings: [],
      error: {
        code: "PYTHON_SCAN_FAILED",
        message: `python3 AST scanner failed with exit ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`,
      },
    };
  }

  try {
    const parsed = JSON.parse(result.stdout) as TddAuditFinding[];
    if (!Array.isArray(parsed)) {
      throw new Error("Expected JSON array from python3 AST scanner");
    }
    return { findings: parsed };
  } catch (err) {
    return {
      findings: [],
      error: {
        code: "PYTHON_SCAN_FAILED",
        message: `Invalid JSON output from python3 AST scanner: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// RED-Phase Telemetry Handshake (TECH-003 §2)
// ---------------------------------------------------------------------------

export async function verifyRedEvidence(
  options: { ticketId: string; telemetryFile?: string; repoRoot: string },
  runner: CommandRunner,
): Promise<{
  verified: boolean;
  finding?: TddAuditFinding;
  error?: CliError;
  exitCodeOverride?: 1 | 2;
}> {
  const cmd = [
    "mise",
    "x",
    "bun",
    "--",
    "bun",
    ".agents/scripts/exec/cli.ts",
    "telemetry",
    ...(options.telemetryFile ? ["--file", options.telemetryFile] : []),
    "--ticket",
    options.ticketId,
    "--json",
  ];

  let result;
  try {
    result = await runner.run(cmd, options.repoRoot);
  } catch (err) {
    return {
      verified: false,
      error: {
        code: "TELEMETRY_UNAVAILABLE",
        message: `Failed to invoke exec/cli.ts telemetry: ${err instanceof Error ? err.message : String(err)}`,
      },
      exitCodeOverride: 1,
    };
  }

  if (result.exitCode === 2) {
    let message =
      result.stderr.trim() || "Missing telemetry file or invalid usage for exec telemetry";
    try {
      const env = JSON.parse(result.stdout) as CliEnvelope<TelemetrySummaryData>;
      if (env.errors?.[0]?.message) {
        message = env.errors[0].message;
      }
    } catch {
      // keep fallback message
    }
    return {
      verified: false,
      error: {
        code: ERROR_CODES.E_USAGE,
        message,
      },
      exitCodeOverride: 2,
    };
  }

  let envelope: CliEnvelope<TelemetrySummaryData>;
  try {
    envelope = JSON.parse(result.stdout) as CliEnvelope<TelemetrySummaryData>;
  } catch {
    return {
      verified: false,
      error: {
        code: "TELEMETRY_UNAVAILABLE",
        message: `Malformed JSON from exec/cli.ts telemetry (exit ${result.exitCode})`,
      },
      exitCodeOverride: 1,
    };
  }

  if (envelope.exit_code === 2) {
    return {
      verified: false,
      error: envelope.errors?.[0] ?? {
        code: ERROR_CODES.E_USAGE,
        message: "exec telemetry returned E_USAGE",
      },
      exitCodeOverride: 2,
    };
  }

  if (result.exitCode !== 0 || !envelope.ok) {
    return {
      verified: false,
      error: {
        code: "TELEMETRY_UNAVAILABLE",
        message:
          envelope.errors?.[0]?.message ?? `exec telemetry failed with exit ${result.exitCode}`,
      },
      exitCodeOverride: 1,
    };
  }

  const evidenceCount = envelope.data?.red_evidence?.length ?? 0;
  if (evidenceCount > 0) {
    return { verified: true };
  }

  return {
    verified: false,
    finding: {
      file: ".agents/scripts/exec/cli.ts",
      line: 0,
      rule: "MISSING_RED_EVIDENCE",
      message: `No prior RED-phase test failure found for ticket ${options.ticketId}`,
    },
  };
}

// ---------------------------------------------------------------------------
// `tdd audit` Implementation (TECH-001 §3.1)
// ---------------------------------------------------------------------------

export interface TddAuditOptions {
  readonly repoRoot: string;
  readonly ticketId?: string;
  readonly telemetryFile?: string;
  readonly paths?: readonly string[];
  readonly skipRedCheck?: boolean;
  readonly strictTargets?: boolean;
}

export async function runTddAudit(
  options: TddAuditOptions,
  runner: CommandRunner = createBunCommandRunner(),
): Promise<CliEnvelope<TddAuditData>> {
  const warnings: string[] = [];
  const errors: CliError[] = [];
  const findings: TddAuditFinding[] = [];

  const usingCustomPaths = Boolean(options.paths && options.paths.length > 0);
  if (!usingCustomPaths) {
    for (const dir of GREENFIELD_TARGET_DIRS) {
      const fullDir = path.join(options.repoRoot, dir);
      if (!existsSync(fullDir)) {
        if (options.strictTargets) {
          errors.push({
            code: "MISSING_TARGET_DIR",
            message: `Required target directory '${dir}' does not exist`,
            path: dir,
          });
        } else {
          warnings.push(`Missing greenfield directory '${dir}' (skipped)`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return errorEnvelope(
      "tdd audit",
      1,
      errors,
      { scanned_files: 0, red_evidence_verified: false, findings: [] },
      warnings,
    );
  }

  const tsFiles = usingCustomPaths
    ? resolveGlobPatterns(options.repoRoot, options.paths!).filter(isTypeScriptFile)
    : resolveGlobPatterns(options.repoRoot, DEFAULT_TS_GLOBS).filter(isTypeScriptFile);

  const pyFiles = usingCustomPaths
    ? resolveGlobPatterns(options.repoRoot, options.paths!).filter(isPythonFile)
    : resolveGlobPatterns(options.repoRoot, DEFAULT_PY_GLOBS).filter(isPythonFile);

  findings.push(...scanTypeScriptFiles(tsFiles));

  if (pyFiles.length === 0) {
    if (!usingCustomPaths) {
      warnings.push("No Python test files matched; Python AST scan skipped");
    }
  } else {
    const pyRes = await scanPythonFiles(pyFiles, runner, options.repoRoot);
    if (pyRes.error) {
      errors.push(pyRes.error);
    }
    findings.push(...pyRes.findings);
  }

  let redVerified = false;
  const effectiveSkipRed = options.skipRedCheck || !options.ticketId;

  if (effectiveSkipRed) {
    warnings.push(
      options.ticketId
        ? `RED-phase telemetry check skipped via --skip-red-check for ticket ${options.ticketId}`
        : "RED-phase telemetry check skipped: no --ticket provided",
    );
  } else if (options.ticketId) {
    const redRes = await verifyRedEvidence(
      {
        ticketId: options.ticketId,
        telemetryFile: options.telemetryFile,
        repoRoot: options.repoRoot,
      },
      runner,
    );
    redVerified = redRes.verified;
    if (redRes.finding) {
      findings.push(redRes.finding);
    }
    if (redRes.error) {
      if (redRes.exitCodeOverride === 2) {
        return errorEnvelope(
          "tdd audit",
          2,
          [redRes.error],
          {
            scanned_files: tsFiles.length + pyFiles.length,
            red_evidence_verified: false,
            findings,
          },
          warnings,
        );
      }
      errors.push(redRes.error);
    }
  }

  const data: TddAuditData = {
    scanned_files: tsFiles.length + pyFiles.length,
    red_evidence_verified: redVerified,
    findings,
  };

  if (errors.length > 0) {
    return errorEnvelope("tdd audit", 1, errors, data, warnings);
  }
  if (findings.length > 0) {
    return errorEnvelope(
      "tdd audit",
      1,
      [{ code: "TDD_AUDIT_FAILED", message: `${findings.length} TDD audit finding(s) detected` }],
      data,
      warnings,
    );
  }

  return okEnvelope("tdd audit", data, warnings);
}

// ---------------------------------------------------------------------------
// `tdd verify` (`L0`–`L4` Matrix Runner) (TECH-001 §3.2 & §4)
// ---------------------------------------------------------------------------

interface VerifyMatrixEntry {
  readonly layer: VerifyLayer;
  readonly quadrant: VerifyQuadrant;
  readonly command: readonly string[];
  readonly requiredTargetDir?: string;
  readonly inProcessAudit?: boolean;
}

const VERIFY_MATRIX: readonly VerifyMatrixEntry[] = [
  // L0: Static, lint, security, SDD/edge contracts, in-process tdd audit
  { layer: "L0", quadrant: "Q1", command: ["mise", "run", "lint:code"] },
  { layer: "L0", quadrant: "Q4", command: ["mise", "run", "lint:security"] },
  {
    layer: "L0",
    quadrant: "Q1",
    command: ["mise", "x", "bun", "--", "bun", ".agents/scripts/sdd/cli.ts", "validate", "--json"],
  },
  {
    layer: "L0",
    quadrant: "Q1",
    command: ["mise", "x", "bun", "--", "bun", ".agents/scripts/edge/cli.ts", "check", "--json"],
  },
  {
    layer: "L0",
    quadrant: "Q1",
    command: ["tdd", "audit", "--skip-red-check"],
    inProcessAudit: true,
  },
  // L1: Unit tests
  {
    layer: "L1",
    quadrant: "Q1",
    command: ["mise", "run", "test:python"],
    requiredTargetDir: "hermes/tests",
  },
  { layer: "L1", quadrant: "Q1", command: ["mise", "run", "test:agents"] },
  // L2: Contract tests
  {
    layer: "L2",
    quadrant: "Q1",
    command: ["mise", "run", "test:contracts"],
    requiredTargetDir: "tests",
  },
  // L3: Integration (Redis Lua, Miniflare V8, tg-mock)
  {
    layer: "L3",
    quadrant: "Q2",
    command: ["mise", "run", "test:redis:lua"],
    requiredTargetDir: "scripts/test-redis-lua.sh",
  },
  {
    layer: "L3",
    quadrant: "Q3",
    command: ["mise", "run", "test:edge:local"],
    requiredTargetDir: "workers",
  },
  // L4: E2E
  {
    layer: "L4",
    quadrant: "Q2",
    command: ["mise", "run", "test:e2e"],
    requiredTargetDir: "tests/e2e",
  },
];

export interface TddVerifyOptions {
  readonly repoRoot: string;
  readonly layer: VerifyLayer | "all";
  readonly quadrant?: VerifyQuadrant;
  readonly dryRun: boolean;
  readonly strictTargets?: boolean;
}

export async function runTddVerify(
  options: TddVerifyOptions,
  runner: CommandRunner = createBunCommandRunner(),
): Promise<CliEnvelope<TddVerifyData>> {
  const warnings: string[] = [];
  const errors: CliError[] = [];
  const steps: TddVerifyStep[] = [];

  const selected = VERIFY_MATRIX.filter((entry) => {
    if (options.layer !== "all" && entry.layer !== options.layer) return false;
    if (options.quadrant && entry.quadrant !== options.quadrant) return false;
    return true;
  });

  for (const entry of selected) {
    if (entry.requiredTargetDir) {
      const targetPath = path.join(options.repoRoot, entry.requiredTargetDir);
      if (!existsSync(targetPath)) {
        if (options.strictTargets) {
          errors.push({
            code: "MISSING_TARGET_DIR",
            message: `Required target path '${entry.requiredTargetDir}' does not exist for ${entry.layer}`,
            path: entry.requiredTargetDir,
          });
          steps.push({
            layer: entry.layer,
            quadrant: entry.quadrant,
            command: entry.command,
            status: "failed",
            exit_code: 1,
            duration_ms: 0,
          });
          continue;
        }
        warnings.push(`Missing target '${entry.requiredTargetDir}' for ${entry.layer} (skipped)`);
        steps.push({
          layer: entry.layer,
          quadrant: entry.quadrant,
          command: entry.command,
          status: "skipped_missing_target",
          exit_code: 0,
          duration_ms: 0,
        });
        continue;
      }
    }

    if (options.dryRun) {
      steps.push({
        layer: entry.layer,
        quadrant: entry.quadrant,
        command: entry.command,
        status: "dry_run",
        exit_code: 0,
        duration_ms: 0,
      });
      continue;
    }

    const start = Date.now();
    if (entry.inProcessAudit) {
      const auditEnv = await runTddAudit(
        {
          repoRoot: options.repoRoot,
          skipRedCheck: true,
          strictTargets: options.strictTargets,
        },
        runner,
      );
      const duration_ms = Date.now() - start;
      if (auditEnv.warnings) {
        warnings.push(...auditEnv.warnings);
      }
      if (!auditEnv.ok) {
        errors.push(...auditEnv.errors);
      }
      steps.push({
        layer: entry.layer,
        quadrant: entry.quadrant,
        command: entry.command,
        status: auditEnv.ok ? "passed" : "failed",
        exit_code: auditEnv.exit_code,
        duration_ms,
      });
      continue;
    }

    let result;
    try {
      result = await runner.run(entry.command, options.repoRoot);
    } catch (err) {
      const duration_ms = Date.now() - start;
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({
        code: "VERIFY_STEP_FAILED",
        message: `${entry.layer} command '${entry.command.join(" ")}' failed: ${msg}`,
      });
      steps.push({
        layer: entry.layer,
        quadrant: entry.quadrant,
        command: entry.command,
        status: "failed",
        exit_code: 1,
        duration_ms,
      });
      continue;
    }

    const duration_ms = Date.now() - start;
    if (result.exitCode !== 0) {
      errors.push({
        code: "VERIFY_STEP_FAILED",
        message: `${entry.layer} command '${entry.command.join(" ")}' exited with ${result.exitCode}`,
      });
      steps.push({
        layer: entry.layer,
        quadrant: entry.quadrant,
        command: entry.command,
        status: "failed",
        exit_code: result.exitCode,
        duration_ms,
      });
    } else {
      steps.push({
        layer: entry.layer,
        quadrant: entry.quadrant,
        command: entry.command,
        status: "passed",
        exit_code: 0,
        duration_ms,
      });
    }
  }

  const data: TddVerifyData = {
    requested_layer: options.layer,
    dry_run: options.dryRun,
    steps,
  };

  if (errors.length > 0) {
    return errorEnvelope("tdd verify", 1, errors, data, warnings);
  }
  return okEnvelope("tdd verify", data, warnings);
}

// ---------------------------------------------------------------------------
// Argument Parsing & CLI Dispatch
// ---------------------------------------------------------------------------

function readFlagValue(args: readonly string[], index: number, flag: string): string {
  const val = args[index + 1];
  if (!val || val.startsWith("--")) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flag}`, { exitCode: 2 });
  }
  return val;
}

export function parseAuditArgs(args: readonly string[], defaultRepoRoot: string): TddAuditOptions {
  let repoRoot = defaultRepoRoot;
  let ticketId: string | undefined;
  let telemetryFile: string | undefined;
  const paths: string[] = [];
  let skipRedCheck = false;
  let strictTargets = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      repoRoot = readFlagValue(args, i, "--repo-root");
      i += 1;
    } else if (token.startsWith("--repo-root=")) {
      const val = token.slice("--repo-root=".length);
      if (!val)
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --repo-root", {
          exitCode: 2,
        });
      repoRoot = val;
    } else if (token === "--ticket") {
      ticketId = readFlagValue(args, i, "--ticket");
      i += 1;
    } else if (token.startsWith("--ticket=")) {
      const val = token.slice("--ticket=".length);
      if (!val)
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --ticket", { exitCode: 2 });
      ticketId = val;
    } else if (token === "--telemetry-file") {
      telemetryFile = readFlagValue(args, i, "--telemetry-file");
      i += 1;
    } else if (token.startsWith("--telemetry-file=")) {
      const val = token.slice("--telemetry-file=".length);
      if (!val)
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --telemetry-file", {
          exitCode: 2,
        });
      telemetryFile = val;
    } else if (token === "--paths") {
      let consumed = 0;
      while (i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
        paths.push(args[i + 1]!);
        i += 1;
        consumed += 1;
      }
      if (consumed === 0) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --paths", { exitCode: 2 });
      }
    } else if (token === "--skip-red-check") {
      skipRedCheck = true;
    } else if (token === "--strict-targets") {
      strictTargets = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown flag for tdd audit: ${token}`, {
        exitCode: 2,
      });
    }
  }

  return {
    repoRoot,
    ticketId,
    telemetryFile,
    paths: paths.length > 0 ? paths : undefined,
    skipRedCheck,
    strictTargets,
  };
}

const VALID_LAYERS = new Set<VerifyLayer | "all">(["L0", "L1", "L2", "L3", "L4", "all"]);
const VALID_QUADRANTS = new Set<VerifyQuadrant>(["Q1", "Q2", "Q3", "Q4"]);

export function parseVerifyArgs(
  args: readonly string[],
  defaultRepoRoot: string,
): TddVerifyOptions {
  let repoRoot = defaultRepoRoot;
  let layer: VerifyLayer | "all" = "L0";
  let quadrant: VerifyQuadrant | undefined;
  let dryRun = false;
  let strictTargets = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      repoRoot = readFlagValue(args, i, "--repo-root");
      i += 1;
    } else if (token.startsWith("--repo-root=")) {
      const val = token.slice("--repo-root=".length);
      if (!val)
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --repo-root", {
          exitCode: 2,
        });
      repoRoot = val;
    } else if (token === "--layer") {
      const val = readFlagValue(args, i, "--layer") as VerifyLayer | "all";
      if (!VALID_LAYERS.has(val)) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, `Invalid --layer: ${val}`, { exitCode: 2 });
      }
      layer = val;
      i += 1;
    } else if (token.startsWith("--layer=")) {
      const val = token.slice("--layer=".length) as VerifyLayer | "all";
      if (!VALID_LAYERS.has(val)) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, `Invalid --layer: ${val}`, { exitCode: 2 });
      }
      layer = val;
    } else if (token === "--quadrant") {
      const val = readFlagValue(args, i, "--quadrant") as VerifyQuadrant;
      if (!VALID_QUADRANTS.has(val)) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, `Invalid --quadrant: ${val}`, {
          exitCode: 2,
        });
      }
      quadrant = val;
      i += 1;
    } else if (token.startsWith("--quadrant=")) {
      const val = token.slice("--quadrant=".length) as VerifyQuadrant;
      if (!VALID_QUADRANTS.has(val)) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, `Invalid --quadrant: ${val}`, {
          exitCode: 2,
        });
      }
      quadrant = val;
    } else if (token === "--dry-run") {
      dryRun = true;
    } else if (token === "--strict-targets") {
      strictTargets = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown flag for tdd verify: ${token}`, {
        exitCode: 2,
      });
    }
  }

  return {
    repoRoot,
    layer,
    quadrant,
    dryRun,
    strictTargets,
  };
}

export async function handleTddCli(
  argv: readonly string[],
  runner: CommandRunner = createBunCommandRunner(),
  defaultRepoRoot: string = process.cwd(),
): Promise<CliEnvelope<TddAuditData | TddVerifyData | { help: true }>> {
  const globals = parseGlobalCliArgs(argv);
  if (globals.help) {
    return okEnvelope("tdd", { help: true });
  }

  const effectiveRoot = globals.repoRoot ?? defaultRepoRoot;
  const [subcommand, ...rest] = globals.args;

  if (subcommand === "audit") {
    const opts = parseAuditArgs(rest, effectiveRoot);
    return runTddAudit(opts, runner);
  }
  if (subcommand === "verify") {
    const opts = parseVerifyArgs(rest, effectiveRoot);
    return runTddVerify(opts, runner);
  }

  throw new CliCodedError(
    ERROR_CODES.E_USAGE,
    subcommand
      ? `Unknown subcommand '${subcommand}'. Expected: audit | verify`
      : "Missing subcommand. Expected: audit | verify",
    { exitCode: 2 },
  );
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const globals = (() => {
    try {
      return parseGlobalCliArgs(argv);
    } catch {
      return undefined;
    }
  })();
  const sub = globals?.args[0];
  const cmdName = sub === "audit" ? "tdd audit" : sub === "verify" ? "tdd verify" : "tdd";
  await runCli(cmdName, async (forwarded: string[]) => handleTddCli(forwarded));
}

void executeCli;
