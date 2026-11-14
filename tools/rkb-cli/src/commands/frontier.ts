import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import { findRepoRoot, getFeatureScratchDir } from "../core/paths";
import { readFrontmatter } from "../core/frontmatter";
import { parseTicketDependencies, resolveFrontier } from "../core/dag";
import type { FrontierResult, TicketFrontmatter, TicketItem } from "../types";
import { isValidSlug } from "./feature";

export interface FrontierCommandResult extends FrontierResult {
  featureSlug: string;
}

export function loadFeatureTickets(
  featureSlug: string,
  repoRoot?: string
): TicketItem[] {
  const root = findRepoRoot(repoRoot);
  const issuesDir = path.join(getFeatureScratchDir(featureSlug, root), "issues");
  if (!fs.existsSync(issuesDir)) {
    return [];
  }

  const files = fs.readdirSync(issuesDir).filter((f) => f.endsWith(".md")).sort();
  const tickets: TicketItem[] = [];

  for (const file of files) {
    const filePath = path.join(issuesDir, file);
    const content = fs.readFileSync(filePath, "utf-8");
    const { data, body } = readFrontmatter<TicketFrontmatter>(content);

    const titleMatch = content.match(/#\s+Ticket\s+\[.*?\]:\s*(.*)/i);
    const title = titleMatch ? titleMatch[1].trim() : file.replace(/\.md$/, "");

    const blockedBy = parseTicketDependencies(body, data);
    const id = data.ticket_id || file.replace(/\.md$/, "");

    tickets.push({
      id,
      file,
      filePath,
      frontmatter: data,
      blockedBy,
      title,
    });
  }

  return tickets;
}

export const frontierCommand = defineCommand({
  meta: {
    name: "frontier",
    description: "Compute startable tickets and topological tiers for a feature",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug in kebab-case",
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

    const repoRoot = findRepoRoot(args.root);
    const scratchDir = getFeatureScratchDir(slug, repoRoot);

    if (!fs.existsSync(scratchDir)) {
      const err = new Error(`Feature '${slug}' not found in .scratch/`);
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "FEATURE_NOT_FOUND", message: err.message },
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

    const tickets = loadFeatureTickets(slug, repoRoot);
    const dagResult = resolveFrontier(tickets);

    const result: FrontierCommandResult = {
      featureSlug: slug,
      frontier: dagResult.frontier,
      tiers: dagResult.tiers,
      cycles: dagResult.cycles,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.log(pc.bold(`Topological Frontier for feature '${slug}':`));

      if (result.frontier.length === 0) {
        if (tickets.length === 0) {
          console.log(pc.yellow("  No tickets found in .scratch/" + slug + "/issues/"));
        } else if (result.cycles.length > 0) {
          console.log(pc.red("  No startable tickets due to circular dependencies!"));
        } else {
          console.log(
            pc.green("  All tickets are resolved, or no tickets in status 'ready-for-agent'.")
          );
        }
      } else {
        console.log(pc.green(`  ✔ ${result.frontier.length} startable ticket(s) ready:`));
        for (const t of result.frontier) {
          console.log(
            `    - ${pc.cyan(t.id)}: ${t.title || "(no title)"} [type: ${t.frontmatter.type ?? "tracer-bullet"}]`
          );
        }
      }

      if (result.cycles.length > 0) {
        console.error(
          pc.red(
            `\n⚠ Detected circular dependency involving tickets: ${result.cycles.join(", ")}`
          )
        );
      }
    }

    return result;
  },
});
