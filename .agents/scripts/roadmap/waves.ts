import * as fs from "node:fs";
import * as path from "node:path";
import { CliCodedError, type CliEnvelope, ERROR_CODES, okEnvelope } from "../sdd/lib/envelope.ts";
import {
  type CpmNode,
  type LoadedTicket,
  type WavePlanData,
  buildTicketIndex,
  loadSprintManifest,
  loadTicketsFromDir,
  readMarkdownWithFrontmatter,
  resolveSprintTicketIds,
  walkMarkdownFiles,
} from "./manifest.ts";
import {
  type NormalizedScope,
  expandScopeFiles,
  partitionScopePaths,
  scopesOverlap,
} from "./scope-guard.ts";

export interface WavesOptions {
  readonly feature?: string;
  readonly roadmap?: string;
  readonly maxConcurrency: number;
  readonly strictCollisions: boolean;
  readonly repoRoot: string;
}

interface GraphNode {
  readonly id?: string;
  readonly label?: string;
  readonly source_file?: string;
  readonly file?: string;
  readonly path?: string;
}

interface GraphEdge {
  readonly source?: string;
  readonly target?: string;
  readonly relation?: string;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function inferTicketId(filePath: string, frontmatter: Record<string, unknown>): string {
  if (typeof frontmatter.id === "string" && frontmatter.id.trim().length > 0) {
    return frontmatter.id.trim();
  }
  const base = path.basename(filePath, ".md");
  const match = /^([A-Z]+-[A-Z0-9]+-\d+|[A-Z]+-\d+)/.exec(base);
  return match ? match[1]! : base;
}

function isImplTicket(t: LoadedTicket): boolean {
  return t.ticketRole !== "architecture" && t.ticketRole !== "research";
}

function loadTicketsFromFeatureHome(repoRoot: string, homeRelDir: string): LoadedTicket[] {
  const loaded: LoadedTicket[] = [];
  for (const subDir of ["tickets", "issues"] as const) {
    const files = walkMarkdownFiles(path.join(repoRoot, homeRelDir, subDir));
    for (const filePath of files) {
      const parsed = readMarkdownWithFrontmatter(filePath);
      const fm = parsed.frontmatter;
      const rawEstimate = fm.estimate;
      const estimate =
        typeof rawEstimate === "number" && Number.isInteger(rawEstimate) && rawEstimate >= 1
          ? rawEstimate
          : 1;
      loaded.push({
        id: inferTicketId(filePath, fm),
        filePath,
        relPath: path.relative(repoRoot, filePath).split(path.sep).join("/"),
        ticketRole: typeof fm.ticket_role === "string" ? fm.ticket_role.trim() : "",
        featureSlug:
          typeof fm.feature_slug === "string" && fm.feature_slug.trim().length > 0
            ? fm.feature_slug.trim()
            : undefined,
        approvedDossiers: toStringArray(fm.approved_dossiers),
        blockedBy: toStringArray(fm.blocked_by),
        scopePaths: toStringArray(fm.scope_paths),
        estimate,
        frontmatter: fm,
        body: parsed.body,
      });
    }
  }
  return loaded;
}

function loadTicketsForWaves(options: WavesOptions): LoadedTicket[] {
  const { feature, roadmap, repoRoot } = options;

  if (feature) {
    const scratchTickets = loadTicketsFromFeatureHome(repoRoot, path.join(".scratch", feature));
    const specTickets = loadTicketsFromFeatureHome(repoRoot, path.join("docs", "specs", feature));

    if (scratchTickets.length > 0 && specTickets.length > 0) {
      const scratchIds = new Set(scratchTickets.map((t) => t.id));
      const overlaps = [...new Set(specTickets.map((t) => t.id).filter((id) => scratchIds.has(id)))].sort();
      if (overlaps.length > 0) {
        throw new CliCodedError(
          "DUPLICATE_TICKET_ID",
          `Duplicate ticket ID(s) found across .scratch/${feature}/ and docs/specs/${feature}/: ${overlaps.join(", ")}`,
          {
            exitCode: 1,
            hint: `Remove duplicate ticket IDs across .scratch/${feature}/ and docs/specs/${feature}/, then run: mise x bun -- bun .agents/scripts/sdd/cli.ts frontier --feature ${feature} --json`,
          },
        );
      }
    }

    const scratchImpl = scratchTickets.filter(isImplTicket);
    if (scratchImpl.length > 0) {
      return scratchImpl;
    }

    const specImpl = specTickets.filter(isImplTicket);
    if (specImpl.length > 0) {
      return specImpl;
    }

    const tickets = loadTicketsFromDir(repoRoot, "tickets");
    const issues = loadTicketsFromDir(repoRoot, "issues");
    const all = [...tickets, ...issues];
    const matching = all.filter(
      (t) =>
        t.featureSlug === feature ||
        t.relPath.startsWith(`tickets/${feature}/`) ||
        t.relPath.startsWith(`issues/${feature}/`),
    );
    const implOnly = matching.filter(isImplTicket);
    if (implOnly.length === 0) {
      throw new CliCodedError(
        "EMPTY_SPRINT_MANIFEST",
        `No implementation tickets found for feature "${feature}"`,
        {
          exitCode: 1,
          hint: `No implementation tickets found under .scratch/${feature}/, docs/specs/${feature}/, or root tickets/issues/. Re-run: mise x bun -- bun .agents/scripts/roadmap/cli.ts waves --feature ${feature} --json or check frontier: mise x bun -- bun .agents/scripts/sdd/cli.ts frontier --feature ${feature} --json`,
        },
      );
    }
    return implOnly;
  }

  if (roadmap) {
    const livingDir = path.join(repoRoot, "docs", "roadmaps", roadmap);
    const stagingDir = path.join(repoRoot, ".scratch", "roadmaps", roadmap);
    const roadmapDir = fs.existsSync(livingDir) ? livingDir : stagingDir;

    if (!fs.existsSync(roadmapDir) || !fs.statSync(roadmapDir).isDirectory()) {
      throw new CliCodedError(ERROR_CODES.E_IO, `Roadmap directory not found for "${roadmap}"`, {
        path: livingDir,
        exitCode: 1,
      });
    }

    const sprintFiles = fs
      .readdirSync(roadmapDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^sprint-.*\.md$/.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => path.join(roadmapDir, e.name));

    if (sprintFiles.length === 0) {
      throw new CliCodedError(
        "EMPTY_SPRINT_MANIFEST",
        `No sprint manifests found for roadmap "${roadmap}"`,
        { path: roadmapDir, exitCode: 1 },
      );
    }

    const ticketIndex = buildTicketIndex(repoRoot);
    const seen = new Set<string>();
    const result: LoadedTicket[] = [];

    for (const sprintFile of sprintFiles) {
      const manifest = loadSprintManifest(sprintFile);
      const ids = resolveSprintTicketIds(manifest, repoRoot, ticketIndex);
      for (const id of ids) {
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        const ticket = ticketIndex.get(id);
        if (!ticket) {
          throw new CliCodedError(
            "MISSING_TICKET",
            `Referenced ticket ${id} not found under tickets/`,
            { path: sprintFile, exitCode: 1 },
          );
        }
        if (ticket.ticketRole !== "architecture" && ticket.ticketRole !== "research") {
          result.push(ticket);
        }
      }
    }

    if (result.length === 0) {
      throw new CliCodedError(
        "EMPTY_SPRINT_MANIFEST",
        `Roadmap "${roadmap}" resolved to zero implementation tickets`,
        { path: roadmapDir, exitCode: 1 },
      );
    }

    return result;
  }

  throw new CliCodedError(ERROR_CODES.E_USAGE, "Either --feature or --roadmap must be specified", {
    exitCode: 2,
  });
}

function computeGraphifyBlastRadius(
  repoRoot: string,
  tickets: readonly LoadedTicket[],
  scopesById: Map<string, NormalizedScope>,
  envelopeWarnings: string[],
): string[] {
  const graphPath = path.join(repoRoot, "graphify-out", "graph.json");
  if (!fs.existsSync(graphPath)) {
    return [];
  }

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(graphPath, "utf-8");
    parsed = JSON.parse(raw);
  } catch (err) {
    envelopeWarnings.push(
      `Failed to parse graphify-out/graph.json: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }

  if (!parsed || typeof parsed !== "object") {
    envelopeWarnings.push("graphify-out/graph.json must be a JSON object");
    return [];
  }

  const graphObj = parsed as Record<string, unknown>;
  const rawNodes = Array.isArray(graphObj.nodes) ? (graphObj.nodes as GraphNode[]) : [];
  const rawEdges = Array.isArray(graphObj.links)
    ? (graphObj.links as GraphEdge[])
    : Array.isArray(graphObj.edges)
      ? (graphObj.edges as GraphEdge[])
      : [];

  const nodeFileById = new Map<string, string>();
  for (const node of rawNodes) {
    if (!node || typeof node !== "object") {
      continue;
    }
    const id = typeof node.id === "string" ? node.id : undefined;
    const file =
      typeof node.source_file === "string"
        ? node.source_file
        : typeof node.file === "string"
          ? node.file
          : typeof node.path === "string"
            ? node.path
            : undefined;
    if (id && file) {
      nodeFileById.set(id, file.replace(/\\/g, "/").replace(/^\.\//, ""));
    }
  }

  const warnings: string[] = [];
  const seenWarnings = new Set<string>();

  for (const ticket of tickets) {
    const scope = scopesById.get(ticket.id)!;
    const posGlobs = scope.positives.map((p) => new Bun.Glob(p));
    const negGlobs = scope.negatives.map((n) => new Bun.Glob(n));

    const matchesScope = (filePath: string): boolean => {
      const inPos = posGlobs.some((g) => g.match(filePath));
      if (!inPos) {
        return false;
      }
      return !negGlobs.some((g) => g.match(filePath));
    };

    const touchedNodeIds = new Set<string>();
    for (const [nodeId, file] of nodeFileById.entries()) {
      if (matchesScope(file)) {
        touchedNodeIds.add(nodeId);
      }
    }

    if (touchedNodeIds.size === 0) {
      continue;
    }

    for (const edge of rawEdges) {
      if (!edge || typeof edge !== "object") {
        continue;
      }
      const src = typeof edge.source === "string" ? edge.source : undefined;
      const dst = typeof edge.target === "string" ? edge.target : undefined;
      if (!src || !dst) {
        continue;
      }

      if (touchedNodeIds.has(src) && !touchedNodeIds.has(dst)) {
        const dstFile = nodeFileById.get(dst);
        if (dstFile && !matchesScope(dstFile)) {
          const msg = `${ticket.id}: graphify coupling to external module ${dstFile} (${edge.relation ?? "depends_on"})`;
          if (!seenWarnings.has(msg)) {
            seenWarnings.add(msg);
            warnings.push(msg);
          }
        }
      } else if (touchedNodeIds.has(dst) && !touchedNodeIds.has(src)) {
        const srcFile = nodeFileById.get(src);
        if (srcFile && !matchesScope(srcFile)) {
          const msg = `${ticket.id}: graphify incoming coupling from external module ${srcFile} (${edge.relation ?? "depends_on"})`;
          if (!seenWarnings.has(msg)) {
            seenWarnings.add(msg);
            warnings.push(msg);
          }
        }
      }
    }
  }

  return warnings;
}

export function runWaves(options: WavesOptions): CliEnvelope<WavePlanData> {
  const { maxConcurrency, strictCollisions, repoRoot } = options;

  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 4) {
    throw new CliCodedError(
      "INVALID_MAX_CONCURRENCY",
      `--max-concurrency must be an integer between 1 and 4 (got ${maxConcurrency})`,
      { exitCode: 1 },
    );
  }

  const tickets = loadTicketsForWaves(options);
  const ticketById = new Map<string, LoadedTicket>();
  const scopesById = new Map<string, NormalizedScope>();
  const expandedFilesById = new Map<string, Set<string>>();

  for (const ticket of tickets) {
    ticketById.set(ticket.id, ticket);
    const scope = partitionScopePaths(ticket.scopePaths, ticket.filePath, ticket.id);
    scopesById.set(ticket.id, scope);
    expandedFilesById.set(ticket.id, expandScopeFiles(scope, repoRoot));
  }

  // Build DAG (blocker -> dependent)
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const t of tickets) {
    preds.set(t.id, []);
    succs.set(t.id, []);
    inDegree.set(t.id, 0);
  }

  for (const t of tickets) {
    for (const dep of t.blockedBy) {
      if (ticketById.has(dep)) {
        preds.get(t.id)!.push(dep);
        succs.get(dep)!.push(t.id);
        inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      }
    }
  }

  // Kahn's Topological Sort
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
    }
  }
  queue.sort();

  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topoOrder.push(u);
    for (const v of succs.get(u) ?? []) {
      const nextDeg = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, nextDeg);
      if (nextDeg === 0) {
        queue.push(v);
        queue.sort();
      }
    }
  }

  if (topoOrder.length < tickets.length) {
    const cycleIds = tickets.filter((t) => (inDegree.get(t.id) ?? 0) > 0).map((t) => t.id);
    throw new CliCodedError(
      "DAG_CYCLE_DETECTED",
      `Cycle detected in ticket DAG involving: ${cycleIds.join(", ")}`,
      { exitCode: 1 },
    );
  }

  // Unconstrained CPM Forward Pass
  const es = new Map<string, number>();
  const ef = new Map<string, number>();
  const initialWave = new Map<string, number>();

  for (const u of topoOrder) {
    const pList = preds.get(u) ?? [];
    const start = pList.length === 0 ? 0 : Math.max(...pList.map((p) => ef.get(p) ?? 0));
    const dur = ticketById.get(u)!.estimate;
    es.set(u, start);
    ef.set(u, start + dur);

    const w = pList.length === 0 ? 0 : Math.max(...pList.map((p) => (initialWave.get(p) ?? 0) + 1));
    initialWave.set(u, w);
  }

  const projectEnd = topoOrder.length === 0 ? 0 : Math.max(...topoOrder.map((u) => ef.get(u) ?? 0));

  // Unconstrained CPM Backward Pass
  const ls = new Map<string, number>();
  const lf = new Map<string, number>();
  const totalFloat = new Map<string, number>();

  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const u = topoOrder[i]!;
    const sList = succs.get(u) ?? [];
    const finish =
      sList.length === 0 ? projectEnd : Math.min(...sList.map((s) => ls.get(s) ?? projectEnd));
    const dur = ticketById.get(u)!.estimate;
    lf.set(u, finish);
    ls.set(u, finish - dur);
    totalFloat.set(u, finish - dur - (es.get(u) ?? 0));
  }

  // Hybrid scope_paths Disjointness Guard
  const waveById = new Map<string, number>(initialWave);
  const envelopeWarnings: string[] = [];

  const propagateDependents = (startId: string) => {
    const bfs = [startId];
    while (bfs.length > 0) {
      const curr = bfs.shift()!;
      const currWave = waveById.get(curr) ?? 0;
      for (const dep of succs.get(curr) ?? []) {
        const depWave = waveById.get(dep) ?? 0;
        if (depWave <= currWave) {
          waveById.set(dep, currWave + 1);
          bfs.push(dep);
        }
      }
    }
  };

  let w = 0;
  while (true) {
    const maxWave = Math.max(...Array.from(waveById.values()), 0);
    if (w > maxWave) {
      break;
    }

    const inWave = Array.from(waveById.entries())
      .filter(([, waveIdx]) => waveIdx === w)
      .map(([id]) => id)
      .sort();

    let splitOccurred = false;
    for (let i = 0; i < inWave.length && !splitOccurred; i++) {
      for (let j = i + 1; j < inWave.length; j++) {
        const idA = inWave[i]!;
        const idB = inWave[j]!;
        const overlap = scopesOverlap(
          scopesById.get(idA)!,
          scopesById.get(idB)!,
          expandedFilesById.get(idA)!,
          expandedFilesById.get(idB)!,
        );
        if (overlap) {
          if (strictCollisions) {
            throw new CliCodedError(
              "SCOPE_COLLISION",
              `scope_paths collision in wave ${w} between ${idA} and ${idB}`,
              { exitCode: 1 },
            );
          }

          // Move ticket with higher total_float (tie-breaker: lexicographically larger ticket_id)
          const floatA = totalFloat.get(idA) ?? 0;
          const floatB = totalFloat.get(idB) ?? 0;
          let moveId: string;
          let keepId: string;
          if (floatA !== floatB) {
            moveId = floatA > floatB ? idA : idB;
            keepId = floatA > floatB ? idB : idA;
          } else {
            moveId = idA > idB ? idA : idB;
            keepId = idA > idB ? idB : idA;
          }

          waveById.set(moveId, w + 1);
          propagateDependents(moveId);
          envelopeWarnings.push(
            `Split scope_paths collision in wave ${w}: moved ${moveId} to wave ${w + 1} (overlaps with ${keepId})`,
          );
          splitOccurred = true;
          break;
        }
      }
    }

    if (!splitOccurred) {
      w += 1;
    }
  }

  // Concurrency Chunking (max_concurrency <= 4)
  const maxCollisionFreeWave = Math.max(...Array.from(waveById.values()), 0);
  const finalWaves: CpmNode[][] = [];

  for (let waveIdx = 0; waveIdx <= maxCollisionFreeWave; waveIdx++) {
    const waveIds = Array.from(waveById.entries())
      .filter(([, idx]) => idx === waveIdx)
      .map(([id]) => id)
      .sort((a, b) => {
        const fa = totalFloat.get(a) ?? 0;
        const fb = totalFloat.get(b) ?? 0;
        if (fa !== fb) {
          return fa - fb;
        }
        return a.localeCompare(b);
      });

    for (let offset = 0; offset < waveIds.length; offset += maxConcurrency) {
      const chunkIds = waveIds.slice(offset, offset + maxConcurrency);
      const outputWaveIndex = finalWaves.length;
      const nodes: CpmNode[] = chunkIds.map((id) => ({
        ticket_id: id,
        wave: outputWaveIndex,
        early_start: es.get(id) ?? 0,
        early_finish: ef.get(id) ?? 0,
        late_start: ls.get(id) ?? 0,
        late_finish: lf.get(id) ?? 0,
        total_float: totalFloat.get(id) ?? 0,
        scope_paths: [
          ...scopesById.get(id)!.positives,
          ...scopesById.get(id)!.negatives.map((n) => `!${n}`),
        ],
      }));
      finalWaves.push(nodes);
    }
  }

  const blastRadiusWarnings = computeGraphifyBlastRadius(
    repoRoot,
    tickets,
    scopesById,
    envelopeWarnings,
  );

  return okEnvelope<WavePlanData>(
    "roadmap waves",
    {
      max_concurrency: maxConcurrency,
      waves: finalWaves,
      blast_radius_warnings: blastRadiusWarnings,
    },
    envelopeWarnings.length > 0 ? envelopeWarnings : undefined,
  );
}
