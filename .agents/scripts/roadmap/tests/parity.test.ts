import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { handleRoadmapCommand } from "../cli.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "rkb-roadmap-parity-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(repoRoot: string, relPath: string, content: string): void {
  const full = path.join(repoRoot, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf-8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("roadmap parity", () => {
  test("returns exit_code 0 for in-sync living roadmap", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "tickets/RKB-101.md",
      `---\nid: RKB-101\nticket_role: implementation\napproved_dossiers: ["TECH-001.md"]\n---\n`,
    );
    writeFile(
      root,
      "docs/roadmaps/q1/roadmap.md",
      `---\nid: q1\nstatus: living\nexecutable: true\n---\n# Q1\n`,
    );
    writeFile(
      root,
      "docs/roadmaps/q1/sprint-01.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: living\nexecutable: true\ntickets: ["RKB-101"]\n---\n# Sprint 01\n`,
    );

    const res = await handleRoadmapCommand(["parity", "q1", "--json", "--root", root]);
    expect(res.ok).toBe(true);
    expect(res.exit_code).toBe(0);
    expect(res.data).toMatchObject({
      checked_slugs: ["q1"],
      in_sync: true,
      drifts: [],
    });
  });

  test("detects missing ticket, unresolved escalation, and stale staging draft with PARITY_DRIFT_DETECTED", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "docs/roadmaps/q1/sprint-01.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: living\nexecutable: true\ntickets: ["RKB-999"]\nescalation_briefs: [{"id":"ESC-1","trigger":"google-sheets-schema","status":"open"}]\n---\n`,
    );
    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets: ["RKB-999"]\n---\n`,
    );

    const res = await handleRoadmapCommand(["parity", "--all", "--json", "--root", root]);
    expect(res.ok).toBe(false);
    expect(res.exit_code).toBe(1);
    expect(res.errors[0]?.code).toBe("PARITY_DRIFT_DETECTED");
    const driftCodes = (res.data as { drifts: { code: string }[] }).drifts.map((d) => d.code);
    expect(driftCodes).toContain("STALE_STAGING_DRAFT");
    expect(driftCodes).toContain("UNRESOLVED_ESCALATION_BRIEF");
    expect(driftCodes).toContain("MISSING_TICKET");
  });

  test("requires either <slug> or --all (exitCode 2)", async () => {
    const root = createTempRepo();
    await expect(handleRoadmapCommand(["parity", "--json", "--root", root])).rejects.toMatchObject({
      code: "E_USAGE",
      exitCode: 2,
    });
  });
});
