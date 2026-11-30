import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_PRE_TOOL_EVALUATORS,
  type PreToolContext,
  evaluateControllerLockout,
  evaluateOneWayDoor,
  normalizePreToolPayload,
} from "../cli.ts";
import {
  type ActiveMode,
  type ExecutionLease,
  readState,
  resolveStatePath,
  writeState,
} from "../lib/state.ts";

const CLI_PATH = path.resolve(import.meta.dir, "..", "cli.ts");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lease-hooks-test-"));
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

describe("DEFAULT_PRE_TOOL_EVALUATORS ordering", () => {
  test("includes evaluateControllerLockout and evaluateOneWayDoor after evaluateRshRepoQuarantine", () => {
    const names = DEFAULT_PRE_TOOL_EVALUATORS.map((fn) => fn.name);
    const rshIdx = names.indexOf("evaluateRshRepoQuarantine");
    const lockoutIdx = names.indexOf("evaluateControllerLockout");
    const oneWayIdx = names.indexOf("evaluateOneWayDoor");
    expect(rshIdx).toBeGreaterThanOrEqual(0);
    expect(lockoutIdx).toBeGreaterThan(rshIdx);
    expect(oneWayIdx).toBeGreaterThan(rshIdx);
  });
});

describe("evaluateControllerLockout", () => {
  const nonStandardModes: readonly ActiveMode[] = [
    "architect",
    "lead-orchestrator",
    "pm",
    "planner",
    "researcher",
    "adversarial-reviewer",
    "implementer",
    "patch-subagent",
  ];
  const protectedPaths = [
    "workflows/wf-01.json",
    "hermes/app.py",
    "workers/index.ts",
    "scripts/lua/stock.lua",
    "scripts/sdd/cli.ts",
  ];

  test("fails open when active_mode is standard", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "standard", active_leases: [] },
    });

    for (const p of protectedPaths) {
      expect(evaluateControllerLockout(makeWriteContext(root, p, "write_file"))).toBeNull();
      expect(evaluateControllerLockout(makeWriteContext(root, p, "edit_file"))).toBeNull();
    }
  });

  test("denies write_file and edit_file on protected controller surfaces for all non-standard modes without a matching unexpired lease", () => {
    for (const mode of nonStandardModes) {
      const root = makeTempDir();
      writeState(root, {
        sdd_state: {},
        execution_posture: { active_mode: mode, active_leases: [] },
      });

      for (const p of protectedPaths) {
        const writeRes = evaluateControllerLockout(makeWriteContext(root, p, "write_file"));
        expect(writeRes?.decision).toBe("deny");
        const editRes = evaluateControllerLockout(makeWriteContext(root, `./${p}`, "edit_file"));
        expect(editRes?.decision).toBe("deny");
      }

      // Non-controller paths are not blocked by controller lockout
      expect(evaluateControllerLockout(makeWriteContext(root, "docs/README.md"))).toBeNull();
    }
  });

  test("allows when an unexpired ExecutionLease matches scope_paths and denies when lease is expired", () => {
    const root = makeTempDir();
    const activeLease = makeLease({
      role: "patch-subagent",
      scope_paths: ["scripts/ts/**"],
    });
    const expiredLease = makeLease({
      role: "implementer",
      ticket_id: "RKB-OLD",
      scope_paths: ["workers/**"],
      granted_at: new Date(Date.now() - 7200 * 1000).toISOString(),
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });

    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [activeLease, expiredLease],
      },
    });

    expect(
      evaluateControllerLockout(makeWriteContext(root, path.join(root, "scripts/ts/helper.ts"))),
    ).toBeNull();
    expect(evaluateControllerLockout(makeWriteContext(root, "workers/index.ts"))?.decision).toBe(
      "deny",
    );
  });
});

describe("evaluateOneWayDoor", () => {
  const oneWayDoorPaths = [
    "scripts/lua/stock.lua",
    "docker-compose.yml",
    "docker-compose.prod.yml",
    "workers/index.ts",
    "workflows/wf-01.json",
    "hermes/app.py",
  ];

  test("fails open in standard mode", () => {
    const root = makeTempDir();
    writeState(root, {
      sdd_state: {},
      execution_posture: { active_mode: "standard", active_leases: [] },
    });

    for (const p of oneWayDoorPaths) {
      expect(evaluateOneWayDoor(makeWriteContext(root, p))).toBeNull();
    }
  });

  test("denies One-Way Door writes without matching approved_one_way_doors even if scope_paths matches", () => {
    const root = makeTempDir();
    const leaseWithoutApproval = makeLease({
      scope_paths: [
        "scripts/lua/**",
        "docker-compose*.yml",
        "workers/**",
        "workflows/**",
        "hermes/**",
      ],
    });
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [leaseWithoutApproval],
      },
    });

    for (const p of oneWayDoorPaths) {
      const res = evaluateOneWayDoor(makeWriteContext(root, p));
      expect(res?.decision).toBe("deny");
      expect(res?.reason).toContain("One-Way Door Guard");
    }

    // Non-One-Way-Door path is ignored by evaluateOneWayDoor
    expect(evaluateOneWayDoor(makeWriteContext(root, "scripts/ts/util.ts"))).toBeNull();
  });

  test("allows One-Way Door writes when an active unexpired lease matches both scope_paths and approved_one_way_doors", () => {
    const root = makeTempDir();
    const approvedLease = makeLease({
      scope_paths: ["scripts/lua/**", "docker-compose*.yml"],
      approved_one_way_doors: ["scripts/lua/**", "docker-compose*.yml"],
    });
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [approvedLease],
      },
    });

    expect(evaluateOneWayDoor(makeWriteContext(root, "scripts/lua/stock.lua"))).toBeNull();
    expect(evaluateOneWayDoor(makeWriteContext(root, "docker-compose.prod.yml"))).toBeNull();
    expect(evaluateOneWayDoor(makeWriteContext(root, "hermes/app.py"))?.decision).toBe("deny");
  });
});

describe("Hook Mode fail-closed on corrupt .agents/state.json", () => {
  test("returns decision deny and exits 0 in Hook Mode when .agents/state.json is corrupt", async () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "{not valid json", "utf-8");

    const res = await runCliSubprocess(
      ["guard", "pre-tool", "--repo-root", root],
      JSON.stringify({
        tool_name: "write_file",
        arguments: { Path: "src/app.ts", Content: "export const x = 1;" },
        workspacePaths: [root],
      }),
    );
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.decision).toBe("deny");
    expect(typeof parsed.reason).toBe("string");
    expect(parsed.reason.length).toBeGreaterThan(0);
  });

  test("returns decision deny and exits 0 in Hook Mode when active_mode is invalid", async () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        sdd_state: {},
        execution_posture: { active_mode: "invalid-mode", active_leases: [] },
      }),
      "utf-8",
    );

    const res = await runCliSubprocess(
      ["guard", "pre-tool", "--repo-root", root],
      JSON.stringify({
        tool_name: "write_file",
        arguments: { Path: "src/app.ts", Content: "export const x = 1;" },
        workspacePaths: [root],
      }),
    );
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.decision).toBe("deny");
    expect(parsed.reason).toContain("active_mode");
  });

  test("returns E_STATE_CORRUPT with exit 1 in --json Envelope Mode when state is corrupt", async () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "{corrupt", "utf-8");

    const res = await runCliSubprocess(
      ["guard", "pre-tool", "--repo-root", root, "--json"],
      JSON.stringify({
        tool_name: "write_file",
        arguments: { Path: "src/app.ts", Content: "export const x = 1;" },
        workspacePaths: [root],
      }),
    );
    expect(res.exitCode).toBe(1);
    const env = JSON.parse(res.stdout);
    expect(env.ok).toBe(false);
    expect(env.errors[0]?.code).toBe("E_STATE_CORRUPT");
  });
});

describe("sdd lease and mode CLI subcommands", () => {
  test("lease grant defaults TTL to 1800s, prunes expired leases, writes atomically, and reports command", async () => {
    const root = makeTempDir();
    // Seed an expired lease
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [
          makeLease({
            ticket_id: "RKB-EXPIRED",
            granted_at: new Date(Date.now() - 3600 * 1000).toISOString(),
            expires_at: new Date(Date.now() - 10 * 1000).toISOString(),
          }),
        ],
      },
    });

    const res = await runCliSubprocess([
      "lease",
      "grant",
      "--repo-root",
      root,
      "--role",
      "implementer",
      "--ticket",
      "RKB-02",
      "--scope",
      "workflows/**,scripts/lua/**",
      "--one-way-door",
      "scripts/lua/**",
      "--json",
    ]);

    expect(res.exitCode).toBe(0);
    const env = JSON.parse(res.stdout);
    expect(env.ok).toBe(true);
    expect(env.command).toBe("sdd lease grant");
    expect(env.data.pruned_count).toBe(1);
    expect(env.data.active_leases).toHaveLength(1);
    expect(env.data.lease.role).toBe("implementer");
    expect(env.data.lease.ticket_id).toBe("RKB-02");
    expect(env.data.lease.scope_paths).toEqual(["workflows/**", "scripts/lua/**"]);
    expect(env.data.lease.approved_one_way_doors).toEqual(["scripts/lua/**"]);

    const ttlMs = Date.parse(env.data.lease.expires_at) - Date.parse(env.data.lease.granted_at);
    expect(ttlMs).toBe(1800 * 1000);

    // Atomic write check: only state.json in .agents
    const agentsFiles = fs.readdirSync(path.join(root, ".agents"));
    expect(agentsFiles).toEqual(["state.json"]);
  });

  test("lease list reads without mutating state and lease revoke prunes expired and removes matching ticket or --all", async () => {
    const root = makeTempDir();
    await runCliSubprocess([
      "lease",
      "grant",
      "--repo-root",
      root,
      "--role",
      "patch-subagent",
      "--ticket",
      "RKB-10",
      "--scope",
      "workers/**",
      "--ttl",
      "600",
      "--json",
    ]);
    await runCliSubprocess([
      "lease",
      "grant",
      "--repo-root",
      root,
      "--role",
      "implementer",
      "--ticket",
      "RKB-11",
      "--scope",
      "hermes/**",
      "--json",
    ]);

    const listRes = await runCliSubprocess(["lease", "list", "--repo-root", root, "--json"]);
    expect(listRes.exitCode).toBe(0);
    const listEnv = JSON.parse(listRes.stdout);
    expect(listEnv.command).toBe("sdd lease list");
    expect(listEnv.data.active_mode).toBe("standard");
    expect(listEnv.data.active_leases).toHaveLength(2);

    const revokeOne = await runCliSubprocess([
      "lease",
      "revoke",
      "--repo-root",
      root,
      "--ticket",
      "RKB-10",
      "--json",
    ]);
    expect(revokeOne.exitCode).toBe(0);
    const revokeOneEnv = JSON.parse(revokeOne.stdout);
    expect(revokeOneEnv.command).toBe("sdd lease revoke");
    expect(revokeOneEnv.data.revoked_count).toBe(1);
    expect(revokeOneEnv.data.active_leases).toHaveLength(1);
    expect(revokeOneEnv.data.active_leases[0].ticket_id).toBe("RKB-11");

    const revokeAll = await runCliSubprocess([
      "lease",
      "revoke",
      "--repo-root",
      root,
      "--all",
      "--json",
    ]);
    expect(revokeAll.exitCode).toBe(0);
    const revokeAllEnv = JSON.parse(revokeAll.stdout);
    expect(revokeAllEnv.command).toBe("sdd lease revoke");
    expect(revokeAllEnv.data.revoked_count).toBe(1);
    expect(revokeAllEnv.data.active_leases).toHaveLength(0);
  });

  test("mode set and mode get validate ActiveMode, persist atomically, and report command names", async () => {
    const root = makeTempDir();

    const getInitial = await runCliSubprocess(["mode", "get", "--repo-root", root, "--json"]);
    expect(getInitial.exitCode).toBe(0);
    const getInitialEnv = JSON.parse(getInitial.stdout);
    expect(getInitialEnv.command).toBe("sdd mode get");
    expect(getInitialEnv.data).toEqual({ active_mode: "standard", active_leases_count: 0 });

    const setRes = await runCliSubprocess([
      "mode",
      "set",
      "lead-orchestrator",
      "--repo-root",
      root,
      "--json",
    ]);
    expect(setRes.exitCode).toBe(0);
    const setEnv = JSON.parse(setRes.stdout);
    expect(setEnv.command).toBe("sdd mode set");
    expect(setEnv.data).toEqual({ previous_mode: "standard", active_mode: "lead-orchestrator" });
    expect(readState(root).execution_posture.active_mode).toBe("lead-orchestrator");

    const badSet = await runCliSubprocess([
      "mode",
      "set",
      "not-a-valid-mode",
      "--repo-root",
      root,
      "--json",
    ]);
    expect(badSet.exitCode).toBe(2);
    const badEnv = JSON.parse(badSet.stdout);
    expect(badEnv.command).toBe("sdd mode set");
    expect(badEnv.errors[0]?.code).toBe("E_USAGE");
  });

  test("lease list annotates expired leases without mutating state, and invalid lease flags return E_USAGE exit 2", async () => {
    const root = makeTempDir();
    const expiredLease = makeLease({
      ticket_id: "RKB-EXP",
      granted_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      expires_at: new Date(Date.now() - 10 * 1000).toISOString(),
    });
    const activeLease = makeLease({ ticket_id: "RKB-ACT" });
    writeState(root, {
      sdd_state: {},
      execution_posture: {
        active_mode: "implementer",
        active_leases: [expiredLease, activeLease],
      },
    });

    const listRes = await runCliSubprocess(["lease", "list", "--repo-root", root, "--json"]);
    expect(listRes.exitCode).toBe(0);
    const listEnv = JSON.parse(listRes.stdout);
    expect(listEnv.data.active_leases).toHaveLength(2);
    expect(listEnv.data.active_leases[0].expired).toBe(true);
    expect(listEnv.data.active_leases[1].expired).toBe(false);
    // State was not mutated by lease list
    expect(readState(root).execution_posture.active_leases).toHaveLength(2);

    const invalidCases: string[][] = [
      [
        "lease",
        "grant",
        "--repo-root",
        root,
        "--role",
        "implementer",
        "--ticket",
        "RKB-1",
        "--scope",
        "scripts/**",
        "--ttl",
        "0",
        "--json",
      ],
      [
        "lease",
        "grant",
        "--repo-root",
        root,
        "--role",
        "implementer",
        "--ticket",
        "RKB-1",
        "--scope",
        "scripts/**",
        "--ttl",
        "abc",
        "--json",
      ],
      [
        "lease",
        "grant",
        "--repo-root",
        root,
        "--role",
        "implementer",
        "--ticket",
        "RKB-1",
        "--json",
      ],
      ["lease", "revoke", "--repo-root", root, "--ticket", "RKB-1", "--all", "--json"],
    ];

    for (const args of invalidCases) {
      const res = await runCliSubprocess(args);
      expect(res.exitCode).toBe(2);
      const env = JSON.parse(res.stdout);
      expect(env.ok).toBe(false);
      expect(env.errors[0]?.code).toBe("E_USAGE");
    }
  });
});
