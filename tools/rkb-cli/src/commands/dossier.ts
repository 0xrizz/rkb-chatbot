import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import { findRepoRoot, getFeatureScratchDir, getTemplatePath } from "../core/paths";
import { mutateFrontmatter } from "../core/frontmatter";
import { isValidSlug } from "./feature";

export const dossierNewCommand = defineCommand({
  meta: {
    name: "new",
    description: "Scaffold a new research (rsh) or technical (tech) dossier in .scratch/<slug>/dossiers/",
  },
  args: {
    type: {
      type: "positional",
      description: "Dossier type ('rsh' or 'tech')",
      required: true,
    },
    slug: {
      type: "positional",
      description: "Feature slug (kebab-case)",
      required: true,
    },
    title: {
      type: "positional",
      description: "Dossier title or topic description",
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
    const rawType = args.type ? args.type.toLowerCase() : "";
    if (rawType !== "rsh" && rawType !== "tech") {
      const err = new Error(
        `Dossier type must be 'rsh' or 'tech', got '${args.type}'`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "INVALID_DOSSIER_TYPE", message: err.message },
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

    // Support spaces in title even if passed unquoted across multiple positional tokens
    const rawTokens = args._ || [];
    let title = args.title;
    if (rawTokens.length > 3) {
      title = [args.title, ...rawTokens.slice(3)].join(" ");
    }

    const repoRoot = findRepoRoot(args.root);
    const scratchDir = getFeatureScratchDir(slug, repoRoot);
    const dossiersDir = path.join(scratchDir, "dossiers");
    fs.mkdirSync(dossiersDir, { recursive: true });

    const typeUpper = rawType.toUpperCase();
    const dossierId = `${typeUpper}-${slug}`;
    const dossierFilePath = path.join(dossiersDir, `${dossierId}.md`);

    const templateName =
      rawType === "rsh" ? "dossier-rsh.template.md" : "dossier-tech.template.md";
    const templatePath = getTemplatePath(templateName, repoRoot);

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
    const today = new Date().toISOString().split("T")[0];

    const updates: Record<string, unknown> = {
      dossier_id: dossierId,
      feature_slug: slug,
    };

    if (rawType === "rsh") {
      updates.status = "approved";
      updates.date = today;
    } else {
      updates.status = "active";
      updates.last_updated = today;
    }

    let content = mutateFrontmatter(templateContent, updates);

    // Replace placeholders in body
    if (rawType === "rsh") {
      content = content
        .replaceAll("[RSH-slug]", dossierId)
        .replaceAll("[Topic / Investigation Subject]", title)
        .replaceAll("<feature-slug>", slug)
        .replaceAll("<slug>", slug);
    } else {
      content = content
        .replaceAll("[TECH-slug]", dossierId)
        .replaceAll("[Component / Interface Subject]", title)
        .replaceAll("<feature-slug>", slug)
        .replaceAll("<slug>", slug);
    }

    fs.writeFileSync(dossierFilePath, content, "utf-8");

    const result = {
      dossierId,
      featureSlug: slug,
      type: rawType,
      filePath: dossierFilePath,
      title,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(pc.green(`✔ Created ${typeUpper} dossier at ${dossierFilePath}`));
    }

    return result;
  },
});

export const dossierCommand = defineCommand({
  meta: {
    name: "dossier",
    description: "Manage research and technical dossiers in .scratch/<slug>/dossiers/",
  },
  subCommands: {
    new: dossierNewCommand,
  },
});
