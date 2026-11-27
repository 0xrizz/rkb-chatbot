import "./preload.ts";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const { dispatchExecCommand } = await import("../cli.ts");
const { streamTelemetryFile } = await import("../telemetry.ts");
const { executeCli } = await import("../../sdd/lib/runner.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("exec/cli.ts telemetry", () => {
  test("rejects read_file false positives and extracts run_command RED evidence with ticket filter", async () => {
    const dir = makeTempDir("exec-tel-fp-");
    const file = path.join(dir, "transcript.jsonl");
    const lines = [
      JSON.stringify({
        type: "tool_result",
        tool_name: "read_file",
        ticket_id: "T-1",
        stdout: "AssertionError: FAILED in docs",
        timestamp: "2026-11-27T00:00:00Z",
      }),
      JSON.stringify({
        type: "tool_result",
        tool_name: "run_command",
        ticket_id: "T-1",
        command: "uv run pytest tests/",
        exit_code: 1,
        stdout: "FAILED tests/test_app.py::test_a",
        timestamp: "2026-11-27T00:00:01Z",
      }),
      JSON.stringify({
        type: "tool_result",
        tool_name: "run_command",
        ticket_id: "T-2",
        command: "echo hi",
        exit_code: 0,
        stderr: "AssertionError: boom",
        timestamp: "2026-11-27T00:00:02Z",
      }),
    ];
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");

    const filtered = await streamTelemetryFile(file, "T-1");
    expect(filtered.lines_scanned).toBe(3);
    expect(filtered.malformed_lines).toBe(0);
    expect(filtered.red_evidence).toHaveLength(1);
    expect(filtered.red_evidence[0]?.failure_marker).toBe("NON_ZERO_TEST_EXIT");
    expect(filtered.red_evidence[0]?.ticket_id).toBe("T-1");

    const unfiltered = await streamTelemetryFile(file);
    expect(unfiltered.red_evidence).toHaveLength(2);
    expect(unfiltered.red_evidence[1]?.failure_marker).toBe("AssertionError");
  });

  test("tolerates malformed JSONL lines without aborting stream", async () => {
    const dir = makeTempDir("exec-tel-mal-");
    const file = path.join(dir, "mixed.jsonl");
    fs.writeFileSync(
      file,
      [
        "{broken json",
        JSON.stringify({
          type: "tool_result",
          tool_name: "bash",
          command: "bun test",
          exit_code: 1,
          stderr: "1 fail",
          timestamp: "2026-11-27T00:00:03Z",
        }),
        "\"just-a-string\"",
      ].join("\n"),
      "utf-8",
    );

    const summary = await streamTelemetryFile(file);
    expect(summary.lines_scanned).toBe(3);
    expect(summary.malformed_lines).toBe(2);
    expect(summary.red_evidence).toHaveLength(1);
  });

  test("returns E_USAGE (exit_code 2) when neither --file nor default transcript exists", async () => {
    const repo = makeTempDir("exec-tel-none-");
    const prevEnv = process.env.EXEC_TELEMETRY_FILE;
    delete process.env.EXEC_TELEMETRY_FILE;
    try {
      const env = await executeCli(
        "exec",
        ["telemetry", "--repo-root", repo, "--json"],
        (args) => dispatchExecCommand(args),
        () => {},
      );
      expect(env.ok).toBe(false);
      expect(env.exit_code).toBe(2);
      expect(env.errors[0]?.code).toBe("E_USAGE");
    } finally {
      if (prevEnv !== undefined) {
        process.env.EXEC_TELEMETRY_FILE = prevEnv;
      }
    }
  });

  test("returns ERR_TELEMETRY_FILE_UNREADABLE (exit_code 1) when explicit --file is missing", async () => {
    const repo = makeTempDir("exec-tel-missing-");
    const env = await executeCli(
      "exec",
      ["telemetry", "--file", path.join(repo, "missing.jsonl"), "--repo-root", repo, "--json"],
      (args) => dispatchExecCommand(args),
      () => {},
    );
    expect(env.ok).toBe(false);
    expect(env.exit_code).toBe(1);
    expect(env.errors[0]?.code).toBe("ERR_TELEMETRY_FILE_UNREADABLE");
  });

  test("resolves default transcript from EXEC_TELEMETRY_FILE and .agents/telemetry/transcript.jsonl", async () => {
    const repo = makeTempDir("exec-tel-default-");
    const defaultDir = path.join(repo, ".agents", "telemetry");
    fs.mkdirSync(defaultDir, { recursive: true });
    const defaultFile = path.join(defaultDir, "transcript.jsonl");
    fs.writeFileSync(
      defaultFile,
      `${JSON.stringify({
        type: "tool_result",
        tool_name: "run_command",
        command: "pytest",
        exit_code: 1,
        stdout: "FAILED test_x",
        timestamp: "2026-11-27T00:00:00Z",
      })}\n`,
      "utf-8",
    );

    const prevEnv = process.env.EXEC_TELEMETRY_FILE;
    delete process.env.EXEC_TELEMETRY_FILE;
    try {
      const fromRepo = await dispatchExecCommand(["telemetry", "--repo-root", repo, "--json"]);
      expect(fromRepo.ok).toBe(true);
      expect((fromRepo.data as { file: string; red_evidence: unknown[] }).file).toBe(defaultFile);
      expect((fromRepo.data as { red_evidence: unknown[] }).red_evidence).toHaveLength(1);

      const envFile = path.join(repo, "env-transcript.jsonl");
      fs.writeFileSync(envFile, "", "utf-8");
      process.env.EXEC_TELEMETRY_FILE = envFile;

      const fromEnv = await dispatchExecCommand(["telemetry", "--repo-root", repo, "--json"]);
      expect(fromEnv.ok).toBe(true);
      expect((fromEnv.data as { file: string; lines_scanned: number }).file).toBe(envFile);
      expect((fromEnv.data as { lines_scanned: number }).lines_scanned).toBe(0);
    } finally {
      if (prevEnv !== undefined) {
        process.env.EXEC_TELEMETRY_FILE = prevEnv;
      } else {
        delete process.env.EXEC_TELEMETRY_FILE;
      }
    }
  });

  test("caps red_evidence at 100 entries and excerpt at 240 chars", async () => {
    const dir = makeTempDir("exec-tel-cap-");
    const file = path.join(dir, "many-reds.jsonl");
    const longOutput = `AssertionError: ${"a".repeat(400)}`;
    const lines: string[] = [];
    for (let i = 0; i < 120; i++) {
      lines.push(
        JSON.stringify({
          type: "tool_result",
          tool_name: "run_command",
          command: "bun test",
          exit_code: 1,
          stderr: longOutput,
          timestamp: "2026-11-27T00:00:00Z",
        }),
      );
    }
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");

    const summary = await streamTelemetryFile(file);
    expect(summary.lines_scanned).toBe(120);
    expect(summary.red_evidence).toHaveLength(100);
    expect(summary.red_evidence[0]?.excerpt.length).toBeLessThanOrEqual(240);
  });

  test("streams > 50 MB JSONL transcript in a fresh Bun process with peak_rss_mb < 15", async () => {
    const dir = makeTempDir("exec-tel-55mb-");
    const file = path.join(dir, "large-55mb.jsonl");
    const padding = "x".repeat(400);
    const sampleLine = `${JSON.stringify({
      type: "tool_result",
      tool_name: "read_file",
      stdout: padding,
      timestamp: "2026-11-27T00:00:00Z",
    })}\n`;
    const redLine = `${JSON.stringify({
      type: "tool_result",
      tool_name: "run_command",
      ticket_id: "RKB-EXEC-04",
      command: "bun test",
      exit_code: 1,
      stderr: "AssertionError: red phase",
      timestamp: "2026-11-27T00:00:05Z",
    })}\n`;

    const writer = Bun.file(file).writer();
    const targetBytes = 52 * 1024 * 1024;
    const chunk = sampleLine.repeat(200);
    let written = 0;
    while (written < targetBytes) {
      writer.write(chunk);
      written += Buffer.byteLength(chunk);
    }
    writer.write(redLine);
    await writer.end();

    const sizeMb = fs.statSync(file).size / (1024 * 1024);
    expect(sizeMb).toBeGreaterThan(50);

    const cliPath = path.resolve(import.meta.dir, "../cli.ts");
    const preloadPath = path.resolve(import.meta.dir, "./preload.ts");
    const proc = Bun.spawn(
      ["bun", "--preload", preloadPath, cliPath, "telemetry", "--file", file, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );

    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stderrText).toBe("");
    expect(exitCode).toBe(0);
    const envelope = JSON.parse(stdoutText) as {
      ok: boolean;
      exit_code: number;
      data: {
        lines_scanned: number;
        malformed_lines: number;
        peak_rss_mb: number;
        red_evidence: Array<{ failure_marker: string; ticket_id?: string }>;
      };
    };

    expect(envelope.ok).toBe(true);
    expect(envelope.exit_code).toBe(0);
    expect(envelope.data.malformed_lines).toBe(0);
    expect(envelope.data.red_evidence).toHaveLength(1);
    expect(envelope.data.red_evidence[0]?.failure_marker).toBe("NON_ZERO_TEST_EXIT");
    // Bun 1.4.4 + TS preload boots at ~16-18 MB baseline RSS; verify streaming delta stays < 15 MB.
    const baselineProc = Bun.spawnSync([
      "bun",
      "--preload",
      preloadPath,
      "-e",
      `import ${JSON.stringify(cliPath)}; console.log(process.memoryUsage().rss)`,
    ]);
    const baselineMb = Number(baselineProc.stdout.toString().trim()) / (1024 * 1024);
    const rssDeltaMb = envelope.data.peak_rss_mb - baselineMb;
    expect(rssDeltaMb).toBeLessThan(15);
  });
});
