import * as fs from "node:fs";
import * as path from "node:path";
import { CliCodedError, ERROR_CODES } from "../sdd/lib/envelope.ts";
import { parseFrontmatter } from "../sdd/lib/yaml.ts";

export type EscalationTrigger =
  | "redis-keyspace-lua-cas"
  | "google-sheets-schema"
  | "docker-network-rkb-internal"
  | "pola-a-ingress-50ms"
  | "cloudflare-worker-contract";

export interface EscalationBriefRef {
  readonly id: string;
  readonly trigger: EscalationTrigger | string;
  readonly status: "open" | "resolved" | string;
  readonly resolution_dossier?: string;
}

export interface SprintManifestFrontmatter {
  readonly id: string;
  readonly roadmap_slug: string;
  readonly status: "draft" | "living";
  readonly executable: boolean;
  readonly tickets?: readonly string[];
  readonly feature_slugs?: readonly string[];
  readonly escalation_briefs?: readonly EscalationBriefRef[];
  readonly graduated_at?: string;
}

export interface GraduateData {
  readonly slug: string;
  readonly dry_run: boolean;
  readonly target_dir: string;
  readonly promoted_files: readonly string[];
  readonly ticket_ids: readonly string[];
}

export interface ParityDrift {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

export interface ParityData {
  readonly checked_slugs: readonly string[];
  readonly in_sync: boolean;
  readonly drifts: readonly ParityDrift[];
}

export interface CpmNode {
  readonly ticket_id: string;
  readonly wave: number;
  readonly early_start: number;
  readonly early_finish: number;
  readonly late_start: number;
  readonly late_finish: number;
  readonly total_float: number;
  readonly scope_paths: readonly string[];
}

export interface WavePlanData {
  readonly max_concurrency: number;
  readonly waves: readonly (readonly CpmNode[])[];
  readonly blast_radius_warnings: readonly string[];
}

export interface LoadedTicket {
  readonly id: string;
  readonly filePath: string;
  readonly relPath: string;
  readonly ticketRole: string;
  readonly featureSlug?: string;
  readonly approvedDossiers: readonly string[];
  readonly blockedBy: readonly string[];
  readonly scopePaths: readonly string[];
  readonly estimate: number;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

export interface LoadedSprintManifest {
  readonly filePath: string;
  readonly fileName: string;
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
  readonly id: string;
  readonly roadmapSlug: string;
  readonly status: string;
  readonly executable: boolean;
  readonly explicitTickets: readonly string[];
  readonly featureSlugs: readonly string[];
  readonly escalationBriefs: readonly EscalationBriefRef[];
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

export function readMarkdownWithFrontmatter(filePath: string): {
  frontmatter: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
} {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new CliCodedError(
      ERROR_CODES.E_IO,
      `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, exitCode: 1 },
    );
  }
  try {
    return parseFrontmatter(raw);
  } catch (err) {
    if (err instanceof CliCodedError) {
      throw new CliCodedError(err.code, `${err.message} (${filePath})`, {
        path: filePath,
        exitCode: err.exitCode,
      });
    }
    throw err;
  }
}

export function walkMarkdownFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const results: string[] = [];
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      throw new CliCodedError(
        ERROR_CODES.E_IO,
        `Failed to list ${current}: ${err instanceof Error ? err.message : String(err)}`,
        { path: current, exitCode: 1 },
      );
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function inferTicketId(filePath: string, frontmatter: Record<string, unknown>): string {
  if (typeof frontmatter.id === "string" && frontmatter.id.trim().length > 0) {
    return frontmatter.id.trim();
  }
  const base = path.basename(filePath, ".md");
  const match = /^([A-Z]+-[A-Z0-9]+-\d+|[A-Z]+-\d+)/.exec(base);
  return match ? match[1]! : base;
}

export function loadTicketsFromDir(repoRoot: string, subDir: "tickets" | "issues"): LoadedTicket[] {
  const rootDir = path.join(repoRoot, subDir);
  const files = walkMarkdownFiles(rootDir);
  const loaded: LoadedTicket[] = [];
  for (const filePath of files) {
    const parsed = readMarkdownWithFrontmatter(filePath);
    const fm = parsed.frontmatter;
    const id = inferTicketId(filePath, fm);
    const ticketRole = typeof fm.ticket_role === "string" ? fm.ticket_role.trim() : "";
    const featureSlug =
      typeof fm.feature_slug === "string" && fm.feature_slug.trim().length > 0
        ? fm.feature_slug.trim()
        : undefined;
    const approvedDossiers = toStringArray(fm.approved_dossiers);
    const blockedBy = toStringArray(fm.blocked_by);
    const scopePaths = toStringArray(fm.scope_paths);
    const rawEstimate = fm.estimate;
    const estimate =
      typeof rawEstimate === "number" && Number.isInteger(rawEstimate) && rawEstimate >= 1
        ? rawEstimate
        : 1;

    loaded.push({
      id,
      filePath,
      relPath: path.relative(repoRoot, filePath).split(path.sep).join("/"),
      ticketRole,
      featureSlug,
      approvedDossiers,
      blockedBy,
      scopePaths,
      estimate,
      frontmatter: fm,
      body: parsed.body,
    });
  }
  return loaded;
}

export function buildTicketIndex(repoRoot: string): Map<string, LoadedTicket> {
  const index = new Map<string, LoadedTicket>();
  for (const ticket of loadTicketsFromDir(repoRoot, "tickets")) {
    index.set(ticket.id, ticket);
  }
  return index;
}

export function loadSprintManifest(filePath: string): LoadedSprintManifest {
  const parsed = readMarkdownWithFrontmatter(filePath);
  const fm = parsed.frontmatter;
  const escalationBriefs: EscalationBriefRef[] = Array.isArray(fm.escalation_briefs)
    ? fm.escalation_briefs
        .filter(
          (item): item is Record<string, unknown> => item !== null && typeof item === "object",
        )
        .map((item) => ({
          id: typeof item.id === "string" ? item.id : "",
          trigger: typeof item.trigger === "string" ? item.trigger : "",
          status: typeof item.status === "string" ? item.status : "open",
          ...(typeof item.resolution_dossier === "string"
            ? { resolution_dossier: item.resolution_dossier }
            : {}),
        }))
    : [];

  return {
    filePath,
    fileName: path.basename(filePath),
    frontmatter: fm,
    body: parsed.body,
    id: typeof fm.id === "string" ? fm.id : path.basename(filePath, ".md"),
    roadmapSlug: typeof fm.roadmap_slug === "string" ? fm.roadmap_slug : "",
    status: typeof fm.status === "string" ? fm.status : "",
    executable: fm.executable === true,
    explicitTickets: toStringArray(fm.tickets),
    featureSlugs: toStringArray(fm.feature_slugs),
    escalationBriefs,
  };
}

export function resolveSprintTicketIds(
  manifest: LoadedSprintManifest,
  repoRoot: string,
  ticketIndex: Map<string, LoadedTicket>,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const tid of manifest.explicitTickets) {
    if (!seen.has(tid)) {
      seen.add(tid);
      ordered.push(tid);
    }
  }

  for (const fSlug of manifest.featureSlugs) {
    const featureDir = path.join(repoRoot, "tickets", fSlug);
    const dirFiles = walkMarkdownFiles(featureDir);
    const dirSet = new Set(dirFiles);

    for (const ticket of ticketIndex.values()) {
      if (ticket.featureSlug === fSlug || dirSet.has(ticket.filePath)) {
        if (!seen.has(ticket.id)) {
          seen.add(ticket.id);
          ordered.push(ticket.id);
        }
      }
    }
  }

  return ordered;
}

export function findUnresolvedEscalations(manifest: LoadedSprintManifest): string[] {
  const reasons: string[] = [];

  for (const brief of manifest.escalationBriefs) {
    const hasDossier =
      typeof brief.resolution_dossier === "string" && brief.resolution_dossier.trim().length > 0;
    if (brief.status !== "resolved" || !hasDossier) {
      reasons.push(
        `Escalation brief ${brief.id || "(unnamed)"} is unresolved (status=${brief.status || "missing"}, resolution_dossier=${hasDossier ? "present" : "missing"})`,
      );
    }
  }

  // Also scan markdown body for ## PM-TO-ARCHITECT ESCALATION BRIEF sections without status: resolved
  const headingRegex = /^##\s+PM-TO-ARCHITECT ESCALATION BRIEF\b[^\n]*/gim;
  let match: RegExpExecArray | null;
  while ((match = headingRegex.exec(manifest.body)) !== null) {
    const startIdx = match.index;
    const rest = manifest.body.slice(startIdx + match[0].length);
    const nextHeading = /\n##\s+/.exec(rest);
    const sectionBody = nextHeading ? rest.slice(0, nextHeading.index) : rest;
    if (!/\bstatus\s*:\s*resolved\b/i.test(sectionBody)) {
      reasons.push(
        `Inline PM-TO-ARCHITECT ESCALATION BRIEF in ${manifest.fileName} lacks status: resolved`,
      );
    }
  }

  return reasons;
}

export function detectCycleInTickets(tickets: readonly LoadedTicket[]): string[] | null {
  const idSet = new Set(tickets.map((t) => t.id));
  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const t of tickets) {
    adj.set(t.id, []);
    inDegree.set(t.id, 0);
  }

  for (const t of tickets) {
    for (const dep of t.blockedBy) {
      if (idSet.has(dep)) {
        adj.get(dep)!.push(t.id);
        inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      }
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
    }
  }
  queue.sort();

  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    for (const next of adj.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  if (visited < tickets.length) {
    return tickets.filter((t) => (inDegree.get(t.id) ?? 0) > 0).map((t) => t.id);
  }
  return null;
}

export function serializeFrontmatter(fm: Record<string, unknown>, body: string): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(fm)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else if (
        value.every((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      ) {
        lines.push(`${key}:`);
        for (const item of value) {
          lines.push(`  - ${formatYamlScalar(item)}`);
        }
      } else {
        lines.push(`${key}: ${JSON.stringify(value)}`);
      }
    } else if (value !== null && typeof value === "object") {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    } else {
      lines.push(`${key}: ${formatYamlScalar(value)}`);
    }
  }
  lines.push("---");
  const normalizedBody = body.startsWith("\n") ? body : `\n${body}`;
  return `${lines.join("\n")}${normalizedBody}`;
}

function formatYamlScalar(value: unknown): string {
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (value === null) {
    return "null";
  }
  const str = String(value);
  if (/^[A-Za-z0-9_.-]+$/.test(str) && str !== "true" && str !== "false" && str !== "null") {
    return str;
  }
  return JSON.stringify(str);
}
