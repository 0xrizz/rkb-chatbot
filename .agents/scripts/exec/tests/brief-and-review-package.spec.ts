import "./preload.ts";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const { dispatchExecCommand } = await import("../cli.ts");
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

describe("exec/cli.ts brief", () => {
  test("compiles ticket metadata, body, matching rules, and context_pointers within <= 1200 tokens with zero zerog calls", async () => {
    const repo = makeTempDir("exec-brief-ok-");
    fs.mkdirSync(path.join(repo, ".agents", "rules"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".scratch", "auth-flow", "tickets"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".scratch", "auth-flow", "dossiers"), { recursive: true });

    fs.writeFileSync(
      path.join(repo, ".agents", "rules", "always.md"),
      "---\nalwaysApply: true\n---\nAlways validate input at trust boundaries.\n",
    );
    fs.writeFileSync(
      path.join(repo, ".agents", "rules", "ts-only.md"),
      '---\nglobs:\n  - "src/**/*.ts"\n---\nUse strict TypeScript types.\n',
    );
    fs.writeFileSync(
      path.join(repo, ".agents", "rules", "py-only.md"),
      '---\nglobs:\n  - "**/*.py"\n---\nUse ruff for Python.\n',
    );

    fs.writeFileSync(
      path.join(repo, ".scratch", "auth-flow", "dossiers", "TECH-001.md"),
      "# TECH-001\nUse HMAC-SHA256 for session tokens.\n",
    );

    const ticketPath = path.join(repo, ".scratch", "auth-flow", "tickets", "RKB-10.md");
    fs.writeFileSync(
      ticketPath,
      [
        "---",
        "id: RKB-10",
        'title: "Implement token verifier"',
        "ticket_role: implementation",
        "scope_paths:",
        '  - "src/auth/verify.ts"',
        'verification_command: "bun test tests/auth.spec.ts"',
        "context_pointers:",
        '  - "dossiers/TECH-001.md"',
        "---",
        "",
        "## Acceptance Criteria",
        "```gherkin",
        "Scenario: Valid HMAC token",
        "  Given a signed token",
        "  When verifyToken is called",
        "  Then it returns true",
        "```",
      ].join("\n"),
    );

    const { runner, calls } = createMockRunner(() => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      truncated: false,
    }));

    const env = await dispatchExecCommand(
      [
        "brief",
        "--ticket",
        ".scratch/auth-flow/tickets/RKB-10.md",
        "--feature",
        "auth-flow",
        "--repo-root",
        repo,
        "--json",
      ],
      { runner },
    );

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(calls).toHaveLength(0);

    const data = env.data as {
      ticket_id: string;
      feature_slug?: string;
      max_tokens: number;
      estimated_tokens: number;
      truncated: boolean;
      pruned_sections: string[];
      scope_paths: string[];
      verification_command?: string;
      matched_rules: string[];
      context_pointers: Array<{ path: string; content: string }>;
      brief_markdown: string;
    };

    expect(data.ticket_id).toBe("RKB-10");
    expect(data.feature_slug).toBe("auth-flow");
    expect(data.max_tokens).toBe(1200);
    expect(data.estimated_tokens).toBeLessThanOrEqual(1200);
    expect(data.truncated).toBe(false);
    expect(data.pruned_sections).toEqual([]);
    expect(data.scope_paths).toEqual(["src/auth/verify.ts"]);
    expect(data.verification_command).toBe("bun test tests/auth.spec.ts");
    expect(data.matched_rules).toContain(".agents/rules/always.md");
    expect(data.matched_rules).toContain(".agents/rules/ts-only.md");
    expect(data.matched_rules).not.toContain(".agents/rules/py-only.md");
    expect(data.context_pointers).toHaveLength(1);
    expect(data.context_pointers[0]?.content).toContain("HMAC-SHA256");
    expect(data.brief_markdown).toContain("Implement token verifier");
    expect(data.brief_markdown).toContain("Scenario: Valid HMAC token");
  });

  test("prunes lowest-priority sections when content exceeds --max-tokens", async () => {
    const repo = makeTempDir("exec-brief-prune-");
    fs.mkdirSync(path.join(repo, ".agents", "rules"), { recursive: true });
    fs.mkdirSync(path.join(repo, "tickets"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });

    fs.writeFileSync(
      path.join(repo, ".agents", "rules", "long-rule.md"),
      `---\nalwaysApply: true\n---\n${"Rule detail line. ".repeat(120)}\n`,
    );
    fs.writeFileSync(
      path.join(repo, "docs", "pointer.md"),
      `# Context\n${"Pointer detail line. ".repeat(120)}\n`,
    );
    fs.writeFileSync(
      path.join(repo, "tickets", "RKB-11.md"),
      [
        "---",
        "id: RKB-11",
        'title: "Bounded brief test"',
        "ticket_role: implementation",
        "scope_paths:",
        '  - "src/app.ts"',
        "context_pointers:",
        '  - "docs/pointer.md"',
        "---",
        "",
        "## Acceptance Criteria",
        "Scenario: Keep core ticket",
        "  Given a tight token budget",
        "  Then lower priority sections are pruned",
      ].join("\n"),
    );

    const env = await dispatchExecCommand([
      "brief",
      "--ticket",
      "tickets/RKB-11.md",
      "--max-tokens",
      "250",
      "--repo-root",
      repo,
      "--json",
    ]);

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    const data = env.data as {
      max_tokens: number;
      estimated_tokens: number;
      truncated: boolean;
      pruned_sections: string[];
      brief_markdown: string;
    };
    expect(data.max_tokens).toBe(250);
    expect(data.estimated_tokens).toBeLessThanOrEqual(250);
    expect(data.truncated).toBe(true);
    expect(data.pruned_sections.length).toBeGreaterThan(0);
  });

  test("rejects invalid --max-tokens and missing --ticket with E_USAGE (exit_code 2)", async () => {
    const repo = makeTempDir("exec-brief-usage-");
    fs.mkdirSync(path.join(repo, "tickets"), { recursive: true });
    fs.writeFileSync(path.join(repo, "tickets", "T-1.md"), "---\nid: T-1\n---\nBody\n");

    for (const argv of [
      ["brief", "--repo-root", repo, "--json"],
      ["brief", "--ticket", "tickets/T-1.md", "--max-tokens", "0", "--repo-root", repo, "--json"],
      ["brief", "--ticket", "tickets/T-1.md", "--max-tokens", "-5", "--repo-root", repo, "--json"],
      [
        "brief",
        "--ticket",
        "tickets/T-1.md",
        "--max-tokens",
        "1201",
        "--repo-root",
        repo,
        "--json",
      ],
      ["brief", "--ticket", "tickets/T-1.md", "--max-tokens", "abc", "--repo-root", repo, "--json"],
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

describe("exec/cli.ts review-package", () => {
  test("fails with ERR_INVALID_COMMIT_RANGE when base is not an ancestor of head", async () => {
    const repo = makeTempDir("exec-rev-anc-");
    const { runner, calls } = createMockRunner((cmd) => {
      if (cmd[1] === "merge-base" && cmd[2] === "--is-ancestor") {
        return { exitCode: 1, stdout: "", stderr: "not ancestor", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(
      ["review-package", "--base", "abc123", "--head", "HEAD", "--repo-root", repo, "--json"],
      { runner },
    );

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_INVALID_COMMIT_RANGE");
    expect(calls.map((c) => c.cmd.join(" "))).toEqual(["git merge-base --is-ancestor abc123 HEAD"]);
  });

  test("fails with ERR_EMPTY_REVIEW_RANGE when BASE..HEAD has 0 commits", async () => {
    const repo = makeTempDir("exec-rev-empty-");
    const { runner, calls } = createMockRunner((cmd) => {
      if (cmd[1] === "merge-base" && cmd[2] === "--is-ancestor") {
        return { exitCode: 0, stdout: "", stderr: "", truncated: false };
      }
      if (cmd[1] === "rev-list" && cmd[2] === "--count") {
        return { exitCode: 0, stdout: "0\n", stderr: "", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(
      ["review-package", "--base", "HEAD", "--repo-root", repo, "--json"],
      { runner },
    );

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_EMPTY_REVIEW_RANGE");
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "git merge-base --is-ancestor HEAD HEAD",
      "git rev-list --count HEAD..HEAD",
    ]);
  });

  test("returns log_oneline, diff_stat, and diff_unified (-U10) on valid non-empty range", async () => {
    const repo = makeTempDir("exec-rev-ok-");
    const { runner, calls } = createMockRunner((cmd) => {
      if (cmd[1] === "merge-base" && cmd[2] === "--is-ancestor") {
        return { exitCode: 0, stdout: "", stderr: "", truncated: false };
      }
      if (cmd[1] === "rev-list" && cmd[2] === "--count") {
        return { exitCode: 0, stdout: "2\n", stderr: "", truncated: false };
      }
      if (cmd[1] === "log") {
        return {
          exitCode: 0,
          stdout: "aaa111 feat: one\nbbb222 fix: two\n",
          stderr: "",
          truncated: false,
        };
      }
      if (cmd[1] === "diff" && cmd[2] === "--stat") {
        return {
          exitCode: 0,
          stdout: " src/a.ts | 4 ++--\n 1 file changed\n",
          stderr: "",
          truncated: false,
        };
      }
      if (cmd[1] === "diff" && cmd[2] === "-U10") {
        return {
          exitCode: 0,
          stdout: "diff --git a/src/a.ts b/src/a.ts\n+added\n",
          stderr: "",
          truncated: false,
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(
      ["review-package", "--base", "main", "--head", "feat/x", "--repo-root", repo, "--json"],
      { runner },
    );

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(calls.map((c) => c.cmd.join(" "))).toEqual([
      "git merge-base --is-ancestor main feat/x",
      "git rev-list --count main..feat/x",
      "git log --oneline main..feat/x",
      "git diff --stat main..feat/x",
      "git diff -U10 main..feat/x",
    ]);

    const data = env.data as {
      base: string;
      head: string;
      commit_count: number;
      log_oneline: string[];
      diff_stat: string;
      diff_unified: string;
      diff_truncated: boolean;
    };
    expect(data.base).toBe("main");
    expect(data.head).toBe("feat/x");
    expect(data.commit_count).toBe(2);
    expect(data.log_oneline).toEqual(["aaa111 feat: one", "bbb222 fix: two"]);
    expect(data.diff_stat).toContain("src/a.ts");
    expect(data.diff_unified).toContain("diff --git a/src/a.ts b/src/a.ts");
    expect(data.diff_truncated).toBe(false);
  });

  test("rejects missing --base with E_USAGE (exit_code 2)", async () => {
    const env = await executeCli(
      "exec",
      ["review-package", "--json"],
      (args) => dispatchExecCommand(args),
      () => {},
    );
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(2);
    expect(env.errors[0]?.code).toBe("E_USAGE");
  });

  test("live git repo: validates ancestry, rejects empty range, and emits log/stat/diff -U10", async () => {
    const repo = makeTempDir("exec-rev-live-");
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
    const lines = Array.from({ length: 15 }, (_, idx) => `line-${idx + 1}`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "file.txt"), lines, "utf-8");
    runGit(["add", "file.txt"]);
    runGit(["commit", "-m", "base commit"]);
    const baseSha = runGit(["rev-parse", "HEAD"]);

    runGit(["checkout", "-b", "feat/review"]);
    fs.writeFileSync(
      path.join(repo, "file.txt"),
      lines.replace("line-12", "line-12-updated"),
      "utf-8",
    );
    runGit(["add", "file.txt"]);
    runGit(["commit", "-m", "feat: update line 12"]);

    const okEnv = await dispatchExecCommand([
      "review-package",
      "--base",
      baseSha,
      "--head",
      "HEAD",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(okEnv.ok).toBe(true);
    const okData = okEnv.data as {
      commit_count: number;
      log_oneline: string[];
      diff_stat: string;
      diff_unified: string;
    };
    expect(okData.commit_count).toBe(1);
    expect(okData.log_oneline[0]).toContain("feat: update line 12");
    expect(okData.diff_stat).toContain("file.txt");
    expect(okData.diff_unified).toContain("-line-12");
    expect(okData.diff_unified).toContain("+line-12-updated");
    // -U10 includes context lines around line-12 (e.g. line-2)
    expect(okData.diff_unified).toContain(" line-2");

    const emptyEnv = await dispatchExecCommand([
      "review-package",
      "--base",
      "HEAD",
      "--head",
      "HEAD",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(emptyEnv.ok).toBe(false);
    expect(emptyEnv.errors[0]?.code).toBe("ERR_EMPTY_REVIEW_RANGE");

    // Diverged branch is not an ancestor
    runGit(["checkout", "main"]);
    fs.writeFileSync(path.join(repo, "other.txt"), "diverge\n", "utf-8");
    runGit(["add", "other.txt"]);
    runGit(["commit", "-m", "main diverge"]);

    const nonAncEnv = await dispatchExecCommand([
      "review-package",
      "--base",
      "main",
      "--head",
      "feat/review",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(nonAncEnv.ok).toBe(false);
    expect(nonAncEnv.errors[0]?.code).toBe("ERR_INVALID_COMMIT_RANGE");
  });

  test("propagates diff_truncated when CommandRunner truncates git diff -U10 output", async () => {
    const repo = makeTempDir("exec-rev-trunc-");
    const { runner } = createMockRunner((cmd) => {
      if (cmd[1] === "merge-base") {
        return { exitCode: 0, stdout: "", stderr: "", truncated: false };
      }
      if (cmd[1] === "rev-list") {
        return { exitCode: 0, stdout: "1\n", stderr: "", truncated: false };
      }
      if (cmd[1] === "log") {
        return { exitCode: 0, stdout: "abc123 big diff\n", stderr: "", truncated: false };
      }
      if (cmd[1] === "diff" && cmd[2] === "--stat") {
        return { exitCode: 0, stdout: " file.ts | 1000 +++\n", stderr: "", truncated: false };
      }
      if (cmd[1] === "diff" && cmd[2] === "-U10") {
        return { exitCode: 0, stdout: "diff --git a/file.ts...", stderr: "", truncated: true };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    });

    const env = await dispatchExecCommand(
      ["review-package", "--base", "main", "--repo-root", repo, "--json"],
      { runner },
    );
    expect(env.ok).toBe(true);
    expect((env.data as { diff_truncated: boolean }).diff_truncated).toBe(true);
  });
});

describe("exec/cli.ts brief edge cases", () => {
  test("fails with E_IO (exit_code 1) when --ticket file does not exist", async () => {
    const repo = makeTempDir("exec-brief-missing-");
    const env = await executeCli(
      "exec",
      ["brief", "--ticket", "tickets/missing.md", "--repo-root", repo, "--json"],
      (args) => dispatchExecCommand(args),
      () => {},
    );
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("E_IO");
  });

  test("caps individual context_pointers at 400 tokens and ignores missing pointers", async () => {
    const repo = makeTempDir("exec-brief-ptr-cap-");
    fs.mkdirSync(path.join(repo, "tickets"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "docs", "huge.md"),
      `# Huge\n${"Context detail line. ".repeat(150)}\n`,
    );
    fs.writeFileSync(
      path.join(repo, "tickets", "T-2.md"),
      [
        "---",
        "id: T-2",
        'title: "Pointer cap test"',
        "ticket_role: implementation",
        "context_pointers:",
        '  - "docs/huge.md"',
        '  - "docs/nonexistent.md"',
        "---",
        "Scenario: Cap pointer at 400 tokens",
      ].join("\n"),
    );

    const env = await dispatchExecCommand([
      "brief",
      "--ticket",
      "tickets/T-2.md",
      "--max-tokens",
      "1200",
      "--repo-root",
      repo,
      "--json",
    ]);
    expect(env.ok).toBe(true);
    const data = env.data as {
      estimated_tokens: number;
      context_pointers: Array<{ path: string; tokens: number; truncated: boolean }>;
    };
    expect(data.estimated_tokens).toBeLessThanOrEqual(1200);
    expect(data.context_pointers).toHaveLength(1);
    expect(data.context_pointers[0]?.path).toBe("docs/huge.md");
    expect(data.context_pointers[0]?.tokens).toBeLessThanOrEqual(400);
    expect(data.context_pointers[0]?.truncated).toBe(true);
  });
});
