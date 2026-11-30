import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_PRE_TOOL_EVALUATORS,
  type PreToolContext,
  evaluatePmAuthorityLock,
  evaluatePreTool,
  evaluateReadOnlyModeLock,
  normalizePreToolPayload,
} from "../cli.ts";
import { resolveStatePath, writeState } from "../lib/state.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "sdd-mode-locks-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWriteContext(
  repoRoot: string,
  targetPath: string,
  toolName: "write_file" | "edit_file" | "read_file" = "write_file",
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

describe("DEFAULT_PRE_TOOL_EVALUATORS ordering (Wave A mode locks)", () => {
  test("registers evaluatePmAuthorityLock and evaluateReadOnlyModeLock after evaluateRshRepoQuarantine", () => {
    const names = DEFAULT_PRE_TOOL_EVALUATORS.map((fn) => fn.name);
    const rshIdx = names.indexOf("evaluateRshRepoQuarantine");
    const pmIdx = names.indexOf("evaluatePmAuthorityLock");
    const roIdx = names.indexOf("evaluateReadOnlyModeLock");
    const controllerIdx = names.indexOf("evaluateControllerLockout");

    expect(rshIdx).toBeGreaterThanOrEqual(0);
    expect(pmIdx).toBeGreaterThan(rshIdx);
    expect(roIdx).toBeGreaterThan(pmIdx);
    expect(controllerIdx).toBeGreaterThan(roIdx);
  });
});

describe("evaluatePmAuthorityLock", () => {
  test("denies pm mode writes to issues/** and tickets/** (root and .scratch/**)", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "pm", active_leases: [] },
    });

    const blockedPaths = [
      "issues/RKB-01.md",
      "tickets/RKB-02.md",
      ".scratch/issues/RKB-03.md",
      ".scratch/tickets/RKB-04.md",
      ".scratch/wave-6/issues/RKB-05.md",
      ".scratch/wave-6/tickets/RKB-06.md",
      path.join(root, "issues", "abs.md"),
      path.join(root, "tickets", "abs.md"),
    ];

    for (const targetPath of blockedPaths) {
      for (const tool of ["write_file", "edit_file"] as const) {
        const res = evaluatePmAuthorityLock(makeWriteContext(root, targetPath, tool));
        expect(res?.decision).toBe("deny");
        expect(res?.reason).toContain("PM Authority Lock");
      }
    }
  });

  test("allows pm mode writes to .scratch/roadmaps/**, docs/roadmaps/**, and paths outside repoRoot", () => {
    const root = makeTempDir();
    const outsideDir = makeTempDir("sdd-outside-");
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "pm", active_leases: [] },
    });

    const allowedPaths = [
      ".scratch/roadmaps/q4.md",
      "docs/roadmaps/2026-roadmap.md",
      "README.md",
      path.join(outsideDir, "issues", "external.md"),
      "../outside/tickets/external.md",
    ];

    for (const targetPath of allowedPaths) {
      const res = evaluatePmAuthorityLock(makeWriteContext(root, targetPath, "write_file"));
      expect(res).toBeNull();
    }
  });

  test("ignores non-pm modes and non-mutating tool calls", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "planner", active_leases: [] },
    });
    expect(
      evaluatePmAuthorityLock(makeWriteContext(root, "issues/RKB-01.md", "write_file")),
    ).toBeNull();

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "pm", active_leases: [] },
    });
    expect(
      evaluatePmAuthorityLock(makeWriteContext(root, "issues/RKB-01.md", "read_file")),
    ).toBeNull();
  });
});

describe("evaluateReadOnlyModeLock", () => {
  test("denies researcher mode writes anywhere inside repoRoot, allows paths outside repoRoot", () => {
    const root = makeTempDir();
    const sessionBrainDir = makeTempDir("sdd-session-brain-");
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "researcher", active_leases: [] },
    });

    const insidePaths = [
      "README.md",
      "./src/index.ts",
      ".scratch/notes.md",
      ".scratch/wave-6/review.md",
      "docs/specs/spec.md",
      path.join(root, "dossiers", "TECH-001.md"),
    ];

    for (const targetPath of insidePaths) {
      for (const tool of ["write_file", "edit_file"] as const) {
        const res = evaluateReadOnlyModeLock(makeWriteContext(root, targetPath, tool));
        expect(res?.decision).toBe("deny");
        expect(res?.reason).toContain("Read-Only Mode Lock (researcher)");
      }
    }

    const outsidePaths = [
      path.join(sessionBrainDir, "RSH-001-research.md"),
      "../external-brain/RSH-002.md",
    ];
    for (const targetPath of outsidePaths) {
      const res = evaluateReadOnlyModeLock(makeWriteContext(root, targetPath, "write_file"));
      expect(res).toBeNull();
    }

    expect(evaluateReadOnlyModeLock(makeWriteContext(root, "README.md", "read_file"))).toBeNull();
  });

  test("denies adversarial-reviewer mode writes inside repoRoot EXCEPT .scratch/**/review.md", () => {
    const root = makeTempDir();
    const sessionBrainDir = makeTempDir("sdd-session-brain-");
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "adversarial-reviewer", active_leases: [] },
    });

    const deniedInsidePaths = [
      "README.md",
      "src/app.ts",
      "docs/specs/spec.md",
      ".scratch/wave-6/spec.md",
      ".scratch/wave-6/review.txt",
      ".scratch/review-notes.md",
      path.join(root, "tickets", "RKB-04.md"),
    ];

    for (const targetPath of deniedInsidePaths) {
      for (const tool of ["write_file", "edit_file"] as const) {
        const res = evaluateReadOnlyModeLock(makeWriteContext(root, targetPath, tool));
        expect(res?.decision).toBe("deny");
        expect(res?.reason).toContain("Read-Only Mode Lock (adversarial-reviewer)");
      }
    }

    const allowedPaths = [
      ".scratch/review.md",
      ".scratch/wave-6/review.md",
      ".scratch/rkb/wave-6/review.md",
      path.join(root, ".scratch", "feature-a", "review.md"),
      path.join(sessionBrainDir, "GRILL-001.md"),
    ];

    for (const targetPath of allowedPaths) {
      const res = evaluateReadOnlyModeLock(makeWriteContext(root, targetPath, "write_file"));
      expect(res).toBeNull();
    }
  });

  test("ignores other active modes such as standard and implementer", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "standard", active_leases: [] },
    });
    expect(evaluateReadOnlyModeLock(makeWriteContext(root, "README.md", "write_file"))).toBeNull();

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "implementer", active_leases: [] },
    });
    expect(evaluateReadOnlyModeLock(makeWriteContext(root, "README.md", "write_file"))).toBeNull();
  });
});

describe("evaluatePreTool integration with mode write locks", () => {
  test("short-circuits with evaluatePmAuthorityLock and evaluateReadOnlyModeLock", () => {
    const root = makeTempDir();

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "pm", active_leases: [] },
    });
    const pmResult = evaluatePreTool(makeWriteContext(root, "tickets/RKB-04.md", "write_file"));
    expect(pmResult.decision.decision).toBe("deny");
    expect(pmResult.evaluator).toBe("evaluatePmAuthorityLock");

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "researcher", active_leases: [] },
    });
    const resResult = evaluatePreTool(makeWriteContext(root, "docs/notes.md", "write_file"));
    expect(resResult.decision.decision).toBe("deny");
    expect(resResult.evaluator).toBe("evaluateReadOnlyModeLock");

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "adversarial-reviewer", active_leases: [] },
    });
    const revAllowed = evaluatePreTool(
      makeWriteContext(root, ".scratch/sdd/review.md", "write_file"),
    );
    expect(revAllowed.decision.decision).toBe("allow");

    const revDenied = evaluatePreTool(
      makeWriteContext(root, ".scratch/sdd/other.md", "write_file"),
    );
    expect(revDenied.decision.decision).toBe("deny");
    expect(revDenied.evaluator).toBe("evaluateReadOnlyModeLock");
  });

  test("guard pre-tool subprocess enforces pm, researcher, and adversarial-reviewer mode locks end-to-end", async () => {
    const cliPath = path.resolve(import.meta.dir, "..", "cli.ts");
    const root = makeTempDir();
    const outsideDir = makeTempDir("sdd-cli-outside-");

    async function runPreToolHook(payload: unknown): Promise<{
      exitCode: number;
      body: { decision: string; reason?: string };
    }> {
      const proc = Bun.spawn(["bun", cliPath, "guard", "pre-tool", "--repo-root", root], {
        cwd: root,
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      return { exitCode, body: JSON.parse(stdout.trim()) };
    }

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "pm", active_leases: [] },
    });
    const pmDeny = await runPreToolHook({
      tool_name: "write_file",
      arguments: { Path: "issues/RKB-01.md", Content: "# issue" },
    });
    expect(pmDeny.exitCode).toBe(0);
    expect(pmDeny.body.decision).toBe("deny");
    expect(pmDeny.body.reason).toContain("PM Authority Lock");

    const pmAllow = await runPreToolHook({
      tool_name: "write_file",
      arguments: { Path: ".scratch/roadmaps/s1.draft.md", Content: "# roadmap" },
    });
    expect(pmAllow.exitCode).toBe(0);
    expect(pmAllow.body.decision).toBe("allow");

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "researcher", active_leases: [] },
    });
    const resDeny = await runPreToolHook({
      tool_name: "edit_file",
      arguments: { Path: "README.md", Replacement: "edit" },
    });
    expect(resDeny.exitCode).toBe(0);
    expect(resDeny.body.decision).toBe("deny");
    expect(resDeny.body.reason).toContain("Read-Only Mode Lock (researcher)");

    const resAllow = await runPreToolHook({
      tool_name: "write_file",
      arguments: { Path: path.join(outsideDir, "RSH-001.md"), Content: "# brain" },
    });
    expect(resAllow.exitCode).toBe(0);
    expect(resAllow.body.decision).toBe("allow");

    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "adversarial-reviewer", active_leases: [] },
    });
    const revAllow = await runPreToolHook({
      tool_name: "write_file",
      arguments: { Path: ".scratch/review.md", Content: "# review" },
    });
    expect(revAllow.exitCode).toBe(0);
    expect(revAllow.body.decision).toBe("allow");

    const revDeny = await runPreToolHook({
      tool_name: "write_file",
      arguments: { Path: "src/app.ts", Content: "code" },
    });
    expect(revDeny.exitCode).toBe(0);
    expect(revDeny.body.decision).toBe("deny");
    expect(revDeny.body.reason).toContain("Read-Only Mode Lock (adversarial-reviewer)");
  });
});
