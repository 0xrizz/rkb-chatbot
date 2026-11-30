import "./preload.ts";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliError } from "../../sdd/lib/envelope.ts";
import type { CommandResult, CommandRunner } from "../../sdd/lib/runner.ts";
import type { TddAuditFinding, TddVerifyStep } from "../cli.ts";

const {
  handleTddCli,
  runTddAudit,
  runTddVerify,
  scanPythonFiles,
  scanTypeScriptSource,
  PYTHON_AST_INSPECTOR,
} = await import("../cli.ts");

function makeStubRunner(
  handler: (cmd: readonly string[], cwd?: string) => CommandResult | Promise<CommandResult>,
): { runner: CommandRunner; calls: Array<{ cmd: readonly string[]; cwd?: string }> } {
  const calls: Array<{ cmd: readonly string[]; cwd?: string }> = [];
  const runner: CommandRunner = {
    async run(cmd, cwd) {
      calls.push({ cmd, cwd });
      return handler(cmd, cwd);
    },
  };
  return { runner, calls };
}

describe("tdd CLI & AST audit", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "tdd-audit-fixture-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects VACUOUS_ASSERTION, OVER_MOCKING, SOURCE_GREP, and EMPTY_OR_SKIPPED_TEST in TypeScript AST", async () => {
    const badFile = path.join(tmpDir, "calculator.test.ts");
    const lines = [
      'import { describe, expect, it, mock } from "bun:test";',
      'import { readFileSync } from "node:fs";',
      'mock.module("./calculator", () => ({}));',
      'mock.module("./dep-a", () => ({}));',
      'mock.module("./dep-b", () => ({}));',
      'mock.module("./dep-c", () => ({}));',
      'describe("bad", () => {',
      '  it("vacuous literal", () => { expect(true).toBe(true); });',
      '  it("sole defined", () => { const x = 1; expect(x).toBeDefined(); });',
      '  it.skip("unlinked skip", () => { expect(1 + 1).toBe(2); });',
      '  it("empty body", () => {});',
      '  it("grep source", () => {',
      '    const raw = readFileSync("src/calculator.ts", "utf8");',
      '    expect(raw.includes("add")).toBe(true);',
      "  });",
      "});",
    ];
    writeFileSync(badFile, lines.join("\n"), "utf8");

    const env = await runTddAudit({
      repoRoot: tmpDir,
      paths: [badFile],
      skipRedCheck: true,
    });

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.data?.scanned_files).toBe(1);
    const rules = new Set(env.data?.findings.map((f: TddAuditFinding) => f.rule));
    expect(rules.has("VACUOUS_ASSERTION")).toBe(true);
    expect(rules.has("OVER_MOCKING")).toBe(true);
    expect(rules.has("SOURCE_GREP")).toBe(true);
    expect(rules.has("EMPTY_OR_SKIPPED_TEST")).toBe(true);
  });

  it("allows clean TS tests, ticket-linked skips, and multi-assertion checks", async () => {
    const cleanFile = path.join(tmpDir, "math.test.ts");
    const lines = [
      'import { describe, expect, it } from "bun:test";',
      'describe("math", () => {',
      '  it("adds numbers", () => {',
      "    const sum = 2 + 3;",
      "    expect(sum).toBeDefined();",
      "    expect(sum).toBe(5);",
      "  });",
      "  // TDD-101: awaiting Redis Lua integration",
      '  it.skip("deferred check", () => {',
      "    expect(1 + 2).toBe(3);",
      "  });",
      '  it.skip("TDD-102: skip with ticket in title", () => {',
      "    expect(2 * 2).toBe(4);",
      "  });",
      "});",
    ];
    writeFileSync(cleanFile, lines.join("\n"), "utf8");

    const env = await runTddAudit({
      repoRoot: tmpDir,
      paths: [cleanFile],
    });

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(env.data?.scanned_files).toBe(1);
    expect(env.data?.red_evidence_verified).toBe(false);
    expect(env.data?.findings).toEqual([]);
    expect(env.warnings?.some((w: string) => w.includes("no --ticket provided"))).toBe(true);
  });

  it("detects primary-module mocking by filename stem via scanTypeScriptSource", () => {
    const findings = scanTypeScriptSource(
      "/tmp/project/tests/router.test.ts",
      [
        'import { mock } from "bun:test";',
        'mock.module("../src/router.ts", () => ({ route: () => "ok" }));',
      ].join("\n"),
    );

    expect(findings.length).toBe(1);
    expect(findings[0]?.rule).toBe("OVER_MOCKING");
    expect(findings[0]?.message).toContain("../src/router.ts");
  });

  it("invokes python3 -c AST scanner via CommandRunner and fails closed on missing python3", async () => {
    const pyDir = path.join(tmpDir, "tests");
    mkdirSync(pyDir, { recursive: true });
    const pyFile = path.join(pyDir, "test_sample.py");
    writeFileSync(pyFile, "def test_ok():\n    assert 1 + 1 == 2\n", "utf8");

    const { runner: okRunner, calls } = makeStubRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify([
        {
          file: pyFile,
          line: 2,
          rule: "VACUOUS_ASSERTION",
          message: "Vacuous constant assertion",
        },
      ]),
      stderr: "",
      truncated: false,
    }));

    const res = await scanPythonFiles([pyFile], okRunner, tmpDir);
    expect(res.error).toBeUndefined();
    expect(res.findings.length).toBe(1);
    expect(res.findings[0]?.rule).toBe("VACUOUS_ASSERTION");
    expect(calls[0]?.cmd[0]).toBe("python3");
    expect(calls[0]?.cmd[1]).toBe("-c");
    expect(calls[0]?.cmd[2]).toBe(PYTHON_AST_INSPECTOR);

    const { runner: missingRunner } = makeStubRunner(() => ({
      exitCode: 127,
      stdout: "",
      stderr: "python3: command not found",
      truncated: false,
    }));
    const missingRes = await scanPythonFiles([pyFile], missingRunner, tmpDir);
    expect(missingRes.error?.code).toBe("PYTHON_UNAVAILABLE");

    const { runner: enoentRunner } = makeStubRunner(() => {
      throw new Error("spawn python3 ENOENT");
    });
    const enoentRes = await scanPythonFiles([pyFile], enoentRunner, tmpDir);
    expect(enoentRes.error?.code).toBe("PYTHON_UNAVAILABLE");
  });

  it("handles exec telemetry --json handshake for RED-phase verification", async () => {
    const cleanFile = path.join(tmpDir, "sample.test.ts");
    writeFileSync(
      cleanFile,
      'import { expect, it } from "bun:test";\nit("works", () => { expect(2 + 2).toBe(4); });\n',
      "utf8",
    );

    // 1. Verified RED evidence
    const { runner: verifiedRunner, calls } = makeStubRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        command: "exec telemetry",
        exit_code: 0,
        errors: [],
        data: {
          file: "transcript.jsonl",
          ticket_id: "TDD-101",
          lines_scanned: 10,
          malformed_lines: 0,
          peak_rss_mb: 12.4,
          red_evidence: [
            {
              line_number: 5,
              timestamp: "2026-11-27T00:00:00Z",
              ticket_id: "TDD-101",
              failure_marker: "AssertionError",
              excerpt: "Expected 5, received 4",
            },
          ],
        },
      }),
      stderr: "",
      truncated: false,
    }));

    const okEnv = await runTddAudit(
      { repoRoot: tmpDir, paths: [cleanFile], ticketId: "TDD-101" },
      verifiedRunner,
    );
    expect(okEnv.ok).toBe(true);
    expect(okEnv.exit_code).toBe(0);
    expect(okEnv.data?.red_evidence_verified).toBe(true);
    const execDashIdx = calls[0]?.cmd.indexOf("--") ?? -1;
    expect(execDashIdx).toBeGreaterThan(-1);
    expect(calls[0]?.cmd.indexOf("bun", execDashIdx)).toBe(
      (calls[0]?.cmd.indexOf(".agents/scripts/exec/cli.ts") ?? -1) - 1,
    );
    expect(calls[0]?.cmd).toContain(".agents/scripts/exec/cli.ts");
    expect(calls[0]?.cmd).toContain("--ticket");
    expect(calls[0]?.cmd).toContain("TDD-101");

    // 2. Empty red_evidence -> MISSING_RED_EVIDENCE
    const { runner: emptyRunner } = makeStubRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        command: "exec telemetry",
        exit_code: 0,
        errors: [],
        data: {
          file: "transcript.jsonl",
          ticket_id: "TDD-101",
          lines_scanned: 10,
          malformed_lines: 0,
          peak_rss_mb: 12.4,
          red_evidence: [],
        },
      }),
      stderr: "",
      truncated: false,
    }));

    const missingRedEnv = await runTddAudit(
      { repoRoot: tmpDir, paths: [cleanFile], ticketId: "TDD-101" },
      emptyRunner,
    );
    expect(missingRedEnv.ok).toBe(false);
    expect(missingRedEnv.exit_code).toBe(1);
    expect(missingRedEnv.data?.red_evidence_verified).toBe(false);
    expect(missingRedEnv.data?.findings[0]?.rule).toBe("MISSING_RED_EVIDENCE");

    // 3. E_USAGE exit_code 2 propagation
    const { runner: usageRunner } = makeStubRunner(() => ({
      exitCode: 2,
      stdout: JSON.stringify({
        ok: false,
        command: "exec telemetry",
        exit_code: 2,
        errors: [{ code: "E_USAGE", message: "No transcript.jsonl found" }],
      }),
      stderr: "",
      truncated: false,
    }));

    const usageEnv = await runTddAudit(
      { repoRoot: tmpDir, paths: [cleanFile], ticketId: "TDD-101" },
      usageRunner,
    );
    expect(usageEnv.ok).toBe(false);
    expect(usageEnv.exit_code).toBe(2);
    expect(usageEnv.errors[0]?.code).toBe("E_USAGE");

    // 4. Malformed JSON -> TELEMETRY_UNAVAILABLE
    const { runner: corruptRunner } = makeStubRunner(() => ({
      exitCode: 1,
      stdout: "not-json",
      stderr: "boom",
      truncated: false,
    }));

    const corruptEnv = await runTddAudit(
      { repoRoot: tmpDir, paths: [cleanFile], ticketId: "TDD-101" },
      corruptRunner,
    );
    expect(corruptEnv.ok).toBe(false);
    expect(corruptEnv.exit_code).toBe(1);
    expect(corruptEnv.errors[0]?.code).toBe("TELEMETRY_UNAVAILABLE");
  });

  it("handles tdd verify L0-L4 matrix, ADV-RKB-04 skipped_missing_target, and --strict-targets", async () => {
    const dryEnv = await runTddVerify({
      repoRoot: tmpDir,
      layer: "all",
      dryRun: true,
      strictTargets: false,
    });

    expect(dryEnv.ok).toBe(true);
    expect(dryEnv.exit_code).toBe(0);
    expect(dryEnv.data?.dry_run).toBe(true);
    expect(
      dryEnv.data?.steps.some(
        (s: TddVerifyStep) => s.layer === "L4" && s.status === "skipped_missing_target",
      ),
    ).toBe(true);
    expect(
      dryEnv.data?.steps.some((s: TddVerifyStep) => s.layer === "L0" && s.status === "dry_run"),
    ).toBe(true);

    const strictEnv = await runTddVerify({
      repoRoot: tmpDir,
      layer: "all",
      dryRun: true,
      strictTargets: true,
    });

    expect(strictEnv.ok).toBe(false);
    expect(strictEnv.exit_code).toBe(1);
    expect(strictEnv.errors.some((e: CliError) => e.code === "MISSING_TARGET_DIR")).toBe(true);
  });

  it("executes L0 verify steps via CommandRunner and reports failures cleanly", async () => {
    const { runner: passRunner, calls } = makeStubRunner(() => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
      truncated: false,
    }));

    const passEnv = await runTddVerify(
      { repoRoot: tmpDir, layer: "L0", dryRun: false },
      passRunner,
    );
    expect(passEnv.ok).toBe(true);
    expect(passEnv.exit_code).toBe(0);
    expect(passEnv.data?.steps.length).toBe(5);
    expect(passEnv.data?.steps.every((s: TddVerifyStep) => s.status === "passed")).toBe(true);
    expect(calls.some((c) => c.cmd.includes(".agents/scripts/sdd/cli.ts"))).toBe(true);
    expect(calls.some((c) => c.cmd.includes(".agents/scripts/edge/cli.ts"))).toBe(true);
    const sddCall = calls.find((c) => c.cmd.includes(".agents/scripts/sdd/cli.ts"));
    const edgeCall = calls.find((c) => c.cmd.includes(".agents/scripts/edge/cli.ts"));
    expect(sddCall?.cmd[0]).toBe("mise");
    const sddDashIdx = sddCall?.cmd.indexOf("--") ?? -1;
    expect(sddDashIdx).toBeGreaterThan(-1);
    expect(sddCall?.cmd.indexOf("bun", sddDashIdx)).toBe(
      (sddCall?.cmd.indexOf(".agents/scripts/sdd/cli.ts") ?? -1) - 1,
    );
    expect(edgeCall?.cmd[0]).toBe("mise");
    const edgeDashIdx = edgeCall?.cmd.indexOf("--") ?? -1;
    expect(edgeDashIdx).toBeGreaterThan(-1);
    expect(edgeCall?.cmd.indexOf("bun", edgeDashIdx)).toBe(
      (edgeCall?.cmd.indexOf(".agents/scripts/edge/cli.ts") ?? -1) - 1,
    );

    const { runner: failRunner } = makeStubRunner((cmd) => ({
      exitCode: cmd.includes("lint:security") ? 1 : 0,
      stdout: "",
      stderr: "trivy failed",
      truncated: false,
    }));

    const failEnv = await runTddVerify(
      { repoRoot: tmpDir, layer: "L0", dryRun: false },
      failRunner,
    );
    expect(failEnv.ok).toBe(false);
    expect(failEnv.exit_code).toBe(1);
    expect(
      failEnv.data?.steps.some((s: TddVerifyStep) => s.quadrant === "Q4" && s.status === "failed"),
    ).toBe(true);
  });

  it("targets hermes/tests for L1 test:python instead of root tests", async () => {
    mkdirSync(path.join(tmpDir, "tests"), { recursive: true });

    const missingEnv = await runTddVerify({
      repoRoot: tmpDir,
      layer: "L1",
      dryRun: true,
      strictTargets: true,
    });
    expect(missingEnv.ok).toBe(false);
    expect(missingEnv.exit_code).toBe(1);
    expect(
      missingEnv.errors.some(
        (e: CliError) => e.code === "MISSING_TARGET_DIR" && e.path === "hermes/tests",
      ),
    ).toBe(true);

    rmSync(path.join(tmpDir, "tests"), { recursive: true, force: true });
    mkdirSync(path.join(tmpDir, "hermes", "tests"), { recursive: true });

    const presentEnv = await runTddVerify({
      repoRoot: tmpDir,
      layer: "L1",
      dryRun: true,
      strictTargets: true,
    });
    expect(presentEnv.ok).toBe(true);
    expect(presentEnv.exit_code).toBe(0);
    expect(
      presentEnv.data?.steps.some(
        (s: TddVerifyStep) => s.command.includes("test:python") && s.status === "dry_run",
      ),
    ).toBe(true);
    expect(
      presentEnv.data?.steps.some(
        (s: TddVerifyStep) => s.command.includes("test:agents") && s.status === "dry_run",
      ),
    ).toBe(true);
  });

  it("rejects invalid CLI subcommands and flags with E_USAGE exit_code 2", async () => {
    await expect(handleTddCli(["unknown"])).rejects.toMatchObject({
      code: "E_USAGE",
      exitCode: 2,
    });
    await expect(handleTddCli(["verify", "--layer", "L99"])).rejects.toMatchObject({
      code: "E_USAGE",
      exitCode: 2,
    });
    await expect(handleTddCli(["audit", "--bogus"])).rejects.toMatchObject({
      code: "E_USAGE",
      exitCode: 2,
    });

    const helpEnv = await handleTddCli(["--help"]);
    expect(helpEnv.ok).toBe(true);
    expect(helpEnv.exit_code).toBe(0);
  });

  it("catches expression-body arrow vacuous assertions and .resolves.toBeDefined()", () => {
    const findings = scanTypeScriptSource(
      "/tmp/project/tests/expr.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'it("expr arrow", () => expect(foo).toBeDefined());',
        'it("resolves sole", async () => { await expect(Promise.resolve(1)).resolves.toBeDefined(); });',
      ].join("\n"),
    );

    expect(findings.length).toBe(2);
    expect(findings.every((f: TddAuditFinding) => f.rule === "VACUOUS_ASSERTION")).toBe(true);
  });

  it("does not trigger false-positive SOURCE_GREP across unrelated tests in TS or Python", async () => {
    const tsFindings = scanTypeScriptSource(
      "/tmp/project/tests/isolated.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import { readFileSync } from "node:fs";',
        'it("reads json fixture", () => {',
        '  const data = JSON.parse(readFileSync("fixtures/sample.json", "utf8"));',
        "  expect(data.count).toBe(3);",
        "});",
        'it("checks ts extension list", () => {',
        '  const files = ["a.ts", "b.ts"];',
        '  expect(files.includes("a.ts")).toBe(true);',
        "});",
      ].join("\n"),
    );
    expect(tsFindings).toEqual([]);

    const pyFile = path.join(tmpDir, "test_isolated.py");
    const badPyFile = path.join(tmpDir, "test_bad.py");
    writeFileSync(
      pyFile,
      [
        "def test_reads_json():",
        '    raw = open("fixture.json").read()',
        "    assert len(raw) > 0",
        "",
        "def test_checks_ext():",
        '    names = ["a.py", "b.py"]',
        '    assert "a.py" in names',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      badPyFile,
      [
        "import re",
        "def test_grep_source():",
        '    src = open("app.py").read()',
        '    assert re.search(r"def main", src)',
      ].join("\n"),
      "utf8",
    );

    const proc = Bun.spawnSync(["python3", "-c", PYTHON_AST_INSPECTOR, pyFile, badPyFile], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const pyFindings = JSON.parse(new TextDecoder().decode(proc.stdout)) as TddAuditFinding[];
    expect(pyFindings.length).toBe(1);
    expect(pyFindings[0]?.file).toBe(badPyFile);
    expect(pyFindings[0]?.rule).toBe("SOURCE_GREP");
  });

  it("supports --flag=value syntax in handleTddCli", async () => {
    const env = await handleTddCli([
      "verify",
      "--layer=L4",
      "--quadrant=Q2",
      "--dry-run",
      "--repo-root",
      tmpDir,
    ]);
    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    if (env.data && "steps" in env.data) {
      expect(env.data.requested_layer).toBe("L4");
      expect(env.data.steps.length).toBe(1);
      expect(env.data.steps[0]?.status).toBe("skipped_missing_target");
    }
  });
});
