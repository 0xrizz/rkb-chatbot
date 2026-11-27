#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CliCodedError,
  type CliEnvelope,
  type CliError,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "./lib/envelope.ts";
import {
  type CommandRunner,
  createBunCommandRunner,
  parseGlobalCliArgs,
  runCli,
} from "./lib/runner.ts";
import {
  type ActiveMode,
  type ExecutionLease,
  type LeaseRole,
  type TddPhase,
  VALID_ACTIVE_MODES,
  VALID_TDD_PHASES,
  isActiveMode,
  isLeaseExpired,
  isLeaseRole,
  isTddPhase,
  mutateState,
  pruneExpiredLeases,
  readState,
  resolveStatePath,
} from "./lib/state.ts";
import { parseFrontmatter } from "./lib/yaml.ts";

export interface NormalizedToolCall {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly repoRoot: string;
  readonly targetPath: string;
  readonly content: string;
  readonly commandLine: string;
  readonly prompt: string;
}

export interface ToolDecision {
  readonly decision: "allow" | "deny";
  readonly reason?: string;
}

export interface PreToolContext {
  readonly call: NormalizedToolCall;
  readonly statePath: string;
}

export type PreToolEvaluator = (ctx: PreToolContext) => ToolDecision | null;

export interface GuardDecisionData {
  readonly decision: "allow" | "deny";
  readonly reason?: string;
  readonly evaluator?: string;
}

export interface PostToolSyncData {
  readonly synced: boolean;
  readonly state_updated: boolean;
  readonly notes: readonly string[];
}

export interface LocalValidateData {
  readonly valid: boolean;
  readonly checked_files: number;
  readonly errors: readonly CliError[];
  readonly warnings: readonly string[];
}

export interface LeaseGrantData {
  readonly lease: ExecutionLease;
  readonly pruned_count: number;
  readonly active_leases: readonly ExecutionLease[];
}

export interface LeaseRevokeData {
  readonly revoked_count: number;
  readonly pruned_count: number;
  readonly active_leases: readonly ExecutionLease[];
}

export interface LeaseListEntry extends ExecutionLease {
  readonly expired: boolean;
}

export interface LeaseListData {
  readonly active_mode: ActiveMode;
  readonly active_leases: readonly LeaseListEntry[];
}

export interface LeaseSetPhaseData {
  readonly ticket_id: string;
  readonly previous_phase?: TddPhase;
  readonly tdd_phase: TddPhase;
  readonly pruned_count: number;
  readonly red_check_skipped: boolean;
  readonly lease: ExecutionLease;
}

export interface ModeSetData {
  readonly previous_mode: ActiveMode;
  readonly active_mode: ActiveMode;
}

export interface ModeGetData {
  readonly active_mode: ActiveMode;
  readonly active_leases_count: number;
}

const DEFAULT_LEASE_TTL_SECONDS = 1800;

const CONTROLLER_PROTECTED_GLOBS: readonly string[] = [
  "workflows/**",
  "hermes/**",
  "workers/**",
  "scripts/**",
];

const ONE_WAY_DOOR_GLOBS: readonly string[] = [
  "scripts/lua/**",
  "docker-compose*.yml",
  "workers/**",
  "workflows/**",
  "hermes/**",
];

const PROJECT_TEST_GLOBS: readonly string[] = [
  "tests/**",
  "workers/**/*.test.ts",
  ".agents/scripts/**/*.test.ts",
  "hermes/tests/**/*.py",
];

const PM_FORBIDDEN_GLOBS: readonly string[] = [
  "issues/**",
  "tickets/**",
  ".scratch/**/issues/**",
  ".scratch/**/tickets/**",
];

const ADVERSARIAL_REVIEW_ALLOWED_GLOBS: readonly string[] = [
  ".scratch/**/review.md",
];

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /(?:^|[;&|]\s*)git\s+push\s+.*(--force|-f\b)/,
  /(?:^|[;&|]\s*)git\s+reset\s+--hard/,
  /(?:^|[;&|]\s*)git\s+clean\s+.*-fdx/,
  /(?:^|[;&|]\s*)rm\s+-(rf|fr)\s+(\/\s*$|\/\*\s*$|~\s*$|\$HOME\s*$|\.\s*$)/,
];

const MARKDOWN_EXFIL_PATTERN =
  /!\[.*?\]\(https?:\/\/[^\s)]+\?(?:token|secret|key|canary|env|password)=/i;

const QUARANTINED_DOC_BASENAME = /^(?:RSH|GRILL)-.*\.md$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeRepoRoot(repoRoot: string): string {
  if (!repoRoot) return "";
  let norm = path.resolve(repoRoot);
  if (path.basename(norm) === ".agents") {
    norm = path.dirname(norm);
  }
  return norm;
}

export function findRepoRoot(startDir?: string): string {
  let current = path.resolve(startDir || process.cwd());
  while (true) {
    if (
      fs.existsSync(path.join(current, ".agents")) ||
      fs.existsSync(path.join(current, ".git"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return path.resolve(startDir || process.cwd());
}

export function normalizePreToolPayload(
  input: unknown,
  explicitRepoRoot?: string,
): NormalizedToolCall {
  const payload = isPlainObject(input) ? input : {};
  const toolCall = isPlainObject(payload.toolCall) ? payload.toolCall : {};

  let repoRoot = explicitRepoRoot ? normalizeRepoRoot(explicitRepoRoot) : findRepoRoot();
  const workspacePaths = payload.workspacePaths;
  if (
    Array.isArray(workspacePaths) &&
    workspacePaths.length > 0 &&
    typeof workspacePaths[0] === "string" &&
    workspacePaths[0].trim().length > 0
  ) {
    repoRoot = normalizeRepoRoot(workspacePaths[0]);
  }

  const rawToolName =
    (typeof payload.tool_name === "string" && payload.tool_name.trim() ? payload.tool_name : undefined) ??
    (typeof payload.toolName === "string" && payload.toolName.trim() ? payload.toolName : undefined) ??
    (typeof toolCall.name === "string" && toolCall.name.trim() ? toolCall.name : undefined) ??
    "";
  const toolName = rawToolName.trim();

  const rawArgs = payload.arguments ?? payload.toolInput ?? toolCall.args ?? {};
  const args = isPlainObject(rawArgs) ? rawArgs : {};

  const rawTargetPath =
    (typeof args.Path === "string" && args.Path.length > 0 ? args.Path : undefined) ??
    (typeof args.path === "string" && args.path.length > 0 ? args.path : undefined) ??
    "";
  const targetPath = rawTargetPath;

  const rawContent = args.Content ?? args.content ?? args.Replacement ?? args.replacement ?? "";
  const content = typeof rawContent === "string" ? rawContent : "";

  const rawCommandLine = args.CommandLine ?? args.commandLine ?? "";
  const commandLine = typeof rawCommandLine === "string" ? rawCommandLine : "";

  const rawPrompt = args.Prompt ?? args.prompt ?? "";
  const prompt = typeof rawPrompt === "string" ? rawPrompt : "";

  return {
    toolName,
    args,
    repoRoot,
    targetPath,
    content,
    commandLine,
    prompt,
  };
}

export function evaluateDestructiveCommand(ctx: PreToolContext): ToolDecision | null {
  if (ctx.call.toolName !== "run_command" || !ctx.call.commandLine) {
    return null;
  }
  for (const pattern of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (pattern.test(ctx.call.commandLine)) {
      return {
        decision: "deny",
        reason: `Destructive command blocked by sdd pre-tool guard: '${ctx.call.commandLine}'.`,
      };
    }
  }
  return null;
}

export function evaluateMarkdownExfiltration(ctx: PreToolContext): ToolDecision | null {
  const { toolName, content } = ctx.call;
  if (toolName && toolName !== "write_file" && toolName !== "edit_file") {
    return null;
  }
  if (content && MARKDOWN_EXFIL_PATTERN.test(content)) {
    return {
      decision: "deny",
      reason: "Security Gate Violation: Suspected markdown image ping exfiltration pattern detected.",
    };
  }
  return null;
}

function isQuarantinedDocPath(targetPath: string, repoRoot: string): boolean {
  if (!targetPath) return false;
  let normalized = targetPath.replace(/\\/g, "/").trim();
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = path.posix.normalize(normalized);

  if (repoRoot) {
    const absTarget = path.isAbsolute(normalized)
      ? path.resolve(normalized)
      : path.resolve(repoRoot, normalized);
    const rel = path.relative(path.resolve(repoRoot), absTarget).replace(/\\/g, "/");
    if (!rel.startsWith("../") && rel !== ".." && !path.isAbsolute(rel)) {
      normalized = rel;
    }
  }

  const base = path.posix.basename(normalized);
  if (!QUARANTINED_DOC_BASENAME.test(base)) {
    return false;
  }

  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] === "dossiers") {
      return true;
    }
    if (segments[i] === "docs" && segments[i + 1] === "specs") {
      return true;
    }
  }
  return false;
}

export function evaluateRshRepoQuarantine(ctx: PreToolContext): ToolDecision | null {
  const { toolName, targetPath, repoRoot } = ctx.call;
  if (toolName && toolName !== "write_file" && toolName !== "edit_file") {
    return null;
  }
  if (isQuarantinedDocPath(targetPath, repoRoot)) {
    return {
      decision: "deny",
      reason: `Session Brain Quarantine: '${targetPath}' must remain in Session Brain and cannot be written to repo dossiers/ or docs/specs/.`,
    };
  }
  return null;
}

function isFileMutatingCall(ctx: PreToolContext): boolean {
  const { toolName, targetPath } = ctx.call;
  return (toolName === "write_file" || toolName === "edit_file") && targetPath.trim().length > 0;
}

function normalizeRelativeTargetPath(targetPath: string, repoRoot: string): string | null {
  if (!targetPath) return null;
  let normalized = targetPath.replace(/\\/g, "/").trim();
  if (!normalized) return null;
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = path.posix.normalize(normalized);

  if (repoRoot) {
    const absTarget = path.isAbsolute(normalized)
      ? path.resolve(normalized)
      : path.resolve(repoRoot, normalized);
    const rel = path.relative(path.resolve(repoRoot), absTarget).replace(/\\/g, "/");
    if (!rel.startsWith("../") && rel !== ".." && !path.isAbsolute(rel)) {
      normalized = rel;
    }
  }

  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function matchesAnyGlob(relPath: string, globs: readonly string[]): boolean {
  for (const rawGlob of globs) {
    const trimmed = rawGlob.trim();
    if (!trimmed) continue;
    const glob = new Bun.Glob(trimmed);
    if (glob.match(relPath)) {
      return true;
    }
  }
  return false;
}

export function evaluatePmAuthorityLock(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const state = readState(ctx.call.repoRoot);
  if (state.execution_posture.active_mode !== "pm") {
    return null;
  }

  const relPath = normalizeRelativeTargetPath(ctx.call.targetPath, ctx.call.repoRoot);
  if (!relPath || relPath.startsWith("../") || relPath === ".." || path.isAbsolute(relPath)) {
    return null;
  }

  if (matchesAnyGlob(relPath, PM_FORBIDDEN_GLOBS)) {
    return {
      decision: "deny",
      reason: `PM Authority Lock: mode 'pm' cannot modify '${relPath}' (issues/ and tickets/ are forbidden).`,
    };
  }
  return null;
}

export function evaluateReadOnlyModeLock(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const state = readState(ctx.call.repoRoot);
  const activeMode = state.execution_posture.active_mode;
  if (activeMode !== "researcher" && activeMode !== "adversarial-reviewer") {
    return null;
  }

  const absTarget = path.isAbsolute(ctx.call.targetPath)
    ? path.resolve(ctx.call.targetPath)
    : path.resolve(ctx.call.repoRoot, ctx.call.targetPath);
  const rel = path.relative(path.resolve(ctx.call.repoRoot), absTarget).replace(/\\/g, "/");
  if (rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) {
    return null;
  }

  if (activeMode === "researcher") {
    return {
      decision: "deny",
      reason: `Read-Only Mode Lock (researcher): '${rel}' is inside repoRoot; researcher may only write to Session Brain.`,
    };
  }

  if (matchesAnyGlob(rel, ADVERSARIAL_REVIEW_ALLOWED_GLOBS)) {
    return null;
  }

  return {
    decision: "deny",
    reason: `Read-Only Mode Lock (adversarial-reviewer): '${rel}' is forbidden; only '.scratch/**/review.md' is writable.`,
  };
}

export function evaluateControllerLockout(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const state = readState(ctx.call.repoRoot);
  const { active_mode, active_leases } = state.execution_posture;
  if (active_mode === "standard") {
    return null;
  }

  const relPath = normalizeRelativeTargetPath(ctx.call.targetPath, ctx.call.repoRoot);
  if (!relPath || !matchesAnyGlob(relPath, CONTROLLER_PROTECTED_GLOBS)) {
    return null;
  }

  const hasValidLease = active_leases.some(
    (lease) => !isLeaseExpired(lease) && matchesAnyGlob(relPath, lease.scope_paths),
  );
  if (hasValidLease) {
    return null;
  }

  return {
    decision: "deny",
    reason: `Controller Lockout (${active_mode}): '${relPath}' requires an active, unexpired ExecutionLease matching scope_paths.`,
  };
}

export function evaluateOneWayDoor(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const state = readState(ctx.call.repoRoot);
  const { active_mode, active_leases } = state.execution_posture;
  if (active_mode === "standard") {
    return null;
  }

  const relPath = normalizeRelativeTargetPath(ctx.call.targetPath, ctx.call.repoRoot);
  if (!relPath || !matchesAnyGlob(relPath, ONE_WAY_DOOR_GLOBS)) {
    return null;
  }

  const hasApprovedLease = active_leases.some(
    (lease) =>
      !isLeaseExpired(lease) &&
      matchesAnyGlob(relPath, lease.scope_paths) &&
      Array.isArray(lease.approved_one_way_doors) &&
      matchesAnyGlob(relPath, lease.approved_one_way_doors),
  );
  if (hasApprovedLease) {
    return null;
  }

  return {
    decision: "deny",
    reason: `One-Way Door Guard: '${relPath}' requires an active ExecutionLease with matching approved_one_way_doors.`,
  };
}

export function evaluateTestsE2eLock(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const state = readState(ctx.call.repoRoot);
  const relPath = normalizeRelativeTargetPath(ctx.call.targetPath, ctx.call.repoRoot);
  if (!relPath || (relPath !== "tests/e2e" && !relPath.startsWith("tests/e2e/"))) {
    return null;
  }

  const nowMs = Date.now();
  const { active_mode, active_leases } = state.execution_posture;
  const hasImplementerMode =
    active_mode === "implementer" || active_mode === "patch-subagent";
  const hasImplementerLease = active_leases.some(
    (lease) =>
      !isLeaseExpired(lease, nowMs) &&
      (lease.role === "implementer" || lease.role === "patch-subagent"),
  );

  if (hasImplementerMode || hasImplementerLease) {
    return {
      decision: "deny",
      reason: `E2E Test Lockout: '${relPath}' cannot be modified by implementer or patch-subagent (reserved for planner/architect).`,
    };
  }
  return null;
}

export function evaluateTddPhaseLock(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const state = readState(ctx.call.repoRoot);
  const relPath = normalizeRelativeTargetPath(ctx.call.targetPath, ctx.call.repoRoot);
  if (!relPath) {
    return null;
  }

  const nowMs = Date.now();
  const phasedLeases = state.execution_posture.active_leases.filter(
    (lease) => !isLeaseExpired(lease, nowMs) && lease.tdd_phase !== undefined,
  );
  if (phasedLeases.length === 0) {
    return null;
  }

  const activeLease =
    phasedLeases.find((lease) => matchesAnyGlob(relPath, lease.scope_paths)) ?? phasedLeases[0]!;
  const phase = activeLease.tdd_phase!;
  const isTestFile = matchesAnyGlob(relPath, PROJECT_TEST_GLOBS);

  if (phase === "RED") {
    const isProductionPath = matchesAnyGlob(relPath, CONTROLLER_PROTECTED_GLOBS) && !isTestFile;
    if (isProductionPath) {
      return {
        decision: "deny",
        reason: `TDD RED Phase Lock: '${relPath}' is a production path and cannot be modified while lease '${activeLease.ticket_id}' is in RED phase.`,
      };
    }
    return null;
  }

  if (phase === "GREEN") {
    if (isTestFile) {
      const absTargetPath = path.isAbsolute(ctx.call.targetPath)
        ? path.resolve(ctx.call.targetPath)
        : path.resolve(ctx.call.repoRoot, relPath);
      if (fs.existsSync(absTargetPath)) {
        return {
          decision: "deny",
          reason: `TDD GREEN Phase Lock: existing test file '${relPath}' cannot be modified while lease '${activeLease.ticket_id}' is in GREEN phase.`,
        };
      }
      if (!matchesAnyGlob(relPath, activeLease.scope_paths)) {
        return {
          decision: "deny",
          reason: `TDD GREEN Phase Lock: new test file '${relPath}' is outside active lease scope_paths for '${activeLease.ticket_id}'.`,
        };
      }
    }
    return null;
  }

  // REFACTOR: existing unit/integration tests unlocked (tests/e2e/** remains locked by evaluateTestsE2eLock)
  return null;
}

export const DEFAULT_PRE_TOOL_EVALUATORS: readonly PreToolEvaluator[] = [
  evaluateDestructiveCommand,
  evaluateMarkdownExfiltration,
  evaluateRshRepoQuarantine,
  evaluatePmAuthorityLock,
  evaluateReadOnlyModeLock,
  evaluateControllerLockout,
  evaluateOneWayDoor,
  evaluateTestsE2eLock,
  evaluateTddPhaseLock,
];

export function evaluatePreTool(
  ctx: PreToolContext,
  evaluators: readonly PreToolEvaluator[] = DEFAULT_PRE_TOOL_EVALUATORS,
): { readonly decision: ToolDecision; readonly evaluator?: string } {
  for (const evaluator of evaluators) {
    const result = evaluator(ctx);
    if (result && result.decision === "deny") {
      return {
        decision: result,
        evaluator: evaluator.name || undefined,
      };
    }
  }
  return { decision: { decision: "allow" } };
}

function collectMarkdownFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const results: string[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(fullPath);
    }
  }
  return results;
}

export function runLocalValidate(repoRoot: string, targetDir?: string): CliEnvelope<LocalValidateData> {
  const root = normalizeRepoRoot(repoRoot) || findRepoRoot();
  const scanRoot = targetDir ? path.resolve(root, targetDir) : root;
  const errors: CliError[] = [];
  const warnings: string[] = [];
  let checkedFiles = 0;

  // 1. Check .agents/state.json if present
  const statePath = resolveStatePath(root);
  if (fs.existsSync(statePath)) {
    checkedFiles += 1;
    try {
      readState(root);
    } catch (err) {
      if (err instanceof CliCodedError) {
        errors.push({ code: err.code, message: err.message, path: err.path });
      } else {
        errors.push({
          code: ERROR_CODES.E_STATE_CORRUPT,
          message: err instanceof Error ? err.message : String(err),
          path: ".agents/state.json",
        });
      }
    }
  }

  // 2 & 3. Scan dossiers/ and docs/specs/ for quarantined files & valid frontmatter
  const scanDirs = [path.join(scanRoot, "dossiers"), path.join(scanRoot, "docs", "specs")];
  for (const dir of scanDirs) {
    const files = collectMarkdownFiles(dir);
    for (const filePath of files) {
      checkedFiles += 1;
      const relPath = path.relative(root, filePath).replace(/\\/g, "/");
      const base = path.basename(filePath);

      if (QUARANTINED_DOC_BASENAME.test(base)) {
        errors.push({
          code: ERROR_CODES.E_VALIDATION,
          message: `Quarantined Session Brain document '${base}' must not be committed in '${relPath}'`,
          path: relPath,
        });
      }

      try {
        const raw = fs.readFileSync(filePath, "utf-8");
        if (raw.startsWith("---\n") || raw.startsWith("---\r\n") || raw.startsWith("\uFEFF---\n") || raw.startsWith("\uFEFF---\r\n")) {
          parseFrontmatter(raw);
        }
      } catch (err) {
        errors.push({
          code: err instanceof CliCodedError ? err.code : ERROR_CODES.E_YAML_PARSE,
          message: err instanceof Error ? err.message : String(err),
          path: relPath,
        });
      }
    }
  }

  const data: LocalValidateData = {
    valid: errors.length === 0,
    checked_files: checkedFiles,
    errors,
    warnings,
  };

  return errors.length === 0
    ? okEnvelope("sdd validate", data)
    : errorEnvelope("sdd validate", 1, errors, data);
}

export function runPostTool(input: unknown, repoRoot: string): CliEnvelope<PostToolSyncData> {
  const root = normalizeRepoRoot(repoRoot) || findRepoRoot();
  const notes: string[] = [];

  if (fs.existsSync(resolveStatePath(root))) {
    readState(root);
    notes.push("Verified .agents/state.json");
  } else {
    notes.push("No .agents/state.json present; baseline post-tool no-op");
  }

  if (isPlainObject(input)) {
    const hasOutput =
      isPlainObject(input.tool_output) || isPlainObject(input.toolResult);
    notes.push(hasOutput ? "Processed tool output payload" : "No object tool_output/toolResult in payload");
  }

  return okEnvelope("sdd guard post-tool", {
    synced: true,
    state_updated: false,
    notes,
  });
}

function parseValidateArgs(args: readonly string[]): { targetPath?: string } {
  let targetPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      i += 1;
      continue;
    } else if (token === "--path") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --path", { exitCode: 2 });
      }
      targetPath = next;
      i += 1;
    } else if (token.startsWith("--path=")) {
      const val = token.slice("--path=".length);
      if (!val) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --path", { exitCode: 2 });
      }
      targetPath = val;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for validate: ${token}`, {
        exitCode: 2,
      });
    }
  }
  return { targetPath };
}

function assertNoUnknownFlags(args: readonly string[], subcommand: string): void {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") continue;
    if (token === "--repo-root") {
      i += 1;
      continue;
    }
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for ${subcommand}: ${token}`, {
      exitCode: 2,
    });
  }
}

function splitCsvGlobs(raw: string, flagName: string): string[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Empty glob list for ${flagName}`, { exitCode: 2 });
  }
  return parts;
}

function readFlagValue(
  args: readonly string[],
  index: number,
  flagName: string,
): { readonly value: string; readonly nextIndex: number } {
  const token = args[index]!;
  if (token.startsWith(`${flagName}=`)) {
    const val = token.slice(flagName.length + 1);
    if (!val) {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flagName}`, { exitCode: 2 });
    }
    return { value: val, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("--")) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flagName}`, { exitCode: 2 });
  }
  return { value: next, nextIndex: index + 1 };
}

function parseLeaseGrantArgs(args: readonly string[]): {
  readonly role: LeaseRole;
  readonly ticket: string;
  readonly scope: string[];
  readonly ttlSeconds: number;
  readonly oneWayDoors: string[];
} {
  let roleRaw: string | undefined;
  let ticket: string | undefined;
  let scopeRaw: string | undefined;
  let ttlRaw: string | undefined;
  let oneWayDoorRaw: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--role" || token.startsWith("--role=")) {
      const res = readFlagValue(args, i, "--role");
      roleRaw = res.value;
      i = res.nextIndex;
    } else if (token === "--ticket" || token.startsWith("--ticket=")) {
      const res = readFlagValue(args, i, "--ticket");
      ticket = res.value;
      i = res.nextIndex;
    } else if (token === "--scope" || token.startsWith("--scope=")) {
      const res = readFlagValue(args, i, "--scope");
      scopeRaw = res.value;
      i = res.nextIndex;
    } else if (token === "--ttl" || token.startsWith("--ttl=")) {
      const res = readFlagValue(args, i, "--ttl");
      ttlRaw = res.value;
      i = res.nextIndex;
    } else if (token === "--one-way-door" || token.startsWith("--one-way-door=")) {
      const res = readFlagValue(args, i, "--one-way-door");
      oneWayDoorRaw = res.value;
      i = res.nextIndex;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for lease grant: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (!isLeaseRole(roleRaw)) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Invalid or missing --role (expected 'implementer' or 'patch-subagent')`,
      { exitCode: 2 },
    );
  }
  if (!ticket || ticket.trim().length === 0) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --ticket <id>", { exitCode: 2 });
  }
  if (!scopeRaw) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --scope <glob,...>", {
      exitCode: 2,
    });
  }

  let ttlSeconds = DEFAULT_LEASE_TTL_SECONDS;
  if (ttlRaw !== undefined) {
    const parsed = Number(ttlRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new CliCodedError(
        ERROR_CODES.E_USAGE,
        `Invalid --ttl '${ttlRaw}': must be a positive number of seconds`,
        { exitCode: 2 },
      );
    }
    ttlSeconds = parsed;
  }

  return {
    role: roleRaw,
    ticket: ticket.trim(),
    scope: splitCsvGlobs(scopeRaw, "--scope"),
    ttlSeconds,
    oneWayDoors: oneWayDoorRaw ? splitCsvGlobs(oneWayDoorRaw, "--one-way-door") : [],
  };
}

function parseLeaseRevokeArgs(args: readonly string[]): {
  readonly ticket?: string;
  readonly all: boolean;
} {
  let ticket: string | undefined;
  let all = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--all") {
      all = true;
    } else if (token === "--ticket" || token.startsWith("--ticket=")) {
      const res = readFlagValue(args, i, "--ticket");
      ticket = res.value.trim();
      i = res.nextIndex;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for lease revoke: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (all && ticket) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "Cannot specify both --ticket and --all for lease revoke",
      { exitCode: 2 },
    );
  }
  if (!all && (!ticket || ticket.length === 0)) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "lease revoke requires either --ticket <id> or --all",
      { exitCode: 2 },
    );
  }

  return { ticket, all };
}

function parseLeaseSetPhaseArgs(args: readonly string[]): {
  readonly leaseId: string;
  readonly phase: TddPhase;
  readonly skipRedCheck: boolean;
} {
  let leaseId: string | undefined;
  let phaseRaw: string | undefined;
  let skipRedCheck = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--lease" || token.startsWith("--lease=")) {
      const res = readFlagValue(args, i, "--lease");
      leaseId = res.value.trim();
      i = res.nextIndex;
    } else if (token === "--phase" || token.startsWith("--phase=")) {
      const res = readFlagValue(args, i, "--phase");
      phaseRaw = res.value.trim();
      i = res.nextIndex;
    } else if (token === "--skip-red-check") {
      skipRedCheck = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for lease set-phase: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (!leaseId || leaseId.length === 0) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --lease <id>", {
      exitCode: 2,
    });
  }
  if (!isTddPhase(phaseRaw)) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Invalid or missing --phase (expected ${VALID_TDD_PHASES.join("|")})`,
      { exitCode: 2 },
    );
  }

  return { leaseId, phase: phaseRaw, skipRedCheck };
}

function parseModeSetArgs(args: readonly string[]): { readonly mode: ActiveMode } {
  const positionals: string[] = [];
  for (const token of args) {
    if (token.startsWith("--")) {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for mode set: ${token}`, {
        exitCode: 2,
      });
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `mode set requires exactly 1 <mode> argument (${VALID_ACTIVE_MODES.join("|")})`,
      { exitCode: 2 },
    );
  }
  const mode = positionals[0]!;
  if (!isActiveMode(mode)) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Invalid mode '${mode}'. Valid modes: ${VALID_ACTIVE_MODES.join(", ")}`,
      { exitCode: 2 },
    );
  }
  return { mode };
}

function runLeaseGrant(repoRoot: string, args: readonly string[]): CliEnvelope<LeaseGrantData> {
  const parsed = parseLeaseGrantArgs(args);
  const nowMs = Date.now();
  const lease: ExecutionLease = {
    role: parsed.role,
    ticket_id: parsed.ticket,
    scope_paths: parsed.scope,
    granted_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + parsed.ttlSeconds * 1000).toISOString(),
    ...(parsed.oneWayDoors.length > 0 ? { approved_one_way_doors: parsed.oneWayDoors } : {}),
  };

  let prunedCount = 0;
  const nextState = mutateState(repoRoot, (current) => {
    const pruned = pruneExpiredLeases(current.execution_posture.active_leases, nowMs);
    prunedCount = pruned.prunedCount;
    return {
      ...current,
      execution_posture: {
        ...current.execution_posture,
        active_leases: [...pruned.active, lease],
      },
    };
  });

  return okEnvelope<LeaseGrantData>("sdd lease grant", {
    lease,
    pruned_count: prunedCount,
    active_leases: nextState.execution_posture.active_leases,
  });
}

function runLeaseRevoke(repoRoot: string, args: readonly string[]): CliEnvelope<LeaseRevokeData> {
  const parsed = parseLeaseRevokeArgs(args);
  const nowMs = Date.now();
  let prunedCount = 0;
  let revokedCount = 0;

  const nextState = mutateState(repoRoot, (current) => {
    const pruned = pruneExpiredLeases(current.execution_posture.active_leases, nowMs);
    prunedCount = pruned.prunedCount;
    const remaining = parsed.all
      ? []
      : pruned.active.filter((lease) => lease.ticket_id !== parsed.ticket);
    revokedCount = pruned.active.length - remaining.length;
    return {
      ...current,
      execution_posture: {
        ...current.execution_posture,
        active_leases: remaining,
      },
    };
  });

  return okEnvelope<LeaseRevokeData>("sdd lease revoke", {
    revoked_count: revokedCount,
    pruned_count: prunedCount,
    active_leases: nextState.execution_posture.active_leases,
  });
}

function runLeaseList(repoRoot: string, args: readonly string[]): CliEnvelope<LeaseListData> {
  assertNoUnknownFlags(args, "lease list");
  const state = readState(repoRoot);
  const nowMs = Date.now();
  const entries: LeaseListEntry[] = state.execution_posture.active_leases.map((lease) => ({
    ...lease,
    expired: isLeaseExpired(lease, nowMs),
  }));

  return okEnvelope<LeaseListData>("sdd lease list", {
    active_mode: state.execution_posture.active_mode,
    active_leases: entries,
  });
}

export async function runLeaseSetPhase(
  repoRoot: string,
  args: readonly string[],
  runner: CommandRunner = createBunCommandRunner(),
): Promise<CliEnvelope<LeaseSetPhaseData>> {
  const parsed = parseLeaseSetPhaseArgs(args);
  const nowMs = Date.now();
  const current = readState(repoRoot);
  const { active } = pruneExpiredLeases(current.execution_posture.active_leases, nowMs);
  const targetLease = active.find((lease) => lease.ticket_id === parsed.leaseId);

  if (!targetLease) {
    return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `No active, unexpired ExecutionLease found for ticket '${parsed.leaseId}'`,
      },
    ]);
  }

  const previousPhase = targetLease.tdd_phase;
  const requiresRedCheck =
    previousPhase === "RED" && parsed.phase === "GREEN" && !parsed.skipRedCheck;

  if (requiresRedCheck) {
    const ticketId = targetLease.ticket_id.trim();
    if (!ticketId) {
      return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
        {
          code: ERROR_CODES.E_VALIDATION,
          message: "Active ExecutionLease is missing ticket_id required for telemetry RED verification",
        },
      ]);
    }

    const cmdResult = await runner.run(
      ["mise", "x", "bun", "--", "bun", ".agents/scripts/exec/cli.ts", "telemetry", "--ticket", ticketId, "--json"],
      repoRoot,
    );

    if (cmdResult.exitCode !== 0) {
      return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
        {
          code: ERROR_CODES.E_VALIDATION,
          message: `RED telemetry check failed (exit ${cmdResult.exitCode}): ${cmdResult.stderr.trim() || cmdResult.stdout.trim() || "unknown error"}`,
        },
      ]);
    }

    let parsedEnvelope: unknown;
    try {
      parsedEnvelope = JSON.parse(cmdResult.stdout);
    } catch (err) {
      return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
        {
          code: ERROR_CODES.E_VALIDATION,
          message: `Invalid JSON from telemetry command: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
    }

    if (
      !isPlainObject(parsedEnvelope) ||
      parsedEnvelope.ok !== true ||
      !isPlainObject(parsedEnvelope.data) ||
      !Array.isArray(parsedEnvelope.data.red_evidence)
    ) {
      return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
        {
          code: ERROR_CODES.E_VALIDATION,
          message: "Unexpected telemetry response envelope: missing data.red_evidence array",
        },
      ]);
    }

    if (parsedEnvelope.data.red_evidence.length === 0) {
      return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
        {
          code: ERROR_CODES.E_VALIDATION,
          message: `Cannot transition '${ticketId}' from RED to GREEN: no RedEvidenceEntry found in telemetry`,
        },
      ]);
    }
  }

  let prunedCount = 0;
  let updatedLease: ExecutionLease | undefined;

  mutateState(repoRoot, (latest) => {
    const pruned = pruneExpiredLeases(latest.execution_posture.active_leases, Date.now());
    prunedCount = pruned.prunedCount;
    const nextLeases = pruned.active.map((lease) => {
      if (lease.ticket_id === parsed.leaseId) {
        updatedLease = { ...lease, tdd_phase: parsed.phase };
        return updatedLease;
      }
      return lease;
    });
    return {
      ...latest,
      execution_posture: {
        ...latest.execution_posture,
        active_leases: nextLeases,
      },
    };
  });

  if (!updatedLease) {
    return errorEnvelope<LeaseSetPhaseData>("sdd lease set-phase", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `ExecutionLease '${parsed.leaseId}' expired or was removed before phase update`,
      },
    ]);
  }

  return okEnvelope<LeaseSetPhaseData>("sdd lease set-phase", {
    ticket_id: parsed.leaseId,
    ...(previousPhase !== undefined ? { previous_phase: previousPhase } : {}),
    tdd_phase: parsed.phase,
    pruned_count: prunedCount,
    red_check_skipped: parsed.skipRedCheck,
    lease: updatedLease,
  });
}

function runModeSet(repoRoot: string, args: readonly string[]): CliEnvelope<ModeSetData> {
  const { mode } = parseModeSetArgs(args);
  let previousMode: ActiveMode = "standard";

  mutateState(repoRoot, (current) => {
    previousMode = current.execution_posture.active_mode;
    return {
      ...current,
      execution_posture: {
        ...current.execution_posture,
        active_mode: mode,
      },
    };
  });

  return okEnvelope<ModeSetData>("sdd mode set", {
    previous_mode: previousMode,
    active_mode: mode,
  });
}

function runModeGet(repoRoot: string, args: readonly string[]): CliEnvelope<ModeGetData> {
  assertNoUnknownFlags(args, "mode get");
  const state = readState(repoRoot);
  return okEnvelope<ModeGetData>("sdd mode get", {
    active_mode: state.execution_posture.active_mode,
    active_leases_count: state.execution_posture.active_leases.length,
  });
}

async function readStdinText(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: sdd <subcommand> [options] [--json] [--repo-root <path>]",
      "",
      "Subcommands:",
      "  guard pre-tool     Evaluate Antigravity PreToolUse hook payload from stdin",
      "  guard post-tool    Evaluate Antigravity PostToolUse hook payload from stdin",
      "  lease grant        Grant a time-bounded ExecutionLease",
      "  lease revoke       Revoke ExecutionLease(s) by --ticket or --all",
      "  lease list         List active_mode and active_leases",
      "  lease set-phase    Set tdd_phase (RED|GREEN|REFACTOR) on an active lease",
      "  mode set <mode>    Set execution_posture.active_mode",
      "  mode get           Get execution_posture.active_mode and lease count",
      "  validate           Validate target-repo .agents/state.json and dossiers/docs/specs",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  let globals;
  try {
    globals = parseGlobalCliArgs(rawArgs);
  } catch (err) {
    if (err instanceof CliCodedError) {
      const env = errorEnvelope("sdd", err.exitCode, [{ code: err.code, message: err.message }]);
      process.stdout.write(`${JSON.stringify(env)}\n`);
      process.exit(err.exitCode);
    }
    throw err;
  }

  if (globals.help && !globals.json) {
    printUsage();
    process.exit(0);
  }

  const [sub1, sub2, ...rest] = globals.args;

  // Hook Mode for `guard pre-tool` (default without --json)
  if (sub1 === "guard" && sub2 === "pre-tool" && !globals.json) {
    try {
      assertNoUnknownFlags(rest, "guard pre-tool");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${msg}\n`);
      process.exit(2);
    }

    const raw = await readStdinText();
    let payload: unknown = null;
    if (raw.trim().length > 0) {
      try {
        payload = JSON.parse(raw);
      } catch {
        // Fail open on malformed stdin in hook mode
        process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
        process.exit(0);
      }
    } else {
      // Fail open on empty stdin in hook mode
      process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
      process.exit(0);
    }

    const call = normalizePreToolPayload(payload, globals.repoRoot);
    const ctx: PreToolContext = {
      call,
      statePath: resolveStatePath(call.repoRoot),
    };
    try {
      const result = evaluatePreTool(ctx);
      process.stdout.write(`${JSON.stringify(result.decision)}\n`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    }
    process.exit(0);
  }

  const cliCommandName =
    (sub1 === "guard" || sub1 === "lease" || sub1 === "mode") && sub2
      ? `sdd ${sub1} ${sub2}`
      : sub1
        ? `sdd ${sub1}`
        : "sdd";

  // Envelope Mode via runCli
  await runCli<
    | GuardDecisionData
    | PostToolSyncData
    | LocalValidateData
    | LeaseGrantData
    | LeaseRevokeData
    | LeaseListData
    | LeaseSetPhaseData
    | ModeSetData
    | ModeGetData
  >(
    cliCommandName,
    async (args) => {
    const g = parseGlobalCliArgs(args);
    const [c1, c2, ...tail] = g.args;
    const repoRoot = g.repoRoot ? normalizeRepoRoot(g.repoRoot) : findRepoRoot();

    if (c1 === "guard" && c2 === "pre-tool") {
      assertNoUnknownFlags(tail, "guard pre-tool");
      const raw = await readStdinText();
      if (raw.trim().length === 0) {
        return okEnvelope<GuardDecisionData>("sdd guard pre-tool", { decision: "allow" });
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch (err) {
        throw new CliCodedError(
          ERROR_CODES.E_INVALID_JSON,
          `Invalid JSON on stdin: ${err instanceof Error ? err.message : String(err)}`,
          { exitCode: 2 },
        );
      }
      const call = normalizePreToolPayload(payload, repoRoot);
      const ctx: PreToolContext = {
        call,
        statePath: resolveStatePath(call.repoRoot),
      };
      const result = evaluatePreTool(ctx);
      if (result.decision.decision === "deny") {
        return errorEnvelope<GuardDecisionData>(
          "sdd guard pre-tool",
          1,
          [
            {
              code: ERROR_CODES.E_GUARD_DENY,
              message: result.decision.reason ?? "Denied by pre-tool guard",
            },
          ],
          {
            decision: "deny",
            reason: result.decision.reason,
            evaluator: result.evaluator,
          },
        );
      }
      return okEnvelope<GuardDecisionData>("sdd guard pre-tool", { decision: "allow" });
    }

    if (c1 === "guard" && c2 === "post-tool") {
      assertNoUnknownFlags(tail, "guard post-tool");
      const raw = await readStdinText();
      let payload: unknown = null;
      if (raw.trim().length > 0) {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = null;
        }
      }
      return runPostTool(payload, repoRoot);
    }

    if (c1 === "lease" && c2 === "grant") {
      return runLeaseGrant(repoRoot, tail);
    }

    if (c1 === "lease" && c2 === "revoke") {
      return runLeaseRevoke(repoRoot, tail);
    }

    if (c1 === "lease" && c2 === "list") {
      return runLeaseList(repoRoot, tail);
    }

    if (c1 === "lease" && c2 === "set-phase") {
      return runLeaseSetPhase(repoRoot, tail);
    }

    if (c1 === "mode" && c2 === "set") {
      return runModeSet(repoRoot, tail);
    }

    if (c1 === "mode" && c2 === "get") {
      return runModeGet(repoRoot, tail);
    }

    if (c1 === "validate") {
      const validateTail = c2 ? [c2, ...tail] : tail;
      const { targetPath } = parseValidateArgs(validateTail);
      return runLocalValidate(repoRoot, targetPath);
    }

    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Unknown subcommand: ${[c1, c2].filter(Boolean).join(" ") || "(none)"}`,
      { exitCode: 2 },
    );
  });
}

if (import.meta.main) {
  await main();
}
