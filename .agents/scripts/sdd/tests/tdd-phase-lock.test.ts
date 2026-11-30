import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_PRE_TOOL_EVALUATORS,
  type PreToolContext,
  evaluatePreTool,
  evaluateTddPhaseLock,
  evaluateTestsE2eLock,
  normalizePreToolPayload,
  runLeaseSetPhase,
} from "../cli.ts";
import type { CommandResult, CommandRunner } from "../lib/runner.ts";
import { type ExecutionLease, readState, resolveStatePath, writeState } from "../lib/state.ts";

const CLI_PATH = path.resolve(import.meta.dir, "..", "cli.ts");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-tdd-phase-lock-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function runCliSubprocess(
  args: string[],
  stdinText?: string,
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI_PATH, ...args], {
    cwd,
    stdin: stdinText !== undefined ? new Blob([stdinText]) : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (stdinText === undefined && proc.stdin && typeof proc.stdin !== "number") {
    proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function makeWriteContext(
  repoRoot: string,
  targetPath: string,
  toolName = "write_file",
): PreToolContext {
  return {
    call: normalizePreToolPayload(
      {
        tool_name: toolName,
        arguments: { Path: targetPath, Content: "// test" },
      },
      repoRoot,
    ),
    statePath: resolveStatePath(repoRoot),
  };
}

function makeLease(overrides: Partial<ExecutionLease> = {}): ExecutionLease {
  const now = Date.now();
  return {
    role: "implementer",
    ticket_id: "RKB-02",
    scope_paths: ["workflows/**", "scripts/**"],
    granted_at: new Date(now).toISOString(),
    expires_at: new Date(now + 1800 * 1000).toISOString(),
    ...overrides,
  };
}

function writeRepoFile(repoRoot: string, relPath: string, content = "// existing\n"): void {
  const fullPath = path.join(repoRoot, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
}

describe("DEFAULT_PRE_TOOL_EVALUATORS ordering", () => {
  test("appends evaluateTestsE2eLock and evaluateTddPhaseLock after evaluateOneWayDoor", () => {
    const names = DEFAULT_PRE_TOOL_EVALUATORS.map((fn) => fn.name);
    const oneWayIdx = names.indexOf("evaluateOneWayDoor");
    const e2eIdx = names.indexOf("evaluateTestsE2eLock");
    const phaseIdx = names.indexOf("evaluateTddPhaseLock");
    expect(oneWayIdx).toBeGreaterThanOrEqual(0);
    expect(e2eIdx).toBe(oneWayIdx + 1);
    expect(phaseIdx).toBe(e2eIdx + 1);
  });
});

describe("evaluateTestsE2eLock", () => {
  test("unconditionally denies write_file/edit_file on tests/e2e/** when active_mode or lease role is implementer or patch-subagent", () => {
    for (const actorRole of ["implementer", "patch-subagent"] as const) {
      // Case 1: active_mode is implementer/patch-subagent, even without a lease
      const rootByMode = makeTempDir();
      writeState(rootByMode, {
        sdd_state: {},
        execution_posture: { active_mode: actorRole, active_leases: [] },
      });
      expect(
        evaluateTestsE2eLock(makeWriteContext(rootByMode, "tests/e2e/flow.test.ts", "write_file"))
          ?.decision,
      ).toBe("deny");
      expect(
        evaluateTestsE2eLock(makeWriteContext(rootByMode, "./tests/e2e/flow.test.ts", "edit_file"))
          ?.decision,
      ).toBe("deny");

      // Case 2: active_mode is standard, but an active unexpired lease has role implementer/patch-subagent
      // Even when tdd_phase is REFACTOR and scope_paths includes tests/**
      const rootByLease = makeTempDir();
      writeState(rootByLease, {
        sdd_state: {},
        execution_posture: {
          active_mode: "standard",
          active_leases: [
            makeLease({
              role: actorRole,
              scope_paths: ["tests/**"],
              tdd_phase: "REFACTOR",
            }),
          ],
        },
      });
      expect(
        evaluateTestsE2eLock(makeWriteContext(rootByLease, "tests/e2e/smoke.spec.ts", "write_file"))
          ?.decision,
      ).toBe("deny");
      expect(
        evaluateTestsE2eLock(
          makeWriteContext(
            rootByLease,
            path.join(rootByLease, "tests/e2e/smoke.spec.ts"),
            "edit_file",
          ),
        )?.decision,
      ).toBe("deny");
    }
  });

  test("allows planner and architect without an active implementer/patch-subagent lease", () => {
    for (const mode of ["planner", "architect"] as const) {
      const root = makeTempDir();
      const expiredImplementerLease = makeLease({
        role: "implementer",
        granted_at: new Date(Date.now() - 7200 * 1000).toISOString(),
        expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      writeState(root, {
        sdd_state: {},
        execution_posture: {
          active_mode: mode,
          active_leases: [expiredImplementerLease],
        },
      });

      expect(
        evaluateTestsE2eLock(makeWriteContext(root, "tests/e2e/flow.test.ts", "write_file")),
      ).toBeNull();
      expect(
        evaluateTestsE2eLock(makeWriteContext(root, "tests/e2e/flow.test.ts", "edit_file")),
      ).toBeNull();
    }
  });
});

describe("evaluateTddPhaseLock", () => {
  test("RED phase denies write_file/edit_file on production paths and allows unit/integration test files", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [
          makeLease({
            scope_paths: ["workflows/**", "hermes/**", "workers/**", "scripts/**", "tests/**"],
            tdd_phase: "RED",
            approved_one_way_doors: ["workflows/**", "hermes/**", "workers/**"],
          }),
        ],
      },
    });

    const prodPaths = [
      "workflows/wf-01.json",
      "hermes/app.py",
      "workers/index.ts",
      "scripts/run.ts",
    ];
    for (const p of prodPaths) {
      expect(evaluateTddPhaseLock(makeWriteContext(root, p, "write_file"))?.decision).toBe("deny");
      expect(evaluateTddPhaseLock(makeWriteContext(root, p, "edit_file"))?.decision).toBe("deny");
    }

    const unitTestPaths = [
      "tests/unit/sample.test.ts",
      "workers/worker.test.ts",
      ".agents/scripts/sdd/sample.test.ts",
      "hermes/tests/test_app.py",
    ];
    for (const p of unitTestPaths) {
      expect(evaluateTddPhaseLock(makeWriteContext(root, p, "write_file"))).toBeNull();
      expect(evaluateTddPhaseLock(makeWriteContext(root, p, "edit_file"))).toBeNull();
    }
  });

  test("GREEN phase denies edits to existing test files across all 4 globs even if scope_paths only lists production dirs", () => {
    const root = makeTempDir();
    const existingTestFiles = [
      "tests/unit/existing.test.ts",
      "workers/existing.test.ts",
      ".agents/scripts/sdd/existing.test.ts",
      "hermes/tests/test_existing.py",
    ];
    for (const relPath of existingTestFiles) {
      writeRepoFile(root, relPath);
    }

    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [
          makeLease({
            scope_paths: ["workers/**", "scripts/**"],
            tdd_phase: "GREEN",
            approved_one_way_doors: ["workers/**"],
          }),
        ],
      },
    });

    for (const relPath of existingTestFiles) {
      expect(evaluateTddPhaseLock(makeWriteContext(root, relPath, "edit_file"))?.decision).toBe(
        "deny",
      );
      expect(evaluateTddPhaseLock(makeWriteContext(root, relPath, "write_file"))?.decision).toBe(
        "deny",
      );
    }

    // Production paths are unlocked in GREEN
    expect(
      evaluateTddPhaseLock(makeWriteContext(root, "workers/index.ts", "write_file")),
    ).toBeNull();
    expect(evaluateTddPhaseLock(makeWriteContext(root, "scripts/run.ts", "edit_file"))).toBeNull();
  });

  test("GREEN phase allows creating NEW test files within scope_paths (excluding tests/e2e/**) and denies new test files outside scope_paths", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [
          makeLease({
            scope_paths: ["tests/unit/**", "workers/**"],
            tdd_phase: "GREEN",
            approved_one_way_doors: ["workers/**"],
          }),
        ],
      },
    });

    // New test files within scope_paths are allowed by evaluateTddPhaseLock
    expect(
      evaluateTddPhaseLock(makeWriteContext(root, "tests/unit/new-case.test.ts", "write_file")),
    ).toBeNull();
    expect(
      evaluateTddPhaseLock(makeWriteContext(root, "workers/new-worker.test.ts", "write_file")),
    ).toBeNull();

    // New test files outside scope_paths are denied by evaluateTddPhaseLock
    expect(
      evaluateTddPhaseLock(makeWriteContext(root, "hermes/tests/test_new.py", "write_file"))
        ?.decision,
    ).toBe("deny");
    expect(
      evaluateTddPhaseLock(makeWriteContext(root, ".agents/scripts/sdd/new.test.ts", "write_file"))
        ?.decision,
    ).toBe("deny");

    // tests/e2e/** remains denied by evaluatePreTool via evaluateTestsE2eLock
    const e2eResult = evaluatePreTool(
      makeWriteContext(root, "tests/e2e/new-e2e.test.ts", "write_file"),
    );
    expect(e2eResult.decision.decision).toBe("deny");
    expect(e2eResult.evaluator).toBe("evaluateTestsE2eLock");
  });

  test("REFACTOR phase unlocks existing unit/integration tests while keeping tests/e2e/** denied", () => {
    const root = makeTempDir();
    writeRepoFile(root, "tests/unit/existing.test.ts");
    writeRepoFile(root, "workers/existing.test.ts");
    writeRepoFile(root, "tests/e2e/flow.test.ts");

    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [
          makeLease({
            scope_paths: ["tests/**", "workers/**"],
            tdd_phase: "REFACTOR",
            approved_one_way_doors: ["workers/**"],
          }),
        ],
      },
    });

    expect(
      evaluatePreTool(makeWriteContext(root, "tests/unit/existing.test.ts", "edit_file")).decision
        .decision,
    ).toBe("allow");
    expect(
      evaluatePreTool(makeWriteContext(root, "workers/existing.test.ts", "edit_file")).decision
        .decision,
    ).toBe("allow");

    const e2eRes = evaluatePreTool(makeWriteContext(root, "tests/e2e/flow.test.ts", "edit_file"));
    expect(e2eRes.decision.decision).toBe("deny");
    expect(e2eRes.evaluator).toBe("evaluateTestsE2eLock");
  });
});

describe("sdd lease set-phase", () => {
  test("matches active unexpired lease by ticket_id, prunes expired leases, and validates RED -> GREEN via injected CommandRunner", async () => {
    const root = makeTempDir();
    const expiredLease = makeLease({
      ticket_id: "RKB-EXPIRED",
      granted_at: new Date(Date.now() - 7200 * 1000).toISOString(),
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      tdd_phase: "RED",
    });
    const activeLease = makeLease({
      ticket_id: "RKB-02",
      tdd_phase: "RED",
    });

    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [expiredLease, activeLease],
      },
    });

    const recordedCmds: string[][] = [];
    const emptyEvidenceRunner: CommandRunner = {
      async run(cmd): Promise<CommandResult> {
        recordedCmds.push([...cmd]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            command: "exec telemetry",
            exit_code: 0,
            data: {
              file: ".agents/telemetry/transcript.jsonl",
              ticket_id: "RKB-02",
              lines_scanned: 10,
              malformed_lines: 0,
              peak_rss_mb: 12.5,
              red_evidence: [],
            },
            errors: [],
          }),
          stderr: "",
          truncated: false,
        };
      },
    };

    // 1. Empty red_evidence denies RED -> GREEN without --skip-red-check and aborts state mutation
    const deniedEnv = await runLeaseSetPhase(
      root,
      ["--lease", "RKB-02", "--phase", "GREEN"],
      emptyEvidenceRunner,
    );
    expect(deniedEnv.ok).toBe(false);
    expect(deniedEnv.exit_code).toBe(1);
    expect(recordedCmds).toEqual([
      [
        "mise",
        "x",
        "bun",
        "--",
        "bun",
        ".agents/scripts/exec/cli.ts",
        "telemetry",
        "--ticket",
        "RKB-02",
        "--json",
      ],
    ]);
    // State remains RED and unpruned since mutation aborted
    const afterDenyState = readState(root);
    expect(
      afterDenyState.execution_posture.active_leases.find((l) => l.ticket_id === "RKB-02")
        ?.tdd_phase,
    ).toBe("RED");

    // 2. Non-empty red_evidence allows RED -> GREEN and prunes expired leases
    const validEvidenceRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            command: "exec telemetry",
            exit_code: 0,
            data: {
              file: ".agents/telemetry/transcript.jsonl",
              ticket_id: "RKB-02",
              lines_scanned: 15,
              malformed_lines: 0,
              peak_rss_mb: 12.8,
              red_evidence: [
                {
                  line_number: 12,
                  timestamp: "2026-11-27T00:00:00Z",
                  ticket_id: "RKB-02",
                  tool_name: "run_command",
                  command: "bun test",
                  exit_code: 1,
                  failure_marker: "NON_ZERO_TEST_EXIT",
                  excerpt: "1 fail",
                },
              ],
            },
            errors: [],
          }),
          stderr: "",
          truncated: false,
        };
      },
    };

    const allowedEnv = await runLeaseSetPhase(
      root,
      ["--lease", "RKB-02", "--phase", "GREEN"],
      validEvidenceRunner,
    );
    expect(allowedEnv.ok).toBe(true);
    expect(allowedEnv.exit_code).toBe(0);
    expect(allowedEnv.command).toBe("sdd lease set-phase");
    expect(allowedEnv.data?.tdd_phase).toBe("GREEN");
    expect(allowedEnv.data?.pruned_count).toBe(1);
    expect(allowedEnv.data?.red_check_skipped).toBe(false);

    const updatedState = readState(root);
    expect(updatedState.execution_posture.active_leases).toHaveLength(1);
    expect(updatedState.execution_posture.active_leases[0]?.tdd_phase).toBe("GREEN");
  });

  test("allows RED -> GREEN with --skip-red-check without invoking telemetry", async () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [makeLease({ ticket_id: "RKB-02", tdd_phase: "RED" })],
      },
    });

    let runnerCalled = false;
    const neverCalledRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        runnerCalled = true;
        throw new Error("Should not be called when --skip-red-check is passed");
      },
    };

    const env = await runLeaseSetPhase(
      root,
      ["--lease", "RKB-02", "--phase", "GREEN", "--skip-red-check"],
      neverCalledRunner,
    );
    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(env.data?.red_check_skipped).toBe(true);
    expect(env.data?.tdd_phase).toBe("GREEN");
    expect(runnerCalled).toBe(false);
    expect(readState(root).execution_posture.active_leases[0]?.tdd_phase).toBe("GREEN");
  });

  test("returns E_VALIDATION if lease is missing or expired, and E_USAGE for invalid --phase via CLI", async () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [
          makeLease({
            ticket_id: "RKB-EXPIRED",
            granted_at: new Date(Date.now() - 7200 * 1000).toISOString(),
            expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
          }),
        ],
      },
    });

    const missingRes = await runCliSubprocess([
      "lease",
      "set-phase",
      "--repo-root",
      root,
      "--lease",
      "RKB-EXPIRED",
      "--phase",
      "RED",
      "--json",
    ]);
    expect(missingRes.exitCode).toBe(1);
    const missingEnv = JSON.parse(missingRes.stdout);
    expect(missingEnv.ok).toBe(false);
    expect(missingEnv.errors[0]?.code).toBe("E_VALIDATION");

    const invalidPhaseRes = await runCliSubprocess([
      "lease",
      "set-phase",
      "--repo-root",
      root,
      "--lease",
      "RKB-02",
      "--phase",
      "BLUE",
      "--json",
    ]);
    expect(invalidPhaseRes.exitCode).toBe(2);
    const invalidEnv = JSON.parse(invalidPhaseRes.stdout);
    expect(invalidEnv.ok).toBe(false);
    expect(invalidEnv.errors[0]?.code).toBe("E_USAGE");
  });
});

describe("Hook Mode fail-closed on corrupt .agents/state.json", () => {
  test("denies and exits 0 in Hook Mode when .agents/state.json is corrupt or has invalid tdd_phase", async () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "{corrupt json", "utf-8");

    const corruptRes = await runCliSubprocess(
      ["guard", "pre-tool", "--repo-root", root],
      JSON.stringify({
        tool_name: "write_file",
        arguments: { Path: "tests/e2e/flow.test.ts", Content: "// test" },
        workspacePaths: [root],
      }),
    );
    expect(corruptRes.exitCode).toBe(0);
    const corruptDecision = JSON.parse(corruptRes.stdout);
    expect(corruptDecision.decision).toBe("deny");
    expect(corruptDecision.reason.length).toBeGreaterThan(0);

    // Invalid tdd_phase in state.json also fails closed
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        sdd_state: {},
        execution_posture: {
          active_mode: "implementer",
          active_leases: [
            {
              role: "implementer",
              ticket_id: "RKB-02",
              scope_paths: ["tests/**"],
              granted_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
              tdd_phase: "INVALID_PHASE",
            },
          ],
        },
      }),
      "utf-8",
    );

    const invalidPhaseRes = await runCliSubprocess(
      ["guard", "pre-tool", "--repo-root", root],
      JSON.stringify({
        tool_name: "write_file",
        arguments: { Path: "tests/unit/a.test.ts", Content: "// test" },
        workspacePaths: [root],
      }),
    );
    expect(invalidPhaseRes.exitCode).toBe(0);
    const invalidDecision = JSON.parse(invalidPhaseRes.stdout);
    expect(invalidDecision.decision).toBe("deny");
    expect(invalidDecision.reason).toContain("tdd_phase");

    // In --json mode, invalid tdd_phase returns E_STATE_CORRUPT with exitCode 1
    const jsonInvalidRes = await runCliSubprocess(
      ["guard", "pre-tool", "--repo-root", root, "--json"],
      JSON.stringify({
        tool_name: "write_file",
        arguments: { Path: "tests/unit/a.test.ts", Content: "// test" },
        workspacePaths: [root],
      }),
    );
    expect(jsonInvalidRes.exitCode).toBe(1);
    const jsonInvalidEnv = JSON.parse(jsonInvalidRes.stdout);
    expect(jsonInvalidEnv.ok).toBe(false);
    expect(jsonInvalidEnv.errors[0]?.code).toBe("E_STATE_CORRUPT");
  });
});

describe("sdd lease set-phase telemetry error paths & live exec/cli.ts integration", () => {
  test("aborts mutation and returns E_VALIDATION on telemetry non-zero exit, invalid JSON, or ok:false", async () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [makeLease({ ticket_id: "RKB-02", tdd_phase: "RED" })],
      },
    });

    const badRunners: CommandRunner[] = [
      {
        async run(): Promise<CommandResult> {
          return { exitCode: 2, stdout: "", stderr: "No transcript.jsonl", truncated: false };
        },
      },
      {
        async run(): Promise<CommandResult> {
          return { exitCode: 0, stdout: "{not-json", stderr: "", truncated: false };
        },
      },
      {
        async run(): Promise<CommandResult> {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: false,
              command: "exec telemetry",
              exit_code: 1,
              errors: [],
            }),
            stderr: "",
            truncated: false,
          };
        },
      },
    ];

    for (const runner of badRunners) {
      const env = await runLeaseSetPhase(root, ["--lease", "RKB-02", "--phase", "GREEN"], runner);
      expect(env.ok).toBe(false);
      expect(env.exit_code).toBe(1);
      expect(env.errors[0]?.code).toBe("E_VALIDATION");
      expect(readState(root).execution_posture.active_leases[0]?.tdd_phase).toBe("RED");
    }
  });

  test("executes real exec/cli.ts telemetry via mise x bun in a temp repo", async () => {
    const root = makeTempDir();
    const execSrcDir = fs.existsSync(path.resolve(import.meta.dir, "../../exec"))
      ? path.resolve(import.meta.dir, "../../exec")
      : path.resolve(import.meta.dir, "../../../../../../components/scripts/exec");
    const sddLibSrcDir = path.resolve(import.meta.dir, "../lib");

    fs.cpSync(execSrcDir, path.join(root, ".agents/scripts/exec"), { recursive: true });
    fs.cpSync(sddLibSrcDir, path.join(root, ".agents/scripts/sdd/lib"), { recursive: true });

    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [makeLease({ ticket_id: "RKB-02", tdd_phase: "RED" })],
      },
    });

    // Empty transcript -> no RedEvidenceEntry -> RED -> GREEN denied
    const telemetryPath = path.join(root, ".agents/telemetry/transcript.jsonl");
    fs.mkdirSync(path.dirname(telemetryPath), { recursive: true });
    fs.writeFileSync(
      telemetryPath,
      `${JSON.stringify({ timestamp: "2026-11-27T00:00:00Z", ticket_id: "RKB-02", tool_name: "run_command", command: "bun test", exit_code: 0, stdout: "1 pass" })}\n`,
      "utf-8",
    );

    const denyRes = await runCliSubprocess([
      "lease",
      "set-phase",
      "--repo-root",
      root,
      "--lease",
      "RKB-02",
      "--phase",
      "GREEN",
      "--json",
    ]);
    expect(denyRes.exitCode).toBe(1);
    const denyEnv = JSON.parse(denyRes.stdout);
    expect(denyEnv.ok).toBe(false);
    expect(denyEnv.errors[0]?.code).toBe("E_VALIDATION");
    expect(readState(root).execution_posture.active_leases[0]?.tdd_phase).toBe("RED");

    // Append RedEvidenceEntry -> RED -> GREEN succeeds
    fs.appendFileSync(
      telemetryPath,
      `${JSON.stringify({ timestamp: "2026-11-27T00:01:00Z", ticket_id: "RKB-02", tool_name: "run_command", command: "bun test", exit_code: 1, stderr: "1 fail" })}\n`,
      "utf-8",
    );

    const allowRes = await runCliSubprocess([
      "lease",
      "set-phase",
      "--repo-root",
      root,
      "--lease",
      "RKB-02",
      "--phase",
      "GREEN",
      "--json",
    ]);
    const allowEnv = JSON.parse(allowRes.stdout);
    expect(allowEnv.errors).toEqual([]);
    expect(allowRes.exitCode).toBe(0);
    expect(allowEnv.ok).toBe(true);
    expect(allowEnv.data?.tdd_phase).toBe("GREEN");
    expect(allowEnv.data?.red_check_skipped).toBe(false);
    expect(readState(root).execution_posture.active_leases[0]?.tdd_phase).toBe("GREEN");
  });
});
