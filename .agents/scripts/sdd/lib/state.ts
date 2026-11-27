import * as fs from "node:fs";
import * as path from "node:path";
import { CliCodedError, ERROR_CODES } from "./envelope.ts";

export const VALID_ACTIVE_MODES = [
  "standard",
  "architect",
  "lead-orchestrator",
  "pm",
  "planner",
  "researcher",
  "adversarial-reviewer",
  "implementer",
  "patch-subagent",
] as const;

export type ActiveMode = (typeof VALID_ACTIVE_MODES)[number];

export const VALID_TDD_PHASES = ["RED", "GREEN", "REFACTOR"] as const;
export type TddPhase = (typeof VALID_TDD_PHASES)[number];

export const VALID_LEASE_ROLES = ["implementer", "patch-subagent"] as const;
export type LeaseRole = (typeof VALID_LEASE_ROLES)[number];

export interface ExecutionLease {
  readonly role: LeaseRole;
  readonly ticket_id: string;
  readonly scope_paths: readonly string[];
  readonly granted_at: string;
  readonly expires_at: string;
  readonly tdd_phase?: TddPhase;
  readonly approved_one_way_doors?: readonly string[];
}

export interface ExecutionPosture {
  readonly active_mode: ActiveMode;
  readonly active_leases: readonly ExecutionLease[];
}

export interface StateDocument {
  readonly sdd_state: Record<string, unknown>;
  readonly execution_posture: ExecutionPosture;
  readonly [key: string]: unknown;
}

export interface LooseExecutionPosture {
  readonly active_mode: string;
  readonly active_leases: readonly Record<string, unknown>[];
}

export interface LooseStateDocument {
  readonly sdd_state: Record<string, unknown>;
  readonly execution_posture: LooseExecutionPosture;
  readonly [key: string]: unknown;
}

const STATE_REL_PATH = ".agents/state.json";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isActiveMode(value: unknown): value is ActiveMode {
  return typeof value === "string" && (VALID_ACTIVE_MODES as readonly string[]).includes(value);
}

export function isLeaseRole(value: unknown): value is LeaseRole {
  return typeof value === "string" && (VALID_LEASE_ROLES as readonly string[]).includes(value);
}

export function isTddPhase(value: unknown): value is TddPhase {
  return typeof value === "string" && (VALID_TDD_PHASES as readonly string[]).includes(value);
}

export function isLeaseExpired(lease: Pick<ExecutionLease, "expires_at">, nowMs = Date.now()): boolean {
  const exp = Date.parse(lease.expires_at);
  return Number.isNaN(exp) || exp <= nowMs;
}

export function pruneExpiredLeases(
  leases: readonly ExecutionLease[],
  nowMs = Date.now(),
): { readonly active: ExecutionLease[]; readonly prunedCount: number } {
  const active = leases.filter((lease) => !isLeaseExpired(lease, nowMs));
  return {
    active,
    prunedCount: leases.length - active.length,
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateLeaseEntry(entry: unknown, index: number): ExecutionLease {
  if (!isPlainObject(entry)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: execution_posture.active_leases[${index}] must be an object`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (!isLeaseRole(entry.role)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].role must be 'implementer' or 'patch-subagent'`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (typeof entry.ticket_id !== "string" || entry.ticket_id.trim().length === 0) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].ticket_id must be a non-empty string`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (!isStringArray(entry.scope_paths)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].scope_paths must be an array of strings`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (typeof entry.granted_at !== "string" || entry.granted_at.trim().length === 0) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].granted_at must be a non-empty string`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (typeof entry.expires_at !== "string" || entry.expires_at.trim().length === 0) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].expires_at must be a non-empty string`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (entry.tdd_phase !== undefined && !isTddPhase(entry.tdd_phase)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].tdd_phase must be RED, GREEN, or REFACTOR`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
  if (
    entry.approved_one_way_doors !== undefined &&
    !isStringArray(entry.approved_one_way_doors)
  ) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: active_leases[${index}].approved_one_way_doors must be an array of strings`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  return {
    role: entry.role,
    ticket_id: entry.ticket_id,
    scope_paths: [...entry.scope_paths],
    granted_at: entry.granted_at,
    expires_at: entry.expires_at,
    ...(entry.tdd_phase !== undefined ? { tdd_phase: entry.tdd_phase } : {}),
    ...(entry.approved_one_way_doors !== undefined
      ? { approved_one_way_doors: [...entry.approved_one_way_doors] }
      : {}),
  };
}

export function createDefaultState(): StateDocument {
  return {
    sdd_state: {},
    execution_posture: {
      active_mode: "standard",
      active_leases: [],
    },
  };
}

export function resolveStatePath(repoRoot: string): string {
  return path.join(repoRoot, ".agents", "state.json");
}

export function readState(repoRoot: string): StateDocument {
  const statePath = resolveStatePath(repoRoot);
  if (!fs.existsSync(statePath)) {
    return createDefaultState();
  }

  let raw: string;
  try {
    raw = fs.readFileSync(statePath, "utf-8");
  } catch (err) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Failed to read ${STATE_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Corrupt JSON in ${STATE_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  if (!isPlainObject(parsed)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: root value must be a JSON object`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  const rawSddState = parsed.sdd_state;
  if (rawSddState !== undefined && !isPlainObject(rawSddState)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: sdd_state must be a JSON object`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  const rawPosture = parsed.execution_posture;
  if (rawPosture !== undefined && !isPlainObject(rawPosture)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: execution_posture must be a JSON object`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  const postureObj = isPlainObject(rawPosture) ? rawPosture : {};
  let activeMode: ActiveMode = "standard";
  if (postureObj.active_mode !== undefined) {
    if (typeof postureObj.active_mode !== "string") {
      throw new CliCodedError(
        ERROR_CODES.E_STATE_CORRUPT,
        `Invalid ${STATE_REL_PATH}: execution_posture.active_mode must be a string`,
        { path: STATE_REL_PATH, exitCode: 1 },
      );
    }
    if (postureObj.active_mode.length > 0) {
      if (!isActiveMode(postureObj.active_mode)) {
        throw new CliCodedError(
          ERROR_CODES.E_STATE_CORRUPT,
          `Invalid ${STATE_REL_PATH}: execution_posture.active_mode '${postureObj.active_mode}' is not a valid ActiveMode`,
          { path: STATE_REL_PATH, exitCode: 1 },
        );
      }
      activeMode = postureObj.active_mode;
    }
  }

  if (postureObj.active_leases !== undefined && !Array.isArray(postureObj.active_leases)) {
    throw new CliCodedError(
      ERROR_CODES.E_STATE_CORRUPT,
      `Invalid ${STATE_REL_PATH}: execution_posture.active_leases must be an array`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }

  const activeLeases: ExecutionLease[] = Array.isArray(postureObj.active_leases)
    ? postureObj.active_leases.map((item, idx) => validateLeaseEntry(item, idx))
    : [];

  return {
    ...parsed,
    sdd_state: isPlainObject(rawSddState) ? rawSddState : {},
    execution_posture: {
      ...postureObj,
      active_mode: activeMode,
      active_leases: activeLeases,
    },
  };
}

export function writeState(repoRoot: string, state: StateDocument | LooseStateDocument): void {
  const statePath = resolveStatePath(repoRoot);
  const stateDir = path.dirname(statePath);
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  const serialized = `${JSON.stringify(state, null, 2)}\n`;

  try {
    if (!fs.existsSync(stateDir)) {
      fs.mkdirSync(stateDir, { recursive: true });
    }
    fs.writeFileSync(tmpPath, serialized, "utf-8");
    fs.renameSync(tmpPath, statePath);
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
      `Failed to write ${STATE_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
      { path: STATE_REL_PATH, exitCode: 1 },
    );
  }
}

export function mutateState<T extends StateDocument | LooseStateDocument = StateDocument>(
  repoRoot: string,
  mutator: (current: StateDocument) => T,
): T {
  const current = readState(repoRoot);
  const next = mutator(current);
  writeState(repoRoot, next);
  return next;
}
