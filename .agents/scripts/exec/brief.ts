import * as fs from "node:fs";
import * as path from "node:path";
import {
  CliCodedError,
  type CliEnvelope,
  ERROR_CODES,
  okEnvelope,
} from "../sdd/lib/envelope.ts";
import { parseFrontmatter } from "../sdd/lib/yaml.ts";

export interface BriefPointerExtract {
  readonly path: string;
  readonly tokens: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface BriefData {
  readonly ticket_id: string;
  readonly ticket_path: string;
  readonly feature_slug?: string;
  readonly max_tokens: number;
  readonly estimated_tokens: number;
  readonly truncated: boolean;
  readonly pruned_sections: readonly string[];
  readonly scope_paths: readonly string[];
  readonly verification_command?: string;
  readonly matched_rules: readonly string[];
  readonly context_pointers: readonly BriefPointerExtract[];
  readonly brief_markdown: string;
}

const DEFAULT_MAX_TOKENS = 1200;
const HARD_MAX_TOKENS = 1200;
const MAX_POINTER_TOKENS = 400;
const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function truncateToTokens(text: string, maxTokens: number): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (estimateTokens(trimmed) <= maxTokens) {
    return { text: trimmed, truncated: false };
  }
  const budgetChars = Math.max(0, maxTokens * CHARS_PER_TOKEN);
  const suffix = "\n...[truncated]";
  if (budgetChars <= suffix.length) {
    return {
      text: trimmed.slice(0, budgetChars).trimEnd(),
      truncated: true,
    };
  }
  const maxChars = budgetChars - suffix.length;
  return {
    text: `${trimmed.slice(0, maxChars).trimEnd()}${suffix}`,
    truncated: true,
  };
}

function requireFlagValue(args: readonly string[], idx: number, flagName: string): string {
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, `Missing value for ${flagName}`, { exitCode: 2 });
  }
  return next;
}

function asStringArray(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function collectMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  const walk = (current: string): void => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        out.push(fullPath);
      }
    }
  };
  walk(dir);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function normalizeRelGlobPath(p: string): string {
  return p.replace(/^\.\//, "");
}

function ruleMatchesScope(
  frontmatter: Record<string, unknown>,
  scopePaths: readonly string[],
): boolean {
  if (frontmatter.alwaysApply === true) {
    return true;
  }
  const globs = asStringArray(frontmatter.globs);
  if (globs.length > 0) {
    for (const rawGlob of globs) {
      const glob = new Bun.Glob(normalizeRelGlobPath(rawGlob));
      for (const scopePath of scopePaths) {
        if (glob.match(normalizeRelGlobPath(scopePath))) {
          return true;
        }
      }
    }
    return false;
  }
  return frontmatter.alwaysApply !== false;
}

interface RuleExtract {
  readonly relPath: string;
  readonly body: string;
}

function loadMatchedRules(repoRoot: string, scopePaths: readonly string[]): RuleExtract[] {
  const rulesDir = path.join(repoRoot, ".agents", "rules");
  const files = collectMarkdownFiles(rulesDir);
  const matched: RuleExtract[] = [];

  for (const filePath of files) {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = parseFrontmatter(raw);
    if (ruleMatchesScope(parsed.frontmatter, scopePaths)) {
      const relPath = path.relative(repoRoot, filePath).split(path.sep).join("/");
      matched.push({
        relPath,
        body: parsed.body.trim(),
      });
    }
  }
  return matched;
}

function resolvePointerPath(
  pointer: string,
  repoRoot: string,
  ticketDir: string,
  featureSlug?: string,
): string | null {
  if (path.isAbsolute(pointer)) {
    return fs.existsSync(pointer) && fs.statSync(pointer).isFile() ? pointer : null;
  }

  const candidates = [
    path.resolve(repoRoot, pointer),
    ...(featureSlug
      ? [
          path.resolve(repoRoot, ".scratch", featureSlug, pointer),
          path.resolve(repoRoot, "docs", "specs", featureSlug, pointer),
        ]
      : []),
    path.resolve(ticketDir, "..", pointer),
    path.resolve(ticketDir, pointer),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function assembleBriefMarkdown(
  headerSection: string,
  bodyText: string,
  rules: readonly RuleExtract[],
  pointers: readonly BriefPointerExtract[],
): string {
  const sections: string[] = [headerSection];

  if (bodyText.trim().length > 0) {
    sections.push(`## Ticket Body\n${bodyText.trim()}`);
  }

  if (rules.length > 0) {
    const rulesBody = rules
      .map((r) => `### ${r.relPath}\n${r.body}`)
      .join("\n\n");
    sections.push(`## Matched Rules\n${rulesBody}`);
  }

  if (pointers.length > 0) {
    const pointersBody = pointers
      .map((p) => `### ${p.path}\n${p.content}`)
      .join("\n\n");
    sections.push(`## Context Pointers\n${pointersBody}`);
  }

  return `${sections.join("\n\n")}\n`;
}

export async function handleBriefSubcommand(
  args: readonly string[],
  repoRoot: string,
): Promise<CliEnvelope<BriefData>> {
  let ticketArg: string | undefined;
  let featureSlug: string | undefined;
  let maxTokens = DEFAULT_MAX_TOKENS;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--ticket") {
      ticketArg = requireFlagValue(args, i, "--ticket");
      i += 1;
    } else if (token.startsWith("--ticket=")) {
      ticketArg = token.slice("--ticket=".length);
      if (!ticketArg) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --ticket", { exitCode: 2 });
      }
    } else if (token === "--feature") {
      featureSlug = requireFlagValue(args, i, "--feature");
      i += 1;
    } else if (token.startsWith("--feature=")) {
      featureSlug = token.slice("--feature=".length);
      if (!featureSlug) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --feature", {
          exitCode: 2,
        });
      }
    } else if (token === "--max-tokens") {
      const raw = requireFlagValue(args, i, "--max-tokens");
      i += 1;
      if (!/^\d+$/.test(raw)) {
        throw new CliCodedError(
          ERROR_CODES.E_USAGE,
          `--max-tokens must be a positive integer <= ${HARD_MAX_TOKENS}: ${raw}`,
          { exitCode: 2 },
        );
      }
      maxTokens = Number(raw);
    } else if (token.startsWith("--max-tokens=")) {
      const raw = token.slice("--max-tokens=".length);
      if (!raw || !/^\d+$/.test(raw)) {
        throw new CliCodedError(
          ERROR_CODES.E_USAGE,
          `--max-tokens must be a positive integer <= ${HARD_MAX_TOKENS}: ${raw}`,
          { exitCode: 2 },
        );
      }
      maxTokens = Number(raw);
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for brief: ${token}`, {
        exitCode: 2,
      });
    }
  }

  if (!ticketArg) {
    throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing required flag --ticket <path>", {
      exitCode: 2,
    });
  }

  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > HARD_MAX_TOKENS) {
    throw new CliCodedError(
      ERROR_CODES.E_USAGE,
      `--max-tokens must be between 1 and ${HARD_MAX_TOKENS} (got ${maxTokens})`,
      { exitCode: 2 },
    );
  }

  const resolvedTicketPath = path.isAbsolute(ticketArg)
    ? ticketArg
    : path.resolve(repoRoot, ticketArg);

  if (!fs.existsSync(resolvedTicketPath) || !fs.statSync(resolvedTicketPath).isFile()) {
    throw new CliCodedError(ERROR_CODES.E_IO, `Ticket file not found: ${resolvedTicketPath}`, {
      path: resolvedTicketPath,
      exitCode: 1,
    });
  }

  const rawTicket = fs.readFileSync(resolvedTicketPath, "utf-8");
  const parsed = parseFrontmatter(rawTicket);
  const fm = parsed.frontmatter;

  const ticketId =
    typeof fm.id === "string" && fm.id.trim().length > 0
      ? fm.id.trim()
      : path.basename(resolvedTicketPath, ".md");
  const title = typeof fm.title === "string" ? fm.title.trim() : "";
  const ticketRole = typeof fm.ticket_role === "string" ? fm.ticket_role.trim() : "";
  const scopePaths = asStringArray(fm.scope_paths);
  const verificationCommand =
    typeof fm.verification_command === "string" && fm.verification_command.trim().length > 0
      ? fm.verification_command.trim()
      : undefined;
  const rawPointers = asStringArray(fm.context_pointers);

  const matchedRuleExtracts = loadMatchedRules(repoRoot, scopePaths);
  const matchedRules = matchedRuleExtracts.map((r) => r.relPath);

  const ticketDir = path.dirname(resolvedTicketPath);
  const pointerExtracts: BriefPointerExtract[] = [];
  for (const ptr of rawPointers) {
    const resolvedPtr = resolvePointerPath(ptr, repoRoot, ticketDir, featureSlug);
    if (!resolvedPtr) {
      continue;
    }
    const rawPtr = fs.readFileSync(resolvedPtr, "utf-8");
    const capped = truncateToTokens(rawPtr, MAX_POINTER_TOKENS);
    const relPtr = path.relative(repoRoot, resolvedPtr).split(path.sep).join("/");
    pointerExtracts.push({
      path: relPtr,
      tokens: estimateTokens(capped.text),
      truncated: capped.truncated,
      content: capped.text,
    });
  }

  const headerLines = [
    `# Brief: ${ticketId}${title ? ` — ${title}` : ""}`,
    ...(ticketRole ? [`- **ticket_role**: ${ticketRole}`] : []),
    ...(scopePaths.length > 0 ? [`- **scope_paths**: ${scopePaths.join(", ")}`] : []),
    ...(verificationCommand ? [`- **verification_command**: \`${verificationCommand}\``] : []),
  ];
  const headerSection = headerLines.join("\n");

  let bodyText = parsed.body.trim();
  const activeRules = [...matchedRuleExtracts];
  const activePointers = [...pointerExtracts];
  const prunedSections: string[] = [];
  let truncated = false;

  let briefMarkdown = assembleBriefMarkdown(headerSection, bodyText, activeRules, activePointers);

  // 1. Prune context_pointers from lowest priority (end)
  while (estimateTokens(briefMarkdown) > maxTokens && activePointers.length > 0) {
    const dropped = activePointers.pop()!;
    truncated = true;
    prunedSections.push(`context_pointers:${dropped.path}`);
    briefMarkdown = assembleBriefMarkdown(headerSection, bodyText, activeRules, activePointers);
  }

  // 2. Prune rule prose if still over budget
  if (estimateTokens(briefMarkdown) > maxTokens && activeRules.length > 0) {
    truncated = true;
    prunedSections.push("rules");
    while (estimateTokens(briefMarkdown) > maxTokens && activeRules.length > 0) {
      activeRules.pop();
      briefMarkdown = assembleBriefMarkdown(headerSection, bodyText, activeRules, activePointers);
    }
  }

  // 3. Prune ticket body tail if still over budget
  if (estimateTokens(briefMarkdown) > maxTokens && bodyText.length > 0) {
    truncated = true;
    prunedSections.push("ticket_body");
    const overhead = estimateTokens(
      assembleBriefMarkdown(headerSection, "", activeRules, activePointers),
    );
    const remainingTokens = Math.max(0, maxTokens - overhead - 8);
    if (remainingTokens === 0) {
      bodyText = "";
    } else {
      bodyText = truncateToTokens(bodyText, remainingTokens).text;
    }
    briefMarkdown = assembleBriefMarkdown(headerSection, bodyText, activeRules, activePointers);
  }

  // 4. Hard ceiling clamp
  if (estimateTokens(briefMarkdown) > maxTokens) {
    truncated = true;
    briefMarkdown = `${briefMarkdown.slice(0, maxTokens * CHARS_PER_TOKEN).trimEnd()}`;
  }

  const data: BriefData = {
    ticket_id: ticketId,
    ticket_path: path.relative(repoRoot, resolvedTicketPath).split(path.sep).join("/"),
    ...(featureSlug ? { feature_slug: featureSlug } : {}),
    max_tokens: maxTokens,
    estimated_tokens: estimateTokens(briefMarkdown),
    truncated,
    pruned_sections: prunedSections,
    scope_paths: scopePaths,
    ...(verificationCommand ? { verification_command: verificationCommand } : {}),
    matched_rules: matchedRules,
    context_pointers: activePointers,
    brief_markdown: briefMarkdown,
  };

  return okEnvelope("exec brief", data);
}
