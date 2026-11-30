import * as fs from "node:fs";
import * as path from "node:path";
import { CliCodedError, ERROR_CODES, okEnvelope } from "./lib/envelope.ts";
import { type CommandRunner, createBunCommandRunner, runCli } from "./lib/runner.ts";

export type FileActionStatus = "created" | "updated" | "unchanged" | "would_write";
export type TelegramMcpStatus = "not_installed" | "present" | "built" | "would_build";

export interface BootstrapOptions {
  readonly dryRun?: boolean;
  readonly runner?: CommandRunner;
}

export interface BootstrapFileResult {
  readonly path: string;
  readonly status: FileActionStatus;
}

export interface TelegramMcpResult {
  readonly status: TelegramMcpStatus;
  readonly server_dir?: string;
  readonly command?: readonly string[];
}

export interface BootstrapResult {
  readonly repo_root: string;
  readonly dry_run: boolean;
  readonly agents_md: BootstrapFileResult;
  readonly hooks_json: BootstrapFileResult;
  readonly mcp_templates: readonly BootstrapFileResult[];
  readonly telegram_api_mcp: TelegramMcpResult;
}

export const AGENTS_BEGIN_MARKER = "<!-- BEGIN RKB-AGENTS -->";
export const AGENTS_END_MARKER = "<!-- END RKB-AGENTS -->";

const AGENTS_MANAGED_BLOCK = [
  AGENTS_BEGIN_MARKER,
  "## RKB Agent & SDD Governance",
  "",
  "- **SDD Lifecycle & Runtime Guards**: Use `mise x bun -- .agents/scripts/sdd/cli.ts` (`validate`, `frontier`, `graduate`, `abort`, `lease`, `mode`, `guard`) with templates in `.agents/templates/sdd/`.",
  "- **Roadmap, Exec & TDD Automation**: Use `mise x bun -- .agents/scripts/roadmap/cli.ts`, `.agents/scripts/exec/cli.ts`, and `.agents/scripts/tdd/cli.ts` for autonomous target-repo execution.",
  "- **Session Brain Quarantine**: Keep `RSH-*.md` and `GRILL-*.md` in the Session Brain only; never commit them to `dossiers/RSH-*.md` or `specs/`.",
  "- **Retired Legacy Paths (ADV-RKB-01..02)**: `bin/rkb`, `tools/rkb-cli/`, and `dossiers/RSH-*.md` are retired and must not be used.",
  AGENTS_END_MARKER,
].join("\n");

const SDD_GUARD_CONFIG = {
  enabled: true,
  PreToolUse: [
    {
      matcher: ".*",
      hooks: [
        {
          type: "command",
          command: "mise x bun -- .agents/scripts/sdd/cli.ts guard pre-tool",
        },
      ],
    },
  ],
  PostToolUse: [
    {
      matcher: ".*",
      hooks: [
        {
          type: "command",
          command: "mise x bun -- .agents/scripts/sdd/cli.ts guard post-tool",
        },
      ],
    },
  ],
} as const;

const MCP_TEMPLATE_MAPPINGS = [
  { src: "mcp_config.vps.json", dest: ".agents/mcp_config.vps.json" },
  { src: "mcp-profiles.md", dest: ".agents/mcp-profiles.md" },
  { src: "agents-package.json", dest: ".agents/package.json" },
] as const;

const TELEGRAM_MCP_CANDIDATE_DIRS = [
  ".agents/node_modules/telegram-api-mcp",
  ".agents/mcp-servers/telegram-api-mcp",
  "mcp-servers/telegram-api-mcp",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function atomicWriteFile(absPath: string, relPath: string, content: string): void {
  const dir = path.dirname(absPath);
  const tmpPath = `${absPath}.tmp.${process.pid}`;
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort temp cleanup
    }
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Failed to write ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      { path: relPath, exitCode: 1 },
    );
  }
}

interface PlannedFile {
  readonly relPath: string;
  readonly existed: boolean;
  readonly unchanged: boolean;
  readonly nextContent: string;
}

function planTextFile(
  repoRoot: string,
  relPath: string,
  nextContent: string,
  existingContent?: string | null,
): PlannedFile {
  const absPath = path.join(repoRoot, relPath);
  const existed = existingContent !== undefined ? existingContent !== null : fs.existsSync(absPath);

  if (existed) {
    let current: string;
    if (existingContent !== undefined && existingContent !== null) {
      current = existingContent;
    } else {
      try {
        current = fs.readFileSync(absPath, "utf-8");
      } catch (err) {
        throw new CliCodedError(
          ERROR_CODES.E_IO,
          `Failed to read ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
          { path: relPath, exitCode: 1 },
        );
      }
    }
    if (current === nextContent) {
      return { relPath, existed, unchanged: true, nextContent };
    }
  }

  return { relPath, existed, unchanged: false, nextContent };
}

function commitPlannedFile(
  repoRoot: string,
  plan: PlannedFile,
  dryRun: boolean,
): BootstrapFileResult {
  if (plan.unchanged) {
    return { path: plan.relPath, status: "unchanged" };
  }
  if (dryRun) {
    return { path: plan.relPath, status: "would_write" };
  }
  const absPath = path.join(repoRoot, plan.relPath);
  atomicWriteFile(absPath, plan.relPath, plan.nextContent);
  return { path: plan.relPath, status: plan.existed ? "updated" : "created" };
}

function buildAgentsMdContent(existing: string | null): string {
  if (existing === null) {
    return `${AGENTS_MANAGED_BLOCK}\n`;
  }

  const beginIdx = existing.indexOf(AGENTS_BEGIN_MARKER);
  const endIdx = existing.indexOf(AGENTS_END_MARKER);

  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existing.slice(0, beginIdx);
    const after = existing.slice(endIdx + AGENTS_END_MARKER.length);
    return `${before}${AGENTS_MANAGED_BLOCK}${after}`;
  }

  if (existing.trim().length === 0) {
    return `${AGENTS_MANAGED_BLOCK}\n`;
  }

  const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return `${existing}${separator}${AGENTS_MANAGED_BLOCK}\n`;
}

function planAgentsMd(repoRoot: string): PlannedFile {
  const relPath = "AGENTS.md";
  const absPath = path.join(repoRoot, relPath);
  let existing: string | null = null;

  if (fs.existsSync(absPath)) {
    try {
      existing = fs.readFileSync(absPath, "utf-8");
    } catch (err) {
      throw new CliCodedError(
        ERROR_CODES.E_IO,
        `Failed to read ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
        { path: relPath, exitCode: 1 },
      );
    }
  }

  const nextContent = buildAgentsMdContent(existing);
  return planTextFile(repoRoot, relPath, nextContent, existing);
}

function planHooksJson(repoRoot: string): PlannedFile {
  const relPath = ".agents/hooks.json";
  const absPath = path.join(repoRoot, relPath);
  let existingRaw: string | null = null;
  let existingObj: Record<string, unknown> = {};

  if (fs.existsSync(absPath)) {
    try {
      existingRaw = fs.readFileSync(absPath, "utf-8");
    } catch (err) {
      throw new CliCodedError(
        ERROR_CODES.E_IO,
        `Failed to read ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
        { path: relPath, exitCode: 1 },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch (err) {
      throw new CliCodedError(
        ERROR_CODES.E_INVALID_JSON,
        `Invalid JSON in ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
        { path: relPath, exitCode: 1 },
      );
    }

    if (!isPlainObject(parsed)) {
      throw new CliCodedError(
        ERROR_CODES.E_INVALID_JSON,
        `Invalid ${relPath}: root value must be a JSON object`,
        { path: relPath, exitCode: 1 },
      );
    }

    existingObj = parsed;
  }

  const merged = {
    ...existingObj,
    sdd_guard: SDD_GUARD_CONFIG,
  };
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  return planTextFile(repoRoot, relPath, serialized, existingRaw);
}

function planMcpTemplates(repoRoot: string): PlannedFile[] {
  const tplRelDir = ".agents/templates/mcp-templates";
  const tplAbsDir = path.join(repoRoot, tplRelDir);

  if (!fs.existsSync(tplAbsDir) || !fs.statSync(tplAbsDir).isDirectory()) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Missing required MCP templates directory: ${tplRelDir}`,
      { path: tplRelDir, exitCode: 1 },
    );
  }

  const plans: PlannedFile[] = [];
  for (const mapping of MCP_TEMPLATE_MAPPINGS) {
    const srcRel = `${tplRelDir}/${mapping.src}`;
    const srcAbs = path.join(tplAbsDir, mapping.src);

    if (!fs.existsSync(srcAbs)) {
      throw new CliCodedError(ERROR_CODES.E_IO, `Missing required MCP template file: ${srcRel}`, {
        path: srcRel,
        exitCode: 1,
      });
    }

    let content: string;
    try {
      content = fs.readFileSync(srcAbs, "utf-8");
    } catch (err) {
      throw new CliCodedError(
        ERROR_CODES.E_IO,
        `Failed to read ${srcRel}: ${err instanceof Error ? err.message : String(err)}`,
        { path: srcRel, exitCode: 1 },
      );
    }

    plans.push(planTextFile(repoRoot, mapping.dest, content));
  }

  return plans;
}

async function ensureTelegramApiMcp(
  repoRoot: string,
  runner: CommandRunner,
  dryRun: boolean,
): Promise<TelegramMcpResult> {
  let serverDir: string | undefined;
  for (const relCandidate of TELEGRAM_MCP_CANDIDATE_DIRS) {
    const absCandidate = path.join(repoRoot, relCandidate);
    if (fs.existsSync(absCandidate) && fs.statSync(absCandidate).isDirectory()) {
      serverDir = absCandidate;
      break;
    }
  }

  if (!serverDir) {
    return { status: "not_installed" };
  }

  const distEntry = path.join(serverDir, "dist", "index.js");
  if (fs.existsSync(distEntry)) {
    return { status: "present", server_dir: serverDir };
  }

  const buildCommand = ["bun", "run", "build"] as const;
  if (dryRun) {
    return { status: "would_build", server_dir: serverDir, command: buildCommand };
  }

  let result;
  try {
    result = await runner.run(buildCommand, serverDir);
  } catch (err) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `telegram-api-mcp build failed to execute: ${err instanceof Error ? err.message : String(err)}`,
      { path: serverDir, exitCode: 1 },
    );
  }
  if (result.exitCode !== 0) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `telegram-api-mcp build failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
      { path: serverDir, exitCode: 1 },
    );
  }

  return { status: "built", server_dir: serverDir, command: buildCommand };
}

export async function runBootstrap(
  repoRoot: string,
  options: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const dryRun = options.dryRun ?? false;
  const runner = options.runner ?? createBunCommandRunner();
  const resolvedRoot = path.resolve(repoRoot);

  const agentsPlan = planAgentsMd(resolvedRoot);
  const hooksPlan = planHooksJson(resolvedRoot);
  const mcpPlans = planMcpTemplates(resolvedRoot);

  const agentsMd = commitPlannedFile(resolvedRoot, agentsPlan, dryRun);
  const hooksJson = commitPlannedFile(resolvedRoot, hooksPlan, dryRun);
  const mcpTemplates = mcpPlans.map((plan) => commitPlannedFile(resolvedRoot, plan, dryRun));
  const telegramApiMcp = await ensureTelegramApiMcp(resolvedRoot, runner, dryRun);

  return {
    repo_root: resolvedRoot,
    dry_run: dryRun,
    agents_md: agentsMd,
    hooks_json: hooksJson,
    mcp_templates: mcpTemplates,
    telegram_api_mcp: telegramApiMcp,
  };
}

function parseBootstrapCliArgs(args: readonly string[]): { repoRoot: string; dryRun: boolean } {
  let repoRoot = process.cwd();
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--dry-run") {
      dryRun = true;
    } else if (token === "--repo-root") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --repo-root", {
          exitCode: 2,
        });
      }
      repoRoot = next;
      i += 1;
    } else if (token.startsWith("--repo-root=")) {
      const value = token.slice("--repo-root=".length);
      if (!value) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --repo-root", {
          exitCode: 2,
        });
      }
      repoRoot = value;
    } else if (token === "--json") {
      // Handled by runCli/executeCli
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument: ${token}`, { exitCode: 2 });
    }
  }

  return { repoRoot, dryRun };
}

if (import.meta.main) {
  await runCli("sdd bootstrap", async (args) => {
    const parsed = parseBootstrapCliArgs(args);
    const result = await runBootstrap(parsed.repoRoot, { dryRun: parsed.dryRun });
    return okEnvelope("sdd bootstrap", result);
  });
}
