import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  formatJsonReport,
  formatMarkdownReport,
  type QaLiveReport,
  type QaTraceEvent,
  redactSecrets,
} from "./report";

export interface PersistArtifactsParams {
  baseDir: string;
  report: QaLiveReport;
  events: readonly QaTraceEvent[];
  secrets: readonly string[];
}

function formatTimestampCompact(timestampIso: string): string {
  return timestampIso.replace(/\.\d+Z$/, "Z").replace(/[:-]/g, "");
}

/**
 * Persist redacted report.json, report.md, and events.jsonl into
 * `<baseDir>/<YYYYMMDDTHHMMSSZ>-<runId>/` and return the created directory path.
 */
export async function persistRunArtifacts(params: PersistArtifactsParams): Promise<string> {
  const { baseDir, report, events, secrets } = params;
  const folderName = `${formatTimestampCompact(report.timestampIso)}-${report.runId}`;
  const runDir = path.join(baseDir, folderName);

  await mkdir(runDir, { recursive: true });

  const jsonContent = formatJsonReport(report, secrets);
  const mdContent = formatMarkdownReport(report, secrets);
  const jsonlLines = events.map((ev) => redactSecrets(JSON.stringify(ev), secrets));
  const jsonlContent = jsonlLines.length > 0 ? `${jsonlLines.join("\n")}\n` : "";

  await Promise.all([
    writeFile(path.join(runDir, "report.json"), jsonContent, "utf8"),
    writeFile(path.join(runDir, "report.md"), mdContent, "utf8"),
    writeFile(path.join(runDir, "events.jsonl"), jsonlContent, "utf8"),
  ]);

  return runDir;
}
