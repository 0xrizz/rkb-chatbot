import { describe, expect, test } from "bun:test";
import {
  readFrontmatter,
  mutateFrontmatter,
  parseFrontmatterDocument,
} from "../src/core/frontmatter";
import type { TicketFrontmatter } from "../src/types";

describe("Frontmatter AST Engine", () => {
  const sampleMarkdown = `---
# Top-level comment
ticket_id: BOT-01-scaffold # ticket identifier
parent_feature: rkb-agent-cli-tooling
status: ready-for-agent # initial triage status
type: tracer-bullet
blocked_by: []
---

# Ticket [BOT-01]: Scaffold Isolated TypeScript Project

## 1. What to Build
Implement the initial Bun project scaffold.

---

## 2. Blocked by
- Preceding Tickets: \`None\`
`;

  test("parses valid frontmatter and extracts keys without errors", () => {
    const { data, body } = readFrontmatter<TicketFrontmatter>(sampleMarkdown);

    expect(data.ticket_id).toBe("BOT-01-scaffold");
    expect(data.parent_feature).toBe("rkb-agent-cli-tooling");
    expect(data.status).toBe("ready-for-agent");
    expect(data.type).toBe("tracer-bullet");
    expect(data.blocked_by).toEqual([]);
    expect(body).toContain("# Ticket [BOT-01]: Scaffold Isolated TypeScript Project");
    expect(body).toContain("## 2. Blocked by");
  });

  test("updating a key preserves existing YAML comments and markdown body intact", () => {
    const updated = mutateFrontmatter(sampleMarkdown, { status: "in-progress" });

    // Check frontmatter updated value
    const { data } = readFrontmatter<TicketFrontmatter>(updated);
    expect(data.status).toBe("in-progress");
    expect(data.ticket_id).toBe("BOT-01-scaffold");

    // Check comment preservation
    expect(updated).toContain("# Top-level comment");
    expect(updated).toContain("ticket_id: BOT-01-scaffold # ticket identifier");
    expect(updated).toContain("status: in-progress # initial triage status");

    // Check markdown body intact
    expect(updated).toContain("# Ticket [BOT-01]: Scaffold Isolated TypeScript Project");
    expect(updated).toContain("## 1. What to Build\nImplement the initial Bun project scaffold.");
    expect(updated).toContain("## 2. Blocked by\n- Preceding Tickets: `None`");
  });

  test("handles content without frontmatter gracefully", () => {
    const plainMd = "# Hello World\n\nThis is a document without frontmatter.";
    const { data, body } = readFrontmatter(plainMd);

    expect(data).toEqual({});
    expect(body).toBe(plainMd);

    const withFm = mutateFrontmatter(plainMd, { title: "Added Frontmatter" });
    const parsed = readFrontmatter<{ title: string }>(withFm);
    expect(parsed.data.title).toBe("Added Frontmatter");
    expect(parsed.body).toContain("# Hello World");
  });

  test("FrontmatterDocument provides get, set, delete, and toString operations", () => {
    const doc = parseFrontmatterDocument(sampleMarkdown);

    expect(doc.get("status")).toBe("ready-for-agent");
    expect(doc.get("ticket_id")).toBe("BOT-01-scaffold");

    doc.set("status", "resolved");
    doc.set("resolved_by", "agent-1");
    expect(doc.get("status")).toBe("resolved");
    expect(doc.get("resolved_by")).toBe("agent-1");

    doc.delete("blocked_by");
    expect(doc.get("blocked_by")).toBeUndefined();

    const output = doc.toString();
    expect(output).toContain("status: resolved");
    expect(output).toContain("resolved_by: agent-1");
    expect(output).toContain("# Top-level comment");
    expect(output).toContain("# Ticket [BOT-01]: Scaffold");
  });
});
