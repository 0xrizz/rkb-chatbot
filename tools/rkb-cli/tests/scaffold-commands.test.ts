import { describe, expect, test, beforeEach, afterEach, spyOn } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { runCommand } from "citty";
import { featureCommand, featureNewCommand } from "../src/commands/feature";
import { dossierCommand, dossierNewCommand } from "../src/commands/dossier";
import { ticketCommand, ticketNewCommand } from "../src/commands/ticket";
import { readFrontmatter } from "../src/core/frontmatter";
import { findRepoRoot } from "../src/core/paths";
import type {
  TicketFrontmatter,
  DossierFrontmatter,
  DraftSpecFrontmatter,
  JsonEnvelope,
} from "../src/types";

describe("Scaffolding Commands (feature, dossier, ticket)", () => {
  let tempDir: string;
  const realRepoRoot = findRepoRoot(__dirname);

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rkb-scaffold-test-"));
    // Copy docs/templates into fixture tempDir so paths resolve templates naturally
    const fixtureTemplates = path.join(tempDir, "docs", "templates");
    fs.mkdirSync(fixtureTemplates, { recursive: true });
    const realTemplates = path.join(realRepoRoot, "docs", "templates");
    for (const f of fs.readdirSync(realTemplates)) {
      fs.copyFileSync(path.join(realTemplates, f), path.join(fixtureTemplates, f));
    }
    // Also create AGENTS.md in tempDir so findRepoRoot stops at tempDir
    fs.writeFileSync(path.join(tempDir, "AGENTS.md"), "# AGENTS fixture\n");
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe("feature new", () => {
    test("copies spec.draft.template.md, populates frontmatter and creates directories", async () => {
      await runCommand(featureCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "--context",
          "fulfillment",
          "--root",
          tempDir,
        ],
      });

      const specPath = path.join(tempDir, ".scratch", "order-lifecycle", "spec.draft.md");
      const dossiersDir = path.join(tempDir, ".scratch", "order-lifecycle", "dossiers");
      const issuesDir = path.join(tempDir, ".scratch", "order-lifecycle", "issues");

      expect(fs.existsSync(specPath)).toBe(true);
      expect(fs.existsSync(dossiersDir)).toBe(true);
      expect(fs.existsSync(issuesDir)).toBe(true);

      const content = fs.readFileSync(specPath, "utf-8");
      const { data, body } = readFrontmatter<DraftSpecFrontmatter>(content);

      expect(data.feature_slug).toBe("order-lifecycle");
      expect(data.bounded_context).toBe("fulfillment");
      expect(data.status).toBe("draft");
      const today = new Date().toISOString().split("T")[0];
      expect(data.created_date).toBe(today);

      // Verify body has interpolated feature slug
      expect(body).toContain(".scratch/order-lifecycle/spec.draft.md");
      expect(body).toContain("./tests/verify-order-lifecycle.sh");
    });

    test("emits strictly valid JSON envelope when --json is passed", async () => {
      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      try {
        await runCommand(featureCommand, {
          rawArgs: [
            "new",
            "order-lifecycle",
            "--context",
            "fulfillment",
            "--root",
            tempDir,
            "--json",
          ],
        });

        const envelope: JsonEnvelope<{ featureSlug: string }> = JSON.parse(loggedOutput.trim());
        expect(envelope.success).toBe(true);
        if (envelope.success) {
          expect(envelope.data.featureSlug).toBe("order-lifecycle");
        }
      } finally {
        logSpy.mockRestore();
      }
    });

    test("validates kebab-case slug and rejects invalid slugs", async () => {
      let threw = false;
      try {
        await runCommand(featureCommand, {
          rawArgs: ["new", "Invalid_Slug!", "--root", tempDir],
        });
      } catch (err: any) {
        threw = true;
        expect(err.message).toContain("kebab-case");
      }
      expect(threw).toBe(true);
    });
  });

  describe("dossier new", () => {
    test("generates RSH dossier with valid frontmatter", async () => {
      fs.mkdirSync(path.join(tempDir, ".scratch", "order-lifecycle", "dossiers"), {
        recursive: true,
      });

      await runCommand(dossierCommand, {
        rawArgs: [
          "new",
          "rsh",
          "order-lifecycle",
          "Payment Gateway Investigation",
          "--root",
          tempDir,
        ],
      });

      const dossierPath = path.join(
        tempDir,
        ".scratch",
        "order-lifecycle",
        "dossiers",
        "RSH-order-lifecycle.md"
      );
      expect(fs.existsSync(dossierPath)).toBe(true);

      const content = fs.readFileSync(dossierPath, "utf-8");
      const { data, body } = readFrontmatter<DossierFrontmatter>(content);

      expect(data.dossier_id).toBe("RSH-order-lifecycle");
      expect(data.feature_slug).toBe("order-lifecycle");
      expect(data.status).toBe("approved");
      expect(data.date).toBe(new Date().toISOString().split("T")[0]);

      expect(body).toContain("Payment Gateway Investigation");
      expect(body).toContain("RSH-order-lifecycle");
    });

    test("generates TECH dossier with valid frontmatter", async () => {
      fs.mkdirSync(path.join(tempDir, ".scratch", "order-lifecycle", "dossiers"), {
        recursive: true,
      });

      await runCommand(dossierCommand, {
        rawArgs: [
          "new",
          "tech",
          "order-lifecycle",
          "State Machine Contract",
          "--root",
          tempDir,
        ],
      });

      const dossierPath = path.join(
        tempDir,
        ".scratch",
        "order-lifecycle",
        "dossiers",
        "TECH-order-lifecycle.md"
      );
      expect(fs.existsSync(dossierPath)).toBe(true);

      const content = fs.readFileSync(dossierPath, "utf-8");
      const { data, body } = readFrontmatter<DossierFrontmatter>(content);

      expect(data.dossier_id).toBe("TECH-order-lifecycle");
      expect(data.feature_slug).toBe("order-lifecycle");
      expect(data.status).toBe("active");
      expect(data.last_updated).toBe(new Date().toISOString().split("T")[0]);

      expect(body).toContain("State Machine Contract");
      expect(body).toContain("TECH-order-lifecycle");
    });

    test("emits valid JSON envelope when --json is requested", async () => {
      fs.mkdirSync(path.join(tempDir, ".scratch", "order-lifecycle", "dossiers"), {
        recursive: true,
      });

      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      try {
        await runCommand(dossierCommand, {
          rawArgs: [
            "new",
            "tech",
            "order-lifecycle",
            "State Machine Contract",
            "--root",
            tempDir,
            "--json",
          ],
        });

        const envelope: JsonEnvelope<{ dossierId: string; type: string }> =
          JSON.parse(loggedOutput.trim());
        expect(envelope.success).toBe(true);
        if (envelope.success) {
          expect(envelope.data.dossierId).toBe("TECH-order-lifecycle");
          expect(envelope.data.type).toBe("tech");
        }
      } finally {
        logSpy.mockRestore();
      }
    });

    test("rejects invalid dossier type", async () => {
      let threw = false;
      try {
        await runCommand(dossierCommand, {
          rawArgs: [
            "new",
            "invalid-type",
            "order-lifecycle",
            "Some Subject",
            "--root",
            tempDir,
          ],
        });
      } catch (err: any) {
        threw = true;
        expect(err.message).toContain("'rsh' or 'tech'");
      }
      expect(threw).toBe(true);
    });
  });

  describe("ticket new, claim, and resolve", () => {
    beforeEach(async () => {
      // Create feature scaffolding first
      await runCommand(featureCommand, {
        rawArgs: ["new", "order-lifecycle", "--root", tempDir],
      });
    });

    test("ticket new generates issues/BOT-01-<slug>.md with frontmatter and context pointers", async () => {
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Test Ticket One",
          "--status",
          "ready-for-agent",
          "--root",
          tempDir,
        ],
      });

      const ticketPath = path.join(
        tempDir,
        ".scratch",
        "order-lifecycle",
        "issues",
        "BOT-01-test-ticket-one.md"
      );
      expect(fs.existsSync(ticketPath)).toBe(true);

      const content = fs.readFileSync(ticketPath, "utf-8");
      const { data, body } = readFrontmatter<TicketFrontmatter>(content);

      expect(data.ticket_id).toBe("BOT-01-test-ticket-one");
      expect(data.parent_feature).toBe("order-lifecycle");
      expect(data.status).toBe("ready-for-agent");
      expect(data.type).toBe("tracer-bullet");

      // Verify title and context pointers
      expect(body).toContain("# Ticket [BOT-01]: Test Ticket One");
      expect(body).toContain(".scratch/order-lifecycle/spec.draft.md");
      expect(body).toContain(".scratch/order-lifecycle/dossiers/TECH-order-lifecycle.md");
    });

    test("ticket new defaults status to needs-triage and sets blockers when provided", async () => {
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "2",
          "Second Task",
          "--blocked-by",
          "BOT-01",
          "--root",
          tempDir,
        ],
      });

      const ticketPath = path.join(
        tempDir,
        ".scratch",
        "order-lifecycle",
        "issues",
        "BOT-02-second-task.md"
      );
      expect(fs.existsSync(ticketPath)).toBe(true);

      const content = fs.readFileSync(ticketPath, "utf-8");
      const { data, body } = readFrontmatter<TicketFrontmatter>(content);

      expect(data.ticket_id).toBe("BOT-02-second-task");
      expect(data.status).toBe("needs-triage");
      expect(data.blocked_by).toEqual(["BOT-01"]);
      expect(body).toContain("- Preceding Tickets: BOT-01");
    });

    test("ticket new outputs JSON envelope when --json is provided", async () => {
      let loggedOutput = "";
      const logSpy = spyOn(console, "log").mockImplementation((msg: string) => {
        loggedOutput += msg + "\n";
      });

      try {
        await runCommand(ticketCommand, {
          rawArgs: [
            "new",
            "order-lifecycle",
            "3",
            "Third Task",
            "--root",
            tempDir,
            "--json",
          ],
        });

        const envelope: JsonEnvelope<{ ticketId: string; status: string }> =
          JSON.parse(loggedOutput.trim());
        expect(envelope.success).toBe(true);
        if (envelope.success) {
          expect(envelope.data.ticketId).toBe("BOT-03-third-task");
          expect(envelope.data.status).toBe("needs-triage");
        }
      } finally {
        logSpy.mockRestore();
      }
    });

    test("ticket claim mutates status to in-progress", async () => {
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

      await runCommand(ticketCommand, {
        rawArgs: ["claim", "order-lifecycle", "BOT-01", "--root", tempDir],
      });

      const ticketPath = path.join(
        tempDir,
        ".scratch",
        "order-lifecycle",
        "issues",
        "BOT-01-scaffold-seam.md"
      );
      const content = fs.readFileSync(ticketPath, "utf-8");
      const { data } = readFrontmatter<TicketFrontmatter>(content);

      expect(data.status).toBe("in-progress");
    });

    test("ticket resolve mutates status to resolved", async () => {
      await runCommand(ticketCommand, {
        rawArgs: [
          "new",
          "order-lifecycle",
          "1",
          "Scaffold Seam",
          "--status",
          "in-progress",
          "--root",
          tempDir,
        ],
      });

      await runCommand(ticketCommand, {
        rawArgs: ["resolve", "order-lifecycle", "1", "--root", tempDir],
      });

      const ticketPath = path.join(
        tempDir,
        ".scratch",
        "order-lifecycle",
        "issues",
        "BOT-01-scaffold-seam.md"
      );
      const content = fs.readFileSync(ticketPath, "utf-8");
      const { data } = readFrontmatter<TicketFrontmatter>(content);

      expect(data.status).toBe("resolved");
    });

    test("ticket claim and resolve fail with error if ticket not found", async () => {
      let claimFailed = false;
      try {
        await runCommand(ticketCommand, {
          rawArgs: ["claim", "order-lifecycle", "BOT-99", "--root", tempDir],
        });
      } catch (err: any) {
        claimFailed = true;
        expect(err.message).toContain("not found");
      }
      expect(claimFailed).toBe(true);

      let resolveFailed = false;
      try {
        await runCommand(ticketCommand, {
          rawArgs: ["resolve", "order-lifecycle", "BOT-99", "--root", tempDir],
        });
      } catch (err: any) {
        resolveFailed = true;
        expect(err.message).toContain("not found");
      }
      expect(resolveFailed).toBe(true);
    });
  });
});
