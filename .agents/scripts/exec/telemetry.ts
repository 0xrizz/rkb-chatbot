import * as fs from "node:fs";
import * as path from "node:path";
import { CliCodedError, type CliEnvelope, ERROR_CODES, okEnvelope } from "../sdd/lib/envelope.ts";

export type RedFailureMarker = "AssertionError" | "FAILED" | "NON_ZERO_TEST_EXIT";

export interface RedEvidenceEntry {
  readonly line_number: number;
  readonly timestamp: string;
  readonly ticket_id?: string;
  readonly tool_name?: string;
  readonly command?: string;
  readonly exit_code?: number;
  readonly failure_marker: RedFailureMarker;
  readonly excerpt: string;
}

export interface TelemetrySummaryData {
  readonly file: string;
  readonly ticket_id?: string;
  readonly lines_scanned: number;
  readonly malformed_lines: number;
  readonly peak_rss_mb: number;
  readonly red_evidence: readonly RedEvidenceEntry[];
}

const MAX_RED_MATCHES = 100;
const MAX_EXCERPT_CHARS = 240;
const RSS_SAMPLE_INTERVAL_LINES = 250;

const EXECUTION_TOOL_NAMES = new Set(["run_command", "bash", "exec", "test"]);
const IGNORED_TOOL_NAMES = new Set(["read_file", "view_file", "grep_search", "write_file"]);

const TEST_RUNNER_PATTERN =
  /\b(?:bun\s+test|pytest|uv\s+run\s+pytest|test-redis-lua\.sh|zerog\s+test|mise\s+run\s+test)\b/;
const ASSERTION_ERROR_PATTERN = /\bAssertionError\b/;
const FAILED_PATTERN = /\bFAILED\b|\bFAIL\s+\S+|\(fail\)/;

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractExcerpt(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_EXCERPT_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_EXCERPT_CHARS - 3)}...`;
}

function matchesTicketFilter(record: Record<string, unknown>, ticketId: string): boolean {
  const directTicket = asString(record.ticket_id);
  if (directTicket !== undefined) {
    return directTicket === ticketId;
  }

  const command = asString(record.command);
  if (command?.includes(ticketId)) {
    return true;
  }

  const meta = record.metadata;
  if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
    const metaObj = meta as Record<string, unknown>;
    if (asString(metaObj.ticket_id) === ticketId) {
      return true;
    }
    if (asString(metaObj.ticket)?.includes(ticketId)) {
      return true;
    }
  }

  return false;
}

function isExecutionRecord(record: Record<string, unknown>): boolean {
  const toolName = asString(record.tool_name);
  if (toolName && IGNORED_TOOL_NAMES.has(toolName)) {
    return false;
  }

  const recordType = asString(record.type) ?? asString(record.event);
  if (recordType === "tool_result" && toolName && EXECUTION_TOOL_NAMES.has(toolName)) {
    return true;
  }

  if (typeof record.exit_code === "number" && Number.isFinite(record.exit_code)) {
    return true;
  }

  return false;
}

function evaluateRedRecord(
  record: Record<string, unknown>,
  lineNumber: number,
  ticketFilter?: string,
): RedEvidenceEntry | null {
  if (!isExecutionRecord(record)) {
    return null;
  }

  if (ticketFilter && !matchesTicketFilter(record, ticketFilter)) {
    return null;
  }

  const command = asString(record.command);
  const exitCode = asNumber(record.exit_code);
  const stderr = asString(record.stderr) ?? "";
  const stdout = asString(record.stdout) ?? "";
  const output = asString(record.output) ?? "";
  const combined = [stderr, stdout, output].filter((s) => s.length > 0).join("\n");

  let marker: RedFailureMarker | undefined;
  if (exitCode !== undefined && exitCode !== 0 && command && TEST_RUNNER_PATTERN.test(command)) {
    marker = "NON_ZERO_TEST_EXIT";
  } else if (ASSERTION_ERROR_PATTERN.test(combined)) {
    marker = "AssertionError";
  } else if (FAILED_PATTERN.test(combined)) {
    marker = "FAILED";
  }

  if (!marker) {
    return null;
  }

  const excerptSource = combined || command || `exit_code=${exitCode ?? "unknown"}`;

  return {
    line_number: lineNumber,
    timestamp: asString(record.timestamp) ?? "",
    ...(asString(record.ticket_id) ? { ticket_id: asString(record.ticket_id) } : {}),
    ...(asString(record.tool_name) ? { tool_name: asString(record.tool_name) } : {}),
    ...(command ? { command } : {}),
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    failure_marker: marker,
    excerpt: extractExcerpt(excerptSource),
  };
}

export function resolveTelemetryFile(repoRoot: string, explicitFile?: string): string {
  if (explicitFile) {
    return path.isAbsolute(explicitFile) ? explicitFile : path.resolve(repoRoot, explicitFile);
  }

  const envFile = process.env.EXEC_TELEMETRY_FILE?.trim();
  if (envFile) {
    return path.isAbsolute(envFile) ? envFile : path.resolve(repoRoot, envFile);
  }

  const candidates = [
    path.join(repoRoot, ".agents", "telemetry", "transcript.jsonl"),
    path.join(repoRoot, "transcript.jsonl"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new CliCodedError(
    ERROR_CODES.E_USAGE,
    "No --file provided and no default transcript.jsonl found",
    { exitCode: 2 },
  );
}

export async function streamTelemetryFile(
  filePath: string,
  ticketFilter?: string,
): Promise<TelemetrySummaryData> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new CliCodedError(
      "ERR_TELEMETRY_FILE_UNREADABLE",
      `Cannot access telemetry file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, exitCode: 1 },
    );
  }

  if (!stat.isFile()) {
    throw new CliCodedError(
      "ERR_TELEMETRY_FILE_UNREADABLE",
      `Telemetry path is not a regular file: ${filePath}`,
      { path: filePath, exitCode: 1 },
    );
  }

  let linesScanned = 0;
  let malformedLines = 0;
  const redEvidence: RedEvidenceEntry[] = [];
  let maxRssBytes = process.memoryUsage().rss;

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) {
      return;
    }
    linesScanned += 1;
    if (linesScanned % RSS_SAMPLE_INTERVAL_LINES === 0) {
      if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
        Bun.gc(true);
      }
      const rss = process.memoryUsage().rss;
      if (rss > maxRssBytes) {
        maxRssBytes = rss;
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      return;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      malformedLines += 1;
      return;
    }

    if (redEvidence.length < MAX_RED_MATCHES) {
      const entry = evaluateRedRecord(
        parsed as Record<string, unknown>,
        linesScanned,
        ticketFilter,
      );
      if (entry) {
        redEvidence.push(entry);
      }
    }
  };

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let remainder = "";

  try {
    const reader = Bun.file(filePath).stream().getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        remainder += decoder.decode(value, { stream: true });
        let startIdx = 0;
        let nlIdx = remainder.indexOf("\n", startIdx);
        while (nlIdx !== -1) {
          processLine(remainder.slice(startIdx, nlIdx));
          startIdx = nlIdx + 1;
          nlIdx = remainder.indexOf("\n", startIdx);
        }
        remainder = startIdx > 0 ? remainder.slice(startIdx) : remainder;
      }
      remainder += decoder.decode();
      if (remainder.length > 0) {
        processLine(remainder);
        remainder = "";
      }
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    if (err instanceof CliCodedError) {
      throw err;
    }
    throw new CliCodedError(
      "ERR_TELEMETRY_FILE_UNREADABLE",
      `Failed streaming telemetry file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, exitCode: 1 },
    );
  }

  const finalRss = process.memoryUsage().rss;
  if (finalRss > maxRssBytes) {
    maxRssBytes = finalRss;
  }

  const peakRssMb = Number((maxRssBytes / (1024 * 1024)).toFixed(2));

  return {
    file: filePath,
    ...(ticketFilter ? { ticket_id: ticketFilter } : {}),
    lines_scanned: linesScanned,
    malformed_lines: malformedLines,
    peak_rss_mb: peakRssMb,
    red_evidence: redEvidence,
  };
}

export async function handleTelemetrySubcommand(
  args: readonly string[],
  repoRoot: string,
): Promise<CliEnvelope<TelemetrySummaryData>> {
  let explicitFile: string | undefined;
  let ticketId: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--file") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --file", { exitCode: 2 });
      }
      explicitFile = next;
      i += 1;
    } else if (token.startsWith("--file=")) {
      explicitFile = token.slice("--file=".length);
      if (!explicitFile) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --file", { exitCode: 2 });
      }
    } else if (token === "--ticket") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --ticket", { exitCode: 2 });
      }
      ticketId = next;
      i += 1;
    } else if (token.startsWith("--ticket=")) {
      ticketId = token.slice("--ticket=".length);
      if (!ticketId) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --ticket", { exitCode: 2 });
      }
    } else {
      throw new CliCodedError(ERROR_CODES.E_USAGE, `Unknown argument for telemetry: ${token}`, {
        exitCode: 2,
      });
    }
  }

  const resolvedFile = resolveTelemetryFile(repoRoot, explicitFile);
  const data = await streamTelemetryFile(resolvedFile, ticketId);
  return okEnvelope("exec telemetry", data);
}
