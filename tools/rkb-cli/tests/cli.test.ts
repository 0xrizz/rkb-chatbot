import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { mainCommand, getExitCodeForError, resolveSubCommand } from "../src/cli";

describe("CLI Entrypoint & Command Dispatcher", () => {
  it("defines mainCommand with all 7 SDD subcommands registered", () => {
    expect(mainCommand.meta?.name).toBe("rkb");
    expect(mainCommand.meta?.description).toContain("Agent Developer CLI");

    const subs = mainCommand.subCommands as Record<string, any>;
    expect(subs).toBeDefined();
    expect(subs.feature).toBeDefined();
    expect(subs.dossier).toBeDefined();
    expect(subs.ticket).toBeDefined();
    expect(subs.frontier).toBeDefined();
    expect(subs.validate).toBeDefined();
    expect(subs.instructions).toBeDefined();
    expect(subs.graduate).toBeDefined();
  });

  it("classifies error codes into proper exit codes (1: domain, 2: arg, 3: IO)", () => {
    // Argument errors -> 2
    expect(getExitCodeForError({ name: "CLIError", message: "Bad arg" })).toBe(2);
    expect(getExitCodeForError({ code: "EARG", message: "Missing arg" })).toBe(2);
    expect(getExitCodeForError({ code: "E_NO_COMMAND", message: "No command" })).toBe(2);
    expect(getExitCodeForError({ message: "Missing required positional argument: SLUG" })).toBe(2);
    expect(getExitCodeForError({ message: "Unknown command foo" })).toBe(2);

    // IO errors -> 3
    expect(getExitCodeForError({ code: "ENOENT", message: "File not found" })).toBe(3);
    expect(getExitCodeForError({ code: "EACCES", message: "Permission denied" })).toBe(3);
    expect(getExitCodeForError({ code: "EISDIR", message: "Is a directory" })).toBe(3);

    // Domain / validation / generic errors -> 1
    expect(getExitCodeForError(new Error("Validation failure"))).toBe(1);
    expect(getExitCodeForError(null)).toBe(1);
  });

  it("resolves nested subcommands for help and execution", async () => {
    const [featureCmd, parent1] = await resolveSubCommand(mainCommand, ["feature"]);
    expect(featureCmd.meta?.name).toBe("feature");
    expect(parent1).toBe(mainCommand);

    const [featureNewCmd, parent2] = await resolveSubCommand(mainCommand, ["feature", "new"]);
    expect(featureNewCmd.meta?.name).toBe("new");
    expect(parent2.meta?.name).toBe("feature");

    const [ticketResolveCmd, parent3] = await resolveSubCommand(mainCommand, ["ticket", "resolve"]);
    expect(ticketResolveCmd.meta?.name).toBe("resolve");
    expect(parent3.meta?.name).toBe("ticket");
  });

  describe("Subprocess Integration Tests via bun src/cli.ts", () => {
    const cliScript = path.resolve(__dirname, "../src/cli.ts");
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "rkb-cli-test-"));
      // Create minimal repository structure
      fs.writeFileSync(path.join(tempDir, "AGENTS.md"), "# Root Agent File\n");
      fs.mkdirSync(path.join(tempDir, ".git"), { recursive: true });
      fs.mkdirSync(path.join(tempDir, "docs/templates"), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, "docs/templates/spec.draft.template.md"),
        `---\nfeature_slug: <feature-slug>\nbounded_context: <bounded-context>\nstatus: draft\n---\n# Feature Spec: <feature-slug>\n`
      );
      fs.writeFileSync(
        path.join(tempDir, "docs/templates/ticket.template.md"),
        `---\nticket_id: BOT-NN-ticket-slug\ntitle: Ticket Title\nstatus: needs-triage\ntype: tracer-bullet\nblocked_by: []\n---\n# Ticket Description\n`
      );
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("executes --help and outputs Agent Developer CLI", () => {
      const res = spawnSync("bun", ["run", cliScript, "--help"], {
        encoding: "utf-8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Agent Developer CLI");
      expect(res.stdout).toContain("feature");
      expect(res.stdout).toContain("ticket");
      expect(res.stdout).toContain("frontier");
    });

    it("executes --version and prints version 1.0.0", () => {
      const res = spawnSync("bun", ["run", cliScript, "--version"], {
        encoding: "utf-8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe("1.0.0");
    });

    it("executes --json with no command and exits with code 2", () => {
      const res = spawnSync("bun", ["run", cliScript, "--json"], {
        encoding: "utf-8",
      });
      expect(res.status).toBe(2);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.success).toBe(false);
      expect(parsed.error.message).toContain("No command specified");
      expect(parsed.error.code).toBe("E_NO_COMMAND");
    });

    it("executes unknown command and exits with code 2", () => {
      const res = spawnSync("bun", ["run", cliScript, "nonexistent-cmd"], {
        encoding: "utf-8",
      });
      expect(res.status).toBe(2);
    });

    it("executes unknown command with --json and emits json error with code 2", () => {
      const res = spawnSync("bun", ["run", cliScript, "nonexistent-cmd", "--json"], {
        encoding: "utf-8",
      });
      expect(res.status).toBe(2);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.success).toBe(false);
    });

    it("executes feature new and ticket new end-to-end", () => {
      const featRes = spawnSync(
        "bun",
        [
          "run",
          cliScript,
          "feature",
          "new",
          "e2e-order-flow",
          "--context=ordering",
          `--root=${tempDir}`,
          "--json",
        ],
        { encoding: "utf-8" }
      );
      expect(featRes.status).toBe(0);
      const featParsed = JSON.parse(featRes.stdout);
      expect(featParsed.success).toBe(true);
      expect(fs.existsSync(path.join(tempDir, ".scratch/e2e-order-flow/spec.draft.md"))).toBe(true);

      const ticketRes = spawnSync(
        "bun",
        [
          "run",
          cliScript,
          "ticket",
          "new",
          "e2e-order-flow",
          "1",
          "Initial Setup",
          "--status=ready-for-agent",
          `--root=${tempDir}`,
          "--json",
        ],
        { encoding: "utf-8" }
      );
      expect(ticketRes.status).toBe(0);
      const ticketParsed = JSON.parse(ticketRes.stdout);
      expect(ticketParsed.success).toBe(true);
      expect(
        fs.existsSync(path.join(tempDir, ".scratch/e2e-order-flow/issues/BOT-01-initial-setup.md"))
      ).toBe(true);
    });
  });
});
