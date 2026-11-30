import * as fs from "node:fs";
import * as path from "node:path";
import { CliCodedError, type CliEnvelope, ERROR_CODES, okEnvelope } from "../sdd/lib/envelope.ts";
import {
  type GraduateData,
  type LoadedTicket,
  buildTicketIndex,
  detectCycleInTickets,
  findUnresolvedEscalations,
  loadSprintManifest,
  readMarkdownWithFrontmatter,
  resolveSprintTicketIds,
  serializeFrontmatter,
} from "./manifest.ts";

export interface GraduateOptions {
  readonly slug: string;
  readonly dryRun: boolean;
  readonly repoRoot: string;
}

export function runGraduate(options: GraduateOptions): CliEnvelope<GraduateData> {
  const { slug, dryRun, repoRoot } = options;
  const stagingDir = path.join(repoRoot, ".scratch", "roadmaps", slug);
  const targetDir = path.join(repoRoot, "docs", "roadmaps", slug);

  if (!fs.existsSync(stagingDir) || !fs.statSync(stagingDir).isDirectory()) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Staging roadmap directory not found: .scratch/roadmaps/${slug}`,
      { path: stagingDir, exitCode: 1 },
    );
  }

  const entries = fs
    .readdirSync(stagingDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  const sprintFiles = entries
    .filter((e) => e.isFile() && /^sprint-.*\.md$/.test(e.name))
    .map((e) => path.join(stagingDir, e.name));

  if (sprintFiles.length === 0) {
    throw new CliCodedError(
      "EMPTY_SPRINT_MANIFEST",
      `No sprint manifest files found in .scratch/roadmaps/${slug}`,
      { path: stagingDir, exitCode: 1 },
    );
  }

  const roadmapDraftPath = entries.find(
    (e) => e.isFile() && (e.name === "roadmap.draft.md" || e.name === "roadmap.md"),
  );
  const ticketIndex = buildTicketIndex(repoRoot);
  const allTicketIds = new Set<string>();
  const resolvedTickets: LoadedTicket[] = [];
  const resolvedTicketIdsSet = new Set<string>();

  const manifests = sprintFiles.map((filePath) => loadSprintManifest(filePath));

  for (const manifest of manifests) {
    const escalations = findUnresolvedEscalations(manifest);
    if (escalations.length > 0) {
      throw new CliCodedError("UNRESOLVED_ESCALATION_BRIEF", escalations[0]!, {
        path: manifest.filePath,
        exitCode: 1,
      });
    }

    const ticketIds = resolveSprintTicketIds(manifest, repoRoot, ticketIndex);
    if (ticketIds.length === 0) {
      throw new CliCodedError(
        "EMPTY_SPRINT_MANIFEST",
        `Sprint manifest ${manifest.fileName} resolves to zero tickets`,
        { path: manifest.filePath, exitCode: 1 },
      );
    }

    for (const tid of ticketIds) {
      allTicketIds.add(tid);
      const ticket = ticketIndex.get(tid);
      if (!ticket) {
        throw new CliCodedError(
          "MISSING_TICKET",
          `Referenced ticket ${tid} not found under tickets/`,
          { path: manifest.filePath, exitCode: 1 },
        );
      }
      if (ticket.ticketRole !== "implementation") {
        throw new CliCodedError(
          "INVALID_TICKET_ROLE",
          `Ticket ${tid} has ticket_role="${ticket.ticketRole || "(missing)"}"; expected "implementation"`,
          { path: ticket.filePath, exitCode: 1 },
        );
      }
      if (ticket.approvedDossiers.length === 0) {
        throw new CliCodedError(
          "MISSING_APPROVED_DOSSIERS",
          `Ticket ${tid} has empty or missing approved_dossiers`,
          { path: ticket.filePath, exitCode: 1 },
        );
      }
      if (!resolvedTicketIdsSet.has(tid)) {
        resolvedTicketIdsSet.add(tid);
        resolvedTickets.push(ticket);
      }
    }
  }

  const cycle = detectCycleInTickets(resolvedTickets);
  if (cycle) {
    throw new CliCodedError(
      "DAG_CYCLE_DETECTED",
      `Cycle detected in blocked_by edges involving: ${cycle.join(", ")}`,
      { exitCode: 1 },
    );
  }

  const graduatedAt = new Date().toISOString();
  const promotedFiles: string[] = [];

  if (roadmapDraftPath) {
    promotedFiles.push("roadmap.md");
  }
  for (const manifest of manifests) {
    const outName = manifest.fileName.replace(/\.draft\.md$/, ".md");
    promotedFiles.push(outName);
  }

  if (!dryRun) {
    fs.mkdirSync(targetDir, { recursive: true });

    if (roadmapDraftPath) {
      const srcPath = path.join(stagingDir, roadmapDraftPath.name);
      const parsed = readMarkdownWithFrontmatter(srcPath);
      const nextFm: Record<string, unknown> = {
        ...parsed.frontmatter,
        status: "living",
        executable: true,
        graduated_at: graduatedAt,
      };
      fs.writeFileSync(
        path.join(targetDir, "roadmap.md"),
        serializeFrontmatter(nextFm, parsed.body),
        "utf-8",
      );
    }

    for (const manifest of manifests) {
      const outName = manifest.fileName.replace(/\.draft\.md$/, ".md");
      const nextFm: Record<string, unknown> = {
        ...manifest.frontmatter,
        status: "living",
        executable: true,
        graduated_at: graduatedAt,
      };
      fs.writeFileSync(
        path.join(targetDir, outName),
        serializeFrontmatter(nextFm, manifest.body),
        "utf-8",
      );
    }

    fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  return okEnvelope<GraduateData>("roadmap graduate", {
    slug,
    dry_run: dryRun,
    target_dir: path.relative(repoRoot, targetDir).split(path.sep).join("/") || ".",
    promoted_files: promotedFiles,
    ticket_ids: Array.from(allTicketIds),
  });
}
