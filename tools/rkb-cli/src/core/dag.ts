import type { TicketItem, FrontierResult, TicketFrontmatter } from "../types";

/**
 * Checks if a candidate ticket ID matches a blocker reference.
 * Supports exact matching, prefix matching (e.g. BOT-01 matching BOT-01-scaffold),
 * and numeric matching (e.g. "01" or "1" matching BOT-01-scaffold).
 */
export function matchesTicketId(candidateId: string, ref: string): boolean {
  const c = candidateId.trim().toLowerCase();
  const r = ref.trim().toLowerCase();
  if (c === r) return true;

  if (c.startsWith(`${r}-`)) return true;
  if (r.startsWith(`${c}-`)) return true;

  const numMatch = r.match(/^0*(\d+)$/);
  if (numMatch) {
    const candMatch = c.match(/^bot-0*(\d+)(?:-|$)/);
    if (candMatch && candMatch[1] === numMatch[1]) {
      return true;
    }
  }

  return false;
}

/**
 * Parses ticket blockers from both frontmatter (blocked_by) and markdown body (## 2. Blocked by).
 */
export function parseTicketDependencies(
  markdown: string,
  frontmatter?: TicketFrontmatter
): string[] {
  const blockers = new Set<string>();

  // 1. From frontmatter
  if (frontmatter?.blocked_by) {
    const fmBlockers = Array.isArray(frontmatter.blocked_by)
      ? frontmatter.blocked_by
      : [String(frontmatter.blocked_by)];

    for (const b of fmBlockers) {
      if (typeof b === "string" && b.trim().length > 0) {
        blockers.add(b.trim());
      }
    }
  }

  // 2. From markdown section: ## 2. Blocked by
  const sectionMatch = markdown.match(/##\s+2\.\s+Blocked by\b([\s\S]*?)(?=\n##|\n---|$)/i);
  if (sectionMatch) {
    const sectionText = sectionMatch[1];
    // Find BOT-NN or numbers, excluding template placeholders
    const matches = sectionText.matchAll(/BOT-\d+[a-zA-Z0-9_-]*/gi);
    for (const m of matches) {
      blockers.add(m[0]);
    }
  }

  // Filter out placeholders, 'None', and self-references
  const selfId = frontmatter?.ticket_id;
  const filtered: string[] = [];

  for (const b of blockers) {
    const cleaned = b.replace(/[`"'[\]]/g, "").trim();
    if (!cleaned) continue;

    const lower = cleaned.toLowerCase();
    if (
      lower === "none" ||
      lower === "n/a" ||
      lower.startsWith("bot-nn") ||
      lower === "null"
    ) {
      continue;
    }

    if (selfId && matchesTicketId(selfId, cleaned)) {
      continue;
    }

    filtered.push(cleaned);
  }

  return Array.from(new Set(filtered));
}

/**
 * Resolves startable tickets (frontier), topological execution tiers,
 * and detects circular dependencies using Kahn's algorithm.
 */
export function resolveFrontier(tickets: TicketItem[]): FrontierResult {
  // Empty check
  if (tickets.length === 0) {
    return { frontier: [], tiers: [], cycles: [] };
  }

  // Identify resolved tickets vs unresolved tickets
  const resolvedTickets = tickets.filter(
    (t) => t.frontmatter.status === "resolved"
  );
  const unresolvedTickets = tickets.filter(
    (t) => t.frontmatter.status !== "resolved"
  );

  if (unresolvedTickets.length === 0) {
    return { frontier: [], tiers: [], cycles: [] };
  }

  // Helper to extract all blockers for a ticket
  const getTicketBlockers = (ticket: TicketItem): string[] => {
    const list = [...(ticket.blockedBy ?? [])];
    if (ticket.frontmatter.blocked_by) {
      if (Array.isArray(ticket.frontmatter.blocked_by)) {
        list.push(...ticket.frontmatter.blocked_by);
      } else {
        list.push(String(ticket.frontmatter.blocked_by));
      }
    }
    return Array.from(new Set(list.filter((b) => Boolean(b && b.trim()))));
  };

  // Build dependency graph for unresolved tickets
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const t of unresolvedTickets) {
    adj.set(t.id, []);
    inDegree.set(t.id, 0);
  }

  for (const t of unresolvedTickets) {
    const rawBlockers = getTicketBlockers(t);
    const activeBlockerIds = new Set<string>();

    for (const blockerRef of rawBlockers) {
      // Check if blocker is already resolved
      const isResolved = resolvedTickets.some((res) =>
        matchesTicketId(res.id, blockerRef)
      );
      if (isResolved) {
        continue;
      }

      // Check if blocker matches an unresolved ticket
      const unresolvedDep = unresolvedTickets.find((unres) =>
        matchesTicketId(unres.id, blockerRef)
      );

      if (unresolvedDep) {
        if (!activeBlockerIds.has(unresolvedDep.id)) {
          activeBlockerIds.add(unresolvedDep.id);
          adj.get(unresolvedDep.id)!.push(t.id);
        }
      } else {
        // Unknown/external unresolved blocker
        activeBlockerIds.add(`external:${blockerRef}`);
      }
    }

    inDegree.set(t.id, activeBlockerIds.size);
  }

  // Kahn's Algorithm
  const tiers: TicketItem[][] = [];
  let queue: TicketItem[] = [];

  for (const t of unresolvedTickets) {
    if (inDegree.get(t.id) === 0) {
      queue.push(t);
    }
  }

  let visitedCount = 0;

  while (queue.length > 0) {
    tiers.push([...queue]);
    visitedCount += queue.length;

    const nextQueue: TicketItem[] = [];
    for (const item of queue) {
      const dependents = adj.get(item.id) ?? [];
      for (const depId of dependents) {
        const currentDeg = inDegree.get(depId)! - 1;
        inDegree.set(depId, currentDeg);
        if (currentDeg === 0) {
          const depTicket = unresolvedTickets.find((x) => x.id === depId)!;
          nextQueue.push(depTicket);
        }
      }
    }
    queue = nextQueue;
  }

  // Circular dependency detection
  const cycles: string[] = [];
  if (visitedCount < unresolvedTickets.length) {
    for (const t of unresolvedTickets) {
      if (inDegree.get(t.id)! > 0) {
        cycles.push(t.id);
      }
    }
  }

  // Frontier: tickets in tier 0 whose status is 'ready-for-agent'
  const frontier =
    tiers.length > 0
      ? tiers[0].filter((t) => t.frontmatter.status === "ready-for-agent")
      : [];

  return {
    frontier,
    tiers,
    cycles,
  };
}
