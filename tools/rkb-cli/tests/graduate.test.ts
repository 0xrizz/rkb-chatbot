import { describe, expect, test, beforeEach, afterEach, spyOn } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { runCommand } from "citty";
import { graduateCommand } from "../src/commands/graduate";
import { featureCommand } from "../src/commands/feature";
import { ticketCommand } from "../src/commands/ticket";
import { dossierCommand } from "../src/commands/dossier";
import {
  extractScenarios,
  checkScenarioLoss,
  bumpVersion,
  mergeSpec,
} from "../src/core/spec-merger";
import { readFrontmatter } from "../src/core/frontmatter";
import { findRepoRoot } from "../src/core/paths";
import type { LivingSpecFrontmatter, GraduateResult, JsonEnvelope } from "../src/types";

describe("Feature Graduation Engine & Scenario Loss Guard", () => {
  let tempDir: string;
  const realRepoRoot = findRepoRoot(__dirname);

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rkb-graduate-test-"));

    // Copy docs/templates into fixture tempDir
    const fixtureTemplates = path.join(tempDir, "docs", "templates");
    fs.mkdirSync(fixtureTemplates, { recursive: true });
    const realTemplates = path.join(realRepoRoot, "docs", "templates");
    for (const f of fs.readdirSync(realTemplates)) {
      fs.copyFileSync(path.join(realTemplates, f), path.join(fixtureTemplates, f));
    }

    // Create root AGENTS.md fixture
    fs.writeFileSync(
      path.join(tempDir, "AGENTS.md"),
      `# AGENTS fixture\n## Spec-Driven Development (SDD) Workflow\n`
    );

    // Create root GLOSSARY.md fixture
    fs.writeFileSync(
      path.join(tempDir, "GLOSSARY.md"),
      `# Domain Glossary\n`
    );
  });

  afterEach(() => {
    process.exitCode = 0;
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("spec-merger core utilities", () => {
    test("extracts #### Scenario: headings and gherkin Scenario: lines correctly", () => {
      const markdown = `
# Draft Spec: Example

## 3. User Stories
### Story 1
#### Scenario: First Heading Scenario
\`\`\`gherkin
Scenario: Gherkin Block Scenario
  Given something
\`\`\`

#### Scenario: Second Heading Scenario
      `;

      const scenarios = extractScenarios(markdown);
      expect(scenarios).toContain("First Heading Scenario");
      expect(scenarios).toContain("Gherkin Block Scenario");
      expect(scenarios).toContain("Second Heading Scenario");
      expect(scenarios.length).toBe(3);
    });

    test("detects scenario loss between draft and living specs", () => {
      const livingSpec = `
#### Scenario: Existing Alpha
#### Scenario: Existing Beta
      `;

      const draftWithoutBeta = `
#### Scenario: Existing Alpha
#### Scenario: New Gamma
      `;

      const { lost, preserved } = checkScenarioLoss(draftWithoutBeta, livingSpec);
      expect(lost).toEqual(["Existing Beta"]);
      expect(preserved).toEqual(["Existing Alpha"]);
    });

    test("bumpVersion increments semantic versions correctly", () => {
      expect(bumpVersion("1.0.0")).toBe("1.1.0");
      expect(bumpVersion("1.0.0", "minor")).toBe("1.1.0");
      expect(bumpVersion("1.0.0", "patch")).toBe("1.0.1");
      expect(bumpVersion("1.2.3", "major")).toBe("2.0.0");
    });
  });

  describe("graduate command", () => {
    test("aborts if any ticket in .scratch/<slug>/issues/ is not resolved", async () => {
      // 1. Scaffold feature
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--context", "ordering", "--root", tempDir],
      });

      // 2. Create ticket 1 (resolved)
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Ticket Alpha",
          "--status",
          "resolved",
          "--root",
          tempDir,
        ],
      });

      // 3. Create ticket 2 (in-progress)
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "2",
          "Ticket Beta",
          "--status",
          "in-progress",
          "--root",
          tempDir,
        ],
      });

      let capturedError: any = null;
      try {
        await runCommand(graduateCommand, {
          rawArgs: ["order-lifecycle", "ordering", "--root", tempDir],
        });
      } catch (e) {
        capturedError = e;
      }

      expect(process.exitCode).toBe(1);
      // Feature scratch workspace must not be deleted
      const scratchDir = path.join(tempDir, ".scratch", "order-lifecycle");
      expect(fs.existsSync(scratchDir)).toBe(true);

      // Living spec must not be created
      const livingSpecPath = path.join(
        tempDir,
        "docs",
        "specs",
        "ordering",
        "order-lifecycle",
        "spec.md"
      );
      expect(fs.existsSync(livingSpecPath)).toBe(false);
    });

    test("aborts if spec.draft.md is missing or invalid", async () => {
      const scratchDir = path.join(tempDir, ".scratch", "broken-feature");
      fs.mkdirSync(path.join(scratchDir, "issues"), { recursive: true });

      // Run with missing spec.draft.md
      try {
        await runCommand(graduateCommand, {
          rawArgs: ["broken-feature", "ordering", "--root", tempDir],
        });
      } catch {}

      expect(process.exitCode).toBe(1);

      // Write invalid spec.draft.md (corrupted YAML)
      fs.writeFileSync(
        path.join(scratchDir, "spec.draft.md"),
        `---\ntitle: [Unclosed YAML\nstatus: draft\n---\n# Broken Spec`
      );

      process.exitCode = 0;
      try {
        await runCommand(graduateCommand, {
          rawArgs: ["broken-feature", "ordering", "--root", tempDir],
        });
      } catch {}

      expect(process.exitCode).toBe(1);
    });

    test("scenario loss guard aborts if draft drops historical scenarios from living spec", async () => {
      // 1. Setup pre-existing living spec with 2 scenarios
      const livingDir = path.join(
        tempDir,
        "docs",
        "specs",
        "ordering",
        "order-lifecycle"
      );
      fs.mkdirSync(livingDir, { recursive: true });
      fs.writeFileSync(
        path.join(livingDir, "spec.md"),
        `---
title: "Order Lifecycle Living Specification"
feature_slug: "order-lifecycle"
bounded_context: "ordering"
status: living
version: "1.0.0"
verified_commit: "deadbeef"
last_updated: "2026-01-01"
---

# Living Spec: Order Lifecycle

## 3. User Stories & Acceptance Scenarios
#### Scenario: Payment via QRIS
#### Scenario: Payment via Cash
`
      );

      // 2. Scaffold feature in scratch with a draft dropping 'Payment via QRIS'
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--context", "ordering", "--root", tempDir],
      });

      // Resolve all tickets in scratch
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Add Credit Card",
          "--status",
          "resolved",
          "--root",
          tempDir,
        ],
      });

      // Overwrite draft spec omitting 'Payment via QRIS'
      const draftPath = path.join(tempDir, ".scratch", "order-lifecycle", "spec.draft.md");
      fs.writeFileSync(
        draftPath,
        `---
title: "Order Lifecycle Draft Specification"
feature_slug: "order-lifecycle"
bounded_context: "ordering"
status: draft
author: "Agent"
created_date: "2026-11-14"
---

# Draft Spec: Order Lifecycle

## 3. User Stories & Acceptance Scenarios
#### Scenario: Payment via Cash
#### Scenario: Payment via Credit Card
`
      );

      // 3. Run graduate command
      let capturedError: any = null;
      try {
        await runCommand(graduateCommand, {
          rawArgs: ["order-lifecycle", "ordering", "--root", tempDir],
        });
      } catch (e) {
        capturedError = e;
      }

      expect(process.exitCode).toBe(1);

      // Living spec must remain untouched
      const livingContent = fs.readFileSync(path.join(livingDir, "spec.md"), "utf-8");
      expect(livingContent).toContain("Payment via QRIS");
      expect(livingContent).not.toContain("Payment via Credit Card");

      // Scratchpad must NOT be deleted
      expect(fs.existsSync(draftPath)).toBe(true);
    });

    test("merges delta requirements into living spec when all historical scenarios are preserved", async () => {
      // 1. Setup pre-existing living spec with 2 scenarios
      const livingDir = path.join(
        tempDir,
        "docs",
        "specs",
        "ordering",
        "order-lifecycle"
      );
      fs.mkdirSync(livingDir, { recursive: true });
      fs.writeFileSync(
        path.join(livingDir, "spec.md"),
        `---
title: "Order Lifecycle Living Specification"
feature_slug: "order-lifecycle"
bounded_context: "ordering"
status: living
version: "1.0.0"
verified_commit: "initialsha"
last_updated: "2026-01-01"
---

# Living Spec: Order Lifecycle

## 3. User Stories & Acceptance Scenarios
#### Scenario: Payment via QRIS
#### Scenario: Payment via Cash
`
      );

      // 2. Setup scratch with draft containing existing + new scenarios
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--context", "ordering", "--root", tempDir],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Add Credit Card",
          "--status",
          "resolved",
          "--root",
          tempDir,
        ],
      });

      const draftPath = path.join(tempDir, ".scratch", "order-lifecycle", "spec.draft.md");
      fs.writeFileSync(
        draftPath,
        `---
title: "Order Lifecycle Draft Specification"
feature_slug: "order-lifecycle"
bounded_context: "ordering"
status: draft
author: "Agent"
created_date: "2026-11-14"
---

# Draft Spec: Order Lifecycle

> [!NOTE]
> **Lifecycle Status: DRAFT**  
> This specification resides in .scratch/order-lifecycle/spec.draft.md.

---

## 3. User Stories & Acceptance Scenarios
#### Scenario: Payment via QRIS
#### Scenario: Payment via Cash
#### Scenario: Payment via Credit Card
`
      );

      // 3. Graduate successfully
      await runCommand(graduateCommand, {
        rawArgs: ["order-lifecycle", "ordering", "--root", tempDir],
      });

      expect(process.exitCode).toBe(0);

      // Check living spec
      const targetSpecPath = path.join(livingDir, "spec.md");
      expect(fs.existsSync(targetSpecPath)).toBe(true);
      const graduatedContent = fs.readFileSync(targetSpecPath, "utf-8");

      const { data: fm } = readFrontmatter<LivingSpecFrontmatter>(graduatedContent);
      expect(fm.status).toBe("living");
      expect(fm.version).toBe("1.1.0"); // bumped from 1.0.0
      expect(fm.feature_slug).toBe("order-lifecycle");
      expect(fm.bounded_context).toBe("ordering");

      // Verify all scenarios are present
      expect(graduatedContent).toContain("Payment via QRIS");
      expect(graduatedContent).toContain("Payment via Cash");
      expect(graduatedContent).toContain("Payment via Credit Card");

      // Verify draft lifecycle note converted to living SSOT note
      expect(graduatedContent).toContain("# Living Spec: Order Lifecycle");
      expect(graduatedContent).toContain("**Lifecycle Status: LIVING**");

      // Scratch directory must be cleaned up
      expect(fs.existsSync(path.join(tempDir, ".scratch", "order-lifecycle"))).toBe(false);
    });

    test("updates frontmatter to status: living, version 1.0.0, commit SHA, and moves dossiers on initial graduation", async () => {
      // 1. Scaffold feature
      await runCommand(featureCommand, {
        rawArgs: ["new", "inventory-sync", "--context", "inventory", "--root", tempDir],
      });

      // 2. Create technical dossier and research dossier
      await runCommand(dossierCommand, {
        rawArgs: ["new", "tech", "inventory-sync", "Inventory Schema", "--root", tempDir],
      });
      await runCommand(dossierCommand, {
        rawArgs: ["new", "rsh", "inventory-sync", "Sync Strategy", "--root", tempDir],
      });

      // 3. Create ticket and resolve it
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "inventory-sync",
          "1",
          "Build Sync Engine",
          "--status",
          "resolved",
          "--root",
          tempDir,
        ],
      });

      // 4. Graduate feature
      await runCommand(graduateCommand, {
        rawArgs: ["inventory-sync", "inventory", "--root", tempDir],
      });

      expect(process.exitCode).toBe(0);

      const targetDir = path.join(tempDir, "docs", "specs", "inventory", "inventory-sync");
      const targetSpecPath = path.join(targetDir, "spec.md");
      expect(fs.existsSync(targetSpecPath)).toBe(true);

      const content = fs.readFileSync(targetSpecPath, "utf-8");
      const { data: fm } = readFrontmatter<LivingSpecFrontmatter>(content);

      expect(fm.status).toBe("living");
      expect(fm.version).toBe("1.0.0");
      expect(fm.feature_slug).toBe("inventory-sync");
      expect(fm.bounded_context).toBe("inventory");
      expect(typeof fm.verified_commit).toBe("string");
      expect(typeof fm.last_updated).toBe("string");

      // Dossiers must be moved
      const targetDossiersDir = path.join(targetDir, "dossiers");
      expect(fs.existsSync(targetDossiersDir)).toBe(true);
      expect(fs.existsSync(path.join(targetDossiersDir, "TECH-inventory-sync.md"))).toBe(true);
      expect(fs.existsSync(path.join(targetDossiersDir, "RSH-inventory-sync.md"))).toBe(true);

      // Scratch directory must be deleted
      expect(fs.existsSync(path.join(tempDir, ".scratch", "inventory-sync"))).toBe(false);
    });

    test("emits strictly valid JSON envelope when --json is passed", async () => {
      // 1. Scaffold feature
      await runCommand(featureCommand, {
        rawArgs: ["new", "crm-contacts", "--context", "crm", "--root", tempDir],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "crm-contacts",
          "1",
          "Resolve Contact",
          "--status",
          "resolved",
          "--root",
          tempDir,
        ],
      });

      let stdoutOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        stdoutOutput += `${msg}\n`;
      });

      try {
        await runCommand(graduateCommand, {
          rawArgs: ["crm-contacts", "crm", "--json", "--root", tempDir],
        });
      } finally {
        logSpy.mockRestore();
      }

      expect(process.exitCode).toBe(0);

      const parsed: JsonEnvelope<GraduateResult> = JSON.parse(stdoutOutput.trim());
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.featureSlug).toBe("crm-contacts");
        expect(parsed.data.boundedContext).toBe("crm");
        expect(parsed.data.version).toBe("1.0.0");
        expect(parsed.data.scratchDeleted).toBe(true);
      }
    });
  });
});
