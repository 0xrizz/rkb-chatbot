import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import YAML from "yaml";
import {
  findRepoRoot,
  getFeatureScratchDir,
  getScratchRoot,
} from "../core/paths";
import { readFrontmatter, splitFrontmatter } from "../core/frontmatter";
import { parseTicketDependencies, resolveFrontier } from "../core/dag";
import {
  VALID_TICKET_STATUSES,
  type TicketStatus,
  type TicketFrontmatter,
  type DraftSpecFrontmatter,
  type DossierFrontmatter,
  type ValidationError,
  type ValidationResult,
  type TicketItem,
} from "../types";
import { isValidSlug } from "./feature";
import { loadFeatureTickets } from "./frontier";

export function extractContextPointers(
  ticketContent: string
): Array<{ label: string; target: string }> {
  const pointers: Array<{ label: string; target: string }> = [];

  // Match ## 3. Context Pointers section
  const sectionMatch = ticketContent.match(
    /##\s+3\.\s+Context Pointers\b([\s\S]*?)(?=\n##|\n---|$)/i
  );
  if (!sectionMatch) {
    return pointers;
  }

  const sectionText = sectionMatch[1];
  const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;

  while ((match = linkRegex.exec(sectionText)) !== null) {
    const label = match[1].trim();
    const target = match[2].trim();
    pointers.push({ label, target });
  }

  return pointers;
}

export function validateFeature(
  slug: string,
  repoRoot: string
): { errors: ValidationError[]; warnings: ValidationError[] } {
  const errors: ValidationError[] = [];
  const warnings: ValidationError[] = [];

  const featureDir = getFeatureScratchDir(slug, repoRoot);
  if (!fs.existsSync(featureDir)) {
    errors.push({
      feature: slug,
      type: "missing-file",
      message: `Feature directory .scratch/${slug} does not exist.`,
    });
    return { errors, warnings };
  }

  // 1. Validate spec.draft.md
  const specPath = path.join(featureDir, "spec.draft.md");
  if (!fs.existsSync(specPath)) {
    errors.push({
      feature: slug,
      file: "spec.draft.md",
      type: "missing-file",
      message: `Missing required specification draft: spec.draft.md`,
    });
  } else {
    const specContent = fs.readFileSync(specPath, "utf-8");
    const { fmText } = splitFrontmatter(specContent);

    if (fmText === null) {
      errors.push({
        feature: slug,
        file: "spec.draft.md",
        type: "frontmatter",
        message: `spec.draft.md missing YAML frontmatter block.`,
      });
    } else {
      const doc = YAML.parseDocument(fmText);
      if (doc.errors.length > 0) {
        errors.push({
          feature: slug,
          file: "spec.draft.md",
          type: "frontmatter",
          message: `spec.draft.md YAML syntax error: ${doc.errors[0].message}`,
        });
      } else {
        const data = (doc.toJS() ?? {}) as DraftSpecFrontmatter;
        const requiredDraftKeys: (keyof DraftSpecFrontmatter)[] = [
          "title",
          "feature_slug",
          "bounded_context",
          "status",
          "author",
          "created_date",
        ];

        for (const k of requiredDraftKeys) {
          if (!data[k]) {
            errors.push({
              feature: slug,
              file: "spec.draft.md",
              type: "frontmatter",
              message: `spec.draft.md missing required key '${k}'.`,
            });
          }
        }

        if (data.status && data.status !== "draft") {
          errors.push({
            feature: slug,
            file: "spec.draft.md",
            type: "status",
            message: `spec.draft.md status must be 'draft', got '${data.status}'.`,
          });
        }
      }
    }
  }

  // 2. Validate Dossiers
  const dossiersDir = path.join(featureDir, "dossiers");
  if (fs.existsSync(dossiersDir)) {
    const dossierFiles = fs
      .readdirSync(dossiersDir)
      .filter((f) => f.endsWith(".md"));

    for (const dFile of dossierFiles) {
      const dPath = path.join(dossiersDir, dFile);
      const dContent = fs.readFileSync(dPath, "utf-8");
      const { fmText } = splitFrontmatter(dContent);

      if (fmText === null) {
        errors.push({
          feature: slug,
          file: `dossiers/${dFile}`,
          type: "frontmatter",
          message: `Dossier ${dFile} missing YAML frontmatter.`,
        });
      } else {
        const doc = YAML.parseDocument(fmText);
        if (doc.errors.length > 0) {
          errors.push({
            feature: slug,
            file: `dossiers/${dFile}`,
            type: "frontmatter",
            message: `Dossier ${dFile} YAML syntax error: ${doc.errors[0].message}`,
          });
        } else {
          const data = (doc.toJS() ?? {}) as DossierFrontmatter;
          const requiredDossierKeys: (keyof DossierFrontmatter)[] = [
            "dossier_id",
            "feature_slug",
            "status",
          ];
          for (const k of requiredDossierKeys) {
            if (!data[k]) {
              errors.push({
                feature: slug,
                file: `dossiers/${dFile}`,
                type: "frontmatter",
                message: `Dossier ${dFile} missing required key '${k}'.`,
              });
            }
          }
        }
      }
    }
  }

  // 3. Validate Tickets
  const issuesDir = path.join(featureDir, "issues");
  const tickets: TicketItem[] = [];

  if (fs.existsSync(issuesDir)) {
    const ticketFiles = fs
      .readdirSync(issuesDir)
      .filter((f) => f.endsWith(".md"))
      .sort();

    for (const tFile of ticketFiles) {
      const tPath = path.join(issuesDir, tFile);
      const relPath = path.relative(repoRoot, tPath);
      const tContent = fs.readFileSync(tPath, "utf-8");
      const { fmText, body } = splitFrontmatter(tContent);

      let data: TicketFrontmatter = {} as TicketFrontmatter;

      if (fmText === null) {
        errors.push({
          feature: slug,
          file: relPath,
          type: "frontmatter",
          message: `Ticket ${tFile} missing YAML frontmatter block.`,
        });
      } else {
        const doc = YAML.parseDocument(fmText);
        if (doc.errors.length > 0) {
          errors.push({
            feature: slug,
            file: relPath,
            type: "frontmatter",
            message: `Ticket ${tFile} YAML syntax error: ${doc.errors[0].message}`,
          });
        } else {
          data = (doc.toJS() ?? {}) as TicketFrontmatter;
          const requiredTicketKeys: (keyof TicketFrontmatter)[] = [
            "ticket_id",
            "parent_feature",
            "status",
            "type",
          ];

          for (const k of requiredTicketKeys) {
            if (!data[k]) {
              errors.push({
                feature: slug,
                file: relPath,
                type: "frontmatter",
                message: `Ticket ${tFile} missing required frontmatter key '${k}'.`,
              });
            }
          }

          // Check valid status
          if (
            data.status &&
            !VALID_TICKET_STATUSES.includes(data.status as TicketStatus)
          ) {
            errors.push({
              feature: slug,
              file: relPath,
              ticketId: data.ticket_id,
              type: "status",
              message: `Ticket ${tFile} has invalid status '${data.status}'. Must be one of: ${VALID_TICKET_STATUSES.join(
                ", "
              )}`,
            });
          }
        }
      }

      const ticketId = data.ticket_id || tFile.replace(/\.md$/, "");

      // Context pointers check
      const pointers = extractContextPointers(tContent);
      for (const ptr of pointers) {
        const target = ptr.target;

        // Skip remote urls and anchor links
        if (
          target.startsWith("http://") ||
          target.startsWith("https://") ||
          target.startsWith("#")
        ) {
          continue;
        }

        // Only enforce file existence on markdown file targets
        if (target.endsWith(".md")) {
          const resolvedByFile = path.resolve(path.dirname(tPath), target);
          const resolvedByFeature = path.resolve(featureDir, target);
          const resolvedByRoot = path.resolve(repoRoot, target);

          const exists =
            fs.existsSync(resolvedByFile) ||
            fs.existsSync(resolvedByFeature) ||
            fs.existsSync(resolvedByRoot);

          if (!exists) {
            errors.push({
              feature: slug,
              file: relPath,
              ticketId,
              type: "context-pointer",
              message: `Context pointer target '${target}' does not exist on disk.`,
            });
          }
        }
      }

      // Collect for DAG check
      const blockedBy = parseTicketDependencies(body, data);
      tickets.push({
        id: ticketId,
        file: tFile,
        filePath: tPath,
        frontmatter: data,
        blockedBy,
      });
    }
  }

  // 4. DAG Cycle Detection
  if (tickets.length > 0) {
    const dagResult = resolveFrontier(tickets);
    if (dagResult.cycles.length > 0) {
      errors.push({
        feature: slug,
        type: "cycle",
        message: `Circular dependency detected involving tickets: ${dagResult.cycles.join(
          ", "
        )}`,
      });
    }
  }

  return { errors, warnings };
}

export const validateCommand = defineCommand({
  meta: {
    name: "validate",
    description: "Validate SDD workspaces, tickets, schemas, context pointers, and DAG integrity",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug in kebab-case (omit or use --all to validate all features)",
      required: false,
    },
    all: {
      type: "boolean",
      description: "Validate all features in .scratch/",
      default: false,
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
    const repoRoot = findRepoRoot(args.root);
    const scratchRoot = getScratchRoot(repoRoot);

    let featuresToValidate: string[] = [];

    if (args.slug) {
      featuresToValidate.push(args.slug);
    } else if (args.all || !args.slug) {
      if (fs.existsSync(scratchRoot)) {
        featuresToValidate = fs
          .readdirSync(scratchRoot)
          .filter((f) => {
            const full = path.join(scratchRoot, f);
            return fs.statSync(full).isDirectory();
          })
          .sort();
      }
    }

    const allErrors: ValidationError[] = [];
    const allWarnings: ValidationError[] = [];

    for (const slug of featuresToValidate) {
      const { errors, warnings } = validateFeature(slug, repoRoot);
      allErrors.push(...errors);
      allWarnings.push(...warnings);
    }

    const result: ValidationResult = {
      valid: allErrors.length === 0,
      featuresChecked: featuresToValidate,
      errors: allErrors,
      warnings: allWarnings,
    };

    if (args.json) {
      if (result.valid) {
        console.log(JSON.stringify({ success: true, data: result }, null, 2));
      } else {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: {
                code: "VALIDATION_FAILED",
                message: `Validation failed with ${allErrors.length} error(s)`,
                details: result,
              },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
      }
    } else {
      if (result.valid) {
        console.log(
          pc.green(
            `✔ All validations passed across ${featuresToValidate.length} feature(s).`
          )
        );
      } else {
        console.error(
          pc.red(`✖ Validation failed with ${allErrors.length} error(s):`)
        );
        for (const err of allErrors) {
          const loc = err.file ? ` [${err.file}]` : "";
          console.error(
            pc.red(`  - [${err.type}] Feature '${err.feature}'${loc}: ${err.message}`)
          );
        }
        process.exitCode = 1;
      }
    }

    return result;
  },
});
