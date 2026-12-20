export type QaStepStatus = "PASS" | "FAIL" | "SKIP";

export interface QaStepResult {
  id: string;
  name: string;
  status: QaStepStatus;
  latencyMs: number;
  detail?: string;
  error?: string;
}

export interface QaTraceReply {
  readonly id: number;
  readonly text: string;
  readonly buttons?: readonly string[];
  readonly hasMedia?: boolean;
}

export interface QaTraceEvent {
  readonly runId: string;
  readonly timestampIso: string;
  readonly stepId: string;
  readonly action: string;
  readonly reply?: QaTraceReply;
  readonly latencyMs: number;
  readonly errorCode?: string;
  readonly stack?: string;
  readonly cause?: string;
}

export interface QaErrorSummary {
  readonly stepId: string;
  readonly code: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: string;
}

export interface QaLiveReport {
  runId: string;
  timestampIso: string;
  overallStatus: "PASS" | "FAIL";
  botUsername: string;
  parsedQrisAmountIdr?: number;
  telegramPdfBytes?: number;
  gmailPdfBytes?: number;
  steps: QaStepResult[];
  errors: QaErrorSummary[];
}

/**
 * Redact known secret values and OAuth access_token patterns from logs/reports.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  const uniqueSecrets = [...new Set(secrets.filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of uniqueSecrets) {
    out = out.replaceAll(secret, "[REDACTED]");
  }
  out = out.replace(/([\"']?access_token[\"']?\s*[=:]\s*[\"']?)[^\s\"'&,}]+/gi, "$1[REDACTED]");
  return out;
}

/**
 * Serialize a QaLiveReport to pretty JSON with all secrets redacted.
 * Strips any attached `events` stream so report.json stays concise.
 */
export function formatJsonReport(
  report: QaLiveReport & { events?: unknown },
  secrets: readonly string[] = [],
): string {
  const { events: _events, ...rest } = report;
  return redactSecrets(JSON.stringify(rest, null, 2), secrets);
}

function sanitizeCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").trim();
}

/**
 * Render a QaLiveReport as a Markdown summary + step table with all secrets redacted.
 */
export function formatMarkdownReport(
  report: QaLiveReport,
  secrets: readonly string[] = [],
): string {
  const lines: string[] = [
    `# QA Live Report (${report.overallStatus})`,
    "",
    `- **Run ID**: ${report.runId}`,
    `- **Bot**: @${report.botUsername}`,
    `- **Timestamp**: ${report.timestampIso}`,
  ];

  if (report.parsedQrisAmountIdr !== undefined) {
    lines.push(`- **Parsed QRIS Amount (IDR)**: ${report.parsedQrisAmountIdr}`);
  }
  if (report.telegramPdfBytes !== undefined) {
    lines.push(`- **Telegram PDF Bytes**: ${report.telegramPdfBytes}`);
  }
  if (report.gmailPdfBytes !== undefined) {
    lines.push(`- **Gmail PDF Bytes**: ${report.gmailPdfBytes}`);
  }

  lines.push(
    "",
    "| Step ID | Name | Status | Latency (ms) | Detail / Error |",
    "| :--- | :--- | :--- | ---: | :--- |",
  );

  for (const step of report.steps) {
    const info = step.error ?? step.detail ?? "";
    lines.push(
      `| ${step.id} | ${sanitizeCell(step.name)} | ${step.status} | ${step.latencyMs} | ${sanitizeCell(info)} |`,
    );
  }

  if (report.errors.length > 0) {
    lines.push("", "## Errors", "");
    for (const err of report.errors) {
      lines.push(`- **${err.stepId}** (\`${err.code}\`): ${sanitizeCell(err.message)}`);
    }
  }

  return redactSecrets(lines.join("\n"), secrets);
}
