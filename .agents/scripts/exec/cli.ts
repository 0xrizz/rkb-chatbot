import * as path from "node:path";
import {
  CliCodedError,
  type CliEnvelope,
  ERROR_CODES,
} from "../sdd/lib/envelope.ts";
import {
  type CommandRunner,
  createBunCommandRunner,
  executeCli,
} from "../sdd/lib/runner.ts";
import { handleBriefSubcommand } from "./brief.ts";
import { handlePrSubcommand } from "./pr.ts";
import { handleRetroSubcommand } from "./retro.ts";
import { handleReviewPackageSubcommand } from "./review-package.ts";
import { handleTelemetrySubcommand } from "./telemetry.ts";

export interface ExecCliDeps {
  readonly runner?: CommandRunner;
}

function extractRepoRootAndRemaining(args: readonly string[]): {
  repoRoot: string;
  remaining: string[];
} {
  let repoRoot = process.cwd();
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--repo-root") {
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
    } else {
      remaining.push(token);
    }
  }

  return {
    repoRoot: path.resolve(repoRoot),
    remaining,
  };
}

export async function dispatchExecCommand(
  args: readonly string[],
  deps: ExecCliDeps = {},
): Promise<CliEnvelope<unknown>> {
  const { repoRoot, remaining } = extractRepoRootAndRemaining(args);
  const runner = deps.runner ?? createBunCommandRunner();
  const [subcommand, ...rest] = remaining;

  if (!subcommand) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "Missing subcommand (expected pr | telemetry | retro | brief | review-package)",
      { exitCode: 2 },
    );
  }

  switch (subcommand) {
    case "pr":
      return handlePrSubcommand(rest, repoRoot, runner);
    case "telemetry":
      return handleTelemetrySubcommand(rest, repoRoot);
    case "retro":
      return handleRetroSubcommand(rest, repoRoot);
    case "brief":
      return handleBriefSubcommand(rest, repoRoot);
    case "review-package":
      return handleReviewPackageSubcommand(rest, repoRoot, runner);
    default:
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown subcommand: ${subcommand}`, {
        exitCode: 2,
      });
  }
}

if (import.meta.main) {
  const envelope = await executeCli("exec", process.argv.slice(2), (args: string[]) =>
    dispatchExecCommand(args),
  );
  process.exit(envelope.exit_code);
}
