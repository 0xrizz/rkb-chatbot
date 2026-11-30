import * as fs from "node:fs";
import * as path from "node:path";
import { type CliEnvelope, errorEnvelope, okEnvelope } from "../sdd/lib/envelope.ts";
import {
  type ParityData,
  type ParityDrift,
  buildTicketIndex,
  findUnresolvedEscalations,
  loadSprintManifest,
  readMarkdownWithFrontmatter,
  resolveSprintTicketIds,
} from "./manifest.ts";

export interface ParityOptions {
  readonly slug?: string;
  readonly all: boolean;
  readonly repoRoot: string;
}

export function runParity(options: ParityOptions): CliEnvelope<ParityData> {
  const { slug, all, repoRoot } = options;
  const docsRoadmapsDir = path.join(repoRoot, "docs", "roadmaps");

  let slugsToCheck: string[] = [];
  if (all) {
    if (fs.existsSync(docsRoadmapsDir) && fs.statSync(docsRoadmapsDir).isDirectory()) {
      slugsToCheck = fs
        .readdirSync(docsRoadmapsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    }
  } else if (slug) {
    slugsToCheck = [slug];
  }

  const drifts: ParityDrift[] = [];
  const ticketIndex = buildTicketIndex(repoRoot);

  for (const currentSlug of slugsToCheck) {
    const livingDir = path.join(docsRoadmapsDir, currentSlug);
    const stagingDir = path.join(repoRoot, ".scratch", "roadmaps", currentSlug);

    if (fs.existsSync(stagingDir)) {
      drifts.push({
        code: "STALE_STAGING_DRAFT",
        message: `Stale staging draft exists at .scratch/roadmaps/${currentSlug}`,
        path: stagingDir,
      });
    }

    if (!fs.existsSync(livingDir) || !fs.statSync(livingDir).isDirectory()) {
      drifts.push({
        code: "MISSING_LIVING_ROADMAP",
        message: `Living roadmap directory not found: docs/roadmaps/${currentSlug}`,
        path: livingDir,
      });
      continue;
    }

    const entries = fs
      .readdirSync(livingDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    const roadmapFile = entries.find((e) => e.isFile() && e.name === "roadmap.md");
    if (roadmapFile) {
      const rmPath = path.join(livingDir, roadmapFile.name);
      const parsed = readMarkdownWithFrontmatter(rmPath);
      if (parsed.frontmatter.status !== "living" || parsed.frontmatter.executable !== true) {
        drifts.push({
          code: "INVALID_MANIFEST_STATUS",
          message: `Living roadmap.md must have status=living and executable=true`,
          path: rmPath,
        });
      }
    }

    const sprintFiles = entries
      .filter((e) => e.isFile() && /^sprint-.*\.md$/.test(e.name))
      .map((e) => path.join(livingDir, e.name));

    if (sprintFiles.length === 0) {
      drifts.push({
        code: "EMPTY_SPRINT_MANIFEST",
        message: `No sprint manifests found under docs/roadmaps/${currentSlug}`,
        path: livingDir,
      });
      continue;
    }

    for (const sprintFile of sprintFiles) {
      const manifest = loadSprintManifest(sprintFile);
      if (manifest.status !== "living" || manifest.executable !== true) {
        drifts.push({
          code: "INVALID_MANIFEST_STATUS",
          message: `${manifest.fileName} must have status=living and executable=true`,
          path: manifest.filePath,
        });
      }

      const escalations = findUnresolvedEscalations(manifest);
      for (const reason of escalations) {
        drifts.push({
          code: "UNRESOLVED_ESCALATION_BRIEF",
          message: reason,
          path: manifest.filePath,
        });
      }

      const ticketIds = resolveSprintTicketIds(manifest, repoRoot, ticketIndex);
      if (ticketIds.length === 0) {
        drifts.push({
          code: "EMPTY_SPRINT_MANIFEST",
          message: `Sprint manifest ${manifest.fileName} resolves to zero tickets`,
          path: manifest.filePath,
        });
        continue;
      }

      for (const tid of ticketIds) {
        const ticket = ticketIndex.get(tid);
        if (!ticket) {
          drifts.push({
            code: "MISSING_TICKET",
            message: `Referenced ticket ${tid} is missing on disk under tickets/`,
            path: manifest.filePath,
          });
          continue;
        }
        if (ticket.ticketRole !== "implementation") {
          drifts.push({
            code: "INVALID_TICKET_ROLE",
            message: `Ticket ${tid} has ticket_role="${ticket.ticketRole || "(missing)"}"; expected "implementation"`,
            path: ticket.filePath,
          });
        }
        if (ticket.approvedDossiers.length === 0) {
          drifts.push({
            code: "MISSING_APPROVED_DOSSIERS",
            message: `Ticket ${tid} has empty or missing approved_dossiers`,
            path: ticket.filePath,
          });
        }
      }
    }
  }

  const data: ParityData = {
    checked_slugs: slugsToCheck,
    in_sync: drifts.length === 0,
    drifts,
  };

  if (drifts.length > 0) {
    return errorEnvelope<ParityData>(
      "roadmap parity",
      1,
      [
        {
          code: "PARITY_DRIFT_DETECTED",
          message: `Detected ${drifts.length} parity drift(s) across ${slugsToCheck.join(", ")}`,
        },
      ],
      data,
    );
  }

  return okEnvelope<ParityData>("roadmap parity", data);
}
