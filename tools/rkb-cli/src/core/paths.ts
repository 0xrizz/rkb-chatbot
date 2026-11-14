import path from "node:path";
import fs from "node:fs";

/**
 * Finds the repository root by walking up from startDir until finding AGENTS.md or .git.
 */
export function findRepoRoot(startDir?: string): string {
  let curr = path.resolve(startDir ?? process.cwd());

  while (true) {
    if (
      fs.existsSync(path.join(curr, "AGENTS.md")) ||
      fs.existsSync(path.join(curr, ".git"))
    ) {
      return curr;
    }

    const parent = path.dirname(curr);
    if (parent === curr) {
      // Reached filesystem root, fallback to startDir or cwd
      return path.resolve(startDir ?? process.cwd());
    }
    curr = parent;
  }
}

/**
 * Returns the path to the workspace staging scratch directory (.scratch/).
 */
export function getScratchRoot(repoRoot?: string): string {
  return path.join(repoRoot ?? findRepoRoot(), ".scratch");
}

/**
 * Returns the staging scratch directory for a specific feature slug (.scratch/<slug>/).
 */
export function getFeatureScratchDir(featureSlug: string, repoRoot?: string): string {
  return path.join(getScratchRoot(repoRoot), featureSlug);
}

/**
 * Returns the root path to graduated living specs (docs/specs/).
 */
export function getSpecsRoot(repoRoot?: string): string {
  return path.join(repoRoot ?? findRepoRoot(), "docs", "specs");
}

/**
 * Returns the bounded context directory under living specs (docs/specs/<context>/).
 */
export function getContextSpecsDir(context: string, repoRoot?: string): string {
  return path.join(getSpecsRoot(repoRoot), context);
}

/**
 * Returns the path to the markdown templates directory (docs/templates/).
 */
export function getTemplatesRoot(repoRoot?: string): string {
  return path.join(repoRoot ?? findRepoRoot(), "docs", "templates");
}

/**
 * Returns the absolute path to a specific template file.
 */
export function getTemplatePath(templateName: string, repoRoot?: string): string {
  return path.join(getTemplatesRoot(repoRoot), templateName);
}
