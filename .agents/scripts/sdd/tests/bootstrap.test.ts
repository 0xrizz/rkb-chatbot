import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runBootstrap } from "../bootstrap.ts";
import { CliCodedError, ERROR_CODES } from "../lib/envelope.ts";
import type { CommandResult, CommandRunner } from "../lib/runner.ts";

const BOOTSTRAP_CLI_PATH = path.resolve(import.meta.dir, "..", "bootstrap.ts");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-bootstrap-test-"));
  tempDirs.push(dir);
  return dir;
}

function seedTemplates(repoRoot: string): void {
  const tplDir = path.join(repoRoot, ".agents", "templates", "mcp-templates");
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(
    path.join(tplDir, "mcp_config.vps.json"),
    JSON.stringify({ mcpServers: { telegram: { command: "node" } } }, null, 2) + "\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(tplDir, "mcp-profiles.md"),
    "# MCP Profiles\n\nDefault VPS profile.\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(tplDir, "agents-package.json"),
    JSON.stringify({ name: "rkb-agents", private: true }, null, 2) + "\n",
    "utf-8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("runBootstrap", () => {
  test("creates AGENTS.md with RKB-AGENTS block, merges sdd_guard into hooks.json, and copies MCP templates", async () => {
    const repoRoot = makeTempDir();
    seedTemplates(repoRoot);

    const result = await runBootstrap(repoRoot);

    expect(result.agents_md.status).toBe("created");
    const agentsMd = fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf-8");
    expect(agentsMd).toContain("<!-- BEGIN RKB-AGENTS -->");
    expect(agentsMd).toContain("<!-- END RKB-AGENTS -->");
    expect(agentsMd).not.toContain("./bin/zerog");
    expect(agentsMd).not.toContain("Managed by zerog-kit");
    expect(agentsMd).toContain(".agents/scripts/sdd/cli.ts");
    expect(agentsMd).toContain("validate");
    expect(agentsMd).toContain("frontier");
    expect(agentsMd).toContain("graduate");
    expect(agentsMd).toContain("abort");
    expect(agentsMd).toContain("lease");
    expect(agentsMd).toContain("mode");
    expect(agentsMd).toContain("guard");
    expect(agentsMd).toContain("roadmap/cli.ts");
    expect(agentsMd).toContain("exec/cli.ts");
    expect(agentsMd).toContain("tdd/cli.ts");
    expect(agentsMd).toContain(".agents/templates/sdd/");
    expect(agentsMd).toContain("bin/rkb");
    expect(agentsMd).toContain("tools/rkb-cli/");
    expect(agentsMd).toContain("dossiers/RSH-*.md");

    expect(result.hooks_json.status).toBe("created");
    const hooks = JSON.parse(
      fs.readFileSync(path.join(repoRoot, ".agents", "hooks.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(hooks.sdd_guard).toBeDefined();
    const sddGuard = hooks.sdd_guard as {
      enabled: boolean;
      PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
      PostToolUse: Array<{ hooks: Array<{ command: string }> }>;
    };
    expect(sddGuard.enabled).toBe(true);
    expect(sddGuard.PreToolUse[0]?.hooks[0]?.command).toBe(
      "mise x bun -- .agents/scripts/sdd/cli.ts guard pre-tool",
    );
    expect(sddGuard.PostToolUse[0]?.hooks[0]?.command).toBe(
      "mise x bun -- .agents/scripts/sdd/cli.ts guard post-tool",
    );

    expect(result.mcp_templates.map((item) => item.status)).toEqual([
      "created",
      "created",
      "created",
    ]);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "mcp_config.vps.json"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "mcp-profiles.md"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "package.json"))).toBe(true);
    expect(result.telegram_api_mcp.status).toBe("not_installed");
  });

  test("updates RKB-AGENTS block in AGENTS.md and merges sdd_guard while preserving manual sections and other hook groups", async () => {
    const repoRoot = makeTempDir();
    seedTemplates(repoRoot);

    fs.writeFileSync(
      path.join(repoRoot, "AGENTS.md"),
      [
        "# Local Manual Header",
        "",
        "Keep this manual section untouched.",
        "",
        "<!-- BEGIN RKB-AGENTS -->",
        "stale legacy content",
        "<!-- END RKB-AGENTS -->",
        "",
        "## Manual Footer",
        "Also keep this.",
        "",
      ].join("\n"),
      "utf-8",
    );

    fs.mkdirSync(path.join(repoRoot, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, ".agents", "hooks.json"),
      JSON.stringify(
        {
          custom_guard: {
            enabled: true,
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo custom" }] }],
          },
        },
        null,
        2,
      ) + "\n",
      "utf-8",
    );

    const result = await runBootstrap(repoRoot);

    expect(result.agents_md.status).toBe("updated");
    const agentsMd = fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf-8");
    expect(agentsMd).toContain("# Local Manual Header");
    expect(agentsMd).toContain("Keep this manual section untouched.");
    expect(agentsMd).toContain("## Manual Footer");
    expect(agentsMd).toContain("Also keep this.");
    expect(agentsMd).not.toContain("stale legacy content");
    expect(agentsMd).toContain("<!-- BEGIN RKB-AGENTS -->");
    expect(agentsMd).toContain("<!-- END RKB-AGENTS -->");

    expect(result.hooks_json.status).toBe("updated");
    const hooks = JSON.parse(
      fs.readFileSync(path.join(repoRoot, ".agents", "hooks.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(hooks.custom_guard).toBeDefined();
    expect(hooks.sdd_guard).toBeDefined();
  });

  test("is idempotent on second run and supports dry-run without mutating disk", async () => {
    const repoRoot = makeTempDir();
    seedTemplates(repoRoot);

    const dryResult = await runBootstrap(repoRoot, { dryRun: true });
    expect(dryResult.dry_run).toBe(true);
    expect(dryResult.agents_md.status).toBe("would_write");
    expect(dryResult.hooks_json.status).toBe("would_write");
    expect(dryResult.mcp_templates.map((item) => item.status)).toEqual([
      "would_write",
      "would_write",
      "would_write",
    ]);
    expect(fs.existsSync(path.join(repoRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "package.json"))).toBe(false);

    const first = await runBootstrap(repoRoot);
    expect(first.agents_md.status).toBe("created");

    const second = await runBootstrap(repoRoot);
    expect(second.agents_md.status).toBe("unchanged");
    expect(second.hooks_json.status).toBe("unchanged");
    expect(second.mcp_templates.map((item) => item.status)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);

    const dryCliProc = Bun.spawn(
      ["bun", BOOTSTRAP_CLI_PATH, "--repo-root", repoRoot, "--dry-run", "--json"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, exitCode] = await Promise.all([
      new Response(dryCliProc.stdout).text(),
      dryCliProc.exited,
    ]);
    expect(exitCode).toBe(0);
    const envelope = JSON.parse(stdout) as { ok: boolean; data: { dry_run: boolean } };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.dry_run).toBe(true);
  });

  test("throws CliCodedError E_IO when .agents/templates/mcp-templates/ is missing", async () => {
    const repoRoot = makeTempDir();

    let caught: unknown;
    try {
      await runBootstrap(repoRoot);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CliCodedError);
    expect((caught as CliCodedError).code).toBe(ERROR_CODES.E_IO);
    expect(fs.existsSync(path.join(repoRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "hooks.json"))).toBe(false);
  });

  test("throws CliCodedError E_IO on missing individual template file without partial disk writes", async () => {
    const repoRoot = makeTempDir();
    seedTemplates(repoRoot);
    fs.rmSync(path.join(repoRoot, ".agents", "templates", "mcp-templates", "agents-package.json"));

    let caught: unknown;
    try {
      await runBootstrap(repoRoot);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CliCodedError);
    expect((caught as CliCodedError).code).toBe(ERROR_CODES.E_IO);
    expect(fs.existsSync(path.join(repoRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "mcp_config.vps.json"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, ".agents", "mcp-profiles.md"))).toBe(false);
  });

  test("throws CliCodedError E_INVALID_JSON when .agents/hooks.json is malformed or non-object without mutating AGENTS.md", async () => {
    const repoRoot = makeTempDir();
    seedTemplates(repoRoot);
    fs.writeFileSync(path.join(repoRoot, ".agents", "hooks.json"), "{ invalid json", "utf-8");

    let caughtMalformed: unknown;
    try {
      await runBootstrap(repoRoot);
    } catch (err) {
      caughtMalformed = err;
    }

    expect(caughtMalformed).toBeInstanceOf(CliCodedError);
    expect((caughtMalformed as CliCodedError).code).toBe(ERROR_CODES.E_INVALID_JSON);
    expect(fs.existsSync(path.join(repoRoot, "AGENTS.md"))).toBe(false);

    fs.writeFileSync(path.join(repoRoot, ".agents", "hooks.json"), "[]\n", "utf-8");
    let caughtArray: unknown;
    try {
      await runBootstrap(repoRoot);
    } catch (err) {
      caughtArray = err;
    }

    expect(caughtArray).toBeInstanceOf(CliCodedError);
    expect((caughtArray as CliCodedError).code).toBe(ERROR_CODES.E_INVALID_JSON);
    expect(fs.existsSync(path.join(repoRoot, "AGENTS.md"))).toBe(false);
  });

  test("checks telegram-api-mcp: not_installed, present, dry-run would_build, build, and build failures", async () => {
    const repoRoot = makeTempDir();
    seedTemplates(repoRoot);

    const noCallsRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        throw new Error("CommandRunner should not be called");
      },
    };

    const resMissing = await runBootstrap(repoRoot, { runner: noCallsRunner });
    expect(resMissing.telegram_api_mcp.status).toBe("not_installed");

    const mcpDir = path.join(repoRoot, ".agents", "node_modules", "telegram-api-mcp");
    fs.mkdirSync(path.join(mcpDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(mcpDir, "dist", "index.js"), "export {};\n", "utf-8");

    const resPresent = await runBootstrap(repoRoot, { runner: noCallsRunner });
    expect(resPresent.telegram_api_mcp.status).toBe("present");

    fs.rmSync(path.join(mcpDir, "dist"), { recursive: true, force: true });

    const resDryBuild = await runBootstrap(repoRoot, { dryRun: true, runner: noCallsRunner });
    expect(resDryBuild.telegram_api_mcp.status).toBe("would_build");
    expect(resDryBuild.telegram_api_mcp.command).toEqual(["bun", "run", "build"]);

    const invocations: Array<{ cmd: readonly string[]; cwd?: string }> = [];
    const buildRunner: CommandRunner = {
      async run(cmd: readonly string[], cwd?: string): Promise<CommandResult> {
        invocations.push({ cmd, cwd });
        return { exitCode: 0, stdout: "built", stderr: "", truncated: false };
      },
    };

    const resBuilt = await runBootstrap(repoRoot, { runner: buildRunner });
    expect(resBuilt.telegram_api_mcp.status).toBe("built");
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.cmd).toEqual(["bun", "run", "build"]);
    expect(invocations[0]?.cwd).toBe(mcpDir);

    const failingRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        return { exitCode: 1, stdout: "", stderr: "tsc error", truncated: false };
      },
    };
    let caughtFail: unknown;
    try {
      await runBootstrap(repoRoot, { runner: failingRunner });
    } catch (err) {
      caughtFail = err;
    }
    expect(caughtFail).toBeInstanceOf(CliCodedError);
    expect((caughtFail as CliCodedError).code).toBe(ERROR_CODES.E_IO);

    const throwingRunner: CommandRunner = {
      async run(): Promise<CommandResult> {
        throw new Error("spawn ENOENT");
      },
    };
    let caughtThrow: unknown;
    try {
      await runBootstrap(repoRoot, { runner: throwingRunner });
    } catch (err) {
      caughtThrow = err;
    }
    expect(caughtThrow).toBeInstanceOf(CliCodedError);
    expect((caughtThrow as CliCodedError).code).toBe(ERROR_CODES.E_IO);
  });

  test("CLI returns exit 1 E_IO on missing templates and exit 2 E_USAGE on unknown flags", async () => {
    const repoRoot = makeTempDir();

    const failProc = Bun.spawn(["bun", BOOTSTRAP_CLI_PATH, "--repo-root", repoRoot, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [failOut, failExit] = await Promise.all([
      new Response(failProc.stdout).text(),
      failProc.exited,
    ]);
    expect(failExit).toBe(1);
    const failEnv = JSON.parse(failOut) as { ok: boolean; errors: Array<{ code: string }> };
    expect(failEnv.ok).toBe(false);
    expect(failEnv.errors[0]?.code).toBe(ERROR_CODES.E_IO);

    const usageProc = Bun.spawn(["bun", BOOTSTRAP_CLI_PATH, "--bogus-flag"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [usageOut, usageExit] = await Promise.all([
      new Response(usageProc.stdout).text(),
      usageProc.exited,
    ]);
    expect(usageExit).toBe(2);
    const usageEnv = JSON.parse(usageOut) as { ok: boolean; errors: Array<{ code: string }> };
    expect(usageEnv.ok).toBe(false);
    expect(usageEnv.errors[0]?.code).toBe(ERROR_CODES.E_USAGE);
  });
});
