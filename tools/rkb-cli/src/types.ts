export type TicketStatus =
  | "needs-triage"
  | "needs-info"
  | "ready-for-agent"
  | "ready-for-human"
  | "wontfix"
  | "in-progress"
  | "resolved";

export const VALID_TICKET_STATUSES: readonly TicketStatus[] = [
  "needs-triage",
  "needs-info",
  "ready-for-agent",
  "ready-for-human",
  "wontfix",
  "in-progress",
  "resolved",
] as const;

export type TicketType = "tracer-bullet" | "research" | "prototype" | "task";

export interface TicketFrontmatter {
  ticket_id: string;
  parent_feature: string;
  status: TicketStatus;
  type: TicketType | string;
  blocked_by?: string[];
  [key: string]: unknown;
}

export interface DraftSpecFrontmatter {
  title: string;
  feature_slug: string;
  bounded_context: string;
  status: "draft";
  author: string;
  created_date: string;
  target_tracer_bullet?: string;
  [key: string]: unknown;
}

export interface LivingSpecFrontmatter {
  title: string;
  feature_slug: string;
  bounded_context: string;
  status: "living";
  version: string;
  verified_commit: string;
  last_updated: string;
  [key: string]: unknown;
}

export interface DossierFrontmatter {
  dossier_id: string;
  feature_slug: string;
  status: string;
  synthesized_by?: string;
  author?: string;
  date?: string;
  last_updated?: string;
  [key: string]: unknown;
}

export type JsonEnvelope<T> =
  | { success: true; data: T }
  | { success: false; error: { code: string; message: string; details?: unknown } };

export interface TicketItem {
  id: string;
  file: string;
  filePath?: string;
  frontmatter: TicketFrontmatter;
  blockedBy: string[];
  title?: string;
}

export interface FrontierResult {
  frontier: TicketItem[];
  tiers: TicketItem[][];
  cycles: string[];
}

export interface ValidationError {
  feature: string;
  file?: string;
  ticketId?: string;
  type: "frontmatter" | "status" | "context-pointer" | "cycle" | "missing-file";
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  featuresChecked: string[];
  errors: ValidationError[];
  warnings: ValidationError[];
}

export interface ContextPointerRef {
  name: string;
  target: string;
  resolvedPath?: string;
  exists: boolean;
  content?: string;
  section?: string;
}

export interface InstructionPayload {
  ticketId: string;
  featureSlug: string;
  filePath: string;
  frontmatter: TicketFrontmatter;
  contextPointers: ContextPointerRef[];
  prompt: string;
}

export interface GraduateResult {
  featureSlug: string;
  boundedContext: string;
  specPath: string;
  version: string;
  verifiedCommit: string;
  dossiersMoved: string[];
  scratchDeleted: boolean;
}

