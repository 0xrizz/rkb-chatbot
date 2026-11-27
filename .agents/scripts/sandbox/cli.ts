import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CliEnvelope,
  type CliError,
  CliCodedError,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "../sdd/lib/envelope.ts";
import {
  type CommandRunner,
  createBunCommandRunner,
  executeCli,
} from "../sdd/lib/runner.ts";

export interface ExecData {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly rw_mounts: string[];
  readonly duration_ms: number;
}

export interface SmokeTestData {
  readonly bwrap_available: boolean;
  readonly ro_root_enforced: boolean;
  readonly tmp_writable: boolean;
  readonly net_unshared: boolean;
  readonly toolchain_resolved: boolean;
}

export interface AuditMcpData {
  readonly profile_a_count: number;
  readonly max_profile_a: 7;
  readonly checked_files: string[];
  readonly violations: CliError[];
}

export interface AuditMiseFinding {
  readonly advisory: "ADV-RKB-07" | "ADV-RKB-08";
  readonly code: string;
  readonly message: string;
  readonly path: string;
}

export interface AuditMiseData {
  readonly checked_files: string[];
  readonly findings: AuditMiseFinding[];
}

export interface SandboxCliDeps {
  readonly runner?: CommandRunner;
  readonly writeStdout?: (text: string) => void;
  readonly bwrapScriptPath?: string;
}

const USERNS_DENIED_RE =
  /BWRAP_USERNS_DENIED|EPERM|Operation not permitted|setting up uid map|user namespace/i;

function isUsernsDenied(stderr: string): boolean {
  return USERNS_DENIED_RE.test(stderr);
}

function classifyBwrapFailure(
  stderr: string,
  exitCode: number,
): { code: string; exitCode: 1 | 2 } {
  if (exitCode === 2 && stderr.includes("BWRAP_NOT_FOUND")) {
    return { code: "BWRAP_NOT_FOUND", exitCode: 2 };
  }
  if (exitCode === 2 && stderr.includes("RW_PATH_REJECTED")) {
    return { code: "RW_PATH_REJECTED", exitCode: 2 };
  }
  if (exitCode === 2 && stderr.includes("E_USAGE")) {
    return { code: ERROR_CODES.E_USAGE, exitCode: 2 };
  }
  if (isUsernsDenied(stderr)) {
    return { code: "BWRAP_USERNS_DENIED", exitCode: 2 };
  }
  return { code: "SANDBOX_COMMAND_FAILED", exitCode: 1 };
}

function takeFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const token = args[index]!;
  if (token.startsWith(`${flag}=`)) {
    const val = token.slice(flag.length + 1);
    if (!val) {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flag}`, {
        exitCode: 2,
      });
    }
    return { value: val, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("--")) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flag}`, {
      exitCode: 2,
    });
  }
  return { value: next, nextIndex: index + 1 };
}

async function handleExec(
  args: readonly string[],
  postDashCmd: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
  bwrapScriptPath: string,
): Promise<CliEnvelope<ExecData>> {
  const rwMounts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--repo-root") {
      i += 1;
      continue;
    }
    if (token.startsWith("--repo-root=")) {
      continue;
    }
    if (token === "--rw" || token.startsWith("--rw=")) {
      const { value, nextIndex } = takeFlagValue(args, i, "--rw");
      rwMounts.push(value);
      i = nextIndex;
      continue;
    }
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown flag for exec: ${token}`, {
      exitCode: 2,
    });
  }

  if (postDashCmd.length === 0) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "Missing command after -- (usage: sandbox exec [--rw <dir>...] -- <cmd...>)",
      { exitCode: 2 },
    );
  }

  const cmdArgs: string[] = ["bash", bwrapScriptPath];
  for (const dir of rwMounts) {
    cmdArgs.push("--rw", dir);
  }
  cmdArgs.push("--", ...postDashCmd);

  const startedAt = Date.now();
  const res = await runner.run(cmdArgs, repoRoot);
  const durationMs = Date.now() - startedAt;

  const data: ExecData = {
    exit_code: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    rw_mounts: rwMounts,
    duration_ms: durationMs,
  };

  if (res.exitCode === 0) {
    return okEnvelope("exec", data);
  }

  const failure = classifyBwrapFailure(res.stderr, res.exitCode);
  return errorEnvelope(
    "exec",
    failure.exitCode,
    [
      {
        code: failure.code,
        message:
          res.stderr.trim() || `Sandboxed command exited with code ${res.exitCode}`,
      },
    ],
    data,
  );
}

const SMOKE_TEST_SCRIPT = [
  "ro_ok=0",
  'if ! touch "$PWD/.bwrap-ro-probe-$$" 2>/dev/null; then ro_ok=1; else rm -f "$PWD/.bwrap-ro-probe-$$"; fi',
  "tmp_ok=0",
  'if touch "/tmp/.bwrap-tmp-probe-$$" 2>/dev/null && rm -f "/tmp/.bwrap-tmp-probe-$$"; then tmp_ok=1; fi',
  "net_ok=0",
  "if [ -r /proc/net/dev ]; then",
  "  non_lo=$(awk -F: 'NR>2 {gsub(/^[ \\t]+/, \"\", $1); if ($1 != \"\" && $1 != \"lo\") print $1}' /proc/net/dev)",
  '  if [ -z "$non_lo" ]; then net_ok=1; fi',
  "fi",
  "tool_ok=0",
  "if command -v bun >/dev/null 2>&1 || command -v mise >/dev/null 2>&1; then tool_ok=1; fi",
  'printf "ro_root_enforced=%s\\ntmp_writable=%s\\nnet_unshared=%s\\ntoolchain_resolved=%s\\n" "$ro_ok" "$tmp_ok" "$net_ok" "$tool_ok"',
].join("\n");

async function handleSmokeTest(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
  bwrapScriptPath: string,
): Promise<CliEnvelope<SmokeTestData>> {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json" || token.startsWith("--repo-root=")) {
      continue;
    }
    if (token === "--repo-root") {
      i += 1;
      continue;
    }
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Unknown flag for smoke-test: ${token}`,
      { exitCode: 2 },
    );
  }

  const res = await runner.run(
    ["bash", bwrapScriptPath, "--", "sh", "-c", SMOKE_TEST_SCRIPT],
    repoRoot,
  );

  if (res.exitCode !== 0) {
    const failure = classifyBwrapFailure(res.stderr, res.exitCode);
    const bwrapAvailable = failure.code !== "BWRAP_NOT_FOUND";
    return errorEnvelope(
      "smoke-test",
      failure.exitCode,
      [
        {
          code: failure.code === "SANDBOX_COMMAND_FAILED" ? "SMOKE_TEST_FAILED" : failure.code,
          message: res.stderr.trim() || `Smoke test exited with code ${res.exitCode}`,
        },
      ],
      {
        bwrap_available: bwrapAvailable,
        ro_root_enforced: false,
        tmp_writable: false,
        net_unshared: false,
        toolchain_resolved: false,
      },
    );
  }

  const values = new Map<string, string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
  }

  const data: SmokeTestData = {
    bwrap_available: true,
    ro_root_enforced: values.get("ro_root_enforced") === "1",
    tmp_writable: values.get("tmp_writable") === "1",
    net_unshared: values.get("net_unshared") === "1",
    toolchain_resolved: values.get("toolchain_resolved") === "1",
  };

  if (
    data.ro_root_enforced &&
    data.tmp_writable &&
    data.net_unshared &&
    data.toolchain_resolved
  ) {
    return okEnvelope("smoke-test", data);
  }

  return errorEnvelope(
    "smoke-test",
    1,
    [
      {
        code: "SMOKE_TEST_FAILED",
        message: "One or more sandbox smoke-test assertions failed",
      },
    ],
    data,
  );
}

interface ParsedMcpConfig {
  mcpServers: Record<string, { command?: unknown; args?: unknown }>;
}

function readMcpConfig(filePath: string): ParsedMcpConfig {
  if (!existsSync(filePath)) {
    throw new CliCodedError(
      "MCP_CONFIG_INVALID",
      `MCP config file not found: ${filePath}`,
      { path: filePath, exitCode: 2 },
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new CliCodedError(
      "MCP_CONFIG_INVALID",
      `Invalid JSON in MCP config: ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, exitCode: 2 },
    );
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !("mcpServers" in raw) ||
    !raw.mcpServers ||
    typeof raw.mcpServers !== "object" ||
    Array.isArray(raw.mcpServers)
  ) {
    throw new CliCodedError(
      "MCP_CONFIG_INVALID",
      `MCP config must contain an mcpServers object: ${filePath}`,
      { path: filePath, exitCode: 2 },
    );
  }
  return raw as ParsedMcpConfig;
}

function checkMcpServers(
  servers: Record<string, { command?: unknown; args?: unknown }>,
  filePath: string,
  violations: CliError[],
): void {
  for (const [name, entry] of Object.entries(servers)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    const args = Array.isArray(entry.args)
      ? entry.args.filter((a): a is string => typeof a === "string")
      : [];

    const isNpxCmd = command === "npx" || command.endsWith("/npx");
    const hasNpxYesFlag = args.includes("-y") || args.includes("--yes");
    if ((isNpxCmd && hasNpxYesFlag) || /\bnpx\s+(--yes|-y)\b/.test(command)) {
      violations.push({
        code: "MCP_UNPINNED_NPX",
        message: `MCP server "${name}" uses unpinned npx (-y/--yes)`,
        path: filePath,
      });
    }

    const isUvxCmd = command === "uvx" || command.endsWith("/uvx");
    if (isUvxCmd || /\buvx\b/.test(command)) {
      violations.push({
        code: "MCP_UNPINNED_UVX",
        message: `MCP server "${name}" uses unpinned uvx`,
        path: filePath,
      });
    }
  }
}

async function handleAuditMcp(
  args: readonly string[],
  repoRoot: string,
): Promise<CliEnvelope<AuditMcpData>> {
  let configArg: string | undefined;
  let vpsConfigArg: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json" || token.startsWith("--repo-root=")) {
      continue;
    }
    if (token === "--repo-root") {
      i += 1;
      continue;
    }
    if (token === "--config" || token.startsWith("--config=")) {
      const { value, nextIndex } = takeFlagValue(args, i, "--config");
      configArg = value;
      i = nextIndex;
      continue;
    }
    if (token === "--vps-config" || token.startsWith("--vps-config=")) {
      const { value, nextIndex } = takeFlagValue(args, i, "--vps-config");
      vpsConfigArg = value;
      i = nextIndex;
      continue;
    }
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Unknown flag for audit-mcp: ${token}`,
      { exitCode: 2 },
    );
  }

  const configPath = resolve(repoRoot, configArg ?? ".agents/mcp_config.json");
  const vpsConfigPath = resolve(
    repoRoot,
    vpsConfigArg ?? ".agents/mcp_config.vps.json",
  );

  const checkedFiles: string[] = [configPath];
  const violations: CliError[] = [];

  const profileAConfig = readMcpConfig(configPath);
  const profileACount = Object.keys(profileAConfig.mcpServers).length;

  if (profileACount > 7) {
    violations.push({
      code: "MCP_PROFILE_A_CAP_EXCEEDED",
      message: `Profile A server count (${profileACount}) exceeds maximum of 7`,
      path: configPath,
    });
  }

  checkMcpServers(profileAConfig.mcpServers, configPath, violations);

  if (vpsConfigArg !== undefined || existsSync(vpsConfigPath)) {
    checkedFiles.push(vpsConfigPath);
    const vpsConfig = readMcpConfig(vpsConfigPath);
    checkMcpServers(vpsConfig.mcpServers, vpsConfigPath, violations);
  }

  const data: AuditMcpData = {
    profile_a_count: profileACount,
    max_profile_a: 7,
    checked_files: checkedFiles,
    violations,
  };

  if (violations.length > 0) {
    return errorEnvelope("audit-mcp", 1, violations, data);
  }
  return okEnvelope("audit-mcp", data);
}

async function handleAuditMise(
  args: readonly string[],
  repoRoot: string,
): Promise<CliEnvelope<AuditMiseData>> {
  let miseArg: string | undefined;
  let tunnelArg: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json" || token.startsWith("--repo-root=")) {
      continue;
    }
    if (token === "--repo-root") {
      i += 1;
      continue;
    }
    if (token === "--mise" || token.startsWith("--mise=")) {
      const { value, nextIndex } = takeFlagValue(args, i, "--mise");
      miseArg = value;
      i = nextIndex;
      continue;
    }
    if (token === "--tunnel-script" || token.startsWith("--tunnel-script=")) {
      const { value, nextIndex } = takeFlagValue(args, i, "--tunnel-script");
      tunnelArg = value;
      i = nextIndex;
      continue;
    }
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Unknown flag for audit-mise: ${token}`,
      { exitCode: 2 },
    );
  }

  const misePath = resolve(repoRoot, miseArg ?? ".mise.toml");
  const tunnelPath = resolve(repoRoot, tunnelArg ?? "scripts/dev-tunnel.sh");

  if (miseArg !== undefined && !existsSync(misePath)) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Mise config file not found: ${misePath}`,
      { path: misePath, exitCode: 2 },
    );
  }
  if (tunnelArg !== undefined && !existsSync(tunnelPath)) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Tunnel script not found: ${tunnelPath}`,
      { path: tunnelPath, exitCode: 2 },
    );
  }

  const checkedFiles: string[] = [];
  const findings: AuditMiseFinding[] = [];

  if (existsSync(misePath)) {
    checkedFiles.push(misePath);
    const miseContent = readFileSync(misePath, "utf8");
    if (/\bnpx\s+(--yes|-y)\b/.test(miseContent)) {
      findings.push({
        advisory: "ADV-RKB-07",
        code: "MISE_UNPINNED_NPX",
        message: "Unpinned npx (-y/--yes) detected in .mise.toml",
        path: misePath,
      });
    }
    if (/^\s*auto_update\s*=\s*false\b/m.test(miseContent)) {
      findings.push({
        advisory: "ADV-RKB-07",
        code: "MISE_AUTO_UPDATE_WARNING",
        message: "Deprecated auto_update = false setting detected in .mise.toml",
        path: misePath,
      });
    }
  }

  if (existsSync(tunnelPath)) {
    checkedFiles.push(tunnelPath);
    const tunnelContent = readFileSync(tunnelPath, "utf8");
    const invokesQuickTunnel =
      /cloudflared\s+tunnel|trycloudflare\.com/.test(tunnelContent);
    const hasSecretGuard =
      /TELEGRAM_WEBHOOK_SECRET|WEBHOOK_SECRET/.test(tunnelContent);
    if (invokesQuickTunnel && !hasSecretGuard) {
      findings.push({
        advisory: "ADV-RKB-08",
        code: "TUNNEL_SECRET_HYGIENE_MISSING",
        message:
          "cloudflared quick-tunnel invocation lacks webhook secret pre-flight guard",
        path: tunnelPath,
      });
    }
  }

  const data: AuditMiseData = {
    checked_files: checkedFiles,
    findings,
  };

  if (findings.length > 0) {
    return errorEnvelope(
      "audit-mise",
      1,
      findings.map((f) => ({
        code: f.code,
        message: f.message,
        path: f.path,
      })),
      data,
    );
  }

  return okEnvelope("audit-mise", data);
}

function detectSubcommand(preDashArgv: readonly string[]): string {
  for (let i = 0; i < preDashArgv.length; i++) {
    const token = preDashArgv[i]!;
    if (token === "--repo-root") {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    return token;
  }
  return "sandbox";
}

export async function runSandboxCli(
  argv: readonly string[],
  deps: SandboxCliDeps = {},
): Promise<CliEnvelope<unknown>> {
  const dashDashIdx = argv.indexOf("--");
  const preDashArgv = dashDashIdx >= 0 ? argv.slice(0, dashDashIdx) : argv;
  const postDashCmd = dashDashIdx >= 0 ? argv.slice(dashDashIdx + 1) : [];

  const subcommand = detectSubcommand(preDashArgv);
  const runner = deps.runner ?? createBunCommandRunner();
  const bwrapScriptPath =
    deps.bwrapScriptPath ?? `${import.meta.dir}/bwrap_exec.sh`;

  return executeCli<unknown>(
    subcommand,
    preDashArgv,
    async (forwarded: readonly string[], globals: { repoRoot?: string }) => {
      const repoRoot = resolve(globals.repoRoot ?? process.cwd());
      const positionalIdx = forwarded.findIndex(
        (t: string, idx: number) =>
          !t.startsWith("-") &&
          (idx === 0 || forwarded[idx - 1] !== "--repo-root"),
      );
      if (positionalIdx < 0) {
        throw new CliCodedError(
          ERROR_CODES.E_USAGE,
          "Missing subcommand (expected: exec | smoke-test | audit-mcp | audit-mise)",
          { exitCode: 2 },
        );
      }

      const cmd = forwarded[positionalIdx]!;
      const rest = [
        ...forwarded.slice(0, positionalIdx),
        ...forwarded.slice(positionalIdx + 1),
      ];

      switch (cmd) {
        case "exec":
          return handleExec(rest, postDashCmd, repoRoot, runner, bwrapScriptPath);
        case "smoke-test":
          return handleSmokeTest(rest, repoRoot, runner, bwrapScriptPath);
        case "audit-mcp":
          return handleAuditMcp(rest, repoRoot);
        case "audit-mise":
          return handleAuditMise(rest, repoRoot);
        default:
          throw new CliCodedError(
            ERROR_CODES.E_USAGE,
            `Unknown subcommand: ${cmd} (expected: exec | smoke-test | audit-mcp | audit-mise)`,
            { exitCode: 2 },
          );
      }
    },
    deps.writeStdout,
  );
}

if (import.meta.main) {
  const envelope = await runSandboxCli(process.argv.slice(2));
  process.exit(envelope.exit_code);
}
