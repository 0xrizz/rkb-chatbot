import "./preload.ts";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const { dispatchExecCommand } = await import("../cli.ts");
const { PR_PREPARE_GATES } = await import("../pr.ts");
const { executeCli } = await import("../../sdd/lib/runner.ts");

import type { CommandResult, CommandRunOptions, CommandRunner } from "../../sdd/lib/runner.ts";

interface RecordedCall {
  readonly cmd: readonly string[];
  readonly cwd?: string;
}

function createMockRunner(
  responder: (cmd: readonly string[], cwd?: string, options?: CommandRunOptions) => CommandResult,
): { runner: CommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = {
    async run(cmd, cwd, options) {
      calls.push({ cmd: [...cmd], cwd });
      return responder(cmd, cwd, options);
    },
  };
  return { runner, calls };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

describe("exec/cli.ts PR subcommands", () => {
  test("pr checkpoint stages and commits when working tree is dirty", async () => {
    const repo = makeTempDir("exec-ckpt-");
    const { runner, calls } = createMockRunner((cmd) => {
      if (cmd[0] === "git" && cmd[1] === "status") {
        return { exitCode: 0, stdout: " M foo.ts\n", stderr: "", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(
      ["pr", "checkpoint", "--message", "wip: slice", "--repo-root", repo, "--json"],
      { runner },
    );

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "git status --porcelain",
      "git add -A",
      "git commit -m wip: slice",
    ]);
  });

  test("pr checkpoint returns ERR_CHECKPOINT_FAILED when git commit fails", async () => {
    const repo = makeTempDir("exec-ckpt-fail-");
    const { runner } = createMockRunner((cmd) => {
      if (cmd[0] === "git" && cmd[1] === "status") {
        return { exitCode: 0, stdout: " M foo.ts\n", stderr: "", truncated: false };
      }
      if (cmd[0] === "git" && cmd[1] === "commit") {
        return { exitCode: 1, stdout: "", stderr: "hook failed", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(["pr", "checkpoint", "--repo-root", repo], { runner });
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_CHECKPOINT_FAILED");
  });

  test("pr sync runs git merge --abort on conflict and exits 1 with ERR_MERGE_CONFLICT", async () => {
    const repo = makeTempDir("exec-sync-");
    const { runner, calls } = createMockRunner((cmd) => {
      if (cmd[0] === "git" && cmd[1] === "merge" && cmd[2] === "main") {
        return { exitCode: 1, stdout: "", stderr: "CONFLICT (content)", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(
      ["pr", "sync", "--base", "main", "--repo-root", repo, "--json"],
      { runner },
    );

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_MERGE_CONFLICT");
    expect(calls.map((c) => c.cmd.join(" "))).toEqual(["git merge main", "git merge --abort"]);
  });

  test("pr prepare invokes granular gates and never aggregate or online workflow tasks", async () => {
    const repo = makeTempDir("exec-prep-");
    const { runner, calls } = createMockRunner((cmd) => {
      if (cmd[0] === "git" && cmd[1] === "rev-parse") {
        return { exitCode: 0, stdout: "feat/exec\n", stderr: "", truncated: false };
      }
      return { exitCode: 0, stdout: "ok", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(["pr", "prepare", "--offline", "--repo-root", repo], {
      runner,
    });

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    const data = env.data as {
      branch: string;
      checks: Array<{ name: string }>;
      all_passed: boolean;
    };
    expect(data.branch).toBe("feat/exec");
    expect(data.all_passed).toBe(true);
    expect(data.checks.map((c) => c.name)).toEqual(PR_PREPARE_GATES.map((g) => g.name));

    const invoked = calls.map((c) => c.cmd.join(" "));
    for (const forbidden of [
      "mise run lint",
      "mise run test",
      "build:rkb",
      "validate:sdd",
      "test:cli",
      "lint:workflows",
      "validate:workflows:deep",
    ]) {
      expect(
        invoked.some(
          (cmd) => cmd === forbidden || (forbidden.includes(":") && cmd.includes(forbidden)),
        ),
      ).toBe(false);
    }
  });

  test("pr prepare --skip-slow runs only L0 gates and fails with ERR_GATE_FAILED when a gate fails", async () => {
    const repo = makeTempDir("exec-prep-slow-");
    const { runner } = createMockRunner((cmd) => {
      if (cmd[0] === "git" && cmd[1] === "rev-parse") {
        return { exitCode: 0, stdout: "feat/exec\n", stderr: "", truncated: false };
      }
      if (cmd[0] === "mise" && cmd[2] === "lint:style") {
        return { exitCode: 1, stdout: "", stderr: "style error", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(["pr", "prepare", "--skip-slow", "--repo-root", repo], {
      runner,
    });

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_GATE_FAILED");
    const data = env.data as {
      skip_slow: boolean;
      checks: Array<{ name: string; passed: boolean }>;
    };
    expect(data.skip_slow).toBe(true);
    expect(data.checks.map((c) => c.name)).toEqual([
      "lint:code",
      "lint:style",
      "sdd:validate",
      "edge:check",
    ]);
    expect(data.checks.find((c) => c.name === "lint:style")?.passed).toBe(false);
  });

  test("pr complete blocks branch deletion without --confirm-delete before invoking git", async () => {
    const repo = makeTempDir("exec-complete-del-");
    const { runner, calls } = createMockRunner(() => ({
      exitCode: 0,
      stdout: "feat/exec\n",
      stderr: "",
      truncated: false,
    }));

    const env = await dispatchExecCommand(
      ["pr", "complete", "--retain-branch=false", "--repo-root", repo],
      { runner },
    );

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_DELETE_REQUIRES_CONFIRM");
    expect(calls).toHaveLength(0);
  });

  test("pr complete aborts with ERR_ACTIVE_EXECUTION_LEASE when active_leases is non-empty", async () => {
    const repo = makeTempDir("exec-complete-lease-");
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "state.json"),
      JSON.stringify({
        sdd_state: {},
        execution_posture: {
          active_mode: "implementer",
          active_leases: [
            {
              lease_id: "L-1",
              ticket_id: "RKB-EXEC-04",
              role: "implementer",
              scope_paths: ["src/**"],
              granted_at: "2026-11-28T00:00:00Z",
              expires_at: "2099-01-01T00:00:00Z",
            },
          ],
        },
      }),
    );

    const { runner, calls } = createMockRunner(() => ({
      exitCode: 0,
      stdout: "feat/exec\n",
      stderr: "",
      truncated: false,
    }));

    const env = await dispatchExecCommand(["pr", "complete", "--repo-root", repo], { runner });
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_ACTIVE_EXECUTION_LEASE");
    expect(calls).toHaveLength(0);
  });

  test("pr complete fails closed with E_STATE_CORRUPT when .agents/state.json is malformed", async () => {
    const repo = makeTempDir("exec-complete-corrupt-");
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "state.json"), "{ bad json");

    const { runner } = createMockRunner(() => ({
      exitCode: 0,
      stdout: "feat/exec\n",
      stderr: "",
      truncated: false,
    }));

    let captured = "";
    const env = await executeCli(
      "exec",
      ["pr", "complete", "--repo-root", repo, "--json"],
      (args) => dispatchExecCommand(args, { runner }),
      (out) => {
        captured = out;
      },
    );

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("E_STATE_CORRUPT");
    expect(JSON.parse(captured).exit_code).toBe(1);
  });
});

describe("exec/cli.ts retro Session Brain quarantine", () => {
  test("rejects relative paths, repo root, nested repo paths, and symlinks resolving inside repo with exit_code 2", async () => {
    const root = makeTempDir("exec-retro-");
    const repo = path.join(root, "repo");
    const nested = path.join(repo, "docs");
    fs.mkdirSync(nested, { recursive: true });

    const symlinkInside = path.join(root, "link-to-repo");
    fs.symlinkSync(repo, symlinkInside);

    for (const badPath of ["relative/brain", repo, nested, path.join(symlinkInside, "sub")]) {
      let stdout = "";
      const env = await executeCli(
        "exec",
        ["retro", "--brain-dir", badPath, "--repo-root", repo, "--json"],
        (args) => dispatchExecCommand(args),
        (text) => {
          stdout = text;
        },
      );

      expect(env.ok).toBe(false);
      expect(env.exit_code).toBe(2);
      expect(env.errors[0]?.code).toBe("ERR_REPO_WRITE_FORBIDDEN");
      expect(JSON.parse(stdout).exit_code).toBe(2);
    }

    expect(fs.existsSync(path.join(repo, "retro-session.md"))).toBe(false);
  });

  test("writes retrospective summary to external Session Brain directory", async () => {
    const root = makeTempDir("exec-retro-ok-");
    const repo = path.join(root, "repo");
    const brain = path.join(root, "brain");
    fs.mkdirSync(repo, { recursive: true });

    const env = await dispatchExecCommand([
      "retro",
      "--brain-dir",
      brain,
      "--feature",
      "exec",
      "--repo-root",
      repo,
      "--json",
    ]);

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    const outputFile = path.join(fs.realpathSync(brain), "retro-exec.md");
    expect(fs.existsSync(outputFile)).toBe(true);
  });
});

describe("exec/cli.ts argument validation", () => {
  test("unknown subcommand returns exit_code 2 E_USAGE", async () => {
    const env = await executeCli(
      "exec",
      ["unknown-cmd", "--json"],
      (args) => dispatchExecCommand(args),
      () => {},
    );
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(2);
    expect(env.errors[0]?.code).toBe("E_USAGE");
  });

  test("empty --base= and --feature= flags return exit_code 2 E_USAGE", async () => {
    for (const argv of [
      ["pr", "checkpoint", "--base=", "--json"],
      ["pr", "sync", "--base=", "--json"],
      ["pr", "complete", "--base=", "--json"],
      ["retro", "--brain-dir", "/tmp/brain", "--feature=", "--json"],
    ]) {
      const env = await executeCli(
        "exec",
        argv,
        (args) => dispatchExecCommand(args),
        () => {},
      );
      expect(env.ok).toBe(false);
      expect(env.exit_code).toBe(2);
      expect(env.errors[0]?.code).toBe("E_USAGE");
    }
  });
});

describe("exec/cli.ts live git integration", () => {
  test("pr checkpoint, pr sync conflict abort, and pr complete work in a real git repo", async () => {
    const repo = makeTempDir("exec-live-git-");
    const runGit = (args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
      }
      return res.stdout.toString().trim();
    };

    runGit(["init", "-b", "main"]);
    runGit(["config", "user.name", "Exec Test"]);
    runGit(["config", "user.email", "exec@example.com"]);
    fs.writeFileSync(path.join(repo, "shared.txt"), "base\n", "utf-8");
    runGit(["add", "shared.txt"]);
    runGit(["commit", "-m", "init"]);

    runGit(["checkout", "-b", "feat/live"]);
    fs.writeFileSync(path.join(repo, "shared.txt"), "feature-change\n", "utf-8");

    const ckpt = await dispatchExecCommand([
      "pr",
      "checkpoint",
      "--message",
      "feat: checkpoint",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(ckpt.ok).toBe(true);
    expect((ckpt.data as { committed: boolean }).committed).toBe(true);

    runGit(["checkout", "main"]);
    fs.writeFileSync(path.join(repo, "shared.txt"), "main-conflict\n", "utf-8");
    runGit(["add", "shared.txt"]);
    runGit(["commit", "-m", "main diverge"]);

    runGit(["checkout", "feat/live"]);
    const syncEnv = await dispatchExecCommand([
      "pr",
      "sync",
      "--base",
      "main",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(syncEnv.ok).toBe(false);
    expect(syncEnv.exit_code).toBe(1);
    expect(syncEnv.errors[0]?.code).toBe("ERR_MERGE_CONFLICT");
    expect((syncEnv.data as { aborted: boolean }).aborted).toBe(true);
    expect(runGit(["status", "--porcelain"])).toBe("");

    const completeEnv = await dispatchExecCommand([
      "pr",
      "complete",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(completeEnv.ok).toBe(true);
    expect((completeEnv.data as { branch: string; retained_branch: boolean }).branch).toBe(
      "feat/live",
    );
    expect((completeEnv.data as { retained_branch: boolean }).retained_branch).toBe(true);
  });
});
