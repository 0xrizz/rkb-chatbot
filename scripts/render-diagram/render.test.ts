import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIAGRAM_NAMES, loadPele, renderAllDiagrams } from "./render.ts";
import { injectTheme, toTitle } from "./theme.ts";

describe("render-diagram/theme", () => {
  test("toTitle uppercases short tokens and capitalizes words", () => {
    expect(toTitle("c4-l3-hermes-components")).toBe("C4 L3 Hermes Components");
    expect(toTitle("system-overview")).toBe("System Overview");
    expect(toTitle("prd-two-tier-architecture")).toBe("PRD TWO Tier Architecture");
  });

  test("injectTheme adds accessibility metadata, style, and XML-escapes title/desc", () => {
    const rawSvg =
      '<svg class="pele" role="graphics-document document" viewBox="0 0 100 100"><g/></svg>';
    const style = "<style><![CDATA[svg.pele { color: #fff; }]]></style>";
    const result = injectTheme(rawSvg, "c4-l1-test", 'A < B & C > D "quoted"', style);

    expect(result).toContain('role="img"');
    expect(result).toContain('aria-labelledby="c4-l1-test-title"');
    expect(result).toContain(
      '<title id="c4-l1-test-title">A &lt; B &amp; C &gt; D &quot;quoted&quot;</title>',
    );
    expect(result).toContain(
      "<desc>Pre-rendered architecture diagram for A &lt; B &amp; C &gt; D &quot;quoted&quot; (rkb-chatbot).</desc>",
    );
    expect(result).toContain(style);
  });

  test("injectTheme injects role and aria-labelledby even when svg has no graphics-document role", () => {
    const rawSvg = '<svg class="pele" viewBox="0 0 100 100"><g/></svg>';
    const result = injectTheme(rawSvg, "plain-slug", "Plain Slug", "<style/>");

    expect(result).toContain('role="img"');
    expect(result).toContain('aria-labelledby="plain-slug-title"');
    expect(result).toContain('<title id="plain-slug-title">Plain Slug</title>');
  });
});

describe("render-diagram/render", () => {
  test("loadPele throws actionable error mentioning PELE_PATH when missing", async () => {
    const prev = process.env.PELE_PATH;
    process.env.PELE_PATH = "/nonexistent/path/to/pele.js";
    try {
      await expect(loadPele("/nonexistent/fallback/pele.js")).rejects.toThrow(/PELE_PATH/);
      await expect(loadPele("/nonexistent/fallback/pele.js")).rejects.toThrow(
        /\/home\/rizz\/\.bun\/install\/cache\/pele@1\.13\.0@@@1\/dist\/pele\.js/,
      );
    } finally {
      if (prev === undefined) {
        delete process.env.PELE_PATH;
      } else {
        process.env.PELE_PATH = prev;
      }
    }
  });

  test("renderAllDiagrams writes SVGs for mapped Mermaid blocks without invoking pele or modifying markdown when embed is false", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rkb-render-diagram-"));
    try {
      const mdPath = join(tmp, "README.md");
      const outDir = join(tmp, "docs/assets/diagrams");
      const originalMd = "# Demo\n\n```mermaid\nflowchart LR\n  A --> B\n```\n";
      writeFileSync(mdPath, originalMd, "utf8");

      let calls = 0;
      const summary = await renderAllDiagrams({
        files: [mdPath],
        outDir,
        embed: false,
        diagramNames: { [mdPath]: ["demo-overview"] },
        themeStyle: "<style>/* test */</style>",
        render: (src) => {
          calls++;
          expect(src).toContain("flowchart LR");
          return {
            svg: '<svg class="pele" role="graphics-document document" viewBox="0 0 10 10"></svg>',
          };
        },
      });

      expect(calls).toBe(1);
      expect(summary.rendered).toBe(1);
      expect(summary.outDir).toBe(outDir);
      expect(summary.embed).toBe(false);
      expect(summary.files).toEqual([join(outDir, "demo-overview.svg")]);

      const svgContent = readFileSync(join(outDir, "demo-overview.svg"), "utf8");
      expect(svgContent).toContain('<title id="demo-overview-title">Demo Overview</title>');
      expect(svgContent).toContain("<style>/* test */</style>");

      // Markdown must remain untouched when embed is false
      expect(readFileSync(mdPath, "utf8")).toBe(originalMd);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("DIAGRAM_NAMES preserves canonical mapping", () => {
    expect(DIAGRAM_NAMES["README.md"]).toEqual(["system-overview"]);
    expect(DIAGRAM_NAMES["docs/architecture/c4-components.md"]).toEqual([
      "c4-l3-hermes-components",
      "c4-l3-workers-components",
      "c4-l3-workflows-components",
      "c4-l3-bot-components",
    ]);
  });
});
