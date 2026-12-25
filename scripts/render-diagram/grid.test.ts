import { describe, expect, test } from "bun:test";
import { renderGridDiagram, validateDiagramSpec, type DiagramSpec } from "./grid.ts";
import { hasIcon, ICON_NAMES, renderIcon, resolvePeleIcon } from "./icons.ts";
import { FONTS, PALETTE, SEMANTIC_COLORS } from "./palette.ts";
import { renderAllDiagrams } from "./render.ts";
import { injectTheme } from "./theme.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_FONT = "dGVzdC1mb250";

function baseSpec(overrides: Partial<DiagramSpec> = {}): DiagramSpec {
  return {
    slug: "test-diagram",
    title: "Test Diagram",
    eyebrow: "C4 · LEVEL 3",
    subtitle: "rkb-chatbot",
    width: 1280,
    height: 800,
    legend: [
      { label: "Container", tone: "blue" },
      { label: "External", tone: "slate", dashed: true },
    ],
    groups: [
      {
        id: "grp-core",
        label: "Core Runtime",
        eyebrow: "INTERNAL",
        icon: "docker",
        tone: "blue",
        x: 60,
        y: 130,
        w: 1160,
        h: 580,
        style: "dashed",
        badge: "rkb_internal",
      },
    ],
    nodes: [
      {
        id: "bot",
        x: 100,
        y: 220,
        w: 280,
        h: 180,
        tone: "blue",
        eyebrow: "GATEWAY",
        title: "Telegram Bot",
        subtitle: ":3000",
        subtitles: ["grammY + Bun"],
        icon: "telegram",
        motif: "terminal-card",
        motifSize: 48,
        motifPosition: "right",
        badge: "LIVE",
        rows: [
          { icon: "shield", label: "Idempotency", mono: "idemp:tg:*", tone: "rose" },
          { icon: "redis", label: "Circuit Breaker", mono: "cb:state", tone: "amber" },
        ],
      },
      {
        id: "hermes",
        x: 520,
        y: 220,
        w: 300,
        h: 180,
        tone: "purple",
        title: "Hermes Agent",
        subtitle: ":8642",
        motif: "neural-net",
        motifSize: 56,
        motifPosition: "top",
        align: "center",
      },
      {
        id: "qris",
        x: 920,
        y: 220,
        w: 260,
        h: 180,
        tone: "amber",
        title: "QRIS Mutator",
        subtitle: "EMVCo Tag 54/63",
        motif: "qris-grid",
        style: "solid",
      },
    ],
    trays: [
      {
        id: "tray-tools",
        x: 100,
        y: 470,
        w: 1080,
        h: 96,
        tone: "slate",
        label: "Integrations",
        items: [
          { icon: "telegram", label: "Telegram", tone: "blue" },
          { icon: "n8n", label: "n8n", tone: "amber" },
          { icon: "cloudflare", label: "Workers", tone: "emerald" },
          { icon: "sheets", label: "Sheets", tone: "emerald" },
        ],
      },
    ],
    edges: [
      {
        from: "bot",
        to: "hermes",
        fromSide: "right",
        toSide: "left",
        label: "POST /chat",
        tone: "purple",
        route: "ortho",
      },
      {
        from: "hermes",
        to: "qris",
        fromSide: "right",
        toSide: "left",
        label: "checkout",
        tone: "amber",
        style: "dashed",
      },
      {
        from: "qris",
        to: "bot",
        fromSide: "bottom",
        toSide: "bottom",
        label: "retry loop",
        tone: "rose",
        route: "loop",
        loopOffset: 70,
      },
    ],
    notes: [
      {
        x: 100,
        y: 600,
        w: 420,
        h: 72,
        tone: "rose",
        icon: "alert",
        title: "Settlement Authority",
        text: "Hermes holds zero settlement authority.",
        mono: "ADR-0003",
      },
    ],
    ...overrides,
  };
}

describe("render-diagram/palette", () => {
  test("exports semantic dark grid tokens matching Q1-Q13", () => {
    expect(PALETTE.canvas).toBe("#070707");
    expect(PALETTE.gridLine).toBe("#161616");
    expect(PALETTE.gridCross).toBe("#242424");
    expect(PALETTE.card).toBe("#121212");
    expect(PALETTE.cardBorder).toBe("#262626");
    expect(PALETTE.textPrimary).toBe("#F4F4F5");
    expect(PALETTE.textMuted).toBe("#A1A1AA");
    expect(PALETTE.textSubtle).toBe("#71717A");
    expect(PALETTE.arrow).toBe("#A1A1AA");
    expect(PALETTE.labelBg).toBe("#121212");
    expect(PALETTE.labelBorder).toBe("#2E2E32");

    expect(SEMANTIC_COLORS.blue.border).toBe("#60A5FA");
    expect(SEMANTIC_COLORS.emerald.border).toBe("#34D399");
    expect(SEMANTIC_COLORS.amber.border).toBe("#FBBF24");
    expect(SEMANTIC_COLORS.purple.border).toBe("#C084FC");
    expect(SEMANTIC_COLORS.rose.border).toBe("#FB7185");
    expect(SEMANTIC_COLORS.slate.border).toBe("#71717A");

    expect(FONTS.display).toContain("Excalifont");
    expect(FONTS.mono).toContain("monospace");
  });
});

describe("render-diagram/icons", () => {
  test("supports required standard icons and custom motifs offline", () => {
    const requiredIcons = [
      "telegram",
      "bot",
      "brain",
      "cpu",
      "server",
      "database",
      "redis",
      "shield",
      "lock",
      "key",
      "terminal",
      "code",
      "file",
      "file-text",
      "file-pdf",
      "mail",
      "inbox",
      "layers",
      "box",
      "boxes",
      "network",
      "globe",
      "cloud",
      "cloudflare",
      "docker",
      "n8n",
      "sheets",
      "table",
      "git-branch",
      "git-commit",
      "git-pull-request",
      "check",
      "check-circle",
      "alert",
      "x-circle",
      "clock",
      "timer",
      "refresh",
      "arrow-right",
      "zap",
      "wrench",
      "settings",
      "search",
      "book",
      "sparkles",
      "user",
      "users",
      "store",
      "cart",
      "credit-card",
      "qr",
      "receipt",
      "package",
      "truck",
      "plug",
      "webhook",
      "activity",
      "gauge",
      "eye",
      "filter",
      "play",
      "workflow",
      "folder",
      "rocket",
    ];
    const requiredMotifs = [
      "neural-net",
      "agent-loop",
      "db-stack",
      "qris-grid",
      "shield-core",
      "terminal-card",
      "pdf-doc",
      "envelope-match",
      "container-pod",
      "pipeline-wave",
      "state-ring",
    ];

    for (const name of [...requiredIcons, ...requiredMotifs]) {
      expect(hasIcon(name)).toBe(true);
      expect(ICON_NAMES).toContain(name);
    }
    expect(hasIcon("definitely-missing-icon")).toBe(false);
  });

  test("renderIcon returns positioned SVG group with XML-escaped color and throws on unknown", () => {
    const out = renderIcon("telegram", 10, 20, 24, "#60A5FA");
    expect(out).toContain('<g transform="translate(10, 20) scale(');
    expect(out).toContain("#60A5FA");

    const escaped = renderIcon("shield", 0, 0, 32, 'red" onclick="x');
    expect(escaped).not.toContain('onclick="x');
    expect(escaped).toContain("&quot;");

    expect(() => renderIcon("unknown-xyz", 0, 0, 24, "#fff")).toThrow(/unknown-xyz/i);
  });

  test("resolvePeleIcon resolves plain names, fa: and fa- prefixes, and returns null for unknown", () => {
    const plain = resolvePeleIcon("database");
    expect(plain).toBeTruthy();
    expect(resolvePeleIcon("fa:database")).toBe(plain);
    expect(resolvePeleIcon("fa-database")).toBe(plain);
    expect(resolvePeleIcon("fa-solid:shield")).toBeTruthy();
    expect(resolvePeleIcon("does-not-exist")).toBeNull();
  });
});

describe("render-diagram/grid validation", () => {
  test("rejects portrait and tall aspect ratios (< 1.33) and accepts landscape", () => {
    expect(() => validateDiagramSpec(baseSpec({ width: 600, height: 800 }))).toThrow(
      /aspect ratio/i,
    );
    expect(() => validateDiagramSpec(baseSpec({ width: 1000, height: 1000 }))).toThrow(
      /aspect ratio/i,
    );
    expect(() => validateDiagramSpec(baseSpec({ width: 1200, height: 950 }))).toThrow(
      /aspect ratio/i,
    );

    expect(() =>
      validateDiagramSpec({ slug: "w1", title: "Wide 1", width: 1280, height: 800 }),
    ).not.toThrow();
    expect(() =>
      validateDiagramSpec({ slug: "w2", title: "Wide 2", width: 1280, height: 900 }),
    ).not.toThrow();
    expect(() =>
      validateDiagramSpec({ slug: "w3", title: "Wide 3", width: 1280, height: 680 }),
    ).not.toThrow();
  });

  test("rejects non-positive dimensions and missing slug/title", () => {
    expect(() => validateDiagramSpec(baseSpec({ width: 0, height: 800 }))).toThrow(/width|height/i);
    expect(() => validateDiagramSpec(baseSpec({ width: 1280, height: -10 }))).toThrow(
      /width|height/i,
    );
    expect(() => validateDiagramSpec(baseSpec({ slug: "   " }))).toThrow(/slug/i);
    expect(() => validateDiagramSpec(baseSpec({ title: "" }))).toThrow(/title/i);
  });

  test("rejects duplicate IDs across nodes and groups", () => {
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [
            { id: "dup", x: 100, y: 200, w: 200, h: 100, tone: "blue", title: "A" },
            { id: "dup", x: 400, y: 200, w: 200, h: 100, tone: "blue", title: "B" },
          ],
          edges: [],
        }),
      ),
    ).toThrow(/duplicate/i);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          groups: [
            { id: "shared", label: "G1", tone: "blue", x: 60, y: 120, w: 300, h: 300 },
          ],
          nodes: [{ id: "shared", x: 100, y: 200, w: 120, h: 80, tone: "blue", title: "N1" }],
          edges: [],
        }),
      ),
    ).toThrow(/duplicate/i);
  });

  test("rejects unknown icons and motifs in groups, nodes, rows, trays, and notes", () => {
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          groups: [
            { id: "g1", label: "G", icon: "nope-icon", tone: "blue", x: 60, y: 120, w: 300, h: 200 },
          ],
        }),
      ),
    ).toThrow(/nope-icon/);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [
            { id: "n1", x: 100, y: 200, w: 200, h: 100, tone: "blue", title: "N", motif: "bad-motif" },
          ],
          edges: [],
        }),
      ),
    ).toThrow(/bad-motif/);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [
            {
              id: "n1",
              x: 100,
              y: 200,
              w: 200,
              h: 100,
              tone: "blue",
              title: "N",
              rows: [{ icon: "bad-row-icon", label: "R" }],
            },
          ],
          edges: [],
        }),
      ),
    ).toThrow(/bad-row-icon/);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          trays: [
            { x: 100, y: 500, w: 400, h: 80, items: [{ icon: "bad-tray-icon" }] },
          ],
        }),
      ),
    ).toThrow(/bad-tray-icon/);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          notes: [{ x: 100, y: 600, text: "hi", icon: "bad-note-icon" }],
        }),
      ),
    ).toThrow(/bad-note-icon/);
  });

  test("rejects out-of-bounds coordinates for groups, nodes, and trays", () => {
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [{ id: "oob", x: 1200, y: 200, w: 200, h: 100, tone: "blue", title: "OOB" }],
          edges: [],
        }),
      ),
    ).toThrow(/out of bounds/i);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          groups: [{ id: "g-oob", label: "G", tone: "blue", x: -10, y: 120, w: 200, h: 200 }],
          edges: [],
        }),
      ),
    ).toThrow(/out of bounds/i);

    expect(() =>
      validateDiagramSpec(
        baseSpec({
          trays: [{ x: 100, y: 760, w: 300, h: 80, items: [{ icon: "redis" }] }],
        }),
      ),
    ).toThrow(/out of bounds/i);
  });

  test("rejects edges referencing unknown endpoints", () => {
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          edges: [{ from: "bot", to: "ghost" }],
        }),
      ),
    ).toThrow(/ghost/);
  });
});

describe("render-diagram/grid rendering", () => {
  test("renders accessible, dual-voice, dark-grid SVG with icons, motifs, edges, and zero external URLs", () => {
    const svg = renderGridDiagram(baseSpec(), { excalifontBase64: FAKE_FONT });

    expect(svg).toContain('viewBox="0 0 1280 800"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain('aria-labelledby="test-diagram-title"');
    expect(svg).toContain('<title id="test-diagram-title">Test Diagram</title>');
    expect(svg).toContain("<desc>");

    // Dual-voice font CSS
    expect(svg).toContain("font-family: 'Excalifont'");
    expect(svg).toContain(`data:font/woff2;base64,${FAKE_FONT}`);
    expect(svg).toContain("monospace");

    // Canvas & semantic tokens
    expect(svg).toContain("#070707");
    expect(svg).toContain("#121212");
    expect(svg).toContain("#262626");
    expect(svg).toContain("#60A5FA");
    expect(svg).toContain("#C084FC");
    expect(svg).toContain("#FBBF24");

    // Icons & motifs
    expect(svg).toContain("<g transform=");

    // Orthogonal elbow path & loop Bezier curve + marker arrowheads
    expect(svg).toMatch(/<path d="M [0-9., ]+ L /);
    expect(svg).toMatch(/<path d="M [0-9., ]+ C /);
    expect(svg).toContain("<marker ");
    expect(svg).toContain("POST /chat");
    expect(svg).toContain("retry loop");

    // Zero external URLs outside SVG xmlns
    const withoutXmlns = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "");
    expect(withoutXmlns).not.toMatch(/https?:\/\//i);
  });

  test("XML-escapes all dynamic text fields", () => {
    const hostile = `<script>"'&`;
    const svg = renderGridDiagram(
      baseSpec({
        title: `Title ${hostile}`,
        eyebrow: `Eye ${hostile}`,
        subtitle: `Sub ${hostile}`,
        groups: [
          {
            id: "g1",
            label: `Grp ${hostile}`,
            eyebrow: `GEye ${hostile}`,
            badge: `GBadge ${hostile}`,
            tone: "blue",
            x: 60,
            y: 130,
            w: 1160,
            h: 580,
          },
        ],
        nodes: [
          {
            id: "n1",
            x: 100,
            y: 220,
            w: 360,
            h: 180,
            tone: "blue",
            title: `Node ${hostile}`,
            subtitle: `NSub ${hostile}`,
            rows: [{ icon: "shield", label: `Row ${hostile}`, mono: `Mono ${hostile}` }],
          },
          {
            id: "n2",
            x: 600,
            y: 220,
            w: 360,
            h: 180,
            tone: "emerald",
            title: "Safe Target",
          },
        ],
        trays: [
          {
            x: 100,
            y: 470,
            w: 800,
            h: 96,
            label: `Tray ${hostile}`,
            items: [{ icon: "redis", label: `Item ${hostile}` }],
          },
        ],
        edges: [{ from: "n1", to: "n2", label: `Edge ${hostile}` }],
        notes: [{ x: 100, y: 600, title: `NoteT ${hostile}`, text: `Note ${hostile}`, mono: `NM ${hostile}` }],
      }),
      { excalifontBase64: FAKE_FONT },
    );

    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;&quot;&apos;&amp;");
    expect(svg).toContain("Edge &lt;script&gt;&quot;&apos;&amp;");
    expect(svg).toContain("Note &lt;script&gt;&quot;&apos;&amp;");
  });
});

describe("render-diagram/render pele icon wiring", () => {
  test("passes resolvePeleIcon as icons option to pele render function", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rkb-render-icons-"));
    try {
      const mdPath = join(tmp, "README.md");
      const outDir = join(tmp, "out");
      writeFileSync(mdPath, "```mermaid\nflowchart LR\n  A --> B\n```\n", "utf8");

      let receivedIconsFn: ((name: string) => string | null) | undefined;
      await renderAllDiagrams({
        files: [mdPath],
        outDir,
        embed: false,
        diagramNames: { [mdPath]: ["icon-check"] },
        themeStyle: "<style/>",
        render: (_src, opts) => {
          receivedIconsFn = opts?.icons;
          return { svg: '<svg class="pele" viewBox="0 0 100 60"></svg>' };
        },
      });

      expect(typeof receivedIconsFn).toBe("function");
      expect(receivedIconsFn?.("database")).toBeTruthy();
      expect(receivedIconsFn?.("fa:shield")).toBeTruthy();
      expect(receivedIconsFn?.("nonexistent-icon-xyz")).toBeNull();
      expect(readFileSync(join(outDir, "icon-check.svg"), "utf8")).toContain("icon-check-title");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("render-diagram/W0-r2 hardening", () => {
  test("rejects invalid slug patterns (path traversal, spaces, uppercase, XML chars)", () => {
    for (const bad of ["../../evil", "bad slug", "UpperCase", "-leading", 'a"b', "a/b"]) {
      expect(() => validateDiagramSpec({ slug: bad, title: "Ok", width: 1280, height: 800 })).toThrow(
        /slug/i,
      );
    }
    expect(() =>
      validateDiagramSpec({ slug: "c4-l3-bot-components", title: "Ok", width: 1280, height: 800 }),
    ).not.toThrow();
  });

  test("rejects non-finite coordinates and dimensions", () => {
    expect(() =>
      validateDiagramSpec({ slug: "nan-w", title: "Ok", width: Number.NaN, height: 800 }),
    ).toThrow(/finite|positive/i);
    expect(() =>
      validateDiagramSpec({ slug: "inf-h", title: "Ok", width: 1280, height: Number.POSITIVE_INFINITY }),
    ).toThrow(/finite|positive/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [
            { id: "n1", x: Number.NaN, y: 200, w: 100, h: 100, tone: "blue", title: "NaN" },
          ],
          edges: [],
        }),
      ),
    ).toThrow(/finite/i);
  });

  test("validates runtime tone on legend, groups, nodes, rows, trays, tray items, edges, notes", () => {
    const badTone = "neon" as unknown as "blue";
    expect(() =>
      validateDiagramSpec(baseSpec({ legend: [{ label: "Bad", tone: badTone }] })),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          groups: [{ id: "g1", label: "G", tone: badTone, x: 60, y: 120, w: 300, h: 200 }],
          edges: [],
        }),
      ),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [{ id: "n1", x: 100, y: 200, w: 200, h: 100, tone: badTone, title: "N" }],
          edges: [],
        }),
      ),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          nodes: [
            {
              id: "n1",
              x: 100,
              y: 200,
              w: 200,
              h: 100,
              tone: "blue",
              title: "N",
              rows: [{ label: "R", tone: badTone }],
            },
          ],
          edges: [],
        }),
      ),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          trays: [{ x: 100, y: 500, w: 300, h: 80, tone: badTone, items: [{ icon: "redis" }] }],
        }),
      ),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          trays: [
            { x: 100, y: 500, w: 300, h: 80, tone: "slate", items: [{ icon: "redis", tone: badTone }] },
          ],
        }),
      ),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          edges: [{ from: "bot", to: "hermes", tone: badTone }],
        }),
      ),
    ).toThrow(/tone/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          notes: [{ x: 100, y: 600, tone: badTone, text: "Hello" }],
        }),
      ),
    ).toThrow(/tone/i);
  });

  test("bounds-checks notes including default fallback size", () => {
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          notes: [{ x: 1200, y: 760, text: "Too close to edge for default size" }],
        }),
      ),
    ).toThrow(/out of bounds/i);
    expect(() =>
      validateDiagramSpec(
        baseSpec({
          notes: [{ x: -5, y: 200, w: 200, h: 50, text: "Left OOB" }],
        }),
      ),
    ).toThrow(/out of bounds/i);
  });

  test("uses in-bounds corner arms for grid pattern + intersections (no negative coords)", () => {
    const svg = renderGridDiagram(baseSpec(), { excalifontBase64: FAKE_FONT });
    expect(svg).not.toContain("M 0 -3 L 0 3");
    expect(svg).toContain("M 40 0 L 37 0");
    expect(svg).toContain("M 40 40 L 40 37");
  });

  test("routes left->left loops outward to the left and detours self/reversed edges", () => {
    const svg = renderGridDiagram(
      {
        slug: "edge-routing-test",
        title: "Edge Routing",
        width: 1280,
        height: 800,
        nodes: [
          { id: "a", x: 500, y: 200, w: 200, h: 120, tone: "blue", title: "A" },
          { id: "b", x: 180, y: 200, w: 200, h: 120, tone: "emerald", title: "B" },
        ],
        edges: [
          {
            from: "b",
            to: "b",
            fromSide: "left",
            toSide: "left",
            route: "loop",
            loopOffset: 60,
            label: "self-left",
          },
          {
            from: "a",
            to: "b",
            fromSide: "right",
            toSide: "left",
            route: "ortho",
            label: "wrap-around",
          },
          {
            from: "a",
            to: "b",
            fromSide: "bottom",
            toSide: "right",
            route: "ortho",
            label: "corner-lbl",
          },
        ],
      },
      { excalifontBase64: FAKE_FONT },
    );

    // left->left loop control points go left of x=180 (to x=120)
    expect(svg).toContain("C 120,");
    // reversed right->left wraps with 5 segments (M + 5 L points)
    expect(svg).toMatch(/<path d="M 700,260 L 728,260 L 728,\d+/);
    // corner-elbow label sits on longest segment (y=460 or vertical/horizontal midpoint, not triangle centroid)
    expect(svg).toContain("corner-lbl");
  });

  test("escapes slug in theme.ts injectTheme", () => {
    const rawSvg = '<svg class="pele" viewBox="0 0 100 100"></svg>';
    const result = injectTheme(rawSvg, 'a"b<c', "Safe Title", "<style/>");
    expect(result).not.toContain('id="a"b<c-title"');
    expect(result).toContain('id="a&quot;b&lt;c-title"');
  });

  test("uses contentRight and clamps node rows vertically inside card bounds", () => {
    const svg = renderGridDiagram(
      {
        slug: "tight-rows",
        title: "Tight Rows",
        width: 1280,
        height: 800,
        nodes: [
          {
            id: "n1",
            x: 100,
            y: 200,
            w: 280,
            h: 140,
            tone: "blue",
            title: "Motif Card",
            motif: "shield-core",
            motifSize: 60,
            motifPosition: "right",
            rows: [
              { label: "Row 1", mono: "r1" },
              { label: "Row 2", mono: "r2" },
              { label: "Row 3", mono: "r3" },
              { label: "Row 4", mono: "r4" },
            ],
          },
        ],
      },
      { excalifontBase64: FAKE_FONT },
    );

    // Every row rect inside n1 must stay within [n1.y, n1.y + n1.h] = [200, 340]
    const rowRectMatches = [...svg.matchAll(/<rect x="112" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)];
    expect(rowRectMatches.length).toBe(4);
    for (const m of rowRectMatches) {
      const y = Number(m[1]);
      const h = Number(m[3]);
      expect(y).toBeGreaterThanOrEqual(200);
      expect(y + h).toBeLessThanOrEqual(340);
    }
  });
});
