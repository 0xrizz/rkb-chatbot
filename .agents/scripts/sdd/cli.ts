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

export interface FrontierTicketSummary {
  readonly id: string;
  readonly path: string;
  readonly dir_type: "issues" | "tickets";
  readonly ticket_role?: string;
  readonly status: string;
  readonly title: string;
  readonly blocked_by: readonly string[];
  readonly scope_paths: readonly string[];
  readonly missing_blockers?: readonly string[];
}

export interface FrontierData {
  readonly feature: string;
  readonly active_phase: "architecture" | "implementation" | "complete";
  readonly total_count: number;
  readonly resolved_count: number;
  readonly is_complete: boolean;
  readonly phase_gate_notice?: string;
  readonly role_counts: {
    readonly architecture: number;
    readonly research: number;
    readonly implementation: number;
  };
  readonly startable_tickets: readonly FrontierTicketSummary[];
  readonly blocked_tickets: readonly FrontierTicketSummary[];
  readonly next_steps?: readonly string[];
}

export type VersionBump = "patch" | "minor" | "major";

export interface ReopenData {
  readonly feature: string;
  readonly source: string;
  readonly draft_path: string;
  readonly base_version: string;
  readonly base_sha256: string;
  readonly target_version: string;
  readonly bump: VersionBump;
  readonly next_steps?: readonly string[];
}

export interface GraduateData {
  readonly feature: string;
  readonly destination: string;
  readonly version: string;
  readonly verified_commit: string;
  readonly dossiers_copied: number;
  readonly archive_dir: string;
  readonly pruned: string;
  readonly previous_version?: string;
  readonly previous_spec_archive?: string;
  readonly next_steps?: readonly string[];
}

export interface AbortData {
  readonly feature: string;
  readonly archive_dir: string;
  readonly manifest_path: string;
  readonly reason: string;
  readonly pruned: string;
  readonly next_steps?: readonly string[];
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
  "hermes/tests/**/test_*.py",
  "hermes/tests/**/*_test.py",
];

const PM_FORBIDDEN_GLOBS: readonly string[] = [
  "issues/**",
  "tickets/**",
  ".scratch/**/issues/**",
  ".scratch/**/tickets/**",
];

const ADVERSARIAL_REVIEW_ALLOWED_GLOBS: readonly string[] = [".scratch/**/review.md"];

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
    if (fs.existsSync(path.join(current, ".agents")) || fs.existsSync(path.join(current, ".git"))) {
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
    (typeof payload.tool_name === "string" && payload.tool_name.trim()
      ? payload.tool_name
      : undefined) ??
    (typeof payload.toolName === "string" && payload.toolName.trim()
      ? payload.toolName
      : undefined) ??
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
      reason:
        "Security Gate Violation: Suspected markdown image ping exfiltration pattern detected.",
    };
  }
  return null;
}

export function validateFeatureSlug(slug: string): string {
  const trimmed = slug.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `Invalid feature slug '${slug}': must be non-empty and must not be '.', or contain NUL, '/', '\\', or '..'`,
      { exitCode: 2 },
    );
  }
  return trimmed;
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
    if (segments[i] === "dossiers" || segments[i] === ".scratch") {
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
      reason: `Session Brain Quarantine: '${targetPath}' must remain in Session Brain and cannot be written to repo .scratch/, dossiers/, or docs/specs/.`,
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
  const hasImplementerMode = active_mode === "implementer" || active_mode === "patch-subagent";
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
          reason: `TDD GREEN Phase Lock: existing test file '${relPath}' cannot be modified while lease '${activeLease.ticket_id}' is in GREEN phase. Wait until REFACTOR phase (sdd lease set-phase --lease ${activeLease.ticket_id} --phase REFACTOR) to modify existing tests.`,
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

export function evaluateHarnessScriptsQuarantine(ctx: PreToolContext): ToolDecision | null {
  if (!isFileMutatingCall(ctx)) {
    return null;
  }
  const override = (process.env.OVERRIDE_HARNESS_QUARANTINE ?? "").trim().toLowerCase();
  if (override === "1" || override === "true" || override === "yes") {
    return null;
  }

  const relPath = normalizeRelativeTargetPath(ctx.call.targetPath, ctx.call.repoRoot);
  if (!relPath || relPath.startsWith("../") || relPath === ".." || path.isAbsolute(relPath)) {
    return null;
  }

  if (relPath === ".agents/scripts" || relPath.startsWith(".agents/scripts/")) {
    const mod = relPath.split("/")[2] ?? "<module>";
    return {
      decision: "deny",
      reason:
        `Harness Quarantine: '${relPath}' is managed by zerog-kit and cannot be edited directly here (set OVERRIDE_HARNESS_QUARANTINE=1 only for approved emergency overrides). ` +
        `Instead, escalate this issue to the zerog-kit workspace (/home/rizz/Documents/antigravity/zerog-kit) by opening a new conversation via Antigravity ConversationService ` +
        `(POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation with x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN) ` +
        `to file an atomic component issue for 'scripts/${mod}' targeting 'rkb-chatbot' with the failing command, error output, and affected file.`,
    };
  }
  return null;
}

export const DEFAULT_PRE_TOOL_EVALUATORS: readonly PreToolEvaluator[] = [
  evaluateDestructiveCommand,
  evaluateMarkdownExfiltration,
  evaluateRshRepoQuarantine,
  evaluateHarnessScriptsQuarantine,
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

function collectMarkdownFiles(dirPath: string, visited: Set<string> = new Set()): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  let realDir: string;
  try {
    realDir = fs.realpathSync(dirPath);
  } catch {
    return [];
  }
  if (visited.has(realDir)) {
    return [];
  }
  visited.add(realDir);

  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath, visited));
    } else if (stat.isFile() && entry.name.endsWith(".md")) {
      results.push(fullPath);
    }
  }
  return results;
}

const GHERKIN_SCENARIO_PATTERN = /(?:^|\n)\s*(?:#{1,6}\s+)?(?:Scenario(?:\s+Outline)?):/i;

function hasNonEmptyStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === "string" && v.trim().length > 0)
  );
}

function validateInvSdd06File(
  relPath: string,
  dirType: "issues" | "tickets",
  frontmatter: Record<string, unknown>,
  body: string,
): CliError[] {
  const errors: CliError[] = [];
  const role = frontmatter.ticket_role;

  if (dirType === "issues") {
    if (role !== "architecture" && role !== "research") {
      errors.push({
        code: ERROR_CODES.E_VALIDATION,
        message: `INV-SDD-06: '${relPath}' in issues/ must declare ticket_role 'architecture' or 'research'`,
        path: relPath,
      });
    }
    if (
      frontmatter.verification_command !== undefined &&
      frontmatter.verification_command !== null &&
      String(frontmatter.verification_command).trim() !== ""
    ) {
      errors.push({
        code: ERROR_CODES.E_VALIDATION,
        message: `INV-SDD-06: verification_command is strictly forbidden in issues/ ('${relPath}')`,
        path: relPath,
      });
    }
    if (
      frontmatter.status === "resolved" &&
      !hasNonEmptyStringArray(frontmatter.approved_dossiers)
    ) {
      errors.push({
        code: ERROR_CODES.E_VALIDATION,
        message: `INV-SDD-06: resolved issue '${relPath}' must declare non-empty approved_dossiers`,
        path: relPath,
      });
    }
    return errors;
  }

  if (role !== "implementation") {
    errors.push({
      code: ERROR_CODES.E_VALIDATION,
      message: `INV-SDD-06: '${relPath}' in tickets/ must declare ticket_role 'implementation'`,
      path: relPath,
    });
  }
  if (!hasNonEmptyStringArray(frontmatter.scope_paths)) {
    errors.push({
      code: ERROR_CODES.E_VALIDATION,
      message: `INV-SDD-06: implementation ticket '${relPath}' must declare non-empty scope_paths`,
      path: relPath,
    });
  }
  if (!GHERKIN_SCENARIO_PATTERN.test(body)) {
    errors.push({
      code: ERROR_CODES.E_VALIDATION,
      message: `INV-SDD-06: implementation ticket '${relPath}' body must contain at least one Gherkin Scenario: or Scenario Outline:`,
      path: relPath,
    });
  }
  return errors;
}

export function runLocalValidate(
  repoRoot: string,
  targetDir?: string,
  featureSlug?: string,
): CliEnvelope<LocalValidateData> {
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

  // 2 & 3. Scan dossiers/, docs/specs/, and .scratch/ for quarantined files, YAML frontmatter, & INV-SDD-06
  const scanDirs = [path.join(scanRoot, "dossiers"), path.join(scanRoot, "docs", "specs")];
  const scratchRoot = path.join(scanRoot, ".scratch");
  if (featureSlug) {
    const safeSlug = validateFeatureSlug(featureSlug);
    scanDirs.push(path.join(scratchRoot, safeSlug));
  } else {
    scanDirs.push(scratchRoot);
  }

  const slugItemIds = new Map<string, Map<string, string[]>>();
  const recordSlugItemId = (slug: string, id: string, relPath: string): void => {
    let byId = slugItemIds.get(slug);
    if (!byId) {
      byId = new Map<string, string[]>();
      slugItemIds.set(slug, byId);
    }
    const existing = byId.get(id);
    if (existing) {
      existing.push(relPath);
    } else {
      byId.set(id, [relPath]);
    }
  };

  for (const dir of scanDirs) {
    const files = collectMarkdownFiles(dir);
    for (const filePath of files) {
      checkedFiles += 1;
      const relPath = path.relative(root, filePath).replace(/\\/g, "/");
      const base = path.basename(filePath);
      const parentDir = path.basename(path.dirname(filePath));

      if (QUARANTINED_DOC_BASENAME.test(base)) {
        errors.push({
          code: ERROR_CODES.E_VALIDATION,
          message: `Quarantined Session Brain document '${base}' must not be committed in '${relPath}'`,
          path: relPath,
        });
      }

      try {
        const raw = fs.readFileSync(filePath, "utf-8");
        const parsed = parseFrontmatter(raw);
        if (parentDir === "issues" || parentDir === "tickets") {
          errors.push(...validateInvSdd06File(relPath, parentDir, parsed.frontmatter, parsed.body));
          const fileBase = path.basename(filePath, ".md");
          const itemId =
            typeof parsed.frontmatter.id === "string" && parsed.frontmatter.id.trim().length > 0
              ? parsed.frontmatter.id.trim()
              : fileBase;
          const match = relPath.match(/^(?:\.scratch|docs\/specs)\/([^/]+)\/(?:issues|tickets)\//);
          if (match?.[1]) {
            recordSlugItemId(match[1], itemId, relPath);
          }
        } else if (base === "spec.md" && parsed.frontmatter.status === "living") {
          if (
            typeof parsed.frontmatter.last_updated !== "string" ||
            parsed.frontmatter.last_updated.trim().length === 0
          ) {
            warnings.push(`Living spec '${relPath}' is missing 'last_updated'`);
          }
          if (
            typeof parsed.frontmatter.verified_commit !== "string" ||
            parsed.frontmatter.verified_commit.trim().length === 0
          ) {
            warnings.push(`Living spec '${relPath}' is missing 'verified_commit'`);
          }
          const specDir = path.dirname(filePath);
          for (const sub of ["issues", "tickets"] as const) {
            for (const itemPath of collectMarkdownFiles(path.join(specDir, sub))) {
              try {
                const itemParsed = parseFrontmatter(fs.readFileSync(itemPath, "utf-8"));
                if (itemParsed.frontmatter.status !== "resolved") {
                  const itemRel = path.relative(root, itemPath).replace(/\\/g, "/");
                  const itemId =
                    typeof itemParsed.frontmatter.id === "string"
                      ? itemParsed.frontmatter.id
                      : path.basename(itemPath, ".md");
                  warnings.push(
                    `Living spec '${relPath}' has sibling ${sub.slice(0, -1)} '${itemId}' (${itemRel}) with status '${String(itemParsed.frontmatter.status ?? "open")}' (expected 'resolved')`,
                  );
                }
              } catch {
                // Parse errors on the item itself are reported directly when scanning it
              }
            }
          }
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

  for (const [slug, byId] of slugItemIds.entries()) {
    for (const [id, paths] of byId.entries()) {
      if (paths.length > 1) {
        errors.push({
          code: ERROR_CODES.E_VALIDATION,
          message: `Duplicate item ID '${id}' found in feature '${slug}': ${paths.join(", ")}`,
          path: paths[0],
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
    ? okEnvelope("sdd validate", data, warnings)
    : errorEnvelope("sdd validate", 1, errors, data, warnings);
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
    const hasOutput = isPlainObject(input.tool_output) || isPlainObject(input.toolResult);
    notes.push(
      hasOutput ? "Processed tool output payload" : "No object tool_output/toolResult in payload",
    );
  }

  return okEnvelope("sdd guard post-tool", {
    synced: true,
    state_updated: false,
    notes,
  });
}

function parseValidateArgs(args: readonly string[]): {
  targetPath?: string;
  featureSlug?: string;
} {
  let targetPath: string | undefined;
  let featureSlug: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      i += 1;
      continue;
    } else if (token === "--path" || token.startsWith("--path=")) {
      const res = readFlagValue(args, i, "--path");
      targetPath = res.value;
      i = res.nextIndex;
    } else if (token === "--feature" || token.startsWith("--feature=")) {
      const res = readFlagValue(args, i, "--feature");
      featureSlug = validateFeatureSlug(res.value);
      i = res.nextIndex;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for validate: ${token}`, {
        exitCode: 2,
      });
    }
  }
  return { targetPath, featureSlug };
}

interface FrontierNode {
  readonly summary: FrontierTicketSummary;
  readonly fileBase: string;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function resolveFrontierBlocker(
  nodes: ReadonlyMap<string, FrontierNode>,
  blockerId: string,
): FrontierNode | undefined {
  const direct = nodes.get(blockerId);
  if (direct) return direct;
  for (const [id, node] of nodes.entries()) {
    if (id === blockerId || id.startsWith(`${blockerId}-`) || blockerId.startsWith(`${id}-`)) {
      return node;
    }
    const base = node.fileBase;
    if (
      base === blockerId ||
      base.startsWith(`${blockerId}-`) ||
      blockerId.startsWith(`${base}-`)
    ) {
      return node;
    }
  }
  return undefined;
}

function detectFrontierCycle(nodes: ReadonlyMap<string, FrontierNode>): string | null {
  const UNVISITED = 0;
  const VISITING = 1;
  const VISITED = 2;
  const state = new Map<string, number>();

  for (const id of nodes.keys()) {
    state.set(id, UNVISITED);
  }

  function dfs(currentId: string, stack: string[]): string | null {
    state.set(currentId, VISITING);
    stack.push(currentId);

    const node = nodes.get(currentId);
    const blockers = node?.summary.blocked_by ?? [];
    for (const blockerId of blockers) {
      const blocker = resolveFrontierBlocker(nodes, blockerId);
      if (!blocker) continue;
      const actualId = blocker.summary.id;
      const blockerState = state.get(actualId);
      if (blockerState === VISITING) {
        const cycleStart = stack.indexOf(actualId);
        const cyclePath = stack.slice(cycleStart).concat(actualId);
        return `Circular dependency detected: ${cyclePath.join(" -> ")}`;
      }
      if (blockerState === UNVISITED) {
        const found = dfs(actualId, stack);
        if (found) return found;
      }
    }

    stack.pop();
    state.set(currentId, VISITED);
    return null;
  }

  for (const id of nodes.keys()) {
    if (state.get(id) === UNVISITED) {
      const found = dfs(id, []);
      if (found) return found;
    }
  }
  return null;
}

function findMissingBlockers(
  node: FrontierNode,
  nodes: ReadonlyMap<string, FrontierNode>,
): string[] {
  const missing: string[] = [];
  for (const blockerId of node.summary.blocked_by) {
    const blocker = resolveFrontierBlocker(nodes, blockerId);
    if (!blocker || blocker.summary.status !== "resolved") {
      missing.push(blockerId);
    }
  }
  return missing;
}

function collectItemIds(dir: string): Set<string> {
  const ids = new Set<string>();
  for (const dirType of ["issues", "tickets"] as const) {
    for (const filePath of collectMarkdownFiles(path.join(dir, dirType))) {
      const fileBase = path.basename(filePath, ".md");
      let id = fileBase;
      try {
        const fm = parseFrontmatter(fs.readFileSync(filePath, "utf8")).frontmatter;
        if (typeof fm.id === "string" && fm.id.trim().length > 0) {
          id = fm.id.trim();
        }
      } catch {
        // Fall back to filename base when frontmatter cannot be parsed
      }
      ids.add(id);
    }
  }
  return ids;
}

export function runFrontier(repoRoot: string, featureSlug: string): CliEnvelope<FrontierData> {
  const slug = validateFeatureSlug(featureSlug);
  const root = normalizeRepoRoot(repoRoot) || findRepoRoot();
  const scratchDir = path.join(root, ".scratch", slug);
  const livingDir = path.join(root, "docs", "specs", slug);
  const hasScratch = fs.existsSync(scratchDir) && fs.statSync(scratchDir).isDirectory();
  const hasLiving = fs.existsSync(livingDir) && fs.statSync(livingDir).isDirectory();

  if (hasScratch && hasLiving) {
    const scratchIds = collectItemIds(scratchDir);
    const livingIds = collectItemIds(livingDir);
    const collisions = [...scratchIds].filter((id) => livingIds.has(id)).sort();
    if (collisions.length > 0) {
      return errorEnvelope<FrontierData>("sdd frontier", 1, [
        {
          code: ERROR_CODES.E_VALIDATION,
          message: `Duplicate item ID(s) across .scratch/${slug}/ and docs/specs/${slug}/: ${collisions.join(", ")}`,
          path: `.scratch/${slug}`,
          hint: `Rename or remove colliding IDs in .scratch/${slug}/ before running frontier.`,
        },
      ]);
    }
  }

  let featureDir: string;
  if (hasScratch) {
    featureDir = scratchDir;
  } else if (hasLiving) {
    featureDir = livingDir;
  } else {
    return errorEnvelope<FrontierData>("sdd frontier", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `Feature staging directory does not exist: .scratch/${slug}`,
        path: `.scratch/${slug}`,
        hint: `Run 'mise x bun -- bun .agents/scripts/sdd/cli.ts reopen --feature ${slug}' if the spec lives in docs/specs/${slug}/, or check docs/specs/${slug}/.`,
      },
    ]);
  }
  const nodesMap = new Map<string, FrontierNode>();
  const issueNodes: FrontierNode[] = [];
  const ticketNodes: FrontierNode[] = [];

  for (const dirType of ["issues", "tickets"] as const) {
    const dirPath = path.join(featureDir, dirType);
    const files = collectMarkdownFiles(dirPath).sort();
    for (const filePath of files) {
      const relPath = path.relative(root, filePath).replace(/\\/g, "/");
      let raw: string;
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch (err) {
        return errorEnvelope<FrontierData>("sdd frontier", 1, [
          {
            code: ERROR_CODES.E_IO,
            message: err instanceof Error ? err.message : String(err),
            path: relPath,
          },
        ]);
      }

      let fm: Record<string, unknown>;
      try {
        fm = parseFrontmatter(raw).frontmatter;
      } catch (err) {
        if (err instanceof CliCodedError) {
          return errorEnvelope<FrontierData>("sdd frontier", 1, [
            { code: err.code, message: err.message, path: relPath },
          ]);
        }
        throw err;
      }

      const fileBase = path.basename(filePath, ".md");
      const id = typeof fm.id === "string" && fm.id.trim().length > 0 ? fm.id.trim() : fileBase;
      const ticketRole =
        typeof fm.ticket_role === "string" && fm.ticket_role.trim().length > 0
          ? fm.ticket_role.trim()
          : undefined;
      const status =
        typeof fm.status === "string" && fm.status.trim().length > 0 ? fm.status.trim() : "open";
      const title = typeof fm.title === "string" ? fm.title.trim() : "";
      const blockedBy = readStringArray(fm.blocked_by);
      const scopePaths = readStringArray(fm.scope_paths);

      const node: FrontierNode = {
        fileBase,
        summary: {
          id,
          path: relPath,
          dir_type: dirType,
          ...(ticketRole !== undefined ? { ticket_role: ticketRole } : {}),
          status,
          title,
          blocked_by: blockedBy,
          scope_paths: scopePaths,
        },
      };

      nodesMap.set(id, node);
      if (dirType === "issues") {
        issueNodes.push(node);
      } else {
        ticketNodes.push(node);
      }
    }
  }

  const cycleError = detectFrontierCycle(nodesMap);
  if (cycleError) {
    return errorEnvelope<FrontierData>("sdd frontier", 1, [
      { code: ERROR_CODES.E_VALIDATION, message: cycleError },
    ]);
  }

  const allNodes = [...issueNodes, ...ticketNodes];
  const totalCount = allNodes.length;
  const resolvedCount = allNodes.filter((n) => n.summary.status === "resolved").length;
  const isComplete = totalCount > 0 && resolvedCount === totalCount;

  const roleCounts = {
    architecture: allNodes.filter((n) => n.summary.ticket_role === "architecture").length,
    research: allNodes.filter((n) => n.summary.ticket_role === "research").length,
    implementation: allNodes.filter((n) => n.summary.ticket_role === "implementation").length,
  };

  const unresolvedIssues = issueNodes.filter((n) => n.summary.status !== "resolved");
  const unresolvedTickets = ticketNodes.filter((n) => n.summary.status !== "resolved");

  let activePhase: "architecture" | "implementation" | "complete";
  let phaseGateNotice: string | undefined;

  if (isComplete || totalCount === 0) {
    activePhase = "complete";
  } else if (issueNodes.length > 0 && unresolvedIssues.length > 0) {
    activePhase = "architecture";
    if (ticketNodes.length > 0) {
      phaseGateNotice = "Implementation tickets held until architectural issues are resolved.";
    }
  } else if (unresolvedTickets.length > 0) {
    activePhase = "implementation";
  } else {
    activePhase = "complete";
  }

  const startableTickets: FrontierTicketSummary[] = [];
  const blockedTickets: FrontierTicketSummary[] = [];

  if (activePhase === "architecture") {
    for (const node of unresolvedIssues) {
      const missing = findMissingBlockers(node, nodesMap);
      if (missing.length === 0) {
        startableTickets.push(node.summary);
      } else {
        blockedTickets.push({ ...node.summary, missing_blockers: missing });
      }
    }

    const phaseGateReason = "phase-gate:pending-architecture-issues";
    for (const node of unresolvedTickets) {
      const missing = findMissingBlockers(node, nodesMap);
      const combinedMissing = missing.includes(phaseGateReason)
        ? missing
        : [...missing, phaseGateReason];
      blockedTickets.push({ ...node.summary, missing_blockers: combinedMissing });
    }
  } else if (activePhase === "implementation") {
    for (const node of unresolvedTickets) {
      const missing = findMissingBlockers(node, nodesMap);
      if (missing.length === 0) {
        startableTickets.push(node.summary);
      } else {
        blockedTickets.push({ ...node.summary, missing_blockers: missing });
      }
    }
  }

  const nextSteps =
    activePhase === "complete"
      ? [
          hasScratch
            ? `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature ${slug} --json`
            : `mise x bun -- bun .agents/scripts/sdd/cli.ts reopen --feature ${slug} --json`,
        ]
      : undefined;

  return okEnvelope<FrontierData>("sdd frontier", {
    feature: slug,
    active_phase: activePhase,
    total_count: totalCount,
    resolved_count: resolvedCount,
    is_complete: isComplete,
    ...(phaseGateNotice !== undefined ? { phase_gate_notice: phaseGateNotice } : {}),
    role_counts: roleCounts,
    startable_tickets: startableTickets,
    blocked_tickets: blockedTickets,
    ...(nextSteps ? { next_steps: nextSteps } : {}),
  });
}

function parseFrontierArgs(args: readonly string[]): { readonly featureSlug: string } {
  let featureSlug: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      i += 1;
      continue;
    } else if (token === "--feature" || token.startsWith("--feature=")) {
      const res = readFlagValue(args, i, "--feature");
      featureSlug = validateFeatureSlug(res.value);
      i = res.nextIndex;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for frontier: ${token}`, {
        exitCode: 2,
      });
    }
  }
  if (!featureSlug) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --feature <slug> for frontier", {
      exitCode: 2,
    });
  }
  return { featureSlug };
}

async function resolveGitHeadCommit(repoRoot: string, runner?: CommandRunner): Promise<string> {
  const activeRunner = runner ?? createBunCommandRunner();
  try {
    const res = await activeRunner.run(["git", "rev-parse", "HEAD"], repoRoot);
    if (res.exitCode === 0 && res.stdout.trim().length > 0) {
      return res.stdout.trim();
    }
  } catch {
    // Fall back to unknown if git is unavailable
  }
  return "unknown";
}

function resolveArchiveDir(repoRoot: string, featureSlug: string): string {
  const dateStr = new Date().toISOString().slice(0, 10);
  const archiveBase = path.join(repoRoot, "docs", "archive");
  const baseDir = path.join(archiveBase, `${dateStr}-${featureSlug}`);
  if (!fs.existsSync(baseDir)) {
    return baseDir;
  }
  let suffix = 2;
  while (fs.existsSync(path.join(archiveBase, `${dateStr}-${featureSlug}-${suffix}`))) {
    suffix += 1;
  }
  return path.join(archiveBase, `${dateStr}-${featureSlug}-${suffix}`);
}

function summarizeStagingTickets(stagingDir: string): {
  total: number;
  resolved: number;
  unresolved: number;
} {
  let total = 0;
  let resolved = 0;
  for (const sub of ["issues", "tickets"] as const) {
    const dir = path.join(stagingDir, sub);
    for (const filePath of collectMarkdownFiles(dir)) {
      total += 1;
      try {
        const parsed = parseFrontmatter(fs.readFileSync(filePath, "utf-8"));
        if (parsed.frontmatter.status === "resolved") {
          resolved += 1;
        }
      } catch {
        // Count unparseable files as unresolved
      }
    }
  }
  return { total, resolved, unresolved: total - resolved };
}

function countFilesRecursive(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countFilesRecursive(full);
    } else {
      count += 1;
    }
  }
  return count;
}

function computeFileSha256(filePath: string): string {
  return new Bun.CryptoHasher("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function parseVersionBump(raw: string, commandName: string): VersionBump {
  const trimmed = raw.trim();
  if (trimmed === "patch" || trimmed === "minor" || trimmed === "major") {
    return trimmed;
  }
  throw new CliCodedError(
    ERROR_CODES.E_USAGE,
    `Invalid --bump value '${raw}' for ${commandName} (expected 'patch', 'minor', or 'major')`,
    { exitCode: 2 },
  );
}

function computeNextLivingVersion(destSpecPath: string, bump: VersionBump = "patch"): string {
  if (!fs.existsSync(destSpecPath)) {
    return "1.0.0";
  }
  const stat = fs.statSync(destSpecPath);
  if (!stat.isFile()) {
    return "1.0.0";
  }
  try {
    const parsed = parseFrontmatter(fs.readFileSync(destSpecPath, "utf-8"));
    const existing = parsed.frontmatter.version;
    if (typeof existing === "string") {
      const rawParts = existing.split(".");
      if (rawParts.length === 3 && rawParts.every((p) => /^\d+$/.test(p))) {
        const [major, minor, patch] = rawParts.map(Number) as [number, number, number];
        if (bump === "major") {
          return `${major + 1}.0.0`;
        }
        if (bump === "minor") {
          return `${major}.${minor + 1}.0`;
        }
        return `${major}.${minor}.${patch + 1}`;
      }
    }
  } catch {
    // Fall back to 1.0.0 if existing spec frontmatter cannot be parsed
  }
  return "1.0.0";
}

export function runReopen(
  repoRoot: string,
  featureSlug: string,
  options?: { readonly bump?: VersionBump; readonly force?: boolean },
): CliEnvelope<ReopenData> {
  const root = normalizeRepoRoot(repoRoot) || findRepoRoot();
  const slug = validateFeatureSlug(featureSlug);
  const bump: VersionBump = options?.bump ?? "patch";
  const force = options?.force ?? false;

  const livingSpecPath = path.join(root, "docs", "specs", slug, "spec.md");
  if (!fs.existsSync(livingSpecPath) || !fs.statSync(livingSpecPath).isFile()) {
    return errorEnvelope<ReopenData>("sdd reopen", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `Living specification not found: docs/specs/${slug}/spec.md`,
        path: `docs/specs/${slug}/spec.md`,
      },
    ]);
  }

  const stagingDir = path.join(root, ".scratch", slug);
  const draftSpecPath = path.join(stagingDir, "spec.draft.md");
  if (fs.existsSync(draftSpecPath) && !force) {
    return errorEnvelope<ReopenData>("sdd reopen", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `Draft specification already exists: .scratch/${slug}/spec.draft.md`,
        path: `.scratch/${slug}/spec.draft.md`,
        hint: `Edit the existing draft or re-run with --force to overwrite it.`,
      },
    ]);
  }

  let baseSha256: string;
  let baseVersion = "1.0.0";
  let targetVersion = "1.0.0";

  try {
    baseSha256 = computeFileSha256(livingSpecPath);
    const livingRaw = fs.readFileSync(livingSpecPath, "utf-8");
    const parsedLiving = parseFrontmatter(livingRaw);
    if (
      typeof parsedLiving.frontmatter.version === "string" &&
      parsedLiving.frontmatter.version.trim().length > 0
    ) {
      baseVersion = parsedLiving.frontmatter.version.trim();
    }
    targetVersion = computeNextLivingVersion(livingSpecPath, bump);

    const draftMeta: Record<string, unknown> = {
      ...parsedLiving.frontmatter,
      status: "draft",
      version: targetVersion,
      base_version: baseVersion,
      base_sha256: baseSha256,
    };
    const draftBody = parsedLiving.body
      .replace(/^#\s+Living\s+(?:Specification|Spec):?/im, "# Draft Spec:")
      .replace(/-\s+\*\*Status\*\*:\s*living/gi, "- **Status**: draft");

    const yamlText = Bun.YAML.stringify(draftMeta, null, 2).trimEnd();
    const draftContent = `---\n${yamlText}\n---\n${draftBody.replace(/^\r?\n/, "")}`;

    fs.mkdirSync(path.join(stagingDir, "issues"), { recursive: true });
    fs.mkdirSync(path.join(stagingDir, "tickets"), { recursive: true });
    fs.mkdirSync(path.join(stagingDir, "dossiers"), { recursive: true });
    fs.writeFileSync(draftSpecPath, draftContent, "utf-8");
  } catch (err) {
    return errorEnvelope<ReopenData>("sdd reopen", 1, [
      {
        code: err instanceof CliCodedError ? err.code : ERROR_CODES.E_IO,
        message: `Failed to reopen '${slug}': ${err instanceof Error ? err.message : String(err)}`,
        path: `docs/specs/${slug}/spec.md`,
      },
    ]);
  }

  return okEnvelope<ReopenData>("sdd reopen", {
    feature: slug,
    source: path.relative(root, livingSpecPath).replace(/\\/g, "/"),
    draft_path: path.relative(root, draftSpecPath).replace(/\\/g, "/"),
    base_version: baseVersion,
    base_sha256: baseSha256,
    target_version: targetVersion,
    bump,
    next_steps: [
      `Edit .scratch/${slug}/spec.draft.md and add delta issues/tickets`,
      `mise x bun -- bun .agents/scripts/sdd/cli.ts frontier --feature ${slug} --json`,
      `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature ${slug} --bump ${bump} --json`,
    ],
  });
}

export async function runGraduate(
  repoRoot: string,
  featureSlug: string,
  runner?: CommandRunner,
  options?: { readonly bump?: VersionBump; readonly force?: boolean },
): Promise<CliEnvelope<GraduateData>> {
  const root = normalizeRepoRoot(repoRoot) || findRepoRoot();
  const slug = validateFeatureSlug(featureSlug);
  const bump: VersionBump = options?.bump ?? "patch";
  const force = options?.force ?? false;
  const stagingDir = path.join(root, ".scratch", slug);

  if (!fs.existsSync(stagingDir) || !fs.statSync(stagingDir).isDirectory()) {
    return errorEnvelope<GraduateData>("sdd graduate", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `Feature staging directory not found: .scratch/${slug}`,
        path: `.scratch/${slug}`,
      },
    ]);
  }

  const draftSpecPath = path.join(stagingDir, "spec.draft.md");
  if (!fs.existsSync(draftSpecPath) || !fs.statSync(draftSpecPath).isFile()) {
    return errorEnvelope<GraduateData>("sdd graduate", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `Missing draft specification: .scratch/${slug}/spec.draft.md`,
        path: `.scratch/${slug}/spec.draft.md`,
      },
    ]);
  }

  const validateRes = runLocalValidate(root, undefined, slug);
  if (!validateRes.ok) {
    return errorEnvelope<GraduateData>("sdd graduate", 1, validateRes.errors);
  }

  const unresolvedErrors: CliError[] = [];
  for (const sub of ["issues", "tickets"] as const) {
    const dir = path.join(stagingDir, sub);
    for (const filePath of collectMarkdownFiles(dir)) {
      const relPath = path.relative(root, filePath).replace(/\\/g, "/");
      const parsed = parseFrontmatter(fs.readFileSync(filePath, "utf-8"));
      if (parsed.frontmatter.status !== "resolved") {
        const id =
          typeof parsed.frontmatter.id === "string"
            ? parsed.frontmatter.id
            : path.basename(filePath, ".md");
        unresolvedErrors.push({
          code: ERROR_CODES.E_VALIDATION,
          message: `Cannot graduate '${slug}': ${sub.slice(0, -1)} '${id}' has status '${String(parsed.frontmatter.status ?? "open")}' (must be 'resolved')`,
          path: relPath,
          hint: `-> set status: resolved (not 'done') in ${relPath}`,
        });
      }
    }
  }
  if (unresolvedErrors.length > 0) {
    return errorEnvelope<GraduateData>("sdd graduate", 1, unresolvedErrors);
  }

  const destDir = path.join(root, "docs", "specs", slug);
  const destSpecPath = path.join(destDir, "spec.md");
  const verifiedCommit = await resolveGitHeadCommit(root, runner);
  const archiveDir = resolveArchiveDir(root, slug);

  let nextVersion = "1.0.0";
  let dossiersCopied = 0;
  let previousVersion: string | undefined;
  let previousSha256: string | undefined;
  let previousSpecArchiveRel: string | undefined;

  try {
    const draftRaw = fs.readFileSync(draftSpecPath, "utf-8");
    const parsedDraft = parseFrontmatter(draftRaw);

    const destExists = fs.existsSync(destSpecPath) && fs.statSync(destSpecPath).isFile();
    if (destExists) {
      previousSha256 = computeFileSha256(destSpecPath);
      try {
        const parsedPrev = parseFrontmatter(fs.readFileSync(destSpecPath, "utf-8"));
        previousVersion =
          typeof parsedPrev.frontmatter.version === "string" &&
          parsedPrev.frontmatter.version.trim().length > 0
            ? parsedPrev.frontmatter.version.trim()
            : "1.0.0";
      } catch {
        previousVersion = "1.0.0";
      }

      const expectedBaseSha =
        typeof parsedDraft.frontmatter.base_sha256 === "string"
          ? parsedDraft.frontmatter.base_sha256.trim()
          : "";
      if (expectedBaseSha.length > 0 && !force && previousSha256 !== expectedBaseSha) {
        return errorEnvelope<GraduateData>("sdd graduate", 1, [
          {
            code: ERROR_CODES.E_VALIDATION,
            message: `Cannot graduate '${slug}': docs/specs/${slug}/spec.md has drifted since reopen (expected base_sha256 '${expectedBaseSha}', found '${previousSha256}')`,
            path: `docs/specs/${slug}/spec.md`,
            hint: `Re-run 'mise x bun -- bun .agents/scripts/sdd/cli.ts reopen --feature ${slug}' to rebase, or pass --force to overwrite.`,
          },
        ]);
      }
    }

    nextVersion = computeNextLivingVersion(destSpecPath, bump);

    const baseMeta = { ...parsedDraft.frontmatter };
    delete baseMeta.base_sha256;
    delete baseMeta.base_version;

    const meta: Record<string, unknown> = {
      ...baseMeta,
      status: "living",
      version: nextVersion,
      verified_commit: verifiedCommit,
      last_updated: new Date().toISOString().slice(0, 10),
    };
    const livingBody = parsedDraft.body
      .replace(/^#\s+Draft\s+(?:Specification|Spec):?/im, "# Living Spec:")
      .replace(/-\s+\*\*Status\*\*:\s*draft/gi, "- **Status**: living");

    const yamlText = Bun.YAML.stringify(meta, null, 2).trimEnd();
    const compiledContent = `---\n${yamlText}\n---\n${livingBody.replace(/^\r?\n/, "")}`;

    fs.mkdirSync(archiveDir, { recursive: true });
    if (destExists && previousVersion) {
      const prevArchivePath = path.join(archiveDir, `spec.v${previousVersion}.md`);
      fs.copyFileSync(destSpecPath, prevArchivePath);
      previousSpecArchiveRel = path.relative(root, prevArchivePath).replace(/\\/g, "/");
    }
    fs.copyFileSync(draftSpecPath, path.join(archiveDir, "spec.draft.md"));

    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(destSpecPath, compiledContent, "utf-8");

    const srcDossiersDir = path.join(stagingDir, "dossiers");
    if (fs.existsSync(srcDossiersDir)) {
      const destDossiersDir = path.join(destDir, "dossiers");
      fs.cpSync(srcDossiersDir, destDossiersDir, { recursive: true, force: true });
      dossiersCopied = countFilesRecursive(srcDossiersDir);
    }

    for (const sub of ["issues", "tickets"] as const) {
      const srcSub = path.join(stagingDir, sub);
      if (fs.existsSync(srcSub)) {
        fs.cpSync(srcSub, path.join(archiveDir, sub), { recursive: true, force: true });
      }
    }

    const ticketsSummary = summarizeStagingTickets(stagingDir);
    const manifest: Record<string, unknown> = {
      feature_slug: slug,
      status: "graduated",
      timestamp: new Date().toISOString(),
      git_commit: verifiedCommit,
      reason: "Feature graduated",
      tickets_summary: ticketsSummary,
      ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
      ...(previousSha256 !== undefined ? { previous_sha256: previousSha256 } : {}),
    };
    fs.writeFileSync(
      path.join(archiveDir, "archive-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf-8",
    );
  } catch (err) {
    return errorEnvelope<GraduateData>("sdd graduate", 1, [
      {
        code: err instanceof CliCodedError ? err.code : ERROR_CODES.E_IO,
        message: `Graduation write failed (staging preserved): ${err instanceof Error ? err.message : String(err)}`,
        path: `.scratch/${slug}`,
      },
    ]);
  }

  // Prune staging strictly after all destination and archive writes succeed
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch (err) {
    return errorEnvelope<GraduateData>("sdd graduate", 1, [
      {
        code: ERROR_CODES.E_IO,
        message: `Failed to prune staging directory '.scratch/${slug}': ${err instanceof Error ? err.message : String(err)}`,
        path: `.scratch/${slug}`,
      },
    ]);
  }

  return okEnvelope<GraduateData>("sdd graduate", {
    feature: slug,
    destination: path.relative(root, destSpecPath).replace(/\\/g, "/"),
    version: nextVersion,
    verified_commit: verifiedCommit,
    dossiers_copied: dossiersCopied,
    archive_dir: path.relative(root, archiveDir).replace(/\\/g, "/"),
    pruned: path.relative(root, stagingDir).replace(/\\/g, "/"),
    ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
    ...(previousSpecArchiveRel !== undefined
      ? { previous_spec_archive: previousSpecArchiveRel }
      : {}),
    next_steps: [
      `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json`,
      `Review docs/specs/${slug}/spec.md and commit graduated artifacts`,
    ],
  });
}

export async function runAbort(
  repoRoot: string,
  featureSlug: string,
  reason?: string,
  runner?: CommandRunner,
): Promise<CliEnvelope<AbortData>> {
  const root = normalizeRepoRoot(repoRoot) || findRepoRoot();
  const slug = validateFeatureSlug(featureSlug);
  const stagingDir = path.join(root, ".scratch", slug);

  if (!fs.existsSync(stagingDir) || !fs.statSync(stagingDir).isDirectory()) {
    return errorEnvelope<AbortData>("sdd abort", 1, [
      {
        code: ERROR_CODES.E_VALIDATION,
        message: `Feature staging directory not found: .scratch/${slug}`,
        path: `.scratch/${slug}`,
      },
    ]);
  }

  const gitCommit = await resolveGitHeadCommit(root, runner);
  const archiveDir = resolveArchiveDir(root, slug);
  const manifestPath = path.join(archiveDir, "archive-manifest.json");
  const effectiveReason = reason && reason.trim().length > 0 ? reason.trim() : "Feature aborted";

  try {
    fs.mkdirSync(archiveDir, { recursive: true });
    for (const entry of fs.readdirSync(stagingDir)) {
      fs.cpSync(path.join(stagingDir, entry), path.join(archiveDir, entry), {
        recursive: true,
        force: true,
      });
    }

    const ticketsSummary = summarizeStagingTickets(stagingDir);
    const manifest = {
      feature_slug: slug,
      status: "aborted",
      timestamp: new Date().toISOString(),
      git_commit: gitCommit,
      reason: effectiveReason,
      tickets_summary: ticketsSummary,
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  } catch (err) {
    return errorEnvelope<AbortData>("sdd abort", 1, [
      {
        code: err instanceof CliCodedError ? err.code : ERROR_CODES.E_IO,
        message: `Abort archive failed (staging preserved): ${err instanceof Error ? err.message : String(err)}`,
        path: `.scratch/${slug}`,
      },
    ]);
  }

  // Prune staging strictly after all archive writes succeed
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch (err) {
    return errorEnvelope<AbortData>("sdd abort", 1, [
      {
        code: ERROR_CODES.E_IO,
        message: `Failed to prune staging directory '.scratch/${slug}': ${err instanceof Error ? err.message : String(err)}`,
        path: `.scratch/${slug}`,
      },
    ]);
  }

  return okEnvelope<AbortData>("sdd abort", {
    feature: slug,
    archive_dir: path.relative(root, archiveDir).replace(/\\/g, "/"),
    manifest_path: path.relative(root, manifestPath).replace(/\\/g, "/"),
    reason: effectiveReason,
    pruned: path.relative(root, stagingDir).replace(/\\/g, "/"),
    next_steps: [`mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json`],
  });
}

function parseReopenArgs(args: readonly string[]): {
  readonly featureSlug: string;
  readonly bump: VersionBump;
  readonly force: boolean;
} {
  let featureSlug: string | undefined;
  let bump: VersionBump = "patch";
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      i += 1;
      continue;
    } else if (token === "--feature" || token.startsWith("--feature=")) {
      const res = readFlagValue(args, i, "--feature");
      featureSlug = validateFeatureSlug(res.value);
      i = res.nextIndex;
    } else if (token === "--bump" || token.startsWith("--bump=")) {
      const res = readFlagValue(args, i, "--bump");
      bump = parseVersionBump(res.value, "reopen");
      i = res.nextIndex;
    } else if (token === "--force") {
      force = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for reopen: ${token}`, {
        exitCode: 2,
      });
    }
  }
  if (!featureSlug) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --feature <slug> for reopen", {
      exitCode: 2,
    });
  }
  return { featureSlug, bump, force };
}

function parseGraduateArgs(args: readonly string[]): {
  readonly featureSlug: string;
  readonly bump: VersionBump;
  readonly force: boolean;
} {
  let featureSlug: string | undefined;
  let bump: VersionBump = "patch";
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      i += 1;
      continue;
    } else if (token === "--feature" || token.startsWith("--feature=")) {
      const res = readFlagValue(args, i, "--feature");
      featureSlug = validateFeatureSlug(res.value);
      i = res.nextIndex;
    } else if (token === "--bump" || token.startsWith("--bump=")) {
      const res = readFlagValue(args, i, "--bump");
      bump = parseVersionBump(res.value, "graduate");
      i = res.nextIndex;
    } else if (token === "--force") {
      force = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for graduate: ${token}`, {
        exitCode: 2,
      });
    }
  }
  if (!featureSlug) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --feature <slug> for graduate", {
      exitCode: 2,
    });
  }
  return { featureSlug, bump, force };
}

function parseAbortArgs(args: readonly string[]): {
  readonly featureSlug: string;
  readonly reason?: string;
} {
  let featureSlug: string | undefined;
  let reason: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    } else if (token === "--repo-root") {
      i += 1;
      continue;
    } else if (token === "--feature" || token.startsWith("--feature=")) {
      const res = readFlagValue(args, i, "--feature");
      featureSlug = validateFeatureSlug(res.value);
      i = res.nextIndex;
    } else if (token === "--reason" || token.startsWith("--reason=")) {
      const res = readFlagValue(args, i, "--reason");
      reason = res.value;
      i = res.nextIndex;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown option for abort: ${token}`, {
        exitCode: 2,
      });
    }
  }
  if (!featureSlug) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required --feature <slug> for abort", {
      exitCode: 2,
    });
  }
  return { featureSlug, reason };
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
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Empty glob list for ${flagName}`, {
      exitCode: 2,
    });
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
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flagName}`, {
        exitCode: 2,
      });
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
          message:
            "Active ExecutionLease is missing ticket_id required for telemetry RED verification",
        },
      ]);
    }

    const cmdResult = await runner.run(
      [
        "mise",
        "x",
        "bun",
        "--",
        "bun",
        ".agents/scripts/exec/cli.ts",
        "telemetry",
        "--ticket",
        ticketId,
        "--json",
      ],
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
          hint: "-> run failing test first or pass --skip-red-check for fixture/config-only edits",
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
  let activeLeasesCount = 0;

  mutateState(repoRoot, (current) => {
    previousMode = current.execution_posture.active_mode;
    activeLeasesCount = current.execution_posture.active_leases.length;
    return {
      ...current,
      execution_posture: {
        ...current.execution_posture,
        active_mode: mode,
      },
    };
  });

  const warnings: string[] = [];
  if (activeLeasesCount > 0 && previousMode !== mode) {
    warnings.push(
      `Mode changed from '${previousMode}' to '${mode}' while ${activeLeasesCount} active lease(s) remain; review or revoke stale leases.`,
    );
  }

  return okEnvelope<ModeSetData>(
    "sdd mode set",
    {
      previous_mode: previousMode,
      active_mode: mode,
    },
    warnings,
  );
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
      "Usage: mise x bun -- bun .agents/scripts/sdd/cli.ts <subcommand> [options] [--json] [--repo-root <path>]",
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
      "  frontier           Compute phase-gated DAG frontier for --feature <slug>",
      "  reopen             Reopen docs/specs/<slug>/spec.md into .scratch/<slug>/spec.draft.md",
      "  graduate           Promote .scratch/<slug> to docs/specs/<slug>/spec.md and archive",
      "  abort              Archive .scratch/<slug> to docs/archive/ and prune staging",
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
    | FrontierData
    | ReopenData
    | GraduateData
    | AbortData
    | LeaseGrantData
    | LeaseRevokeData
    | LeaseListData
    | LeaseSetPhaseData
    | ModeSetData
    | ModeGetData
  >(cliCommandName, async (args) => {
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
      const { targetPath, featureSlug } = parseValidateArgs(validateTail);
      return runLocalValidate(repoRoot, targetPath, featureSlug);
    }

    if (c1 === "frontier") {
      const frontierTail = c2 ? [c2, ...tail] : tail;
      const { featureSlug } = parseFrontierArgs(frontierTail);
      return runFrontier(repoRoot, featureSlug);
    }

    if (c1 === "reopen") {
      const reopenTail = c2 ? [c2, ...tail] : tail;
      const { featureSlug, bump, force } = parseReopenArgs(reopenTail);
      return runReopen(repoRoot, featureSlug, { bump, force });
    }

    if (c1 === "graduate") {
      const graduateTail = c2 ? [c2, ...tail] : tail;
      const { featureSlug, bump, force } = parseGraduateArgs(graduateTail);
      return await runGraduate(repoRoot, featureSlug, undefined, { bump, force });
    }

    if (c1 === "abort") {
      const abortTail = c2 ? [c2, ...tail] : tail;
      const { featureSlug, reason } = parseAbortArgs(abortTail);
      return await runAbort(repoRoot, featureSlug, reason);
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
