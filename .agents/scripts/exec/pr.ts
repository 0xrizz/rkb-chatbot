import {
  CliCodedError,
  type CliEnvelope,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "../sdd/lib/envelope.ts";
import type { CommandRunner } from "../sdd/lib/runner.ts";
import { readState } from "../sdd/lib/state.ts";

export interface PrGateCheck {
  readonly name: string;
  readonly command: readonly string[];
  readonly exit_code: number;
  readonly duration_ms: number;
  readonly passed: boolean;
  readonly truncated: boolean;
}

export interface PrPrepareData {
  readonly branch: string;
  readonly skip_slow: boolean;
  readonly offline: boolean;
  readonly checks: readonly PrGateCheck[];
  readonly all_passed: boolean;
  readonly duration_ms: number;
}

interface GateDefinition {
  readonly name: string;
  readonly command: readonly string[];
  readonly slow: boolean;
}

export const PR_PREPARE_GATES: readonly GateDefinition[] = [
  { name: "lint:code", command: ["mise", "run", "lint:code"], slow: false },
  { name: "lint:style", command: ["mise", "run", "lint:style"], slow: false },
  {
    name: "sdd:validate",
    command: ["mise", "x", "bun", "--", ".agents/scripts/sdd/cli.ts", "validate", "--json"],
    slow: false,
  },
  {
    name: "edge:check",
    command: ["mise", "x", "bun", "--", ".agents/scripts/edge/cli.ts", "check", "--json"],
    slow: false,
  },
  { name: "lint:containers", command: ["mise", "run", "lint:containers"], slow: true },
  { name: "lint:security", command: ["mise", "run", "lint:security"], slow: true },
  { name: "test:python", command: ["mise", "run", "test:python"], slow: true },
  { name: "test:redis:lua", command: ["mise", "run", "test:redis:lua"], slow: true },
];

function requireFlagValue(args: readonly string[], idx: number, flagName: string): string {
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flagName}`, { exitCode: 2 });
  }
  return next;
}

async function getCurrentBranch(runner: CommandRunner, repoRoot: string): Promise<string> {
  const res = await runner.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  if (res.exitCode === 0) {
    const branch = res.stdout.trim();
    if (branch.length > 0) {
      return branch;
    }
  }
  return "HEAD";
}

async function runPrCheckpoint(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
): Promise<CliEnvelope<Record<string, unknown>>> {
  let merge = false;
  let message = "chore(exec): integration checkpoint";
  let baseBranch: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--merge") {
      merge = true;
    } else if (token === "--message" || token === "-m") {
      message = requireFlagValue(args, i, token);
      i += 1;
    } else if (token.startsWith("--message=")) {
      message = token.slice("--message=".length);
      if (!message) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --message", {
          exitCode: 2,
        });
      }
    } else if (token === "--base") {
      baseBranch = requireFlagValue(args, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) {
      baseBranch = token.slice("--base=".length);
      if (!baseBranch) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --base", {
          exitCode: 2,
        });
      }
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for pr checkpoint: ${token}`, {
        exitCode: 2,
      });
    }
  }

  const statusRes = await runner.run(["git", "status", "--porcelain"], repoRoot);
  if (statusRes.exitCode !== 0) {
    return errorEnvelope("exec pr checkpoint", 1, [
      {
        code: "ERR_CHECKPOINT_FAILED",
        message: statusRes.stderr.trim() || "git status failed during pr checkpoint",
      },
    ]);
  }

  let committed = false;
  if (statusRes.stdout.trim().length > 0) {
    const addRes = await runner.run(["git", "add", "-A"], repoRoot);
    if (addRes.exitCode !== 0) {
      return errorEnvelope("exec pr checkpoint", 1, [
        {
          code: "ERR_CHECKPOINT_FAILED",
          message: addRes.stderr.trim() || "git add -A failed during pr checkpoint",
        },
      ]);
    }

    const commitRes = await runner.run(["git", "commit", "-m", message], repoRoot);
    if (commitRes.exitCode !== 0) {
      return errorEnvelope("exec pr checkpoint", 1, [
        {
          code: "ERR_CHECKPOINT_FAILED",
          message: commitRes.stderr.trim() || "git commit failed during pr checkpoint",
        },
      ]);
    }
    committed = true;
  }

  let merged = false;
  if (merge) {
    const mergeTarget = baseBranch ?? "HEAD";
    const mergeRes = await runner.run(["git", "merge", "--no-ff", mergeTarget], repoRoot);
    if (mergeRes.exitCode !== 0) {
      return errorEnvelope("exec pr checkpoint", 1, [
        {
          code: "ERR_CHECKPOINT_FAILED",
          message: mergeRes.stderr.trim() || "git merge failed during pr checkpoint",
        },
      ]);
    }
    merged = true;
  }

  return okEnvelope("exec pr checkpoint", {
    committed,
    merged,
    message,
  });
}

async function runPrSync(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
): Promise<CliEnvelope<Record<string, unknown>>> {
  let baseBranch: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--base") {
      baseBranch = requireFlagValue(args, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) {
      baseBranch = token.slice("--base=".length);
      if (!baseBranch) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --base", {
          exitCode: 2,
        });
      }
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for pr sync: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (!baseBranch) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required flag --base <branch>", {
      exitCode: 2,
    });
  }

  const mergeRes = await runner.run(["git", "merge", baseBranch], repoRoot);
  if (mergeRes.exitCode !== 0) {
    const abortRes = await runner.run(["git", "merge", "--abort"], repoRoot);
    return errorEnvelope(
      "exec pr sync",
      1,
      [
        {
          code: "ERR_MERGE_CONFLICT",
          message: mergeRes.stderr.trim() || `Merge conflict syncing against ${baseBranch}`,
        },
      ],
      {
        base: baseBranch,
        merged: false,
        aborted: abortRes.exitCode === 0,
      },
    );
  }

  return okEnvelope("exec pr sync", {
    base: baseBranch,
    merged: true,
    aborted: false,
  });
}

async function runPrPrepare(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
): Promise<CliEnvelope<PrPrepareData>> {
  let skipSlow = false;
  let offline = false;

  for (const token of args) {
    if (token === "--json") {
      continue;
    }
    if (token === "--skip-slow") {
      skipSlow = true;
    } else if (token === "--offline") {
      offline = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for pr prepare: ${token}`, {
        exitCode: 2,
      });
    }
  }

  const suiteStart = performance.now();
  const branch = await getCurrentBranch(runner, repoRoot);
  const checks: PrGateCheck[] = [];

  for (const gate of PR_PREPARE_GATES) {
    if (skipSlow && gate.slow) {
      continue;
    }
    const start = performance.now();
    const res = await runner.run(gate.command, repoRoot);
    const durationMs = Math.max(0, Math.round(performance.now() - start));
    checks.push({
      name: gate.name,
      command: gate.command,
      exit_code: res.exitCode,
      duration_ms: durationMs,
      passed: res.exitCode === 0,
      truncated: res.truncated,
    });
  }

  const allPassed = checks.every((check) => check.passed);
  const totalDurationMs = Math.max(0, Math.round(performance.now() - suiteStart));

  const data: PrPrepareData = {
    branch,
    skip_slow: skipSlow,
    offline,
    checks,
    all_passed: allPassed,
    duration_ms: totalDurationMs,
  };

  if (!allPassed) {
    return errorEnvelope(
      "exec pr prepare",
      1,
      [
        {
          code: "ERR_GATE_FAILED",
          message: "One or more PR preparation gates failed",
        },
      ],
      data,
    );
  }

  return okEnvelope("exec pr prepare", data);
}

async function runPrComplete(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
): Promise<CliEnvelope<Record<string, unknown>>> {
  let merge = false;
  let retainBranch = true;
  let confirmDelete = false;
  let baseBranch: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--merge") {
      merge = true;
    } else if (token === "--confirm-delete") {
      confirmDelete = true;
    } else if (token === "--delete-branch") {
      retainBranch = false;
    } else if (token === "--retain-branch") {
      const next = args[i + 1];
      if (next === "false" || next === "true") {
        retainBranch = next === "true";
        i += 1;
      } else {
        retainBranch = true;
      }
    } else if (token.startsWith("--retain-branch=")) {
      const val = token.slice("--retain-branch=".length);
      if (val !== "true" && val !== "false") {
        throw new CliCodedError(
          ERROR_CODES.E_USAGE,
          `Invalid value for --retain-branch: ${val}`,
          { exitCode: 2 },
        );
      }
      retainBranch = val === "true";
    } else if (token === "--base") {
      baseBranch = requireFlagValue(args, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) {
      baseBranch = token.slice("--base=".length);
      if (!baseBranch) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --base", {
          exitCode: 2,
        });
      }
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for pr complete: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (!retainBranch && !confirmDelete) {
    return errorEnvelope("exec pr complete", 1, [
      {
        code: "ERR_DELETE_REQUIRES_CONFIRM",
        message: "Branch deletion requires --confirm-delete",
      },
    ]);
  }

  const state = readState(repoRoot);
  if (state.execution_posture.active_leases.length > 0) {
    return errorEnvelope("exec pr complete", 1, [
      {
        code: "ERR_ACTIVE_EXECUTION_LEASE",
        message: `Cannot complete PR while ${state.execution_posture.active_leases.length} execution lease(s) remain active`,
      },
    ]);
  }

  const branch = await getCurrentBranch(runner, repoRoot);

  if (merge) {
    const mergeTarget = baseBranch ?? "HEAD";
    const mergeRes = await runner.run(["git", "merge", "--no-ff", mergeTarget], repoRoot);
    if (mergeRes.exitCode !== 0) {
      return errorEnvelope("exec pr complete", 1, [
        {
          code: "ERR_MERGE_FAILED",
          message: mergeRes.stderr.trim() || "git merge failed during pr complete",
        },
      ]);
    }
  }

  let deletedBranch = false;
  if (!retainBranch && confirmDelete) {
    const delRes = await runner.run(["git", "branch", "-d", branch], repoRoot);
    if (delRes.exitCode !== 0) {
      return errorEnvelope("exec pr complete", 1, [
        {
          code: "ERR_BRANCH_DELETE_FAILED",
          message: delRes.stderr.trim() || `Failed to delete branch ${branch}`,
        },
      ]);
    }
    deletedBranch = true;
  }

  return okEnvelope("exec pr complete", {
    branch,
    merged: merge,
    retained_branch: retainBranch,
    deleted_branch: deletedBranch,
  });
}

export async function handlePrSubcommand(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
): Promise<CliEnvelope<unknown>> {
  const [action, ...rest] = args;
  if (!action) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "Missing pr action (expected checkpoint | sync | prepare | complete)",
      { exitCode: 2 },
    );
  }

  switch (action) {
    case "checkpoint":
      return runPrCheckpoint(rest, repoRoot, runner);
    case "sync":
      return runPrSync(rest, repoRoot, runner);
    case "prepare":
      return runPrPrepare(rest, repoRoot, runner);
    case "complete":
      return runPrComplete(rest, repoRoot, runner);
    default:
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown pr subcommand: ${action}`, {
        exitCode: 2,
      });
  }
}
