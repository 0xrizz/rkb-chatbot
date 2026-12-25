import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { handleRoadmapCommand } from "../cli.ts";
import type { WavePlanData } from "../manifest.ts";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "rkb-roadmap-waves-"));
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

describe("roadmap waves", () => {
  test("rejects implementation ticket with empty or negation-only scope_paths, exempts architecture/research", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "issues/auth/RKB-001.md",
      `---\nid: RKB-001\nfeature_slug: auth\nticket_role: architecture\n---\n# Arch\n`,
    );
    writeFile(
      root,
      "tickets/auth/RKB-101.md",
      `---\nid: RKB-101\nfeature_slug: auth\nticket_role: implementation\nscope_paths: ["!workers/excluded.ts"]\n---\n# Impl\n`,
    );

    await expect(
      handleRoadmapCommand(["waves", "--feature", "auth", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "EMPTY_SCOPE_PATHS",
      exitCode: 1,
    });
  });

  test("computes Kahn's DAG + unconstrained CPM total_float (critical vs non-critical)", async () => {
    const root = createTempRepo();
    // Critical path: A (est=2) -> B (est=2), total=4
    // Non-critical: C (est=1) -> D (est=1), total=2 => float = 2
    writeFile(
      root,
      "tickets/core/RKB-A.md",
      `---\nid: RKB-A\nticket_role: implementation\nestimate: 2\nscope_paths: ["workers/a/**"]\n---\n`,
    );
    writeFile(
      root,
      "tickets/core/RKB-B.md",
      `---\nid: RKB-B\nticket_role: implementation\nestimate: 2\nblocked_by: ["RKB-A"]\nscope_paths: ["workers/b/**"]\n---\n`,
    );
    writeFile(
      root,
      "tickets/core/RKB-C.md",
      `---\nid: RKB-C\nticket_role: implementation\nestimate: 1\nscope_paths: ["workers/c/**"]\n---\n`,
    );
    writeFile(
      root,
      "tickets/core/RKB-D.md",
      `---\nid: RKB-D\nticket_role: implementation\nestimate: 1\nblocked_by: ["RKB-C"]\nscope_paths: ["workers/d/**"]\n---\n`,
    );

    const res = await handleRoadmapCommand([
      "waves",
      "--feature",
      "core",
      "--json",
      "--root",
      root,
    ]);
    expect(res.ok).toBe(true);
    expect(res.exit_code).toBe(0);
    const data = res.data as WavePlanData;
    expect(data.max_concurrency).toBe(4);
    expect(data.waves.length).toBe(2);

    const allNodes = data.waves.flat();
    const nodeMap = new Map(allNodes.map((n) => [n.ticket_id, n]));
    expect(nodeMap.get("RKB-A")).toMatchObject({ early_start: 0, early_finish: 2, total_float: 0 });
    expect(nodeMap.get("RKB-B")).toMatchObject({ early_start: 2, early_finish: 4, total_float: 0 });
    expect(nodeMap.get("RKB-C")).toMatchObject({
      early_start: 0,
      early_finish: 1,
      late_start: 2,
      late_finish: 3,
      total_float: 2,
    });
    expect(nodeMap.get("RKB-D")).toMatchObject({
      early_start: 1,
      early_finish: 2,
      late_start: 3,
      late_finish: 4,
      total_float: 2,
    });
  });

  test("chunks independent waves to max_concurrency <= 4 and rejects > 4", async () => {
    const root = createTempRepo();
    for (let i = 1; i <= 6; i++) {
      writeFile(
        root,
        `tickets/batch/RKB-0${i}.md`,
        `---\nid: RKB-0${i}\nticket_role: implementation\nscope_paths: ["workers/mod-${i}.ts"]\n---\n`,
      );
    }

    const res = await handleRoadmapCommand([
      "waves",
      "--feature",
      "batch",
      "--json",
      "--root",
      root,
    ]);
    expect(res.ok).toBe(true);
    const data = res.data as WavePlanData;
    expect(data.waves.map((w) => w.length)).toEqual([4, 2]);
    expect(data.waves[0]!.every((n) => n.wave === 0)).toBe(true);
    expect(data.waves[1]!.every((n) => n.wave === 1)).toBe(true);

    await expect(
      handleRoadmapCommand([
        "waves",
        "--feature",
        "batch",
        "--max-concurrency",
        "5",
        "--json",
        "--root",
        root,
      ]),
    ).rejects.toMatchObject({
      code: "INVALID_MAX_CONCURRENCY",
      exitCode: 1,
    });
  });

  test("detects hybrid scope_paths collision under --split-collisions vs --strict-collisions", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "tickets/qris/RKB-101.md",
      `---\nid: RKB-101\nticket_role: implementation\nscope_paths: ["workers/**"]\n---\n`,
    );
    writeFile(
      root,
      "tickets/qris/RKB-102.md",
      `---\nid: RKB-102\nticket_role: implementation\nscope_paths: ["workers/qris/mutator.ts"]\n---\n`,
    );

    const splitRes = await handleRoadmapCommand([
      "waves",
      "--feature",
      "qris",
      "--json",
      "--root",
      root,
    ]);
    expect(splitRes.ok).toBe(true);
    expect(splitRes.warnings?.length).toBeGreaterThan(0);
    const splitData = splitRes.data as WavePlanData;
    expect(splitData.waves.length).toBe(2);
    expect(splitData.waves[0]!.length).toBe(1);
    expect(splitData.waves[1]!.length).toBe(1);

    await expect(
      handleRoadmapCommand([
        "waves",
        "--feature",
        "qris",
        "--strict-collisions",
        "--json",
        "--root",
        root,
      ]),
    ).rejects.toMatchObject({
      code: "SCOPE_COLLISION",
      exitCode: 1,
    });
  });

  test("handles graphify-out/graph.json present, absent, and corrupt", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "tickets/g/RKB-101.md",
      `---\nid: RKB-101\nticket_role: implementation\nscope_paths: ["workers/qris/**"]\n---\n`,
    );

    // Absent
    const absentRes = await handleRoadmapCommand([
      "waves",
      "--feature",
      "g",
      "--json",
      "--root",
      root,
    ]);
    expect((absentRes.data as WavePlanData).blast_radius_warnings).toEqual([]);

    // Valid graph.json
    writeFile(
      root,
      "graphify-out/graph.json",
      JSON.stringify({
        nodes: [
          { id: "n1", source_file: "workers/qris/handler.ts" },
          { id: "n2", source_file: "hermes/gateway.ts" },
        ],
        links: [{ source: "n1", target: "n2", relation: "calls" }],
      }),
    );
    const validRes = await handleRoadmapCommand([
      "waves",
      "--feature",
      "g",
      "--json",
      "--root",
      root,
    ]);
    expect((validRes.data as WavePlanData).blast_radius_warnings.length).toBe(1);
    expect((validRes.data as WavePlanData).blast_radius_warnings[0]).toContain("hermes/gateway.ts");

    // Corrupt graph.json
    writeFile(root, "graphify-out/graph.json", "{not-json");
    const corruptRes = await handleRoadmapCommand([
      "waves",
      "--feature",
      "g",
      "--json",
      "--root",
      root,
    ]);
    expect((corruptRes.data as WavePlanData).blast_radius_warnings).toEqual([]);
    expect(corruptRes.warnings?.length).toBeGreaterThan(0);
  });

  test("rejects missing --feature/--roadmap with exitCode 2 and supports CLI subprocess execution", async () => {
    const root = createTempRepo();
    await expect(handleRoadmapCommand(["waves", "--json", "--root", root])).rejects.toMatchObject({
      code: "E_USAGE",
      exitCode: 2,
    });

    const cliPath = path.resolve(import.meta.dir, "../cli.ts");
    const preloadPath = path.resolve(import.meta.dir, "./preload.ts");
    const proc = Bun.spawnSync(
      ["bun", "--preload", preloadPath, cliPath, "unknown-cmd", "--json"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(2);
    const parsed = JSON.parse(proc.stdout.toString("utf-8"));
    expect(parsed.ok).toBe(false);
    expect(parsed.exit_code).toBe(2);
    expect(parsed.errors[0].code).toBe("E_USAGE");

    const parityFlagFirst = Bun.spawnSync(
      ["bun", "--preload", preloadPath, cliPath, "--repo-root", root, "parity", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(parityFlagFirst.exitCode).toBe(2);
    const parityParsed = JSON.parse(parityFlagFirst.stdout.toString("utf-8"));
    expect(parityParsed.command).toBe("roadmap parity");
    expect(parityParsed.errors[0].code).toBe("E_USAGE");
  });

  test("rejects self-loop blocked_by cycle with DAG_CYCLE_DETECTED", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "tickets/loop/RKB-101.md",
      `---\nid: RKB-101\nticket_role: implementation\nblocked_by: ["RKB-101"]\nscope_paths: ["workers/a.ts"]\n---\n`,
    );
    await expect(
      handleRoadmapCommand(["waves", "--feature", "loop", "--json", "--root", root]),
    ).rejects.toMatchObject({
      code: "DAG_CYCLE_DETECTED",
      exitCode: 1,
    });
  });

  test("respects dir/** negation globs against non-literal globs under that subtree", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "tickets/neg/RKB-101.md",
      `---\nid: RKB-101\nticket_role: implementation\nscope_paths: ["workers/**", "!workers/qris/**"]\n---\n`,
    );
    writeFile(
      root,
      "tickets/neg/RKB-102.md",
      `---\nid: RKB-102\nticket_role: implementation\nscope_paths: ["workers/qris/*.ts"]\n---\n`,
    );

    const res = await handleRoadmapCommand([
      "waves",
      "--feature",
      "neg",
      "--strict-collisions",
      "--json",
      "--root",
      root,
    ]);
    expect(res.ok).toBe(true);
    const data = res.data as WavePlanData;
    expect(data.waves.length).toBe(1);
    expect(data.waves[0]!.map((n) => n.ticket_id)).toEqual(["RKB-101", "RKB-102"]);
  });

  test("supports --roadmap <slug> across multi-sprint living roadmaps", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "tickets/s1/RKB-101.md",
      `---\nid: RKB-101\nticket_role: implementation\nscope_paths: ["workers/a.ts"]\n---\n`,
    );
    writeFile(
      root,
      "tickets/s2/RKB-102.md",
      `---\nid: RKB-102\nticket_role: implementation\nblocked_by: ["RKB-101"]\nscope_paths: ["workers/b.ts"]\n---\n`,
    );
    writeFile(
      root,
      "docs/roadmaps/q1/sprint-01.md",
      `---\nid: sprint-01\nroadmap_slug: q1\nstatus: living\nexecutable: true\ntickets: ["RKB-101"]\n---\n`,
    );
    writeFile(
      root,
      "docs/roadmaps/q1/sprint-02.md",
      `---\nid: sprint-02\nroadmap_slug: q1\nstatus: living\nexecutable: true\ntickets: ["RKB-102"]\n---\n`,
    );

    const res = await handleRoadmapCommand(["waves", "--roadmap", "q1", "--json", "--root", root]);
    expect(res.ok).toBe(true);
    const data = res.data as WavePlanData;
    expect(data.waves.length).toBe(2);
    expect(data.waves[0]!.map((n) => n.ticket_id)).toEqual(["RKB-101"]);
    expect(data.waves[1]!.map((n) => n.ticket_id)).toEqual(["RKB-102"]);
  });

  test("resolves --feature from docs/specs/<slug>/tickets/ when root and .scratch are absent", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      "docs/specs/living-feat/tickets/RKB-201.md",
      `---\nid: RKB-201\nticket_role: implementation\nscope_paths: ["workers/living.ts"]\n---\n`,
    );

    const res = await handleRoadmapCommand([
      "waves",
      "--feature",
      "living-feat",
      "--json",
      "--root",
      root,
    ]);
    expect(res.ok).toBe(true);
    const data = res.data as WavePlanData;
    expect(data.waves.length).toBe(1);
    expect(data.waves[0]!.map((n) => n.ticket_id)).toEqual(["RKB-201"]);
  });

  test("prefers .scratch/<slug>/tickets/ over docs/specs/<slug>/tickets/ when ticket IDs are disjoint", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      ".scratch/dual-feat/tickets/RKB-301.md",
      `---\nid: RKB-301\nticket_role: implementation\nscope_paths: ["workers/scratch.ts"]\n---\n`,
    );
    writeFile(
      root,
      "docs/specs/dual-feat/tickets/RKB-302.md",
      `---\nid: RKB-302\nticket_role: implementation\nscope_paths: ["workers/living.ts"]\n---\n`,
    );

    const res = await handleRoadmapCommand([
      "waves",
      "--feature",
      "dual-feat",
      "--json",
      "--root",
      root,
    ]);
    expect(res.ok).toBe(true);
    const data = res.data as WavePlanData;
    expect(data.waves.length).toBe(1);
    expect(data.waves[0]!.map((n) => n.ticket_id)).toEqual(["RKB-301"]);
  });

  test("throws DUPLICATE_TICKET_ID with actionable hint when .scratch/<slug>/ and docs/specs/<slug>/ share a ticket ID", async () => {
    const root = createTempRepo();
    writeFile(
      root,
      ".scratch/dup-feat/tickets/RKB-401.md",
      `---\nid: RKB-401\nticket_role: implementation\nscope_paths: ["workers/scratch.ts"]\n---\n`,
    );
    writeFile(
      root,
      "docs/specs/dup-feat/issues/RKB-401.md",
      `---\nid: RKB-401\nticket_role: implementation\nscope_paths: ["workers/living.ts"]\n---\n`,
    );

    let caught: { code?: string; exitCode?: number; hint?: string } | undefined;
    try {
      await handleRoadmapCommand(["waves", "--feature", "dup-feat", "--json", "--root", root]);
    } catch (err) {
      caught = err as { code?: string; exitCode?: number; hint?: string };
    }
    expect(caught?.code).toBe("DUPLICATE_TICKET_ID");
    expect(caught?.exitCode).toBe(1);
    expect(caught?.hint).toBeDefined();
    expect(caught?.hint).toContain(".scratch/dup-feat/");
    expect(caught?.hint).toContain("docs/specs/dup-feat/");
    expect(caught?.hint).toContain(
      "mise x bun -- bun .agents/scripts/sdd/cli.ts frontier --feature dup-feat --json",
    );
  });

  test("attaches actionable hint on EMPTY_SPRINT_MANIFEST for --feature", async () => {
    const root = createTempRepo();

    let caught: { code?: string; exitCode?: number; hint?: string } | undefined;
    try {
      await handleRoadmapCommand(["waves", "--feature", "missing-feat", "--json", "--root", root]);
    } catch (err) {
      caught = err as { code?: string; exitCode?: number; hint?: string };
    }
    expect(caught?.code).toBe("EMPTY_SPRINT_MANIFEST");
    expect(caught?.exitCode).toBe(1);
    expect(caught?.hint).toBeDefined();
    expect(caught?.hint).toContain(".scratch/missing-feat/");
    expect(caught?.hint).toContain("docs/specs/missing-feat/");
    expect(caught?.hint).toContain(
      "mise x bun -- bun .agents/scripts/roadmap/cli.ts waves --feature missing-feat --json",
    );
  });
});
