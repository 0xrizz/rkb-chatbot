import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import { findRepoRoot, getFeatureScratchDir, getTemplatePath } from "../core/paths";
import { mutateFrontmatter } from "../core/frontmatter";

const KEBAB_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidSlug(slug: string): boolean {
  return KEBAB_REGEX.test(slug);
}

export const featureNewCommand = defineCommand({
  meta: {
    name: "new",
    description: "Scaffold a new feature draft specification in .scratch/<slug>/",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug in kebab-case (e.g. order-lifecycle)",
      required: true,
    },
    context: {
      type: "string",
      description: "Bounded context for the feature",
      alias: "ctx",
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
    const dossiersDir = path.join(scratchDir, "dossiers");
    const issuesDir = path.join(scratchDir, "issues");
    const specPath = path.join(scratchDir, "spec.draft.md");

    // Ensure parent and child directories exist
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.mkdirSync(dossiersDir, { recursive: true });
    fs.mkdirSync(issuesDir, { recursive: true });

    // Read template
    const templatePath = getTemplatePath("spec.draft.template.md", repoRoot);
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

    const createdDate = new Date().toISOString().split("T")[0];
    const boundedContext = args.context || "default";

    // Frontmatter updates via AST
    const frontmatterUpdates: Record<string, unknown> = {
      feature_slug: slug,
      created_date: createdDate,
      status: "draft",
    };
    if (args.context) {
      frontmatterUpdates.bounded_context = args.context;
    }

    let updatedContent = mutateFrontmatter(templateContent, frontmatterUpdates);

    // Interpolate body placeholders
    updatedContent = updatedContent
      .replaceAll("<feature-slug>", slug)
      .replaceAll("<bounded-context>", boundedContext)
      .replaceAll("<bounded-context-slug>", boundedContext);

    fs.writeFileSync(specPath, updatedContent, "utf-8");

    const result = {
      featureSlug: slug,
      specPath,
      scratchDir,
      boundedContext,
      createdDate,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(pc.green(`✔ Created feature draft '${slug}' at ${specPath}`));
    }

    return result;
  },
});

export const featureCommand = defineCommand({
  meta: {
    name: "feature",
    description: "Manage feature draft specifications and staging workspaces",
  },
  subCommands: {
    new: featureNewCommand,
  },
});
