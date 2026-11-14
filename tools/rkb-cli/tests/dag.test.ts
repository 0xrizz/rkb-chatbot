import { describe, expect, test } from "bun:test";
import { resolveFrontier, parseTicketDependencies } from "../src/core/dag";
import type { TicketItem } from "../src/types";

describe("DAG Topological Frontier Engine", () => {
  const createTicket = (
    id: string,
    status: TicketItem["frontmatter"]["status"] = "ready-for-agent",
    blockedBy: string[] = []
  ): TicketItem => ({
    id,
    file: `${id}.md`,
    frontmatter: {
      ticket_id: id,
      parent_feature: "test-feature",
      status,
      type: "task",
      blocked_by: blockedBy,
    },
    blockedBy,
    title: `Ticket ${id}`,
  });

  test("a ticket with no blockers is immediately in frontier", () => {
    const t1 = createTicket("BOT-01", "ready-for-agent", []);
    const result = resolveFrontier([t1]);

    expect(result.frontier.map((t) => t.id)).toEqual(["BOT-01"]);
    expect(result.tiers.length).toBe(1);
    expect(result.tiers[0].map((t) => t.id)).toEqual(["BOT-01"]);
    expect(result.cycles).toEqual([]);
  });

  test("a ticket blocked by an uncompleted ticket is excluded from frontier", () => {
    const t1 = createTicket("BOT-01", "ready-for-agent", []);
    const t2 = createTicket("BOT-02", "ready-for-agent", ["BOT-01"]);

    const result = resolveFrontier([t1, t2]);

    expect(result.frontier.map((t) => t.id)).toEqual(["BOT-01"]);
    expect(result.tiers.length).toBe(2);
    expect(result.tiers[0].map((t) => t.id)).toEqual(["BOT-01"]);
    expect(result.tiers[1].map((t) => t.id)).toEqual(["BOT-02"]);
    expect(result.cycles).toEqual([]);
  });

  test("a ticket blocked by a resolved ticket is unblocked and promoted to frontier", () => {
    const t1 = createTicket("BOT-01", "resolved", []);
    const t2 = createTicket("BOT-02", "ready-for-agent", ["BOT-01"]);

    const result = resolveFrontier([t1, t2]);

    expect(result.frontier.map((t) => t.id)).toEqual(["BOT-02"]);
    expect(result.tiers.length).toBe(1);
    expect(result.tiers[0].map((t) => t.id)).toEqual(["BOT-02"]);
    expect(result.cycles).toEqual([]);
  });

  test("circular dependency detection returns cycle list", () => {
    const t1 = createTicket("BOT-01", "ready-for-agent", ["BOT-02"]);
    const t2 = createTicket("BOT-02", "ready-for-agent", ["BOT-01"]);

    const result = resolveFrontier([t1, t2]);

    expect(result.frontier).toEqual([]);
    expect(result.cycles.sort()).toEqual(["BOT-01", "BOT-02"].sort());
  });

  test("tickets with in-degree 0 but non-'ready-for-agent' status are excluded from frontier", () => {
    const t1 = createTicket("BOT-01", "needs-triage", []);
    const t2 = createTicket("BOT-02", "in-progress", []);
    const t3 = createTicket("BOT-03", "ready-for-agent", []);

    const result = resolveFrontier([t1, t2, t3]);

    expect(result.frontier.map((t) => t.id)).toEqual(["BOT-03"]);
    expect(result.tiers[0].map((t) => t.id).sort()).toEqual(
      ["BOT-01", "BOT-02", "BOT-03"].sort()
    );
  });

  test("computes multi-stage topological tiers for diamond dependencies", () => {
    // T1 -> T2, T3 -> T4
    const t1 = createTicket("BOT-01", "ready-for-agent", []);
    const t2 = createTicket("BOT-02", "ready-for-agent", ["BOT-01"]);
    const t3 = createTicket("BOT-03", "ready-for-agent", ["BOT-01"]);
    const t4 = createTicket("BOT-04", "ready-for-agent", ["BOT-02", "BOT-03"]);

    const result = resolveFrontier([t1, t2, t3, t4]);

    expect(result.frontier.map((t) => t.id)).toEqual(["BOT-01"]);
    expect(result.tiers.length).toBe(3);
    expect(result.tiers[0].map((t) => t.id)).toEqual(["BOT-01"]);
    expect(result.tiers[1].map((t) => t.id).sort()).toEqual(["BOT-02", "BOT-03"].sort());
    expect(result.tiers[2].map((t) => t.id)).toEqual(["BOT-04"]);
  });

  describe("parseTicketDependencies", () => {
    test("parses blockers from both frontmatter blocked_by and markdown body", () => {
      const markdown = `---
ticket_id: BOT-03
status: ready-for-agent
blocked_by:
  - BOT-01
---

# Ticket BOT-03

## 2. Blocked by
- Preceding Tickets: \`BOT-02-core\`
`;
      const blockers = parseTicketDependencies(markdown, {
        ticket_id: "BOT-03",
        parent_feature: "test",
        status: "ready-for-agent",
        type: "task",
        blocked_by: ["BOT-01"],
      });

      expect(blockers).toContain("BOT-01");
      expect(blockers).toContain("BOT-02-core");
    });

    test("ignores None, placeholder BOT-NN, and self reference", () => {
      const markdown = `---
ticket_id: BOT-01
status: ready-for-agent
---

# Ticket BOT-01

## 2. Blocked by
- Preceding Tickets: \`None\` (or \`BOT-NN-<prior-task>\`)
- \`BOT-01\`
`;
      const blockers = parseTicketDependencies(markdown, {
        ticket_id: "BOT-01",
        parent_feature: "test",
        status: "ready-for-agent",
        type: "task",
      });

      expect(blockers).toEqual([]);
    });
  });
});
