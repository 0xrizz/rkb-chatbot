import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { handleRoadmapCommand } from "../cli.ts";
import { readMarkdownWithFrontmatter } from "../manifest.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "rkb-roadmap-grad-"));
  tempDirs.push(dir);
  return dir;
}

function writeFile(repoRoot: string, relPath: string, content: string): void {
  const full = path.join(repoRoot, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf-8");
}

function makeTicket(opts: {
  id: string;
  role?: string;
  dossiers?: string[];
  blockedBy?: string[];
  scopePaths?: string[];
}): string {
  const dossiers = opts.dossiers ?? ["TECH-001.md"];
  const blockedBy = opts.blockedBy ?? [];
  const scopePaths = opts.scopePaths ?? [`workers/${opts.id.toLowerCase()}.ts`];
  return `---
id: ${opts.id}
ticket_role: ${opts.role ?? "implementation"}
approved_dossiers: ${JSON.stringify(dossiers)}
blocked_by: ${JSON.stringify(blockedBy)}
scope_paths: ${JSON.stringify(scopePaths)}
---
# ${opts.id}
`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("roadmap graduate", () => {
  test("dry-run validates and keeps staging intact, real run promotes to living and removes staging", async () => {
    const root = createTempRepo();
    writeFile(root, "tickets/auth/RKB-101.md", makeTicket({ id: "RKB-101" }));
    writeFile(
      root,
      "tickets/auth/RKB-102.md",
      makeTicket({ id: "RKB-102", blockedBy: ["RKB-101"] }),
    );
    writeFile(
      root,
      ".scratch/roadmaps/q1/roadmap.draft.md",
      `---\nid: q1\nstatus: draft\nexecutable: false\n---\n# Q1 Roadmap\n`,
    );
    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets:\n  - RKB-101\nfeature_slugs:\n  - auth\n---\n# Sprint 01\n`,
    );

    const dryRes = await handleRoadmapCommand([
      "graduate",
      "q1",
      "--dry-run",
      "--json",
      "--root",
      root,
    ]);
    expect(dryRes.ok).toBe(true);
    expect(dryRes.exit_code).toBe(0);
    expect(dryRes.data).toMatchObject({
      slug: "q1",
      dry_run: true,
      target_dir: "docs/roadmaps/q1",
      ticket_ids: ["RKB-101", "RKB-102"],
    });
    expect(fs.existsSync(path.join(root, ".scratch/roadmaps/q1"))).toBe(true);
    expect(fs.existsSync(path.join(root, "docs/roadmaps/q1"))).toBe(false);

    const realRes = await handleRoadmapCommand(["graduate", "q1", "--json", "--repo-root", root]);
    expect(realRes.ok).toBe(true);
    expect(realRes.exit_code).toBe(0);
    expect(fs.existsSync(path.join(root, ".scratch/roadmaps/q1"))).toBe(false);
    expect(fs.existsSync(path.join(root, "docs/roadmaps/q1/roadmap.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, "docs/roadmaps/q1/sprint-01.md"))).toBe(true);

    const livingSprint = readMarkdownWithFrontmatter(
      path.join(root, "docs/roadmaps/q1/sprint-01.md"),
    );
    expect(livingSprint.frontmatter.status).toBe("living");
    expect(livingSprint.frontmatter.executable).toBe(true);
    expect(typeof livingSprint.frontmatter.graduated_at).toBe("string");
  });

  test("rejects non-implementation ticket_role with INVALID_TICKET_ROLE", async () => {
    const root = createTempRepo();
    writeFile(root, "tickets/RKB-201.md", makeTicket({ id: "RKB-201", role: "architecture" }));
    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets: ["RKB-201"]\n---\n# Sprint 01\n`,
    );

    await expect(
      handleRoadmapCommand(["graduate", "q1", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "INVALID_TICKET_ROLE",
      exitCode: 1,
    });
  });

  test("rejects empty approved_dossiers with MISSING_APPROVED_DOSSIERS", async () => {
    const root = createTempRepo();
    writeFile(root, "tickets/RKB-202.md", makeTicket({ id: "RKB-202", dossiers: [] }));
    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets: ["RKB-202"]\n---\n# Sprint 01\n`,
    );

    await expect(
      handleRoadmapCommand(["graduate", "q1", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "MISSING_APPROVED_DOSSIERS",
      exitCode: 1,
    });
  });

  test("rejects open frontmatter escalation_briefs and unresolved inline PM-TO-ARCHITECT ESCALATION BRIEF", async () => {
    const root = createTempRepo();
    writeFile(root, "tickets/RKB-203.md", makeTicket({ id: "RKB-203" }));
    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets: ["RKB-203"]\nescalation_briefs: [{"id":"ESC-1","trigger":"redis-keyspace-lua-cas","status":"open"}]\n---\n# Sprint 01\n`,
    );

    await expect(
      handleRoadmapCommand(["graduate", "q1", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "UNRESOLVED_ESCALATION_BRIEF",
      exitCode: 1,
    });

    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets: ["RKB-203"]\n---\n# Sprint 01\n\n## PM-TO-ARCHITECT ESCALATION BRIEF\nTrigger: google-sheets-schema\nstatus: open\n`,
    );

    await expect(
      handleRoadmapCommand(["graduate", "q1", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "UNRESOLVED_ESCALATION_BRIEF",
      exitCode: 1,
    });
  });

  test("rejects DAG cycle with DAG_CYCLE_DETECTED", async () => {
    const root = createTempRepo();
    writeFile(root, "tickets/RKB-301.md", makeTicket({ id: "RKB-301", blockedBy: ["RKB-302"] }));
    writeFile(root, "tickets/RKB-302.md", makeTicket({ id: "RKB-302", blockedBy: ["RKB-301"] }));
    writeFile(
      root,
      ".scratch/roadmaps/q1/sprint-01.draft.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: draft\nexecutable: false\ntickets: ["RKB-301", "RKB-302"]\n---\n# Sprint 01\n`,
    );

    await expect(
      handleRoadmapCommand(["graduate", "q1", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "DAG_CYCLE_DETECTED",
      exitCode: 1,
    });
  });

  test("rejects missing slug argument with exitCode 2", async () => {
    const root = createTempRepo();
    await expect(
      handleRoadmapCommand(["graduate", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "E_USAGE",
      exitCode: 2,
    });
  });
});
