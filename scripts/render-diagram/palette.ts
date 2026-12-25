/**
 * Semantic dark-grid visual tokens for RKB workstation SVG diagrams (Q1–Q13).
 * Zero external dependencies, 100% offline.
 */

export const PALETTE = {
  canvas: "#070707",
  gridLine: "#161616",
  gridCross: "#242424",
  card: "#121212",
  cardBorder: "#262626",
  textPrimary: "#F4F4F5",
  textMuted: "#A1A1AA",
  textSubtle: "#71717A",
  arrow: "#A1A1AA",
  labelBg: "#121212",
  labelBorder: "#2E2E32",
} as const;

export const SEMANTIC_COLORS = {
  blue: {
    border: "#60A5FA",
    fill: "rgba(59,130,246,0.12)",
    text: "#93C5FD",
    solidFill: "#172554",
  },
  emerald: {
    border: "#34D399",
    fill: "rgba(16,185,129,0.12)",
    text: "#6EE7B7",
    solidFill: "#064E3B",
  },
  amber: {
    border: "#FBBF24",
    fill: "rgba(245,158,11,0.12)",
    text: "#FDE68A",
    solidFill: "#451A03",
  },
  purple: {
    border: "#C084FC",
    fill: "rgba(168,85,247,0.12)",
    text: "#E9D5FF",
    solidFill: "#3B0764",
  },
  rose: {
    border: "#FB7185",
    fill: "rgba(244,63,94,0.12)",
    text: "#FECDD3",
    solidFill: "#4C0519",
  },
  slate: {
    border: "#71717A",
    fill: "rgba(113,113,122,0.10)",
    text: "#D4D4D8",
    solidFill: "#18181B",
  },
} as const;

export type SemanticTone = keyof typeof SEMANTIC_COLORS;

export const FONTS = {
  display: "'Excalifont', 'Virgil', cursive, sans-serif",
  mono: "ui-monospace, 'JetBrains Mono', Menlo, Monaco, Consolas, monospace",
} as const;
