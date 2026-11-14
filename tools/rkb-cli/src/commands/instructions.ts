import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import { findRepoRoot, getFeatureScratchDir } from "../core/paths";
import { readFrontmatter } from "../core/frontmatter";
import type {
  TicketFrontmatter,
  ContextPointerRef,
  InstructionPayload,
} from "../types";
import { isValidSlug } from "./feature";
import { findTicketFile } from "./ticket";
import { extractContextPointers } from "./validate";

export function extractMarkdownSection(
  markdown: string,
  headingPattern: string,
  includeHeading: boolean = false
): string {
  if (includeHeading) {
    const pattern = new RegExp(
      `(##+\\s+${headingPattern}\\b[\\s\\S]*?)(?=\\n##+|\\n---|$)`,
      "i"
    );
    const match = markdown.match(pattern);
    return match ? match[1].trim() : "";
  } else {
    const pattern = new RegExp(
      `##+\\s+${headingPattern}\\b([\\s\\S]*?)(?=\\n##+|\\n---|$)`,
      "i"
    );
    const match = markdown.match(pattern);
    return match ? match[1].trim() : "";
  }
}

export const instructionsCommand = defineCommand({
  meta: {
    name: "instructions",
    description: "Synthesize autonomous subagent prompt payload by resolving ticket context pointers",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug in kebab-case",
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

    const { data: ticketFm, body: ticketBody } = readFrontmatter<TicketFrontmatter>(
      match.content
    );

    // 1. Parse Context Pointers from Ticket
    const rawPointers = extractContextPointers(match.content);
    const resolvedPointers: ContextPointerRef[] = [];

    for (const ptr of rawPointers) {
      const target = ptr.target;
      if (
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("#")
      ) {
        resolvedPointers.push({
          name: ptr.label,
          target,
          exists: false,
        });
        continue;
      }

      const byFile = path.resolve(path.dirname(match.filePath), target);
      const byFeature = path.resolve(featureDir, target);
      const byRoot = path.resolve(repoRoot, target);

      let chosenPath = byFile;
      let exists = fs.existsSync(byFile);

      if (!exists && fs.existsSync(byFeature)) {
        chosenPath = byFeature;
        exists = true;
      } else if (!exists && fs.existsSync(byRoot)) {
        chosenPath = byRoot;
        exists = true;
      }

      let content: string | undefined;
      if (exists && fs.statSync(chosenPath).isFile()) {
        content = fs.readFileSync(chosenPath, "utf-8");
      }

      resolvedPointers.push({
        name: ptr.label,
        target,
        resolvedPath: chosenPath,
        exists,
        content,
      });
    }

    // 2. Resolve AGENTS.md governance rules
    let agentsGovernance = "";
    const agentsPath = path.join(repoRoot, "AGENTS.md");
    if (fs.existsSync(agentsPath)) {
      const agentsFull = fs.readFileSync(agentsPath, "utf-8");
      const sddSection = extractMarkdownSection(
        agentsFull,
        "Spec-Driven Development \\(SDD\\) Workflow",
        true
      );
      agentsGovernance = sddSection || agentsFull;
    }

    // 3. Resolve GLOSSARY.md
    let glossaryContent = "";
    const glossaryPointer = resolvedPointers.find(
      (p) => p.target.includes("GLOSSARY") || p.name.toLowerCase().includes("glossary")
    );
    if (glossaryPointer?.content) {
      glossaryContent = glossaryPointer.content;
    } else {
      const defaultGlossary = path.join(repoRoot, "GLOSSARY.md");
      if (fs.existsSync(defaultGlossary)) {
        glossaryContent = fs.readFileSync(defaultGlossary, "utf-8");
      }
    }

    // 4. Resolve Technical Dossier (TECH-*.md)
    let techDossierContent = "";
    const techPointer = resolvedPointers.find(
      (p) =>
        p.target.includes("TECH-") ||
        p.name.toLowerCase().includes("technical") ||
        p.name.toLowerCase().includes("schema")
    );
    if (techPointer?.content) {
      techDossierContent = techPointer.content;
    } else {
      // Look in dossiers/ directory
      const dossiersDir = path.join(featureDir, "dossiers");
      if (fs.existsSync(dossiersDir)) {
        const files = fs.readdirSync(dossiersDir).filter((f) => f.startsWith("TECH-"));
        if (files.length > 0) {
          techDossierContent = fs.readFileSync(
            path.join(dossiersDir, files[0]),
            "utf-8"
          );
        }
      }
    }

    // 5. Resolve Spec Context (spec.draft.md)
    let specContext = "";
    const specPointer = resolvedPointers.find(
      (p) =>
        p.target.includes("spec.draft") || p.name.toLowerCase().includes("spec")
    );
    if (specPointer?.content) {
      specContext = specPointer.content;
    } else {
      const defaultSpec = path.join(featureDir, "spec.draft.md");
      if (fs.existsSync(defaultSpec)) {
        specContext = fs.readFileSync(defaultSpec, "utf-8");
      }
    }

    // Extract ticket sections
    const whatToBuild = extractMarkdownSection(ticketBody, "1\\.\\s+What to Build");
    const acceptanceCriteria = extractMarkdownSection(
      ticketBody,
      "4\\.\\s+Acceptance Criteria"
    );
    const verificationCommand = extractMarkdownSection(
      ticketBody,
      "5\\.\\s+Verification Command"
    );

    const titleMatch = match.content.match(/#\s+Ticket\s+\[.*?\]:\s*(.*)/i);
    const title = titleMatch ? titleMatch[1].trim() : match.ticketId;

    // Build synthesized prompt
    const promptParts: string[] = [
      `# Autonomous Agent Task Brief: ${match.ticketId}`,
      "",
      `## 1. Repository Governance & SDD Workflow Rules`,
      agentsGovernance
        ? agentsGovernance
        : "Follow repository governance and standard SDD conventions.",
      "",
      `## 2. Assigned Ticket: ${match.ticketId}`,
      `- **Ticket ID**: ${match.ticketId}`,
      `- **Title**: ${title}`,
      `- **Status**: ${ticketFm.status}`,
      `- **Type**: ${ticketFm.type}`,
      `- **Parent Feature**: ${slug}`,
      "",
      `### What to Build`,
      whatToBuild || "(No description provided)",
      "",
      `### Acceptance Criteria`,
      acceptanceCriteria || "(No acceptance criteria provided)",
      "",
      `### Verification Command`,
      verificationCommand || "(No verification command provided)",
      "",
    ];

    if (techDossierContent) {
      promptParts.push(
        `## 3. Technical Contracts & Wire Schemas (from Technical Dossier)`,
        techDossierContent,
        ""
      );
    }

    if (glossaryContent) {
      promptParts.push(
        `## 4. Domain Glossary & Terminology (from GLOSSARY.md)`,
        glossaryContent,
        ""
      );
    }

    if (specContext) {
      promptParts.push(
        `## 5. Parent Feature Context (from spec.draft.md)`,
        specContext,
        ""
      );
    }

    const prompt = promptParts.join("\n");

    const result: InstructionPayload = {
      ticketId: match.ticketId,
      featureSlug: slug,
      filePath: match.filePath,
      frontmatter: ticketFm,
      contextPointers: resolvedPointers,
      prompt,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(
        pc.green(
          `✔ Synthesized autonomous agent instructions for ${match.ticketId}`
        )
      );
      console.log(prompt);
    }

    return result;
  },
});
