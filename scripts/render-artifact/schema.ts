export type EvalBadgeTone = "success" | "warning" | "secondary" | "primary" | "muted";

export interface EvalBadge {
  readonly label: string;
  readonly tone?: EvalBadgeTone;
}

export interface EvalKpi {
  readonly label: string;
  readonly value: string;
  readonly accent?: string;
  readonly accentTone?: EvalBadgeTone;
  readonly subtext: string;
}

export interface EvalRow {
  readonly suite: string;
  readonly detail: string;
  readonly mode: "offline" | "live";
  readonly score: string;
  readonly ratio?: number;
  readonly statusLabel: string;
  readonly statusTone?: EvalBadgeTone;
}

export interface EvalPanel {
  readonly title: string;
  readonly metaBadge?: string;
  readonly rows: readonly EvalRow[];
}

export interface EvalArtifactManifest {
  readonly title: string;
  readonly subtitle: string;
  readonly badges: readonly EvalBadge[];
  readonly commit: string;
  readonly runtimeBadge?: string;
  readonly capturedDate: string;
  readonly kpis: readonly EvalKpi[];
  readonly panels: readonly EvalPanel[];
  readonly footerLeft: string;
  readonly footerRight: string;
}

export interface PromptfooSummary {
  readonly successes: number;
  readonly failures: number;
  readonly errors: number;
  readonly total: number;
}

export interface Stage1Summary {
  readonly passed: number;
  readonly failed: number;
  readonly errors: number;
  readonly total: number;
}

const VALID_TONES = new Set<string>(["success", "warning", "secondary", "primary", "muted"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(obj: Record<string, unknown>, key: string, context: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${context}: missing or empty string field "${key}"`);
  }
  return value;
}

function optionalTone(
  obj: Record<string, unknown>,
  key: string,
  context: string,
): EvalBadgeTone | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !VALID_TONES.has(value)) {
    throw new Error(
      `${context}: invalid tone "${String(value)}" for "${key}" (expected success|warning|secondary|primary|muted)`,
    );
  }
  return value as EvalBadgeTone;
}

function requireNonNegativeInt(obj: Record<string, unknown>, key: string, context: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isInteger(value) || Number.isNaN(value)) {
    throw new Error(`${context}: missing or non-integer field "${key}"`);
  }
  if (value < 0) {
    throw new Error(`${context}: field "${key}" must be non-negative`);
  }
  return value;
}

/**
 * Parse a Promptfoo JSON output payload into counts.
 *
 * Reads `results.stats` directly when present because Promptfoo populates
 * `item.error` on assertion failures even when `stats.errors === 0`. When
 * `results.stats` is absent, classifies items using `failureReason`:
 * - `0` (or `success: true`): success
 * - `1` (`ASSERT`): assertion failure
 * - `2` (`ERROR`): runner/provider error
 */
export function parsePromptfooSummary(raw: unknown): PromptfooSummary {
  if (!isRecord(raw)) {
    throw new Error("Promptfoo summary must be a JSON object");
  }
  const resultsContainer = raw.results;
  if (!isRecord(resultsContainer)) {
    throw new Error('Promptfoo summary is missing "results" object');
  }

  if (isRecord(resultsContainer.stats)) {
    const stats = resultsContainer.stats;
    const successes = requireNonNegativeInt(stats, "successes", "results.stats");
    const failures = requireNonNegativeInt(stats, "failures", "results.stats");
    const errors = requireNonNegativeInt(stats, "errors", "results.stats");
    return {
      successes,
      failures,
      errors,
      total: successes + failures + errors,
    };
  }

  const items = resultsContainer.results;
  if (!Array.isArray(items)) {
    throw new Error('Promptfoo summary must contain "results.stats" or "results.results" array');
  }

  let successes = 0;
  let failures = 0;
  let errors = 0;

  for (const item of items) {
    if (!isRecord(item)) {
      throw new Error("Promptfoo result entry must be an object");
    }
    if (item.success === true) {
      successes += 1;
    } else if (item.failureReason === 2) {
      errors += 1;
    } else if (item.failureReason === 1) {
      failures += 1;
    } else if (item.failureReason === 0 && item.success === false) {
      failures += 1;
    } else {
      failures += 1;
    }
  }

  return {
    successes,
    failures,
    errors,
    total: successes + failures + errors,
  };
}

export function parseStage1Summary(raw: unknown): Stage1Summary {
  if (!isRecord(raw)) {
    throw new Error("Stage 1 summary must be a JSON object");
  }
  const passed = requireNonNegativeInt(raw, "passed", "Stage1Summary");
  const failed = requireNonNegativeInt(raw, "failed", "Stage1Summary");
  const errors = requireNonNegativeInt(raw, "errors", "Stage1Summary");
  const total =
    raw.total === undefined
      ? passed + failed + errors
      : requireNonNegativeInt(raw, "total", "Stage1Summary");
  return { passed, failed, errors, total };
}

function validateBadge(raw: unknown, idx: number): EvalBadge {
  if (!isRecord(raw)) {
    throw new Error(`badges[${idx}] must be an object`);
  }
  return {
    label: requireNonEmptyString(raw, "label", `badges[${idx}]`),
    tone: optionalTone(raw, "tone", `badges[${idx}]`),
  };
}

function validateKpi(raw: unknown, idx: number): EvalKpi {
  if (!isRecord(raw)) {
    throw new Error(`kpis[${idx}] must be an object`);
  }
  const context = `kpis[${idx}]`;
  const accent =
    raw.accent === undefined ? undefined : requireNonEmptyString(raw, "accent", context);
  return {
    label: requireNonEmptyString(raw, "label", context),
    value: requireNonEmptyString(raw, "value", context),
    accent,
    accentTone: optionalTone(raw, "accentTone", context),
    subtext: requireNonEmptyString(raw, "subtext", context),
  };
}

function validateRow(raw: unknown, panelIdx: number, rowIdx: number): EvalRow {
  const context = `panels[${panelIdx}].rows[${rowIdx}]`;
  if (!isRecord(raw)) {
    throw new Error(`${context} must be an object`);
  }
  const mode = raw.mode;
  if (mode !== "offline" && mode !== "live") {
    throw new Error(`${context}: invalid mode "${String(mode)}" (expected "offline" or "live")`);
  }
  let ratio: number | undefined;
  if (raw.ratio !== undefined) {
    if (
      typeof raw.ratio !== "number" ||
      Number.isNaN(raw.ratio) ||
      raw.ratio < 0 ||
      raw.ratio > 1
    ) {
      throw new Error(`${context}: ratio must be a number between 0 and 1`);
    }
    ratio = raw.ratio;
  }
  return {
    suite: requireNonEmptyString(raw, "suite", context),
    detail: requireNonEmptyString(raw, "detail", context),
    mode,
    score: requireNonEmptyString(raw, "score", context),
    ratio,
    statusLabel: requireNonEmptyString(raw, "statusLabel", context),
    statusTone: optionalTone(raw, "statusTone", context),
  };
}

function validatePanel(raw: unknown, idx: number): EvalPanel {
  const context = `panels[${idx}]`;
  if (!isRecord(raw)) {
    throw new Error(`${context} must be an object`);
  }
  if (!Array.isArray(raw.rows) || raw.rows.length === 0) {
    throw new Error(`${context}: "rows" must be a non-empty array`);
  }
  const metaBadge =
    raw.metaBadge === undefined ? undefined : requireNonEmptyString(raw, "metaBadge", context);
  return {
    title: requireNonEmptyString(raw, "title", context),
    metaBadge,
    rows: raw.rows.map((row, rowIdx) => validateRow(row, idx, rowIdx)),
  };
}

export function validateManifest(raw: unknown): EvalArtifactManifest {
  if (!isRecord(raw)) {
    throw new Error("Manifest must be a JSON object");
  }
  if (!Array.isArray(raw.badges)) {
    throw new Error('Manifest: "badges" must be an array');
  }
  if (!Array.isArray(raw.kpis) || raw.kpis.length === 0) {
    throw new Error('Manifest: "kpis" must be a non-empty array');
  }
  if (!Array.isArray(raw.panels) || raw.panels.length === 0) {
    throw new Error('Manifest: "panels" must be a non-empty array');
  }

  const runtimeBadge =
    raw.runtimeBadge === undefined
      ? undefined
      : requireNonEmptyString(raw, "runtimeBadge", "Manifest");

  return {
    title: requireNonEmptyString(raw, "title", "Manifest"),
    subtitle: requireNonEmptyString(raw, "subtitle", "Manifest"),
    badges: raw.badges.map((badge, idx) => validateBadge(badge, idx)),
    commit: requireNonEmptyString(raw, "commit", "Manifest"),
    runtimeBadge,
    capturedDate: requireNonEmptyString(raw, "capturedDate", "Manifest"),
    kpis: raw.kpis.map((kpi, idx) => validateKpi(kpi, idx)),
    panels: raw.panels.map((panel, idx) => validatePanel(panel, idx)),
    footerLeft: requireNonEmptyString(raw, "footerLeft", "Manifest"),
    footerRight: requireNonEmptyString(raw, "footerRight", "Manifest"),
  };
}
