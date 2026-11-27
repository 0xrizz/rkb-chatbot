import { CliCodedError } from "../sdd/lib/envelope.ts";

export interface NormalizedScope {
  readonly positives: readonly string[];
  readonly negatives: readonly string[];
}

export function normalizePattern(raw: string): { isNegated: boolean; pattern: string } {
  let trimmed = raw.trim();
  const isNegated = trimmed.startsWith("!");
  if (isNegated) {
    trimmed = trimmed.slice(1).trim();
  }
  // Collapse // -> /, strip leading ./ and /, strip trailing /
  let normalized = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, "").replace(/\/+$/, "");
  return { isNegated, pattern: normalized };
}

export function partitionScopePaths(
  rawPatterns: readonly string[],
  ticketPath: string,
  ticketId: string,
): NormalizedScope {
  const positives: string[] = [];
  const negatives: string[] = [];

  for (const raw of rawPatterns) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      continue;
    }
    const { isNegated, pattern } = normalizePattern(raw);
    if (pattern.length === 0) {
      continue;
    }
    if (isNegated) {
      negatives.push(pattern);
    } else {
      positives.push(pattern);
    }
  }

  if (positives.length === 0) {
    throw new CliCodedError(
      "EMPTY_SCOPE_PATHS",
      `Implementation ticket ${ticketId} must declare at least one positive scope_paths glob`,
      { path: ticketPath, exitCode: 1 },
    );
  }

  return { positives, negatives };
}

function hasGlobMeta(segment: string): boolean {
  return /[*?[\]{}]/.test(segment);
}

function singleSegmentCanOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*") {
    return true;
  }
  const aMeta = hasGlobMeta(a);
  const bMeta = hasGlobMeta(b);
  if (!aMeta && !bMeta) {
    return a === b;
  }
  if (!aMeta && bMeta) {
    return new Bun.Glob(b).match(a);
  }
  if (aMeta && !bMeta) {
    return new Bun.Glob(a).match(b);
  }
  // Both have glob metacharacters: check disjoint literal suffixes like *.ts vs *.md
  const aSuffixMatch = /^\*([^/*?[\]{}]+)$/.exec(a);
  const bSuffixMatch = /^\*([^/*?[\]{}]+)$/.exec(b);
  if (aSuffixMatch && bSuffixMatch) {
    const sa = aSuffixMatch[1]!;
    const sb = bSuffixMatch[1]!;
    return sa.endsWith(sb) || sb.endsWith(sa);
  }
  return true;
}

export function patternsIntersectStatically(patternA: string, patternB: string): boolean {
  const segA = patternA.split("/").filter((s) => s.length > 0);
  const segB = patternB.split("/").filter((s) => s.length > 0);
  const m = segA.length;
  const n = segB.length;
  const memo = new Map<number, boolean>();

  function dp(i: number, j: number): boolean {
    const key = i * (n + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) {
      return cached;
    }

    let result = false;
    if (i === m && j === n) {
      result = true;
    } else if (i < m && segA[i] === "**") {
      result = dp(i + 1, j) || (j < n && dp(i, j + 1));
    } else if (j < n && segB[j] === "**") {
      result = dp(i, j + 1) || (i < m && dp(i + 1, j));
    } else if (i < m && j < n) {
      result = singleSegmentCanOverlap(segA[i]!, segB[j]!) && dp(i + 1, j + 1);
    }

    memo.set(key, result);
    return result;
  }

  return dp(0, 0);
}

function isPatternNegatedBy(targetPattern: string, negatives: readonly string[]): boolean {
  const targetIsLiteral = !hasGlobMeta(targetPattern);
  for (const neg of negatives) {
    if (neg === targetPattern) {
      return true;
    }
    if (targetIsLiteral && new Bun.Glob(neg).match(targetPattern)) {
      return true;
    }
    if (neg.endsWith("/**")) {
      const prefix = neg.slice(0, -3);
      if (targetPattern === prefix || targetPattern.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

export function expandScopeFiles(scope: NormalizedScope, repoRoot: string): Set<string> {
  const matched = new Set<string>();
  for (const pos of scope.positives) {
    try {
      const glob = new Bun.Glob(pos);
      for (const rel of glob.scanSync({ cwd: repoRoot, onlyFiles: true })) {
        const norm = rel.replace(/\\/g, "/");
        matched.add(norm);
      }
    } catch {
      // Directory or pattern may not exist on disk yet; static intersection handles it
    }
  }

  if (scope.negatives.length > 0 && matched.size > 0) {
    const negGlobs = scope.negatives.map((neg) => new Bun.Glob(neg));
    for (const file of Array.from(matched)) {
      if (negGlobs.some((g) => g.match(file))) {
        matched.delete(file);
      }
    }
  }

  return matched;
}

export function scopesOverlap(
  scopeA: NormalizedScope,
  scopeB: NormalizedScope,
  filesA: Set<string>,
  filesB: Set<string>,
): boolean {
  // 1. Filesystem glob expansion overlap
  for (const f of filesA) {
    if (filesB.has(f)) {
      return true;
    }
  }

  // 2. Static segment/prefix intersection (catches not-yet-created files)
  for (const posA of scopeA.positives) {
    if (isPatternNegatedBy(posA, scopeB.negatives)) {
      continue;
    }
    for (const posB of scopeB.positives) {
      if (isPatternNegatedBy(posB, scopeA.negatives)) {
        continue;
      }
      if (patternsIntersectStatically(posA, posB)) {
        return true;
      }
    }
  }

  return false;
}
