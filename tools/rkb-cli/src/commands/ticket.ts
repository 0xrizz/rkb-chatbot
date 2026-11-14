import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import { findRepoRoot, getFeatureScratchDir, getTemplatePath } from "../core/paths";
import { mutateFrontmatter, readFrontmatter } from "../core/frontmatter";
import type { TicketFrontmatter } from "../types";
import { isValidSlug } from "./feature";

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function findTicketFile(
  issuesDir: string,
  query: string
): { filePath: string; fileName: string; content: string; ticketId: string } | null {
  if (!fs.existsSync(issuesDir)) {
    return null;
  }

  const files = fs.readdirSync(issuesDir).filter((f) => f.endsWith(".md"));
  const cleanQuery = query.replace(/\.md$/, "");

  // 1. Exact match by filename without .md
  for (const f of files) {
    const base = f.replace(/\.md$/, "");
    if (base === cleanQuery) {
      const filePath = path.join(issuesDir, f);
      const content = fs.readFileSync(filePath, "utf-8");
      const { data } = readFrontmatter<TicketFrontmatter>(content);
      return {
        filePath,
        fileName: f,
        content,
        ticketId: data.ticket_id || base,
      };
    }
  }

  // 2. Exact match by frontmatter ticket_id
  for (const f of files) {
    const filePath = path.join(issuesDir, f);
    const content = fs.readFileSync(filePath, "utf-8");
    const { data } = readFrontmatter<TicketFrontmatter>(content);
    if (data.ticket_id === cleanQuery) {
      return { filePath, fileName: f, content, ticketId: data.ticket_id };
    }
  }

  // 3. Prefix match by filename (e.g. "BOT-01" matching "BOT-01-...")
  for (const f of files) {
    const base = f.replace(/\.md$/, "");
    if (base.startsWith(cleanQuery)) {
      const filePath = path.join(issuesDir, f);
      const content = fs.readFileSync(filePath, "utf-8");
      const { data } = readFrontmatter<TicketFrontmatter>(content);
      return {
        filePath,
        fileName: f,
        content,
        ticketId: data.ticket_id || base,
      };
    }
  }

  // 4. Prefix match by frontmatter ticket_id
  for (const f of files) {
    const filePath = path.join(issuesDir, f);
    const content = fs.readFileSync(filePath, "utf-8");
    const { data } = readFrontmatter<TicketFrontmatter>(content);
    if (data.ticket_id && data.ticket_id.startsWith(cleanQuery)) {
      return { filePath, fileName: f, content, ticketId: data.ticket_id };
    }
  }

  // 5. Numeric match (e.g. "1" or "01" matching "BOT-01-...")
  const num = parseInt(cleanQuery.replace(/^BOT-0*/, ""), 10);
  if (!isNaN(num)) {
    const padNum = String(num).padStart(2, "0");
    for (const f of files) {
      if (f.startsWith(`BOT-${padNum}-`) || f === `BOT-${padNum}.md`) {
        const filePath = path.join(issuesDir, f);
        const content = fs.readFileSync(filePath, "utf-8");
        const { data } = readFrontmatter<TicketFrontmatter>(content);
        return {
          filePath,
          fileName: f,
          content,
          ticketId: data.ticket_id || f.replace(/\.md$/, ""),
        };
      }
    }
  }

  return null;
}

export const ticketNewCommand = defineCommand({
  meta: {
    name: "new",
    description: "Scaffold a new atomic ticket in .scratch/<slug>/issues/",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug (kebab-case)",
      required: true,
    },
    number: {
      type: "positional",
      description: "Ticket sequence number (e.g. 1)",
      required: true,
    },
    title: {
      type: "positional",
      description: "Ticket title",
      required: true,
    },
    blockedBy: {
      type: "string",
      description: "Comma-separated list of preceding ticket IDs",
      alias: "blocked-by",
    },
    status: {
      type: "string",
      description: "Initial ticket status",
      default: "needs-triage",
    },
    type: {
      type: "string",
      description: "Ticket type (tracer-bullet, research, prototype, task)",
      default: "tracer-bullet",
    },
    json: {
      type: "boolean",
      description: "Output strictly JSON envelope",
      default: false,
    },
    root: {
      type: "string",
      description: "Repository root path override (for testing)",
    },
  },
  run({ args }) {
    const slug = args.slug;
    if (!slug || !isValidSlug(slug)) {
      const err = new Error(
        `Feature slug must be kebab-case (e.g. 'order-lifecycle'), got '${slug}'`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "INVALID_SLUG", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    const num = parseInt(args.number, 10);
    if (isNaN(num) || num < 0) {
      const err = new Error(
        `Ticket number must be a non-negative integer, got '${args.number}'`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "INVALID_TICKET_NUMBER", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    // Support spaces in title across positional tokens
    const rawTokens = args._ || [];
    let title = args.title;
    if (rawTokens.length > 3) {
      title = [args.title, ...rawTokens.slice(3)].join(" ");
    }

    const padNum = String(num).padStart(2, "0");
    const slugTitle = slugify(title);
    const ticketId = `BOT-${padNum}-${slugTitle}`;
    const fileName = `${ticketId}.md`;

    const repoRoot = findRepoRoot(args.root);
    const featureDir = getFeatureScratchDir(slug, repoRoot);
    const issuesDir = path.join(featureDir, "issues");
    fs.mkdirSync(issuesDir, { recursive: true });

    const ticketFilePath = path.join(issuesDir, fileName);

    const templatePath = getTemplatePath("ticket.template.md", repoRoot);
    if (!fs.existsSync(templatePath)) {
      const err = new Error(`Template not found: ${templatePath}`);
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "TEMPLATE_NOT_FOUND", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    let templateContent = fs.readFileSync(templatePath, "utf-8");

    // Blockers parsing
    const rawBlockedBy = args.blockedBy || args["blocked-by"];
    const blockers: string[] = rawBlockedBy
      ? String(rawBlockedBy)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const updates: Record<string, unknown> = {
      ticket_id: ticketId,
      parent_feature: slug,
      status: args.status || "needs-triage",
      type: args.type || "tracer-bullet",
    };

    if (blockers.length > 0) {
      updates.blocked_by = blockers;
    }

    let content = mutateFrontmatter(templateContent, updates);

    // Replace markdown body placeholders
    content = content
      .replace(
        /# Ticket \[BOT-NN\]: \[Ticket Title\]/,
        `# Ticket [BOT-${padNum}]: ${title}`
      )
      .replace(
        /- Preceding Tickets: `None` \(or `BOT-NN-<prior-task>`\)/,
        `- Preceding Tickets: ${blockers.length > 0 ? blockers.join(", ") : "None"}`
      )
      .replaceAll("<feature-slug>", slug)
      .replaceAll("<slug>", slug);

    fs.writeFileSync(ticketFilePath, content, "utf-8");

    const result = {
      ticketId,
      featureSlug: slug,
      filePath: ticketFilePath,
      status: updates.status,
      type: updates.type,
      blockedBy: blockers,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(pc.green(`✔ Created ticket ${ticketId} at ${ticketFilePath}`));
    }

    return result;
  },
});

export const ticketClaimCommand = defineCommand({
  meta: {
    name: "claim",
    description: "Claim a ticket by setting status to in-progress",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug",
      required: true,
    },
    ticketId: {
      type: "positional",
      description: "Ticket ID, prefix, or number (e.g. BOT-01 or 1)",
      required: true,
    },
    json: {
      type: "boolean",
      description: "Output strictly JSON envelope",
      default: false,
    },
    root: {
      type: "string",
      description: "Repository root path override (for testing)",
    },
  },
  run({ args }) {
    const slug = args.slug;
    const query = args.ticketId;

    const repoRoot = findRepoRoot(args.root);
    const featureDir = getFeatureScratchDir(slug, repoRoot);
    const issuesDir = path.join(featureDir, "issues");

    const match = findTicketFile(issuesDir, query);
    if (!match) {
      const err = new Error(
        `Ticket '${query}' not found in feature '${slug}' (looked in ${issuesDir})`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "TICKET_NOT_FOUND", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    const updatedContent = mutateFrontmatter(match.content, {
      status: "in-progress",
    });
    fs.writeFileSync(match.filePath, updatedContent, "utf-8");

    const result = {
      ticketId: match.ticketId,
      featureSlug: slug,
      status: "in-progress",
      filePath: match.filePath,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(
        pc.green(`✔ Claimed ticket ${match.ticketId} (status: in-progress)`)
      );
    }

    return result;
  },
});

export const ticketResolveCommand = defineCommand({
  meta: {
    name: "resolve",
    description: "Resolve a ticket by setting status to resolved",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug",
      required: true,
    },
    ticketId: {
      type: "positional",
      description: "Ticket ID, prefix, or number (e.g. BOT-01 or 1)",
      required: true,
    },
    json: {
      type: "boolean",
      description: "Output strictly JSON envelope",
      default: false,
    },
    root: {
      type: "string",
      description: "Repository root path override (for testing)",
    },
  },
  run({ args }) {
    const slug = args.slug;
    const query = args.ticketId;

    const repoRoot = findRepoRoot(args.root);
    const featureDir = getFeatureScratchDir(slug, repoRoot);
    const issuesDir = path.join(featureDir, "issues");

    const match = findTicketFile(issuesDir, query);
    if (!match) {
      const err = new Error(
        `Ticket '${query}' not found in feature '${slug}' (looked in ${issuesDir})`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "TICKET_NOT_FOUND", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    const updatedContent = mutateFrontmatter(match.content, {
      status: "resolved",
    });
    fs.writeFileSync(match.filePath, updatedContent, "utf-8");

    const result = {
      ticketId: match.ticketId,
      featureSlug: slug,
      status: "resolved",
      filePath: match.filePath,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(
        pc.green(`✔ Resolved ticket ${match.ticketId} (status: resolved)`)
      );
    }

    return result;
  },
});

export const ticketCommand = defineCommand({
  meta: {
    name: "ticket",
    description: "Manage atomic SDD tickets in .scratch/<slug>/issues/",
  },
  subCommands: {
    new: ticketNewCommand,
    claim: ticketClaimCommand,
    resolve: ticketResolveCommand,
  },
});
