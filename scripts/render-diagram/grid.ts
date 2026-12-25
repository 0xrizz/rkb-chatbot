/**
 * Declarative JSON -> SVG dark-grid landscape diagram renderer (`theSeniorDev` x `Excalifont`).
 * Zero external dependencies, zero CDNs, strictly landscape (W/H >= 1.33), 100% offline.
 */
import { hasIcon, renderIcon } from "./icons.ts";
import { FONTS, PALETTE, SEMANTIC_COLORS, type SemanticTone } from "./palette.ts";
import { escapeXml, loadExcalifontBase64 } from "./theme.ts";

export type Side = "left" | "right" | "top" | "bottom";

export type LegendItem = {
  label: string;
  tone: SemanticTone;
  dashed?: boolean;
};

export type DiagramGroup = {
  id: string;
  label: string;
  eyebrow?: string;
  icon?: string;
  tone: SemanticTone;
  x: number;
  y: number;
  w: number;
  h: number;
  style?: "solid" | "dashed" | "hatched";
  badge?: string;
};

export type NodeRow = {
  icon?: string;
  label: string;
  mono?: string;
  tone?: SemanticTone;
};

export type DiagramNode = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  tone: SemanticTone;
  title: string;
  subtitle?: string;
  subtitles?: string[];
  eyebrow?: string;
  icon?: string;
  motif?: string;
  motifSize?: number;
  motifPosition?: "left" | "top" | "right";
  rows?: NodeRow[];
  style?: "solid" | "dashed" | "hatched" | "pill";
  align?: "left" | "center";
  badge?: string;
};

export type TrayItem = {
  icon: string;
  label?: string;
  tone?: SemanticTone;
};

export type DiagramTray = {
  id?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  tone?: SemanticTone;
  label?: string;
  items: TrayItem[];
};

export type DiagramEdge = {
  from: string;
  to: string;
  fromSide?: Side;
  toSide?: Side;
  fromOffset?: number;
  toOffset?: number;
  points?: Array<[number, number]>;
  label?: string;
  tone?: SemanticTone;
  style?: "solid" | "dashed";
  route?: "ortho" | "straight" | "loop";
  loopOffset?: number;
  arrow?: "end" | "both" | "none";
};

export type DiagramNote = {
  x: number;
  y: number;
  w?: number;
  h?: number;
  tone?: SemanticTone;
  icon?: string;
  title?: string;
  text: string;
  mono?: string;
};

export type DiagramSpec = {
  slug: string;
  title: string;
  eyebrow?: string;
  subtitle?: string;
  width?: number;
  height?: number;
  legend?: LegendItem[];
  groups?: DiagramGroup[];
  nodes?: DiagramNode[];
  trays?: DiagramTray[];
  edges?: DiagramEdge[];
  notes?: DiagramNote[];
};

type Rect = { x: number; y: number; w: number; h: number };
type Point = { x: number; y: number };

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const MIN_ASPECT_RATIO = 1.33;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

function assertInBounds(kind: string, label: string, r: Rect, width: number, height: number): void {
  if (
    !Number.isFinite(r.x) ||
    !Number.isFinite(r.y) ||
    !Number.isFinite(r.w) ||
    !Number.isFinite(r.h)
  ) {
    throw new Error(`${kind} "${label}" must have finite coordinates and dimensions.`);
  }
  if (r.w <= 0 || r.h <= 0) {
    throw new Error(`${kind} "${label}" must have positive width and height.`);
  }
  if (r.x < 0 || r.y < 0 || r.x + r.w > width || r.y + r.h > height) {
    throw new Error(
      `${kind} "${label}" is out of bounds for ${width}x${height} canvas (x=${r.x}, y=${r.y}, w=${r.w}, h=${r.h}).`,
    );
  }
}

function assertTone(tone: string | undefined, context: string, required = false): void {
  if (tone === undefined) {
    if (required) {
      throw new Error(`Missing required tone on ${context}.`);
    }
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(SEMANTIC_COLORS, tone)) {
    throw new Error(`Invalid tone "${tone}" on ${context}.`);
  }
}

function assertIcon(name: string | undefined, context: string): void {
  if (!name) return;
  if (!hasIcon(name)) {
    throw new Error(`Unknown icon/motif "${name}" referenced by ${context}.`);
  }
}

function getNoteRect(note: DiagramNote): Rect {
  const w = note.w ?? Math.max(220, estimateTextWidth(note.text, 11.5) + 46);
  const h = note.h ?? (note.title ? 62 : 44);
  return { x: note.x, y: note.y, w, h };
}

export function validateDiagramSpec(spec: DiagramSpec): { width: number; height: number } {
  if (!spec.slug || !SLUG_RE.test(spec.slug)) {
    throw new Error(
      `DiagramSpec.slug "${spec.slug ?? ""}" is invalid; must match ${SLUG_RE.toString()}.`,
    );
  }
  if (!spec.title || !spec.title.trim()) {
    throw new Error("DiagramSpec.title is required and must be non-empty.");
  }

  const width = spec.width ?? DEFAULT_WIDTH;
  const height = spec.height ?? DEFAULT_HEIGHT;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(
      `DiagramSpec width and height must be finite positive numbers (got ${width}x${height}).`,
    );
  }

  const ratio = width / height;
  if (ratio < MIN_ASPECT_RATIO) {
    throw new Error(
      `Diagram "${spec.slug}" violates landscape aspect ratio invariant: ${width}x${height} (${ratio.toFixed(2)} < ${MIN_ASPECT_RATIO}).`,
    );
  }

  for (let i = 0; i < (spec.legend ?? []).length; i++) {
    assertTone(spec.legend![i]!.tone, `legend #${i + 1}`, true);
  }

  const seenIds = new Set<string>();
  const registerId = (id: string, kind: string): void => {
    if (!id || !id.trim()) {
      throw new Error(`${kind} id must be non-empty.`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate ${kind} id "${id}" in diagram "${spec.slug}".`);
    }
    seenIds.add(id);
  };

  for (const g of spec.groups ?? []) {
    registerId(g.id, "group");
    assertTone(g.tone, `group "${g.id}"`, true);
    assertInBounds("Group", g.id, g, width, height);
    assertIcon(g.icon, `group "${g.id}"`);
  }

  for (const n of spec.nodes ?? []) {
    registerId(n.id, "node");
    assertTone(n.tone, `node "${n.id}"`, true);
    assertInBounds("Node", n.id, n, width, height);
    assertIcon(n.icon, `node "${n.id}"`);
    assertIcon(n.motif, `node "${n.id}" motif`);
    for (const row of n.rows ?? []) {
      assertTone(row.tone, `node "${n.id}" row "${row.label}"`);
      assertIcon(row.icon, `node "${n.id}" row "${row.label}"`);
    }
  }

  for (let i = 0; i < (spec.trays ?? []).length; i++) {
    const t = spec.trays![i]!;
    const trayLabel = t.id ?? t.label ?? `tray-${i + 1}`;
    if (t.id) registerId(t.id, "tray");
    assertTone(t.tone, `tray "${trayLabel}"`);
    assertInBounds("Tray", trayLabel, t, width, height);
    for (const item of t.items) {
      assertTone(item.tone, `tray "${trayLabel}" item "${item.icon}"`);
      assertIcon(item.icon, `tray "${trayLabel}"`);
    }
  }

  for (let i = 0; i < (spec.notes ?? []).length; i++) {
    const note = spec.notes![i]!;
    assertTone(note.tone, `note #${i + 1}`);
    assertInBounds("Note", `#${i + 1}`, getNoteRect(note), width, height);
    assertIcon(note.icon, `note #${i + 1}`);
  }

  for (let i = 0; i < (spec.edges ?? []).length; i++) {
    const edge = spec.edges![i]!;
    assertTone(edge.tone, `edge #${i + 1} (${edge.from}->${edge.to})`);
    if (!seenIds.has(edge.from)) {
      throw new Error(`Edge references unknown "from" id "${edge.from}" in "${spec.slug}".`);
    }
    if (!seenIds.has(edge.to)) {
      throw new Error(`Edge references unknown "to" id "${edge.to}" in "${spec.slug}".`);
    }
  }

  return { width, height };
}

function estimateTextWidth(text: string, fontSize: number, isMono = false): number {
  const factor = isMono ? 0.62 : 0.56;
  return Math.max(fontSize, Math.ceil(text.length * fontSize * factor));
}

function buildDefs(excalifontBase64: string, slug: string): string {
  const safeSlug = escapeXml(slug);
  const hatchPatterns = (Object.entries(SEMANTIC_COLORS) as Array<[SemanticTone, (typeof SEMANTIC_COLORS)[SemanticTone]]>)
    .map(
      ([tone, c]) =>
        `<pattern id="${safeSlug}-hatch-${tone}" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
        `<rect width="10" height="10" fill="${c.fill}"/>` +
        `<line x1="0" y1="0" x2="0" y2="10" stroke="${c.border}" stroke-opacity="0.22" stroke-width="1.2"/>` +
        `</pattern>`,
    )
    .join("\n  ");

  const markers = [
    `<marker id="${safeSlug}-arrow-default" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${PALETTE.arrow}"/></marker>`,
    ...(Object.entries(SEMANTIC_COLORS) as Array<[SemanticTone, (typeof SEMANTIC_COLORS)[SemanticTone]]>).map(
      ([tone, c]) =>
        `<marker id="${safeSlug}-arrow-${tone}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
        `<path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${c.border}"/></marker>`,
    ),
  ].join("\n  ");

  return `<defs>
  <style><![CDATA[
    @font-face {
      font-family: 'Excalifont';
      src: url('data:font/woff2;base64,${excalifontBase64}') format('woff2');
      font-weight: 100 900;
      font-style: normal;
    }
    .font-display { font-family: ${FONTS.display}; }
    .font-mono { font-family: ${FONTS.mono}; }
  ]]></style>
  <pattern id="${safeSlug}-grid" width="40" height="40" patternUnits="userSpaceOnUse">
    <path d="M 40 0 L 0 0 0 40" fill="none" stroke="${PALETTE.gridLine}" stroke-width="1"/>
    <path d="M 0 0 L 3 0 M 0 0 L 0 3 M 40 0 L 37 0 M 40 0 L 40 3 M 0 40 L 3 40 M 0 40 L 0 37 M 40 40 L 37 40 M 40 40 L 40 37" fill="none" stroke="${PALETTE.gridCross}" stroke-width="1"/>
  </pattern>
  ${hatchPatterns}
  ${markers}
</defs>`;
}

function getAnchor(rect: Rect, side: Side, offset = 0): Point {
  switch (side) {
    case "left":
      return { x: rect.x, y: rect.y + rect.h / 2 + offset };
    case "right":
      return { x: rect.x + rect.w, y: rect.y + rect.h / 2 + offset };
    case "top":
      return { x: rect.x + rect.w / 2 + offset, y: rect.y };
    case "bottom":
      return { x: rect.x + rect.w / 2 + offset, y: rect.y + rect.h };
  }
}

function inferSides(a: Rect, b: Rect): { fromSide: Side; toSide: Side } {
  const ax = a.x + a.w / 2;
  const ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2;
  const by = b.y + b.h / 2;
  const dx = bx - ax;
  const dy = by - ay;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { fromSide: "right", toSide: "left" } : { fromSide: "left", toSide: "right" };
  }
  return dy >= 0 ? { fromSide: "bottom", toSide: "top" } : { fromSide: "top", toSide: "bottom" };
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function buildEdgePath(
  edge: DiagramEdge,
  fromRect: Rect,
  toRect: Rect,
): { d: string; labelPos: Point } {
  const inferred = inferSides(fromRect, toRect);
  const fromSide = edge.fromSide ?? inferred.fromSide;
  const toSide = edge.toSide ?? inferred.toSide;

  if (edge.points && edge.points.length >= 2) {
    const pts = edge.points.map(([x, y]) => ({ x, y }));
    const d = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${fmt(p.x)},${fmt(p.y)}`).join(" ");
    const midIdx = Math.floor((pts.length - 1) / 2);
    const p1 = pts[midIdx]!;
    const p2 = pts[midIdx + 1]!;
    return { d, labelPos: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 } };
  }

  const start = getAnchor(fromRect, fromSide, edge.fromOffset ?? 0);
  const end = getAnchor(toRect, toSide, edge.toOffset ?? 0);

  if (edge.route === "straight") {
    return {
      d: `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(end.x)},${fmt(end.y)}`,
      labelPos: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
    };
  }

  if (edge.route === "loop") {
    const off = edge.loopOffset ?? 64;
    let c1: Point;
    let c2: Point;
    let labelPos: Point;
    if (fromSide === "bottom" && toSide === "bottom") {
      c1 = { x: start.x, y: Math.max(start.y, end.y) + off };
      c2 = { x: end.x, y: Math.max(start.y, end.y) + off };
      labelPos = { x: (start.x + end.x) / 2, y: Math.max(start.y, end.y) + off * 0.75 };
    } else if (fromSide === "top" && toSide === "top") {
      c1 = { x: start.x, y: Math.min(start.y, end.y) - off };
      c2 = { x: end.x, y: Math.min(start.y, end.y) - off };
      labelPos = { x: (start.x + end.x) / 2, y: Math.min(start.y, end.y) - off * 0.75 };
    } else if (fromSide === "right" && toSide === "right") {
      c1 = { x: Math.max(start.x, end.x) + off, y: start.y };
      c2 = { x: Math.max(start.x, end.x) + off, y: end.y };
      labelPos = { x: Math.max(start.x, end.x) + off * 0.75, y: (start.y + end.y) / 2 };
    } else if (fromSide === "left" && toSide === "left") {
      c1 = { x: Math.min(start.x, end.x) - off, y: start.y };
      c2 = { x: Math.min(start.x, end.x) - off, y: end.y };
      labelPos = { x: Math.min(start.x, end.x) - off * 0.75, y: (start.y + end.y) / 2 };
    } else {
      c1 = { x: start.x, y: start.y - off };
      c2 = { x: end.x, y: end.y - off };
      labelPos = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 - off * 0.75 };
    }
    return {
      d: `M ${fmt(start.x)},${fmt(start.y)} C ${fmt(c1.x)},${fmt(c1.y)} ${fmt(c2.x)},${fmt(c2.y)} ${fmt(end.x)},${fmt(end.y)}`,
      labelPos,
    };
  }

  // Orthogonal 90-degree elbow routing
  const isFromH = fromSide === "left" || fromSide === "right";
  const isToH = toSide === "left" || toSide === "right";
  const isSelf = edge.from === edge.to;
  const pad = 28;

  if (isFromH && isToH) {
    const facingAway =
      isSelf ||
      (fromSide === "right" && toSide === "left" && end.x < start.x) ||
      (fromSide === "left" && toSide === "right" && end.x > start.x);
    if (facingAway) {
      const exitX = fromSide === "right" ? start.x + pad : start.x - pad;
      const entryX = toSide === "left" ? end.x - pad : end.x + pad;
      const detourY = Math.min(fromRect.y, toRect.y) - pad;
      const d = `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(exitX)},${fmt(start.y)} L ${fmt(exitX)},${fmt(detourY)} L ${fmt(entryX)},${fmt(detourY)} L ${fmt(entryX)},${fmt(end.y)} L ${fmt(end.x)},${fmt(end.y)}`;
      return { d, labelPos: { x: (exitX + entryX) / 2, y: detourY } };
    }
    const midX = (start.x + end.x) / 2;
    const d =
      Math.abs(start.y - end.y) < 1
        ? `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(end.x)},${fmt(end.y)}`
        : `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(midX)},${fmt(start.y)} L ${fmt(midX)},${fmt(end.y)} L ${fmt(end.x)},${fmt(end.y)}`;
    return { d, labelPos: { x: midX, y: (start.y + end.y) / 2 } };
  }

  if (!isFromH && !isToH) {
    const facingAway =
      isSelf ||
      (fromSide === "bottom" && toSide === "top" && end.y < start.y) ||
      (fromSide === "top" && toSide === "bottom" && end.y > start.y);
    if (facingAway) {
      const exitY = fromSide === "bottom" ? start.y + pad : start.y - pad;
      const entryY = toSide === "top" ? end.y - pad : end.y + pad;
      const detourX = Math.max(fromRect.x + fromRect.w, toRect.x + toRect.w) + pad;
      const d = `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(start.x)},${fmt(exitY)} L ${fmt(detourX)},${fmt(exitY)} L ${fmt(detourX)},${fmt(entryY)} L ${fmt(end.x)},${fmt(entryY)} L ${fmt(end.x)},${fmt(end.y)}`;
      return { d, labelPos: { x: detourX, y: (exitY + entryY) / 2 } };
    }
    const midY = (start.y + end.y) / 2;
    const d =
      Math.abs(start.x - end.x) < 1
        ? `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(end.x)},${fmt(end.y)}`
        : `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(start.x)},${fmt(midY)} L ${fmt(end.x)},${fmt(midY)} L ${fmt(end.x)},${fmt(end.y)}`;
    return { d, labelPos: { x: (start.x + end.x) / 2, y: midY } };
  }

  // Corner elbow (horizontal -> vertical or vertical -> horizontal)
  const corner = isFromH ? { x: end.x, y: start.y } : { x: start.x, y: end.y };
  const d = `M ${fmt(start.x)},${fmt(start.y)} L ${fmt(corner.x)},${fmt(corner.y)} L ${fmt(end.x)},${fmt(end.y)}`;
  const seg1Len = Math.hypot(corner.x - start.x, corner.y - start.y);
  const seg2Len = Math.hypot(end.x - corner.x, end.y - corner.y);
  const labelPos =
    seg1Len >= seg2Len
      ? { x: (start.x + corner.x) / 2, y: (start.y + corner.y) / 2 }
      : { x: (corner.x + end.x) / 2, y: (corner.y + end.y) / 2 };
  return { d, labelPos };
}

function renderHeader(spec: DiagramSpec, width: number): string {
  const parts: string[] = [];
  const leftX = 48;

  if (spec.eyebrow) {
    parts.push(
      `<text x="${leftX}" y="58" class="font-mono" font-size="11" font-weight="600" letter-spacing="1.2" fill="${PALETTE.textSubtle}">${escapeXml(spec.eyebrow)}</text>`,
    );
  }
  const titleY = spec.eyebrow ? 84 : 76;
  parts.push(
    `<text x="${leftX}" y="${titleY}" class="font-display" font-size="25" font-weight="700" fill="${PALETTE.textPrimary}">${escapeXml(spec.title)}</text>`,
  );

  if (spec.subtitle) {
    const titleEst = estimateTextWidth(spec.title, 25);
    parts.push(
      `<text x="${leftX + titleEst + 18}" y="${titleY - 2}" class="font-mono" font-size="11.5" fill="${PALETTE.textMuted}">${escapeXml(spec.subtitle)}</text>`,
    );
  }

  // Legend pills aligned right-to-left
  const legend = spec.legend ?? [];
  if (legend.length > 0) {
    let cursorX = width - 48;
    const pillY = 58;
    const pillH = 26;
    for (let i = legend.length - 1; i >= 0; i--) {
      const item = legend[i]!;
      const c = SEMANTIC_COLORS[item.tone];
      const textW = estimateTextWidth(item.label, 11, true);
      const pillW = textW + 30;
      const px = cursorX - pillW;
      const dash = item.dashed ? ' stroke-dasharray="4 3"' : "";
      parts.push(
        `<rect x="${px}" y="${pillY}" width="${pillW}" height="${pillH}" rx="13" fill="${c.fill}" stroke="${c.border}" stroke-opacity="0.7" stroke-width="1"${dash}/>`,
      );
      parts.push(
        `<circle cx="${px + 13}" cy="${pillY + pillH / 2}" r="3.5" fill="${c.border}"/>`,
      );
      parts.push(
        `<text x="${px + 22}" y="${pillY + 17}" class="font-mono" font-size="10.5" fill="${c.text}">${escapeXml(item.label)}</text>`,
      );
      cursorX = px - 8;
    }
  }

  parts.push(
    `<line x1="48" y1="104" x2="${width - 48}" y2="104" stroke="${PALETTE.cardBorder}" stroke-width="1"/>`,
  );
  return parts.join("\n  ");
}

function renderGroup(g: DiagramGroup, slug: string): string {
  const c = SEMANTIC_COLORS[g.tone];
  const fill = g.style === "hatched" ? `url(#${escapeXml(slug)}-hatch-${g.tone})` : c.fill;
  const fillOpacity = g.style === "hatched" ? "0.95" : "0.65";
  const dash = g.style === "dashed" ? ' stroke-dasharray="6 4"' : "";
  const parts: string[] = [
    `<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="10" fill="${fill}" fill-opacity="${fillOpacity}" stroke="${c.border}" stroke-opacity="0.55" stroke-width="1.4"${dash}/>`,
  ];

  // Top-left header label inside group
  let hx = g.x + 14;
  const hy = g.y + 12;
  if (g.icon) {
    parts.push(renderIcon(g.icon, hx, hy + 2, 16, c.border));
    hx += 22;
  }
  if (g.eyebrow) {
    parts.push(
      `<text x="${hx}" y="${hy + 14}" class="font-mono" font-size="10" font-weight="600" letter-spacing="0.9" fill="${PALETTE.textSubtle}">${escapeXml(g.eyebrow)}</text>`,
    );
    hx += estimateTextWidth(g.eyebrow, 10, true) + Math.ceil(g.eyebrow.length * 1.1) + 14;
  }
  parts.push(
    `<text x="${hx}" y="${hy + 14}" class="font-display" font-size="14.5" font-weight="600" fill="${c.text}">${escapeXml(g.label)}</text>`,
  );

  if (g.badge) {
    const bw = estimateTextWidth(g.badge, 10, true) + 16;
    const bx = g.x + g.w - bw - 12;
    const by = g.y + 10;
    parts.push(
      `<rect x="${bx}" y="${by}" width="${bw}" height="20" rx="5" fill="${PALETTE.card}" stroke="${c.border}" stroke-opacity="0.55" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${bx + bw / 2}" y="${by + 13.5}" text-anchor="middle" class="font-mono" font-size="9.5" fill="${c.text}">${escapeXml(g.badge)}</text>`,
    );
  }

  return `<g data-group="${escapeXml(g.id)}">\n  ${parts.join("\n  ")}\n</g>`;
}

function renderNode(n: DiagramNode, slug: string): string {
  const c = SEMANTIC_COLORS[n.tone];
  const isPill = n.style === "pill";
  const rx = isPill ? Math.round(n.h / 2) : 10;
  const fill =
    n.style === "hatched"
      ? `url(#${escapeXml(slug)}-hatch-${n.tone})`
      : isPill
        ? c.fill
        : PALETTE.card;
  const dash = n.style === "dashed" ? ' stroke-dasharray="5 4"' : "";
  const parts: string[] = [
    `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${rx}" fill="${fill}" stroke="${c.border}" stroke-width="1.6"${dash}/>`,
  ];

  // Subtle top accent tint strip on standard cards
  if (!isPill && n.style !== "hatched") {
    parts.push(
      `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${rx}" fill="${c.fill}" fill-opacity="0.55" stroke="none"/>`,
    );
  }

  const center = n.align === "center" || isPill;
  const padX = 14;
  let contentTop = n.y + 14;
  let contentRight = n.x + n.w - padX;
  let contentLeft = n.x + padX;

  // Motif placement
  if (n.motif) {
    const mSize = n.motifSize ?? (n.h >= 150 ? 52 : 40);
    const pos = n.motifPosition ?? (center ? "top" : "right");
    if (pos === "top") {
      parts.push(renderIcon(n.motif, n.x + (n.w - mSize) / 2, contentTop, mSize, c.border));
      contentTop += mSize + 10;
    } else if (pos === "left") {
      parts.push(renderIcon(n.motif, contentLeft, n.y + (n.h - mSize) / 2, mSize, c.border));
      contentLeft += mSize + 12;
    } else {
      const mx = n.x + n.w - mSize - 14;
      const my = n.badge ? n.y + 34 : n.y + (n.rows?.length ? 16 : (n.h - mSize) / 2);
      parts.push(renderIcon(n.motif, mx, my, mSize, c.border));
      contentRight = mx - 10;
    }
  }

  // Optional badge in top-right corner
  if (n.badge) {
    const bw = estimateTextWidth(n.badge, 9.5, true) + 14;
    const bx = n.x + n.w - bw - 10;
    const by = n.y + 10;
    parts.push(
      `<rect x="${bx}" y="${by}" width="${bw}" height="18" rx="4" fill="${c.solidFill}" stroke="${c.border}" stroke-opacity="0.7" stroke-width="0.9"/>`,
    );
    parts.push(
      `<text x="${bx + bw / 2}" y="${by + 12.2}" text-anchor="middle" class="font-mono" font-size="9" font-weight="600" fill="${c.text}">${escapeXml(n.badge)}</text>`,
    );
  }

  const contentCenterX = (contentLeft + contentRight) / 2;
  const textAnchor = center ? "middle" : "start";
  const textX = center ? contentCenterX : contentLeft;

  if (n.eyebrow) {
    parts.push(
      `<text x="${textX}" y="${contentTop + 9}" text-anchor="${textAnchor}" class="font-mono" font-size="9.5" font-weight="600" letter-spacing="0.8" fill="${c.text}">${escapeXml(n.eyebrow)}</text>`,
    );
    contentTop += 15;
  }

  // Title line (with optional inline icon)
  if (n.icon && !center) {
    parts.push(renderIcon(n.icon, contentLeft, contentTop + 1, 18, c.border));
    parts.push(
      `<text x="${contentLeft + 25}" y="${contentTop + 15}" class="font-display" font-size="15" font-weight="700" fill="${PALETTE.textPrimary}">${escapeXml(n.title)}</text>`,
    );
  } else if (n.icon && center) {
    const titleW = estimateTextWidth(n.title, 15);
    const startX = contentCenterX - (titleW + 22) / 2;
    const cy = n.rows?.length || n.subtitle || n.subtitles?.length ? contentTop + 14 : n.y + n.h / 2 + 5;
    parts.push(renderIcon(n.icon, startX, cy - 14, 17, c.border));
    parts.push(
      `<text x="${startX + 23}" y="${cy}" class="font-display" font-size="15" font-weight="700" fill="${PALETTE.textPrimary}">${escapeXml(n.title)}</text>`,
    );
  } else {
    const ty =
      isPill && !n.subtitle && !n.eyebrow ? n.y + n.h / 2 + 5 : contentTop + 15;
    parts.push(
      `<text x="${textX}" y="${ty}" text-anchor="${textAnchor}" class="font-display" font-size="15" font-weight="700" fill="${PALETTE.textPrimary}">${escapeXml(n.title)}</text>`,
    );
  }
  contentTop += 24;

  // Subtitles
  const subs = [...(n.subtitle ? [n.subtitle] : []), ...(n.subtitles ?? [])];
  for (const sub of subs) {
    parts.push(
      `<text x="${textX}" y="${contentTop + 10}" text-anchor="${textAnchor}" class="font-mono" font-size="10.5" fill="${PALETTE.textMuted}">${escapeXml(sub)}</text>`,
    );
    contentTop += 15;
  }

  // Structured mini-rows with icons + mono tags (clamped safely inside node bounds)
  if (n.rows && n.rows.length > 0) {
    const bottomLimit = n.y + n.h - 8;
    const topLimit = n.y + 8;
    const maxAvailH = Math.max(20, bottomLimit - topLimit);
    const preferredPitch = 26;
    const rowCount = n.rows.length;
    const pitch = Math.min(preferredPitch, maxAvailH / rowCount);
    const rowH = Math.max(14, Math.min(21, pitch - 3));
    const totalRowsH = rowCount * pitch - (pitch - rowH);
    const rowStartY = Math.max(topLimit, Math.min(contentTop + 8, bottomLimit - totalRowsH));
    const rowW = n.motif && n.motifPosition !== "top" ? Math.max(100, contentRight - n.x - 12) : n.w - 24;

    for (let i = 0; i < rowCount; i++) {
      const row = n.rows[i]!;
      const rc = SEMANTIC_COLORS[row.tone ?? n.tone];
      const ry = rowStartY + i * pitch;
      const iconSize = Math.min(13.5, rowH - 4);
      parts.push(
        `<rect x="${n.x + 12}" y="${fmt(ry)}" width="${fmt(rowW)}" height="${fmt(rowH)}" rx="5" fill="${PALETTE.card}" fill-opacity="0.82" stroke="${rc.border}" stroke-opacity="0.38" stroke-width="0.9"/>`,
      );
      let rxCursor = n.x + 19;
      if (row.icon) {
        parts.push(renderIcon(row.icon, rxCursor, ry + (rowH - iconSize) / 2, iconSize, rc.border));
        rxCursor += iconSize + 5.5;
      }
      const textY = ry + rowH * 0.68;
      parts.push(
        `<text x="${rxCursor}" y="${fmt(textY)}" class="font-display" font-size="${rowH < 18 ? 10 : 11.5}" fill="${PALETTE.textPrimary}">${escapeXml(row.label)}</text>`,
      );
      if (row.mono) {
        parts.push(
          `<text x="${fmt(n.x + 12 + rowW - 8)}" y="${fmt(textY)}" text-anchor="end" class="font-mono" font-size="${rowH < 18 ? 8.5 : 9.5}" fill="${rc.text}">${escapeXml(row.mono)}</text>`,
        );
      }
    }
  }

  return `<g data-node="${escapeXml(n.id)}">\n  ${parts.join("\n  ")}\n</g>`;
}

function renderTray(t: DiagramTray): string {
  const tone = t.tone ?? "slate";
  const c = SEMANTIC_COLORS[tone];
  const parts: string[] = [
    `<rect x="${t.x}" y="${t.y}" width="${t.w}" height="${t.h}" rx="10" fill="${c.fill}" stroke="${c.border}" stroke-opacity="0.5" stroke-width="1.2" stroke-dasharray="5 3"/>`,
  ];

  let startX = t.x + 16;
  if (t.label) {
    parts.push(
      `<text x="${startX}" y="${t.y + t.h / 2 + 4}" class="font-mono" font-size="10.5" font-weight="600" letter-spacing="0.8" fill="${PALETTE.textMuted}">${escapeXml(t.label)}</text>`,
    );
    startX += estimateTextWidth(t.label, 10.5, true) + 20;
  }

  const count = Math.max(1, t.items.length);
  const availW = Math.max(20, t.x + t.w - 16 - startX);
  const slotW = Math.min(140, availW / count);
  const totalSlotsW = slotW * count;
  const offsetX = startX + Math.max(0, (availW - totalSlotsW) / 2);

  for (let i = 0; i < t.items.length; i++) {
    const item = t.items[i]!;
    const ic = SEMANTIC_COLORS[item.tone ?? tone];
    const cx = offsetX + i * slotW + slotW / 2;
    const chipSize = Math.min(item.label ? 38 : 42, Math.max(24, slotW - 8));
    const iconSize = Math.min(22, chipSize - 10);
    const chipY = item.label ? t.y + (t.h - chipSize - 16) / 2 : t.y + (t.h - chipSize) / 2;

    parts.push(
      `<rect x="${fmt(cx - chipSize / 2)}" y="${fmt(chipY)}" width="${fmt(chipSize)}" height="${fmt(chipSize)}" rx="9" fill="${PALETTE.card}" stroke="${ic.border}" stroke-opacity="0.7" stroke-width="1.2"/>`,
    );
    parts.push(
      renderIcon(
        item.icon,
        cx - iconSize / 2,
        chipY + (chipSize - iconSize) / 2,
        iconSize,
        ic.border,
      ),
    );
    if (item.label) {
      parts.push(
        `<text x="${fmt(cx)}" y="${fmt(chipY + chipSize + 13)}" text-anchor="middle" class="font-mono" font-size="10" fill="${ic.text}">${escapeXml(item.label)}</text>`,
      );
    }
  }

  return `<g${t.id ? ` data-tray="${escapeXml(t.id)}"` : ""}>\n  ${parts.join("\n  ")}\n</g>`;
}

function renderNote(note: DiagramNote): string {
  const tone = note.tone ?? "amber";
  const c = SEMANTIC_COLORS[tone];
  const { w, h } = getNoteRect(note);
  const parts: string[] = [
    `<rect x="${note.x}" y="${note.y}" width="${w}" height="${h}" rx="8" fill="${c.fill}" stroke="${c.border}" stroke-opacity="0.65" stroke-width="1.2" stroke-dasharray="4 3"/>`,
  ];

  let tx = note.x + 12;
  if (note.icon) {
    parts.push(renderIcon(note.icon, tx, note.y + 12, 16, c.border));
    tx += 23;
  }

  if (note.title) {
    parts.push(
      `<text x="${tx}" y="${note.y + 23}" class="font-display" font-size="13" font-weight="700" fill="${c.text}">${escapeXml(note.title)}</text>`,
    );
    parts.push(
      `<text x="${tx}" y="${note.y + 42}" class="font-display" font-size="11.5" fill="${PALETTE.textPrimary}">${escapeXml(note.text)}</text>`,
    );
  } else {
    parts.push(
      `<text x="${tx}" y="${note.y + h / 2 + 4}" class="font-display" font-size="11.5" fill="${PALETTE.textPrimary}">${escapeXml(note.text)}</text>`,
    );
  }

  if (note.mono) {
    parts.push(
      `<text x="${note.x + w - 10}" y="${note.y + 20}" text-anchor="end" class="font-mono" font-size="9.5" fill="${c.text}">${escapeXml(note.mono)}</text>`,
    );
  }

  return `<g data-note="true">\n  ${parts.join("\n  ")}\n</g>`;
}

export function renderGridDiagram(
  spec: DiagramSpec,
  opts: { excalifontBase64?: string } = {},
): string {
  const { width, height } = validateDiagramSpec(spec);
  const excalifontBase64 = opts.excalifontBase64 ?? loadExcalifontBase64();
  const safeSlug = escapeXml(spec.slug);
  const titleId = `${safeSlug}-title`;
  const safeTitle = escapeXml(spec.title);

  // Lookup table for edge endpoints (groups, nodes, trays)
  const rects = new Map<string, Rect>();
  for (const g of spec.groups ?? []) rects.set(g.id, g);
  for (const n of spec.nodes ?? []) rects.set(n.id, n);
  for (const t of spec.trays ?? []) {
    if (t.id) rects.set(t.id, t);
  }

  const edgePaths: string[] = [];
  const edgeLabels: string[] = [];

  for (const edge of spec.edges ?? []) {
    const fromRect = rects.get(edge.from)!;
    const toRect = rects.get(edge.to)!;
    const { d, labelPos } = buildEdgePath(edge, fromRect, toRect);
    const stroke = edge.tone ? SEMANTIC_COLORS[edge.tone].border : PALETTE.arrow;
    const markerId = `${safeSlug}-arrow-${edge.tone ?? "default"}`;
    const arrow = edge.arrow ?? "end";
    const markerEnd = arrow === "end" || arrow === "both" ? ` marker-end="url(#${markerId})"` : "";
    const markerStart = arrow === "both" ? ` marker-start="url(#${markerId})"` : "";
    const dash = edge.style === "dashed" ? ' stroke-dasharray="5 4"' : "";

    edgePaths.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"${dash}${markerStart}${markerEnd}/>`,
    );

    if (edge.label) {
      const labelW = estimateTextWidth(edge.label, 10.5, true) + 16;
      const labelH = 20;
      const lx = labelPos.x - labelW / 2;
      const ly = labelPos.y - labelH / 2;
      const labelColor = edge.tone ? SEMANTIC_COLORS[edge.tone].text : PALETTE.textPrimary;
      const borderColor = edge.tone ? SEMANTIC_COLORS[edge.tone].border : PALETTE.labelBorder;
      edgeLabels.push(
        `<g><rect x="${fmt(lx)}" y="${fmt(ly)}" width="${fmt(labelW)}" height="${labelH}" rx="10" fill="${PALETTE.labelBg}" stroke="${borderColor}" stroke-opacity="0.7" stroke-width="1"/>` +
          `<text x="${fmt(labelPos.x)}" y="${fmt(labelPos.y + 3.5)}" text-anchor="middle" class="font-mono" font-size="10" fill="${labelColor}">${escapeXml(edge.label)}</text></g>`,
      );
    }
  }

  const layers = [
    buildDefs(excalifontBase64, spec.slug),
    `<!-- Outer matte grid canvas -->`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${PALETTE.canvas}"/>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#${safeSlug}-grid)"/>`,
    `<!-- Inner rounded landscape card -->`,
    `<rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="12" fill="${PALETTE.card}" stroke="${PALETTE.cardBorder}" stroke-width="1.5"/>`,
    renderHeader(spec, width),
    ...(spec.groups ?? []).map((g) => renderGroup(g, spec.slug)),
    ...edgePaths,
    ...(spec.nodes ?? []).map((n) => renderNode(n, spec.slug)),
    ...(spec.trays ?? []).map((t) => renderTray(t)),
    ...edgeLabels,
    ...(spec.notes ?? []).map((note) => renderNote(note)),
  ];

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="${titleId}">
<title id="${titleId}">${safeTitle}</title>
<desc>Architecture diagram for ${safeTitle} (rkb-chatbot).</desc>
${layers.join("\n")}
</svg>`;
}
