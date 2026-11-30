import * as path from "node:path";
import { CliCodedError, type CliEnvelope, ERROR_CODES } from "../sdd/lib/envelope.ts";
import { parseGlobalCliArgs, runCli } from "../sdd/lib/runner.ts";
import { runGraduate } from "./graduate.ts";
import type { GraduateData, ParityData, WavePlanData } from "./manifest.ts";
import { runParity } from "./parity.ts";
import { runWaves } from "./waves.ts";

export type RoadmapCliData = GraduateData | ParityData | WavePlanData;

function extractRootAndRemaining(args: readonly string[]): {
  repoRoot: string;
  remaining: string[];
} {
  let repoRoot: string | undefined;
  const remaining: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--repo-root" || token === "--root") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${token}`, { exitCode: 2 });
      }
      repoRoot = next;
      i += 1;
    } else if (token.startsWith("--repo-root=") || token.startsWith("--root=")) {
      const idx = token.indexOf("=");
      const value = token.slice(idx + 1);
      if (!value) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${token.slice(0, idx)}`, {
          exitCode: 2,
        });
      }
      repoRoot = value;
    } else {
      remaining.push(token);
    }
  }

  return {
    repoRoot: path.resolve(repoRoot ?? process.cwd()),
    remaining,
  };
}

function parseGraduateArgs(args: readonly string[], repoRoot: string) {
  let dryRun = false;
  const positionals: string[] = [];

  for (const token of args) {
    if (token === "--dry-run") {
      dryRun = true;
    } else if (token.startsWith("-")) {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown flag for graduate: ${token}`, {
        exitCode: 2,
      });
    } else {
      positionals.push(token);
    }
  }

  if (positionals.length !== 1) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "graduate requires exactly one <slug> positional argument",
      { exitCode: 2 },
    );
  }

  return { slug: positionals[0]!, dryRun, repoRoot };
}

function parseParityArgs(args: readonly string[], repoRoot: string) {
  let all = false;
  const positionals: string[] = [];

  for (const token of args) {
    if (token === "--all") {
      all = true;
    } else if (token.startsWith("-")) {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown flag for parity: ${token}`, {
        exitCode: 2,
      });
    } else {
      positionals.push(token);
    }
  }

  if (all && positionals.length > 0) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "parity accepts either <slug> or --all, not both",
      { exitCode: 2 },
    );
  }

  if (!all && positionals.length !== 1) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "parity requires either <slug> or --all", {
      exitCode: 2,
    });
  }

  return {
    slug: positionals[0],
    all,
    repoRoot,
  };
}

function parseWavesArgs(args: readonly string[], repoRoot: string) {
  let feature: string | undefined;
  let roadmap: string | undefined;
  let maxConcurrency = 4;
  let sawStrict = false;
  let sawSplit = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--feature") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --feature", {
          exitCode: 2,
        });
      }
      feature = next;
      i += 1;
    } else if (token.startsWith("--feature=")) {
      feature = token.slice("--feature=".length);
      if (!feature) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --feature", {
          exitCode: 2,
        });
      }
    } else if (token === "--roadmap") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --roadmap", {
          exitCode: 2,
        });
      }
      roadmap = next;
      i += 1;
    } else if (token.startsWith("--roadmap=")) {
      roadmap = token.slice("--roadmap=".length);
      if (!roadmap) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --roadmap", {
          exitCode: 2,
        });
      }
    } else if (token === "--max-concurrency") {
      const next = args[i + 1];
      if (!next) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --max-concurrency", {
          exitCode: 2,
        });
      }
      if (!/^-?\d+$/.test(next)) {
        throw new CliCodedError(
          "INVALID_MAX_CONCURRENCY",
          `--max-concurrency must be an integer between 1 and 4 (got "${next}")`,
          { exitCode: 1 },
        );
      }
      maxConcurrency = Number(next);
      i += 1;
    } else if (token.startsWith("--max-concurrency=")) {
      const val = token.slice("--max-concurrency=".length);
      if (!val || !/^-?\d+$/.test(val)) {
        throw new CliCodedError(
          "INVALID_MAX_CONCURRENCY",
          `--max-concurrency must be an integer between 1 and 4 (got "${val}")`,
          { exitCode: 1 },
        );
      }
      maxConcurrency = Number(val);
    } else if (token === "--strict-collisions") {
      sawStrict = true;
    } else if (token === "--split-collisions") {
      sawSplit = true;
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for waves: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if ((feature && roadmap) || (!feature && !roadmap)) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "waves requires exactly one of --feature <slug> or --roadmap <slug>",
      { exitCode: 2 },
    );
  }

  if (sawStrict && sawSplit) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      "waves accepts either --strict-collisions or --split-collisions, not both",
      { exitCode: 2 },
    );
  }

  return {
    feature,
    roadmap,
    maxConcurrency,
    strictCollisions: sawStrict,
    repoRoot,
  };
}

export async function handleRoadmapCommand(
  args: readonly string[],
): Promise<CliEnvelope<RoadmapCliData>> {
  const globals = parseGlobalCliArgs(args);
  const { repoRoot, remaining } = extractRootAndRemaining(globals.args);
  const effectiveRoot = globals.repoRoot ? path.resolve(globals.repoRoot) : repoRoot;

  const [subcommand, ...tail] = remaining;

  if (subcommand === "graduate") {
    return runGraduate(parseGraduateArgs(tail, effectiveRoot));
  }
  if (subcommand === "parity") {
    return runParity(parseParityArgs(tail, effectiveRoot));
  }
  if (subcommand === "waves") {
    return runWaves(parseWavesArgs(tail, effectiveRoot));
  }

  throw new CliCodedError(
    ERROR_CODES.E_USAGE,
    `Unknown subcommand: ${subcommand ?? "(none)"}. Expected graduate | parity | waves`,
    { exitCode: 2 },
  );
}

function detectSubcommandName(rawArgs: readonly string[]): string {
  const flagsWithValue = new Set([
    "--repo-root",
    "--root",
    "--feature",
    "--roadmap",
    "--max-concurrency",
  ]);
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i]!;
    if (flagsWithValue.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    if (token === "graduate" || token === "parity" || token === "waves") {
      return `roadmap ${token}`;
    }
    return "roadmap";
  }
  return "roadmap";
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const cliCommandName = detectSubcommandName(rawArgs);

  await runCli<RoadmapCliData>(cliCommandName, (args: string[]) => handleRoadmapCommand(args));
}

if (import.meta.main) {
  await main();
}
