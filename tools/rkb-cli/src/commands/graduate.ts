import fs from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import pc from "picocolors";
import YAML from "yaml";
import {
  findRepoRoot,
  getFeatureScratchDir,
  getSpecsRoot,
} from "../core/paths";
import { readFrontmatter, splitFrontmatter } from "../core/frontmatter";
import {
  checkScenarioLoss,
  mergeSpec,
} from "../core/spec-merger";
import type {
  TicketFrontmatter,
  LivingSpecFrontmatter,
  GraduateResult,
} from "../types";
import { isValidSlug } from "./feature";

export const graduateCommand = defineCommand({
  meta: {
    name: "graduate",
    description: "Graduate a verified completed feature from .scratch/<slug>/ to docs/specs/<context>/<slug>/",
  },
  args: {
    slug: {
      type: "positional",
      description: "Feature slug in kebab-case (e.g. order-lifecycle)",
      required: true,
    },
    context: {
      type: "positional",
      description: "Bounded context directory (e.g. ordering)",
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
    const boundedContext = args.context;

    // 1. Validate CLI Arguments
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
      console.error(pc.red(`✖ ${err.message}`));
      process.exitCode = 1;
      return;
    }

    if (!boundedContext || typeof boundedContext !== "string" || !boundedContext.trim()) {
      const err = new Error(`Bounded context is required (e.g. 'ordering')`);
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "INVALID_CONTEXT", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      console.error(pc.red(`✖ ${err.message}`));
      process.exitCode = 1;
      return;
    }

    const repoRoot = findRepoRoot(args.root);
    const featureDir = getFeatureScratchDir(slug, repoRoot);

    // 2. Validate Scratch Directory Existence
    if (!fs.existsSync(featureDir)) {
      const err = new Error(
        `Feature scratch workspace '.scratch/${slug}' does not exist.`
      );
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
      console.error(pc.red(`✖ ${err.message}`));
      process.exitCode = 1;
      return;
    }

    // 3. Pre-flight Validation: All tickets in .scratch/<slug>/issues/ must be 'resolved'
    const issuesDir = path.join(featureDir, "issues");
    if (fs.existsSync(issuesDir)) {
      const ticketFiles = fs
        .readdirSync(issuesDir)
        .filter((f) => f.endsWith(".md"))
        .sort();

      const unresolved: Array<{ id: string; status: string; file: string }> = [];

      for (const tFile of ticketFiles) {
        const tPath = path.join(issuesDir, tFile);
        const tContent = fs.readFileSync(tPath, "utf-8");
        const { data: ticketFm } = readFrontmatter<TicketFrontmatter>(tContent);
        const ticketId = ticketFm.ticket_id || tFile.replace(/\.md$/, "");
        const status = ticketFm.status;

        if (status !== "resolved") {
          unresolved.push({
            id: ticketId,
            status: status || "unknown",
            file: tFile,
          });
        }
      }

      if (unresolved.length > 0) {
        const err = new Error(
          `Cannot graduate feature '${slug}': ${unresolved.length} ticket(s) are not resolved: ${unresolved
            .map((t) => `${t.id} (${t.status})`)
            .join(", ")}`
        );
        if (args.json) {
          console.log(
            JSON.stringify(
              {
                success: false,
                error: {
                  code: "UNRESOLVED_TICKETS",
                  message: err.message,
                  details: { unresolvedTickets: unresolved },
                },
              },
              null,
              2
            )
          );
          process.exitCode = 1;
          return;
        }
        console.error(pc.red(`✖ ${err.message}`));
        process.exitCode = 1;
        return;
      }
    }

    // 4. Pre-flight Validation: spec.draft.md must exist and have valid YAML frontmatter
    const draftSpecPath = path.join(featureDir, "spec.draft.md");
    if (!fs.existsSync(draftSpecPath)) {
      const err = new Error(
        `Missing required draft specification: .scratch/${slug}/spec.draft.md`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "MISSING_SPEC", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      console.error(pc.red(`✖ ${err.message}`));
      process.exitCode = 1;
      return;
    }

    const draftContent = fs.readFileSync(draftSpecPath, "utf-8");
    const { fmText } = splitFrontmatter(draftContent);

    if (fmText === null) {
      const err = new Error(
        `spec.draft.md in .scratch/${slug} is missing YAML frontmatter block.`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "INVALID_SPEC", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      console.error(pc.red(`✖ ${err.message}`));
      process.exitCode = 1;
      return;
    }

    const doc = YAML.parseDocument(fmText);
    if (doc.errors.length > 0) {
      const err = new Error(
        `spec.draft.md YAML syntax error: ${doc.errors[0].message}`
      );
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: { code: "INVALID_SPEC", message: err.message },
            },
            null,
            2
          )
        );
        process.exitCode = 1;
        return;
      }
      console.error(pc.red(`✖ ${err.message}`));
      process.exitCode = 1;
      return;
    }

    // 5. Pre-flight Validation: Scenario Loss Guard against existing living spec
    const specsRoot = getSpecsRoot(repoRoot);
    const targetFeatureDir = path.join(specsRoot, boundedContext, slug);
    const targetSpecPath = path.join(targetFeatureDir, "spec.md");
    const targetDossiersDir = path.join(targetFeatureDir, "dossiers");

    let existingLivingContent: string | undefined;
    if (fs.existsSync(targetSpecPath)) {
      existingLivingContent = fs.readFileSync(targetSpecPath, "utf-8");
      const { lost } = checkScenarioLoss(draftContent, existingLivingContent);
      if (lost.length > 0) {
        const err = new Error(
          `Scenario loss detected: ${lost.length} scenario(s) from living spec are missing in draft: ${lost
            .map((s) => `"${s}"`)
            .join(", ")}`
        );
        if (args.json) {
          console.log(
            JSON.stringify(
              {
                success: false,
                error: {
                  code: "SCENARIO_LOSS",
                  message: err.message,
                  details: { lostScenarios: lost },
                },
              },
              null,
              2
            )
          );
          process.exitCode = 1;
          return;
        }
        console.error(pc.red(`✖ ${err.message}`));
        process.exitCode = 1;
        return;
      }
    }

    // 6. Read Dossiers from .scratch/<slug>/dossiers/
    const dossiersDir = path.join(featureDir, "dossiers");
    const dossiers = fs.existsSync(dossiersDir)
      ? fs
          .readdirSync(dossiersDir)
          .filter((f) => f.endsWith(".md"))
          .sort()
      : [];

    // 7. Transform Spec to Living Spec
    const livingSpecContent = mergeSpec({
      draftContent,
      existingLivingContent,
      slug,
      boundedContext,
      repoRoot,
      dossiers,
    });

    const { data: livingFm } = readFrontmatter<LivingSpecFrontmatter>(
      livingSpecContent
    );
    const version = livingFm.version || "1.0.0";
    const verifiedCommit = livingFm.verified_commit || "uncommitted";

    // 8. Filesystem Operations
    fs.mkdirSync(targetFeatureDir, { recursive: true });
    fs.writeFileSync(targetSpecPath, livingSpecContent, "utf-8");

    const dossiersMoved: string[] = [];
    if (dossiers.length > 0) {
      fs.mkdirSync(targetDossiersDir, { recursive: true });
      for (const dFile of dossiers) {
        const src = path.join(dossiersDir, dFile);
        const dest = path.join(targetDossiersDir, dFile);
        fs.copyFileSync(src, dest);
        dossiersMoved.push(dFile);
      }
    }

    // 9. Clean up scratch workspace .scratch/<slug>/
    fs.rmSync(featureDir, { recursive: true, force: true });

    const result: GraduateResult = {
      featureSlug: slug,
      boundedContext,
      specPath: targetSpecPath,
      version,
      verifiedCommit,
      dossiersMoved,
      scratchDeleted: true,
    };

    if (args.json) {
      console.log(JSON.stringify({ success: true, data: result }, null, 2));
    } else {
      console.error(
        pc.green(
          `✔ Feature '${slug}' successfully graduated to ${targetSpecPath} (v${version})`
        )
      );
    }

    return result;
  },
});
