import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandRunner } from "../../../sdd/artifacts/lib/runner.ts";
import {
  type AuditMcpData,
  type AuditMiseData,
  type ExecData,
  type SmokeTestData,
  runSandboxCli,
} from "../cli.ts";

const tempRoots: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync("/var/tmp/sbx-cli-");
  tempRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const noopWrite = () => {};

describe("sandbox/cli.ts", () => {
  test("smoke-test --json passes live inside bwrap_exec.sh", async () => {
    const ws = makeTempDir();
    let captured = "";
    const env = await runSandboxCli(
      ["smoke-test", "--json", "--repo-root", ws],
      { writeStdout: (t) => (captured += t) },
    );

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    expect(env.command).toBe("smoke-test");
    const data = env.data as SmokeTestData;
    expect(data.bwrap_available).toBe(true);
    expect(data.ro_root_enforced).toBe(true);
    expect(data.tmp_writable).toBe(true);
    expect(data.net_unshared).toBe(true);
    expect(data.toolchain_resolved).toBe(true);
    expect(() => JSON.parse(captured)).not.toThrow();
  });

  test("exec --json runs live command and preserves post-dash --help", async () => {
    const ws = makeTempDir();
    const env = await runSandboxCli(
      ["exec", "--json", "--repo-root", ws, "--", "echo", "--help"],
      { writeStdout: noopWrite },
    );

    expect(env.ok).toBe(true);
    expect(env.exit_code).toBe(0);
    const data = env.data as ExecData;
    expect(data.stdout).toContain("Usage: echo");
  });

  test("exec --json maps RW_PATH_REJECTED to exit_code 2", async () => {
    const ws = makeTempDir();
    mkdirSync(join(ws, ".git"), { recursive: true });
    const env = await runSandboxCli(
      ["exec", "--json", "--repo-root", ws, "--rw", ".git", "--", "echo", "no"],
      { writeStdout: noopWrite },
    );

    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(2);
    expect(env.errors[0]?.code).toBe("RW_PATH_REJECTED");
  });

  test("maps BWRAP_NOT_FOUND and BWRAP_USERNS_DENIED to exit_code 2", async () => {
    const missingRunner: CommandRunner = {
      async run() {
        return {
          exitCode: 2,
          stdout: "",
          stderr: "BWRAP_NOT_FOUND: /usr/bin/bwrap missing\n",
          truncated: false,
        };
      },
    };
    const envMissing = await runSandboxCli(["smoke-test", "--json"], {
      runner: missingRunner,
      writeStdout: noopWrite,
    });
    expect(envMissing.ok).toBe(false);
    expect(envMissing.exit_code).toBe(2);
    expect(envMissing.errors[0]?.code).toBe("BWRAP_NOT_FOUND");
    expect((envMissing.data as SmokeTestData).bwrap_available).toBe(false);

    const usernsRunner: CommandRunner = {
      async run() {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "bwrap: setting up uid map: Operation not permitted\n",
          truncated: false,
        };
      },
    };
    const envUserns = await runSandboxCli(["exec", "--json", "--", "echo", "x"], {
      runner: usernsRunner,
      writeStdout: noopWrite,
    });
    expect(envUserns.ok).toBe(false);
    expect(envUserns.exit_code).toBe(2);
    expect(envUserns.errors[0]?.code).toBe("BWRAP_USERNS_DENIED");
  });

  test("audit-mcp passes compliant <=7 pinned servers and flags cap/npx/uvx", async () => {
    const ws = makeTempDir();
    mkdirSync(join(ws, ".agents"), { recursive: true });
    const cfgPath = join(ws, ".agents/mcp_config.json");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          context7: {
            command: ".agents/node_modules/.bin/context7-mcp",
            args: [],
          },
          memory: {
            command: "uv",
            args: ["tool", "run", "mcp-memory"],
          },
        },
      }),
    );

    const okRes = await runSandboxCli(
      ["audit-mcp", "--json", "--repo-root", ws],
      { writeStdout: noopWrite },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.exit_code).toBe(0);
    expect((okRes.data as AuditMcpData).profile_a_count).toBe(2);

    const badServers: Record<string, unknown> = {};
    for (let i = 1; i <= 6; i++) {
      badServers[`s${i}`] = { command: `.agents/node_modules/.bin/s${i}`, args: [] };
    }
    badServers.npxBad = { command: "npx", args: ["-y", "some-pkg"] };
    badServers.uvxBad = { command: "uvx", args: ["some-py-mcp"] };
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: badServers }));

    const badRes = await runSandboxCli(
      ["audit-mcp", "--json", "--repo-root", ws],
      { writeStdout: noopWrite },
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.exit_code).toBe(1);
    const codes = badRes.errors.map((e: { code: string }) => e.code);
    expect(codes).toContain("MCP_PROFILE_A_CAP_EXCEEDED");
    expect(codes).toContain("MCP_UNPINNED_NPX");
    expect(codes).toContain("MCP_UNPINNED_UVX");
  });

  test("audit-mcp returns exit_code 2 on missing or invalid config", async () => {
    const ws = makeTempDir();
    const res = await runSandboxCli(
      ["audit-mcp", "--json", "--repo-root", ws],
      { writeStdout: noopWrite },
    );
    expect(res.ok).toBe(false);
    expect(res.exit_code).toBe(2);
    expect(res.errors[0]?.code).toBe("MCP_CONFIG_INVALID");
  });

  test("audit-mise detects ADV-RKB-07 and ADV-RKB-08 findings", async () => {
    const ws = makeTempDir();
    mkdirSync(join(ws, "scripts"), { recursive: true });
    writeFileSync(
      join(ws, ".mise.toml"),
      [
        "[settings]",
        "auto_update = false",
        "[tasks.\"lint:workflows\"]",
        'run = "npx --yes actionlint"',
      ].join("\n"),
    );
    writeFileSync(
      join(ws, "scripts/dev-tunnel.sh"),
      "#!/usr/bin/env bash\ncloudflared tunnel --url http://localhost:8787\n",
    );

    const badRes = await runSandboxCli(
      ["audit-mise", "--json", "--repo-root", ws],
      { writeStdout: noopWrite },
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.exit_code).toBe(1);
    const findings = (badRes.data as AuditMiseData).findings;
    expect(findings.map((f) => f.code)).toEqual([
      "MISE_UNPINNED_NPX",
      "MISE_AUTO_UPDATE_WARNING",
      "TUNNEL_SECRET_HYGIENE_MISSING",
    ]);

    writeFileSync(
      join(ws, ".mise.toml"),
      '[tasks."lint:workflows"]\nrun = "bunx actionlint"\n',
    );
    writeFileSync(
      join(ws, "scripts/dev-tunnel.sh"),
      '#!/usr/bin/env bash\n: "${TELEGRAM_WEBHOOK_SECRET:?required}"\ncloudflared tunnel --url http://localhost:8787\n',
    );
    const okRes = await runSandboxCli(
      ["audit-mise", "--json", "--repo-root", ws],
      { writeStdout: noopWrite },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.exit_code).toBe(0);
  });

  test("returns E_USAGE exit_code 2 for missing or unknown subcommand", async () => {
    const missing = await runSandboxCli(["--json"], { writeStdout: noopWrite });
    expect(missing.ok).toBe(false);
    expect(missing.exit_code).toBe(2);
    expect(missing.errors[0]?.code).toBe("E_USAGE");

    const unknown = await runSandboxCli(["bogus", "--json"], {
      writeStdout: noopWrite,
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.exit_code).toBe(2);
    expect(unknown.errors[0]?.code).toBe("E_USAGE");
  });
});
