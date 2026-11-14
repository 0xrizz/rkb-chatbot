import { describe, expect, test, beforeEach, afterEach, spyOn } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { runCommand } from "citty";
import { frontierCommand } from "../src/commands/frontier";
import { validateCommand } from "../src/commands/validate";
import { instructionsCommand } from "../src/commands/instructions";
import { featureCommand } from "../src/commands/feature";
import { ticketCommand } from "../src/commands/ticket";
import { dossierCommand } from "../src/commands/dossier";
import { findRepoRoot } from "../src/core/paths";
import type { FrontierResult, JsonEnvelope } from "../src/types";

describe("Analysis & Agent Instruction Commands (frontier, validate, instructions)", () => {
  let tempDir: string;
  const realRepoRoot = findRepoRoot(__dirname);

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rkb-analysis-test-"));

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
      `# AGENTS fixture
## Spec-Driven Development (SDD) Workflow
1. JIT Tracer Bullets: Focus on vertical tracer-bullet slices.
2. Workspace Staging (.scratch/): In-flight work resides inside .scratch/<feature-slug>/.
3. Context-Shielding Dossier Pipeline: Tickets link to dossiers/TECH-*.md and dossiers/RSH-*.md.
4. Living Specs Graduation: Graduate after all tickets pass TDD.
`
    );

    // Create root GLOSSARY.md fixture
    fs.writeFileSync(
      path.join(tempDir, "GLOSSARY.md"),
      `# Domain Glossary
## Commercial and Order Lifecycle
**Order Draft**: Ephemeral collection of customer preferences.
**Mandatory Slot Tuple**: The four required attributes for a valid order.
`
    );
  });

  afterEach(() => {
    process.exitCode = 0;
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("frontier command", () => {
    test("returns array of startable tickets matching status == 'ready-for-agent' whose blockers are all resolved", async () => {
      // 1. Scaffold feature
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--root", tempDir],
      });

      // 2. Create ticket 1: ready-for-agent, no blockers
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Scaffold Seam",
          "--status",
          "ready-for-agent",
          "--root",
          tempDir,
        ],
      });

      // 3. Create ticket 2: ready-for-agent, blocked by BOT-01
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "2",
          "Core Implementation",
          "--status",
          "ready-for-agent",
          "--blocked-by",
          "BOT-01",
          "--root",
          tempDir,
        ],
      });

      // 4. Create ticket 3: needs-triage, no blockers
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "3",
          "Triage Task",
          "--status",
          "needs-triage",
          "--root",
          tempDir,
        ],
      });

      // Execute frontier via runCommand with --json
      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(frontierCommand, {
        rawArgs: ["order-lifecycle", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed: JsonEnvelope<FrontierResult> = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.frontier).toBeDefined();
        // Only BOT-01 should be in the frontier:
        // BOT-02 is blocked by unresolved BOT-01
        // BOT-03 has status needs-triage (not ready-for-agent)
        expect(parsed.data.frontier.length).toBe(1);
        expect(parsed.data.frontier[0].id).toContain("BOT-01");
      }

      // Now resolve BOT-01 and verify BOT-02 moves into frontier
      await runCommand(ticketCommand, {
        rawArgs: ["resolve", "order-lifecycle", "BOT-01", "--root", tempDir],
      });

      loggedOutput = "";
      const logSpy2 = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(frontierCommand, {
        rawArgs: ["order-lifecycle", "--json", "--root", tempDir],
      });

      logSpy2.mockRestore();

      const parsedAfterResolve: JsonEnvelope<FrontierResult> = JSON.parse(loggedOutput.trim());
      expect(parsedAfterResolve.success).toBe(true);
      if (parsedAfterResolve.success) {
        expect(parsedAfterResolve.data.frontier.length).toBe(1);
        expect(parsedAfterResolve.data.frontier[0].id).toContain("BOT-02");
      }
    });

    test("detects circular dependency and reports cycles", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "cycle-feature", "--root", tempDir],
      });

      // Ticket 1 blocked by BOT-02
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "cycle-feature",
          "1",
          "Task A",
          "--status",
          "ready-for-agent",
          "--blocked-by",
          "BOT-02",
          "--root",
          tempDir,
        ],
      });

      // Ticket 2 blocked by BOT-01
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "cycle-feature",
          "2",
          "Task B",
          "--status",
          "ready-for-agent",
          "--blocked-by",
          "BOT-01",
          "--root",
          tempDir,
        ],
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(frontierCommand, {
        rawArgs: ["cycle-feature", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed: JsonEnvelope<FrontierResult> = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.frontier.length).toBe(0);
        expect(parsed.data.cycles.length).toBeGreaterThan(0);
      }
    });

    test("fails gracefully when feature does not exist", async () => {
      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(frontierCommand, {
        rawArgs: ["nonexistent-feature", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(false);
      expect(parsed.error.code).toBe("FEATURE_NOT_FOUND");
    });
  });

  describe("validate command", () => {
    test("validates valid feature scratch workspace without errors", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--root", tempDir],
      });

      await runCommand(dossierCommand, {
        rawArgs: [
          "new",
          "tech",
          "order-lifecycle",
          "Order Schemas",
          "--root",
          tempDir,
        ],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "First Ticket",
          "--status",
          "ready-for-agent",
          "--root",
          tempDir,
        ],
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(validateCommand, {
        rawArgs: ["order-lifecycle", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(true);
      expect(parsed.data.valid).toBe(true);
      expect(parsed.data.errors.length).toBe(0);
    });

    test("flags invalid triage statuses", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "invalid-status-feat", "--root", tempDir],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "invalid-status-feat",
          "1",
          "Valid Ticket",
          "--status",
          "ready-for-agent",
          "--root",
          tempDir,
        ],
      });

      // Manually mutate status to an invalid value
      const ticketPath = path.join(
        tempDir,
        ".scratch",
        "invalid-status-feat",
        "issues",
        "BOT-01-valid-ticket.md"
      );
      const content = fs.readFileSync(ticketPath, "utf-8");
      fs.writeFileSync(
        ticketPath,
        content.replace("status: ready-for-agent", "status: arbitrary-invalid-status"),
        "utf-8"
      );

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(validateCommand, {
        rawArgs: ["invalid-status-feat", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(false);
      expect(parsed.error.code).toBe("VALIDATION_FAILED");
      const errors = parsed.error.details.errors;
      expect(errors.some((e: any) => e.type === "status")).toBe(true);
    });

    test("flags missing context pointer files", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "missing-pointer-feat", "--root", tempDir],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "missing-pointer-feat",
          "1",
          "Ticket With Bad Pointer",
          "--status",
          "ready-for-agent",
          "--root",
          tempDir,
        ],
      });

      // Mutate ticket to point to a non-existent TECH dossier
      const ticketPath = path.join(
        tempDir,
        ".scratch",
        "missing-pointer-feat",
        "issues",
        "BOT-01-ticket-with-bad-pointer.md"
      );
      let content = fs.readFileSync(ticketPath, "utf-8");
      // Append a non-existent context pointer
      content = content.replace(
        "## 3. Context Pointers",
        "## 3. Context Pointers\n- **Missing Wire Schema**: [`dossiers/TECH-missing.md`](../dossiers/TECH-missing.md)"
      );
      fs.writeFileSync(ticketPath, content, "utf-8");

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(validateCommand, {
        rawArgs: ["missing-pointer-feat", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(false);
      const errors = parsed.error.details.errors;
      expect(errors.some((e: any) => e.type === "context-pointer")).toBe(true);
    });

    test("flags DAG cycles during validation", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "cycle-validation", "--root", tempDir],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "cycle-validation",
          "1",
          "Ticket Alpha",
          "--blocked-by",
          "BOT-02",
          "--root",
          tempDir,
        ],
      });

      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "cycle-validation",
          "2",
          "Ticket Beta",
          "--blocked-by",
          "BOT-01",
          "--root",
          tempDir,
        ],
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(validateCommand, {
        rawArgs: ["cycle-validation", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(false);
      const errors = parsed.error.details.errors;
      expect(errors.some((e: any) => e.type === "cycle")).toBe(true);
    });

    test("validates all features when --all is specified", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "feature-a", "--root", tempDir],
      });
      await runCommand(featureCommand, {
        rawArgs: ["new", "feature-b", "--root", tempDir],
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(validateCommand, {
        rawArgs: ["--all", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(true);
      expect(parsed.data.featuresChecked).toContain("feature-a");
      expect(parsed.data.featuresChecked).toContain("feature-b");
    });
  });

  describe("instructions command", () => {
    test("synthesizes autonomous prompt with ticket, TECH schemas, glossary, and AGENTS rules", async () => {
      // 1. Scaffold feature and tech dossier
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--root", tempDir],
      });

      await runCommand(dossierCommand, {
        rawArgs: [
          "new",
          "tech",
          "order-lifecycle",
          "Order Schemas",
          "--root",
          tempDir,
        ],
      });

      // 2. Create ticket
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Implement State Machine",
          "--status",
          "ready-for-agent",
          "--root",
          tempDir,
        ],
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(instructionsCommand, {
        rawArgs: ["order-lifecycle", "BOT-01", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(true);
      expect(parsed.data.ticketId).toContain("BOT-01");
      expect(parsed.data.prompt).toBeDefined();

      const prompt = parsed.data.prompt;
      // Prompt must include governance rules from AGENTS.md
      expect(prompt).toContain("Spec-Driven Development (SDD) Workflow");
      // Prompt must include the ticket details
      expect(prompt).toContain("BOT-01");
      expect(prompt).toContain("Implement State Machine");
      expect(prompt).toContain("Acceptance Criteria");
      // Prompt must include Technical Schema from TECH-order-lifecycle.md
      expect(prompt).toContain("Technical Dossier");
      // Prompt must include Domain Glossary from GLOSSARY.md
      expect(prompt).toContain("Domain Glossary");
    });

    test("fails gracefully when ticket is not found", async () => {
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--root", tempDir],
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      await runCommand(instructionsCommand, {
        rawArgs: ["order-lifecycle", "BOT-99", "--json", "--root", tempDir],
      });

      logSpy.mockRestore();

      const parsed = JSON.parse(loggedOutput.trim());
      expect(parsed.success).toBe(false);
      expect(parsed.error.code).toBe("TICKET_NOT_FOUND");
    });
  });
});
