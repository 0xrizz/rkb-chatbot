import { readFileSync } from "node:fs";

export const DEFAULT_EXCALIFONT_PATH = "docs/assets/fonts/Excalifont-Regular.woff2";

export function loadExcalifontBase64(fontPath: string = DEFAULT_EXCALIFONT_PATH): string {
  return readFileSync(fontPath).toString("base64");
}

export function buildThemeStyle(excalifontBase64: string): string {
  return `<style><![CDATA[
  @font-face {
    font-family: 'Excalifont';
    src: url('data:font/woff2;base64,${excalifontBase64}') format('woff2');
    font-weight: 100 900;
    font-style: normal;
  }
  svg.pele {
    background: transparent !important;
    --pele-bg: transparent;
    --pele-fg: #f4f4f5;
    --pele-muted: #a1a1aa;
    --pele-line: #a1a1aa;
    --pele-surface: #18181b;
    --pele-surface-alt: #27272a;
    --pele-border: #71717a;
    --pele-accent: #3b82f6;
    --pele-series-1: #3b82f6;
    --pele-series-2: #eab308;
    --pele-radius: 6px;
    --pele-font: 'Excalifont', 'Virgil', 'Caveat', 'Architects Daughter', 'Segoe Print', 'Chalkboard SE', 'Comic Neue', cursive, sans-serif;
    font-family: var(--pele-font) !important;
  }
  svg.pele text, svg.pele tspan {
    font-family: var(--pele-font) !important;
  }
  /* Edge and sequence labels: dark monochrome pill so text stays readable on transparent canvas */
  svg.pele .pele-edge-label rect,
  svg.pele .pele-label-bg {
    fill: #18181b !important;
    stroke: #71717a !important;
    stroke-width: 0.75px;
  }
  svg.pele .pele-edge-label text,
  svg.pele .pele-seq-msg text,
  svg.pele .pele-message-text {
    fill: #f4f4f5 !important;
    paint-order: stroke;
    stroke: #18181b;
    stroke-width: 5px;
    stroke-linejoin: round;
  }
  /* Two-step typographic hierarchy: bold 14-16px titles vs 12px edge/frame labels */
  svg.pele .pele-node > text.pele-label,
  svg.pele .pele-cluster-label,
  svg.pele .pele-cluster-title,
  svg.pele .pele-class > text.pele-label,
  svg.pele .pele-actor-participant text.pele-label {
    font-weight: 600 !important;
  }
  svg.pele .pele-edge-label text,
  svg.pele .pele-frame-label,
  svg.pele .pele-frame-kind {
    font-size: 12px !important;
  }
  /* Blue accent: clusters, system participants */
  svg.pele .pele-cluster rect {
    fill: #18181b !important;
    fill-opacity: 0.92 !important;
    stroke: #3b82f6 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-actor-participant rect {
    fill: #18181b !important;
    stroke: #3b82f6 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-cluster-label,
  svg.pele .pele-cluster-title,
  svg.pele .pele-method {
    fill: #93c5fd !important;
  }
  svg.pele .pele-class .pele-divider {
    stroke: #71717a !important;
  }
  /* Yellow accent: human actors, decision diamonds, alt/opt frames, notes */
  svg.pele .pele-actor-actor circle,
  svg.pele .pele-actor-actor path {
    stroke: #eab308 !important;
    fill: #18181b !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-shape-diamond polygon,
  svg.pele .pele-frame rect,
  svg.pele .pele-note rect {
    stroke: #eab308 !important;
    stroke-width: 1.5px !important;
  }
  svg.pele .pele-note rect {
    fill: #27272a !important;
  }
  svg.pele .pele-frame rect[stroke="none"],
  svg.pele .pele-state-end circle:first-child {
    fill: #18181b !important;
  }
  svg.pele .pele-actor text.pele-label,
  svg.pele .pele-frame-label,
  svg.pele .pele-frame-kind {
    paint-order: stroke;
    stroke: #18181b;
    stroke-width: 5px;
    stroke-linejoin: round;
  }
  svg.pele .pele-frame-kind,
  svg.pele .pele-frame-label,
  svg.pele .pele-note text {
    fill: #fde047 !important;
  }
  svg.pele .pele-marker {
    fill: #a1a1aa !important;
  }
]]></style>`;
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function toTitle(slug: string): string {
  return slug
    .split("-")
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
}

export function injectTheme(svg: string, slug: string, title: string, themeStyle?: string): string {
  const safeTitle = escapeXml(title);
  const titleId = `${escapeXml(slug)}-title`;
  const style = themeStyle ?? buildThemeStyle(loadExcalifontBase64());

  let withRole: string;
  if (/role="graphics-document document"/.test(svg)) {
    withRole = svg.replace(
      /role="graphics-document document"/,
      `role="img" aria-labelledby="${titleId}"`,
    );
  } else {
    withRole = svg.replace(/<svg\b/, `<svg role="img" aria-labelledby="${titleId}"`);
  }

  const idx = withRole.indexOf(">");
  if (idx === -1) return withRole;
  const meta = `<title id="${titleId}">${safeTitle}</title>\n<desc>Pre-rendered architecture diagram for ${safeTitle} (rkb-chatbot).</desc>`;
  return `${withRole.slice(0, idx + 1)}\n${meta}\n${style}\n${withRole.slice(idx + 1)}`;
}
