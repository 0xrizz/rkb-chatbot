import fs from "node:fs";
import { execSync } from "node:child_process";
import { parseFrontmatterDocument, readFrontmatter } from "./frontmatter";
import { getTemplatePath } from "./paths";
import type { DraftSpecFrontmatter, LivingSpecFrontmatter } from "../types";

export class ScenarioLossError extends Error {
  public lostScenarios: string[];

  constructor(lostScenarios: string[]) {
    super(
      `Scenario loss detected: ${lostScenarios.length} scenario(s) from living spec are missing in draft: ${lostScenarios.map((s) => `"${s}"`).join(", ")}`
    );
    this.name = "ScenarioLossError";
    this.lostScenarios = lostScenarios;
  }
}

/**
 * Extracts scenario names from markdown content.
 * Matches:
 *  - Heading scenarios: `#### Scenario: <Name>` (and `### Scenario:`, etc.)
 *  - Gherkin scenario lines: `Scenario: <Name>` or `Scenario Outline: <Name>`
 */
export function extractScenarios(content: string): string[] {
  const scenarios: string[] = [];
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();

    // 1. Heading style: `#{1,6}\s+Scenario:\s*(.+)`
    const headingMatch = trimmed.match(/^#{1,6}\s+Scenario:\s*(.+)$/i);
    if (headingMatch) {
      const name = headingMatch[1].trim();
      if (name && !scenarios.includes(name)) {
        scenarios.push(name);
      }
      continue;
    }

    // 2. Gherkin / plain text style: `Scenario(?:\s+Outline)?:\s*(.+)`
    const gherkinMatch = trimmed.match(/^Scenario(?:\s+Outline)?:\s*(.+)$/i);
    if (gherkinMatch) {
      const name = gherkinMatch[1].trim();
      if (name && !scenarios.includes(name)) {
        scenarios.push(name);
      }
      continue;
    }
  }

  return scenarios;
}

/**
 * Compares scenarios between a draft spec and an existing living spec.
 * Returns lost scenarios (in living spec but dropped in draft) and preserved scenarios.
 */
export function checkScenarioLoss(
  draftContent: string,
  existingLivingContent: string
): {
  lost: string[];
  preserved: string[];
  draftScenarios: string[];
  existingScenarios: string[];
} {
  const existingScenarios = extractScenarios(existingLivingContent);
  const draftScenarios = extractScenarios(draftContent);

  const lost = existingScenarios.filter((s) => !draftScenarios.includes(s));
  const preserved = existingScenarios.filter((s) => draftScenarios.includes(s));

  return {
    lost,
    preserved,
    draftScenarios,
    existingScenarios,
  };
}

/**
 * Asserts that the draft specification does not silently drop historical scenarios
 * present in the existing living specification.
 * Throws ScenarioLossError if any scenario is lost.
 */
export function assertNoScenarioLoss(
  draftContent: string,
  existingLivingContent?: string
): void {
  if (!existingLivingContent || !existingLivingContent.trim()) {
    return;
  }

  const { lost } = checkScenarioLoss(draftContent, existingLivingContent);
  if (lost.length > 0) {
    throw new ScenarioLossError(lost);
  }
}

/**
 * Increments semantic version (major.minor.patch).
 * Defaults to bumping minor for feature/delta iterations (e.g. 1.0.0 -> 1.1.0).
 */
export function bumpVersion(
  currentVersion?: string,
  bumpType: "major" | "minor" | "patch" = "minor"
): string {
  if (!currentVersion || !currentVersion.trim()) {
    return "1.0.0";
  }

  const clean = currentVersion.trim().replace(/^v/i, "");
  const parts = clean.split(".").map((p) => Number.parseInt(p, 10));

  let major = Number.isNaN(parts[0]) ? 1 : parts[0];
  let minor = Number.isNaN(parts[1]) ? 0 : parts[1];
  let patch = Number.isNaN(parts[2]) ? 0 : parts[2];

  if (bumpType === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (bumpType === "patch") {
    patch += 1;
  } else {
    // minor (default)
    minor += 1;
    patch = 0;
  }

  return `${major}.${minor}.${patch}`;
}

/**
 * Returns current Git commit SHA via `git rev-parse HEAD`.
 * Falls back to "uncommitted" or defaultSha if command fails or not in a git repo.
 */
export function getGitCommit(repoRoot?: string, defaultSha: string = "uncommitted"): string {
  try {
    const cwd = repoRoot || process.cwd();
    const sha = execSync("git rev-parse HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf-8",
    }).trim();
    return sha || defaultSha;
  } catch {
    return defaultSha;
  }
}

export interface MergeSpecOptions {
  draftContent: string;
  existingLivingContent?: string;
  slug: string;
  boundedContext: string;
  commitSha?: string;
  date?: string;
  version?: string;
  dossiers?: string[];
  repoRoot?: string;
}

/**
 * Merges and transforms a draft spec structure into living spec template format.
 * Validates scenario loss guard against existing living spec if present.
 * Updates frontmatter AST to status: living, version, verified_commit, last_updated.
 */
export function mergeSpec(options: MergeSpecOptions): string {
  const {
    draftContent,
    existingLivingContent,
    slug,
    boundedContext,
    repoRoot,
    dossiers = [],
  } = options;

  // 1. Scenario Loss Guard check
  if (existingLivingContent && existingLivingContent.trim()) {
    assertNoScenarioLoss(draftContent, existingLivingContent);
  }

  // 2. Determine target version
  let targetVersion = options.version;
  if (!targetVersion) {
    if (existingLivingContent && existingLivingContent.trim()) {
      const existingFm = readFrontmatter<LivingSpecFrontmatter>(existingLivingContent);
      targetVersion = bumpVersion(existingFm.data.version || "1.0.0", "minor");
    } else {
      targetVersion = "1.0.0";
    }
  }

  // 3. Determine commit SHA & Date
  const commitSha = options.commitSha || getGitCommit(repoRoot);
  const date = options.date || new Date().toISOString().split("T")[0];

  // 4. Transform frontmatter using AST preservation
  const doc = parseFrontmatterDocument<LivingSpecFrontmatter>(draftContent);

  doc.set("status", "living");
  doc.set("version", targetVersion);
  doc.set("verified_commit", commitSha);
  doc.set("last_updated", date);
  doc.set("feature_slug", slug);
  doc.set("bounded_context", boundedContext);

  const currentTitle = doc.get<string>("title");
  if (currentTitle && typeof currentTitle === "string") {
    if (currentTitle.includes("Draft")) {
      doc.set("title", currentTitle.replace(/\bDraft\b/g, "Living"));
    }
  } else {
    doc.set("title", `${slug} Living Specification`);
  }

  // Remove draft-only frontmatter keys
  doc.delete("target_tracer_bullet");

  // 5. Transform Markdown Body
  let body = doc.getBody();

  // 5.1 Transform top title heading
  body = body.replace(/#\s+Draft\s+Spec:\s*(.*)/i, "# Living Spec: $1");

  // 5.2 Transform Lifecycle Note Callout
  const draftNotePattern = />\s*\[!NOTE\]\s*\r?\n>\s*\*\*Lifecycle Status: DRAFT\*\*[\s\S]*?(?=\r?\n---\r?\n|\r?\n##|\r?\n\r?\n|$)/i;
  let livingNoteReplacement = `> [!NOTE]\n> **Lifecycle Status: LIVING**  \n> This document is the authoritative Single Source of Truth (SSOT) for the as-built architecture and runtime contracts of this feature. Amendments require formal PR review, passing test suites, and updated verification metadata.`;

  if (repoRoot) {
    const tplPath = getTemplatePath("spec.template.md", repoRoot);
    if (fs.existsSync(tplPath)) {
      const tplContent = fs.readFileSync(tplPath, "utf-8");
      const noteMatch = tplContent.match(
        />\s*\[!NOTE\]\s*\r?\n>\s*\*\*Lifecycle Status: LIVING\*\*[\s\S]*?(?=\r?\n---\r?\n|\r?\n##|$)/i
      );
      if (noteMatch) {
        livingNoteReplacement = noteMatch[0].trim();
      }
    }
  }

  if (draftNotePattern.test(body)) {
    body = body.replace(draftNotePattern, livingNoteReplacement);
  }

  // 5.3 Build Provenance & Graduation History section
  const rshDossiers = dossiers.filter((d) => d.startsWith("RSH-"));
  const techDossiers = dossiers.filter((d) => d.startsWith("TECH-"));

  const rshText =
    rshDossiers.length > 0
      ? rshDossiers.map((d) => `  - [\`dossiers/${d}\`](dossiers/${d})`).join("\n")
      : `  - [\`dossiers/RSH-${slug}.md\`](dossiers/RSH-${slug}.md)`;

  const techText =
    techDossiers.length > 0
      ? techDossiers.map((d) => `  - [\`dossiers/${d}\`](dossiers/${d})`).join("\n")
      : `  - [\`dossiers/TECH-${slug}.md\`](dossiers/TECH-${slug}.md)`;

  const provenanceSection = `## Provenance & Graduation History

- **Originating Draft Spec**: Graduated from \`.scratch/${slug}/spec.draft.md\`.
- **Graduated Research Dossiers**:
${rshText}
- **Graduated Technical Dossiers**:
${techText}
- **Verification Sign-Off**:
  - Verified Commit SHA: \`${commitSha}\`
  - Sign-off Date: \`${date}\``;

  // 5.4 Replace Section 8 / Graduation Checklist if present, or append provenance
  const checklistPattern = /##\s+\d*\.?\s*Graduation Checklist[\s\S]*?(?=\r?\n##|$)/i;
  if (checklistPattern.test(body)) {
    body = body.replace(checklistPattern, provenanceSection);
  } else if (/##\s+Provenance & Graduation History/i.test(body)) {
    // Append graduation entry
    const deltaEntry = `\n\n### Delta Graduation (v${targetVersion})\n- Verified Commit SHA: \`${commitSha}\`\n- Sign-off Date: \`${date}\``;
    body = body + deltaEntry;
  } else {
    body = body.trimEnd() + `\n\n---\n\n${provenanceSection}\n`;
  }

  doc.setBody(body);
  return doc.toString();
}
