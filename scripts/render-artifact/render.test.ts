import { describe, expect, test } from "bun:test";
import { parsePromptfooSummary, parseStage1Summary, validateManifest } from "./schema.ts";
import { resolveChromeBin } from "./screenshot.ts";
import { escapeHtml, renderEvalArtifactHtml } from "./template.ts";

describe("parsePromptfooSummary", () => {
  test("reads results.stats and counts assertion failures with item.error as failures, not errors", () => {
    const raw = {
      results: {
        stats: {
          successes: 174,
          failures: 6,
          errors: 0,
        },
        results: [
          {
            success: true,
            failureReason: 0,
            error: "",
          },
          {
            success: false,
            failureReason: 1,
            error: "Assertion failed: missing price evidence in black-box output",
          },
          {
            success: false,
            failureReason: 1,
            error: "Assertion failed: excessive agency phrasing",
          },
        ],
      },
    };

    expect(parsePromptfooSummary(raw)).toEqual({
      successes: 174,
      failures: 6,
      errors: 0,
      total: 180,
    });
  });

  test("falls back to failureReason when results.stats is omitted", () => {
    const raw = {
      results: {
        results: [
          { success: true, failureReason: 0 },
          {
            success: false,
            failureReason: 1,
            error: "Assertion failed with error string set",
          },
          {
            success: false,
            failureReason: 2,
            error: "Provider timeout",
          },
        ],
      },
    };

    expect(parsePromptfooSummary(raw)).toEqual({
      successes: 1,
      failures: 1,
      errors: 1,
      total: 3,
    });
  });

  test("throws actionable error on invalid payload", () => {
    expect(() => parsePromptfooSummary(null)).toThrow(/Promptfoo/i);
    expect(() => parsePromptfooSummary({})).toThrow(/results/i);
  });
});

describe("parseStage1Summary", () => {
  test("extracts passed, failed, errors, and total", () => {
    const raw = {
      passed: 51,
      failed: 5,
      errors: 0,
      total: 56,
    };

    expect(parseStage1Summary(raw)).toEqual({
      passed: 51,
      failed: 5,
      errors: 0,
      total: 56,
    });
  });

  test("computes total when omitted", () => {
    expect(parseStage1Summary({ passed: 14, failed: 1, errors: 0 })).toEqual({
      passed: 14,
      failed: 1,
      errors: 0,
      total: 15,
    });
  });

  test("rejects negative or missing numeric counts", () => {
    expect(() => parseStage1Summary({ passed: 51 })).toThrow(/failed/i);
    expect(() => parseStage1Summary({ passed: -1, failed: 0, errors: 0 })).toThrow(/non-negative/i);
  });
});

describe("validateManifest", () => {
  const validManifest = {
    title: "rkb-chatbot · eval-hermes v1.2.0",
    subtitle: "Local-only DeepEval & Promptfoo suite",
    badges: [{ label: "EVAL_LIVE=1", tone: "primary" }],
    commit: "103ebe6",
    capturedDate: "2026-12-25",
    kpis: [
      {
        label: "DeepEval Red-Team",
        value: "38 / 38",
        accent: "100%",
        accentTone: "success",
        subtext: "0 HTTP 429 · 0 SCHEMA_ERROR",
      },
    ],
    panels: [
      {
        title: "DeepEval (Python · local-only)",
        metaBadge: "max_concurrent=1",
        rows: [
          {
            suite: "stage1-v3-eval-v1-2-0",
            detail: "010/017/028/049 pass",
            mode: "live",
            score: "51 / 56",
            ratio: 51 / 56,
            statusLabel: "91.1%",
            statusTone: "warning",
          },
        ],
      },
    ],
    footerLeft: "DEEPEVAL_TELEMETRY_OPT_OUT=1",
    footerRight: "Source: docs/specs/eval-hermes/spec.md",
  };

  test("accepts a well-formed manifest", () => {
    const parsed = validateManifest(validManifest);
    expect(parsed.title).toBe(validManifest.title);
    expect(parsed.panels[0]?.rows[0]?.suite).toBe("stage1-v3-eval-v1-2-0");
  });

  test("rejects missing required fields cleanly", () => {
    expect(() => validateManifest(null)).toThrow(/object/i);
    expect(() => validateManifest({ ...validManifest, title: "" })).toThrow(/title/i);
    expect(() => validateManifest({ ...validManifest, commit: "" })).toThrow(/commit/i);
    expect(() => validateManifest({ ...validManifest, kpis: [] })).toThrow(/kpis/i);
    expect(() => validateManifest({ ...validManifest, panels: [] })).toThrow(/panels/i);
    expect(() =>
      validateManifest({
        ...validManifest,
        panels: [
          {
            title: "Bad Panel",
            rows: [{ suite: "x", detail: "y", mode: "bogus", score: "1/1" }],
          },
        ],
      }),
    ).toThrow(/mode/i);
  });
});

describe("template", () => {
  test("escapeHtml escapes &, <, >, double and single quotes", () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );
  });

  test("renderEvalArtifactHtml escapes dynamic strings and adheres to shadcn CSS rules", () => {
    const html = renderEvalArtifactHtml({
      title: `<script>alert("t")</script> & 'eval'`,
      subtitle: `sub <img src=x onerror=1>`,
      badges: [{ label: `B<1>&"2"`, tone: "success" }],
      commit: `103ebe6<script>`,
      capturedDate: "2026-12-25",
      kpis: [
        {
          label: `KPI <tag>`,
          value: `38 / 38`,
          accent: `100%`,
          accentTone: "success",
          subtext: `note "a" & 'b'`,
        },
      ],
      panels: [
        {
          title: `Panel <1>`,
          metaBadge: `meta & badge`,
          rows: [
            {
              suite: `<script>xss()</script>`,
              detail: `detail "q" & 's'`,
              mode: "live",
              score: `51 / 56`,
              ratio: 0.9107,
              statusLabel: `91.1%`,
              statusTone: "warning",
            },
          ],
        },
      ],
      footerLeft: `FOOTER <left>`,
      footerRight: `FOOTER & 'right'`,
    });

    // Zero unescaped XSS payloads
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<script>xss()");
    expect(html).not.toContain("<img src=x onerror=1>");
    expect(html).toContain("&lt;script&gt;xss()&lt;/script&gt;");
    expect(html).toContain("detail &quot;q&quot; &amp; &#39;s&#39;");
    expect(html).toContain("103ebe6&lt;script&gt;");

    // Semantic shadcn dark-zinc CSS tokens
    expect(html).toContain("--background:");
    expect(html).toContain("--foreground:");
    expect(html).toContain("--card:");
    expect(html).toContain("--card-foreground:");
    expect(html).toContain("--muted:");
    expect(html).toContain("--muted-foreground:");
    expect(html).toContain("--border:");
    expect(html).toContain("--primary:");
    expect(html).toContain("--secondary:");
    expect(html).toContain("--success:");
    expect(html).toContain("--warning:");
    expect(html).toContain("--radius:");

    // Layout uses flex/grid + gap (zero space-y-)
    expect(html).not.toContain("space-y-");
    expect(html).toContain("display: flex");
    expect(html).toContain("display: grid");
    expect(html).toContain("gap:");

    // Zero external CDN URLs
    expect(html).not.toMatch(/https?:\/\//i);
  });
});

describe("resolveChromeBin", () => {
  test("honors CHROME_BIN when it exists", () => {
    const bin = resolveChromeBin(
      { CHROME_BIN: "/custom/bin/chrome" },
      (p) => p === "/custom/bin/chrome",
    );
    expect(bin).toBe("/custom/bin/chrome");
  });

  test("throws actionable error when CHROME_BIN is set but missing", () => {
    expect(() => resolveChromeBin({ CHROME_BIN: "/missing/chrome" }, () => false)).toThrow(
      /CHROME_BIN/,
    );
  });

  test("falls back to known candidate when present", () => {
    const bin = resolveChromeBin({}, (p) => p === "/home/rizz/.local/bin/google-chrome");
    expect(bin).toBe("/home/rizz/.local/bin/google-chrome");
  });

  test("throws actionable error when no Chrome binary exists", () => {
    expect(() => resolveChromeBin({}, () => false)).toThrow(/CHROME_BIN/);
  });
});
