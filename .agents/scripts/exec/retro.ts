import * as fs from "node:fs";
import * as path from "node:path";
import {
  CliCodedError,
  type CliEnvelope,
  ERROR_CODES,
  okEnvelope,
} from "../sdd/lib/envelope.ts";

function resolveRealPathOrAncestor(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  if (fs.existsSync(normalized)) {
    return fs.realpathSync(normalized);
  }

  const tailSegments: string[] = [];
  let cursor = normalized;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return normalized;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = fs.realpathSync(cursor);
  return path.join(realBase, ...tailSegments);
}

export function validateBrainDir(brainDir: string, repoRoot: string): string {
  if (!path.isAbsolute(brainDir)) {
    throw new CliCodedError(
      "ERR_REPO_WRITE_FORBIDDEN",
      `Session Brain directory must be an absolute path outside the repository: ${brainDir}`,
      { path: brainDir, exitCode: 2 },
    );
  }

  const resolvedRepo = resolveRealPathOrAncestor(repoRoot);
  const resolvedBrain = resolveRealPathOrAncestor(brainDir);

  if (resolvedBrain === resolvedRepo || resolvedBrain.startsWith(`${resolvedRepo}${path.sep}`)) {
    throw new CliCodedError(
      "ERR_REPO_WRITE_FORBIDDEN",
      `Refusing to write retrospective inside repository root (${resolvedRepo}): ${resolvedBrain}`,
      { path: brainDir, exitCode: 2 },
    );
  }

  return resolvedBrain;
}

export async function handleRetroSubcommand(
  args: readonly string[],
  repoRoot: string,
): Promise<CliEnvelope<Record<string, unknown>>> {
  let brainDir: string | undefined;
  let feature: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--brain-dir") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --brain-dir", {
          exitCode: 2,
        });
      }
      brainDir = next;
      i += 1;
    } else if (token.startsWith("--brain-dir=")) {
      brainDir = token.slice("--brain-dir=".length);
      if (!brainDir) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --brain-dir", {
          exitCode: 2,
        });
      }
    } else if (token === "--feature") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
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
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for retro: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (!brainDir) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required flag --brain-dir <abs-path>", {
      exitCode: 2,
    });
  }

  const safeBrainDir = validateBrainDir(brainDir, repoRoot);
  fs.mkdirSync(safeBrainDir, { recursive: true });

  const safeSlug = (feature ?? "session").replace(/[^a-zA-Z0-9_-]/g, "-");
  const outputFile = path.join(safeBrainDir, `retro-${safeSlug}.md`);
  const content = [
    `# Retrospective Summary: ${feature ?? "session"}`,
    "",
    `- **Generated At**: ${new Date().toISOString()}`,
    `- **Repository**: ${path.resolve(repoRoot)}`,
    `- **Brain Directory**: ${safeBrainDir}`,
    "",
  ].join("\n");

  fs.writeFileSync(outputFile, content, "utf-8");

  return okEnvelope("exec retro", {
    brain_dir: safeBrainDir,
    output_file: outputFile,
    ...(feature ? { feature } : {}),
  });
}
