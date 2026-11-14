import { describe, expect, test } from "bun:test";
import {
  findRepoRoot,
  getScratchRoot,
  getFeatureScratchDir,
  getSpecsRoot,
  getContextSpecsDir,
  getTemplatesRoot,
  getTemplatePath,
} from "../src/core/paths";
import path from "node:path";
import fs from "node:fs";

describe("Path Resolution Helper", () => {
  test("findRepoRoot finds repository root containing AGENTS.md and .git", () => {
    const root = findRepoRoot(__dirname);
    expect(fs.existsSync(path.join(root, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".git"))).toBe(true);
  });

  test("resolves standard SDD roots", () => {
    const root = findRepoRoot();
    expect(getScratchRoot(root)).toBe(path.join(root, ".scratch"));
    expect(getFeatureScratchDir("my-feature", root)).toBe(
      path.join(root, ".scratch", "my-feature")
    );
    expect(getSpecsRoot(root)).toBe(path.join(root, "docs", "specs"));
    expect(getContextSpecsDir("customer-facing", root)).toBe(
      path.join(root, "docs", "specs", "customer-facing")
    );
    expect(getTemplatesRoot(root)).toBe(path.join(root, "docs", "templates"));
    expect(getTemplatePath("ticket.template.md", root)).toBe(
      path.join(root, "docs", "templates", "ticket.template.md")
    );
  });
});
