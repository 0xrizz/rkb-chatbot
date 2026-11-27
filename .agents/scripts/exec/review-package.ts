import {
  CliCodedError,
  type CliEnvelope,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "../sdd/lib/envelope.ts";
import type { CommandRunner } from "../sdd/lib/runner.ts";

export interface ReviewPackageData {
  readonly base: string;
  readonly head: string;
  readonly commit_count: number;
  readonly log_oneline: readonly string[];
  readonly diff_stat: string;
  readonly diff_unified: string;
  readonly diff_truncated: boolean;
}

function requireFlagValue(args: readonly string[], idx: number, flagName: string): string {
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flagName}`, { exitCode: 2 });
  }
  return next;
}

export async function handleReviewPackageSubcommand(
  args: readonly string[],
  repoRoot: string,
  runner: CommandRunner,
): Promise<CliEnvelope<ReviewPackageData>> {
  let base: string | undefined;
  let head = "HEAD";

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--base") {
      base = requireFlagValue(args, i, "--base");
      i += 1;
    } else if (token.startsWith("--base=")) {
      base = token.slice("--base=".length);
      if (!base) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --base", { exitCode: 2 });
      }
    } else if (token === "--head") {
      head = requireFlagValue(args, i, "--head");
      i += 1;
    } else if (token.startsWith("--head=")) {
      head = token.slice("--head=".length);
      if (!head) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --head", { exitCode: 2 });
      }
    } else {
      throw new CliCodedError(
        ERROR_CODES.E_USAGE,
        `Unknown argument for review-package: ${token}`,
        { exitCode: 2 },
      );
    }
  }

  if (!base) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required flag --base <sha|ref>", {
      exitCode: 2,
    });
  }

  // 1. Ancestry Gate
  const ancRes = await runner.run(["git", "merge-base", "--is-ancestor", base, head], repoRoot);
  if (ancRes.exitCode !== 0) {
    return errorEnvelope("exec review-package", 1, [
      {
        code: "ERR_INVALID_COMMIT_RANGE",
        message: ancRes.stderr.trim() || `${base} is not an ancestor of ${head}`,
      },
    ]);
  }

  const range = `${base}..${head}`;

  // 2. Empty-Range Guard
  const countRes = await runner.run(["git", "rev-list", "--count", range], repoRoot);
  if (countRes.exitCode !== 0) {
    return errorEnvelope("exec review-package", 1, [
      {
        code: "ERR_INVALID_COMMIT_RANGE",
        message: countRes.stderr.trim() || `Failed to count commits in range ${range}`,
      },
    ]);
  }

  const commitCount = Number.parseInt(countRes.stdout.trim(), 10);
  if (!Number.isFinite(commitCount) || commitCount <= 0) {
    return errorEnvelope("exec review-package", 1, [
      {
        code: "ERR_EMPTY_REVIEW_RANGE",
        message: `Empty review range: ${range} contains 0 commits`,
      },
    ]);
  }

  // 3. Commit Log
  const logRes = await runner.run(["git", "log", "--oneline", range], repoRoot);
  if (logRes.exitCode !== 0) {
    return errorEnvelope("exec review-package", 1, [
      {
        code: "ERR_GIT_FAILED",
        message: logRes.stderr.trim() || `git log --oneline ${range} failed`,
      },
    ]);
  }
  const logOneline = logRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  // 4. Diff Stat
  const statRes = await runner.run(["git", "diff", "--stat", range], repoRoot);
  if (statRes.exitCode !== 0) {
    return errorEnvelope("exec review-package", 1, [
      {
        code: "ERR_GIT_FAILED",
        message: statRes.stderr.trim() || `git diff --stat ${range} failed`,
      },
    ]);
  }

  // 5. Unified Diff (-U10)
  const diffRes = await runner.run(["git", "diff", "-U10", range], repoRoot);
  if (diffRes.exitCode !== 0) {
    return errorEnvelope("exec review-package", 1, [
      {
        code: "ERR_GIT_FAILED",
        message: diffRes.stderr.trim() || `git diff -U10 ${range} failed`,
      },
    ]);
  }

  return okEnvelope("exec review-package", {
    base,
    head,
    commit_count: commitCount,
    log_oneline: logOneline,
    diff_stat: statRes.stdout.trimEnd(),
    diff_unified: diffRes.stdout,
    diff_truncated: diffRes.truncated,
  });
}
