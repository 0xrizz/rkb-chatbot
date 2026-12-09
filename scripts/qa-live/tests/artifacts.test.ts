import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../run-qa";
import { persistRunArtifacts } from "../src/artifacts";
import type { QaLiveReport, QaTraceEvent } from "../src/report";
import type { QaRunnerDeps } from "../src/runner";
import { collectSystemLogs, type SystemLogSpawnFn } from "../src/system-logs";

const VALID_ENV: Record<string, string> = {
  QA_LIVE_RUN: "1",
  TELEGRAM_API_ID: "123456",
  TELEGRAM_API_HASH: "secret-tg-hash-xyz",
  TELEGRAM_SESSION_STRING: "secret-tg-session-abc",
  GMAIL_CLIENT_ID: "client-id.apps.googleusercontent.com",
  GMAIL_CLIENT_SECRET: "secret-gmail-cs-123",
  GMAIL_REFRESH_TOKEN: "secret-gmail-rt-456",
  N8N_BASE_URL: "https://n8n-staging.example.com",
  SETTLEMENT_SECRET: "secret-settle-789",
  QA_CUSTOMER_NAME: "QA Tester",
  QA_CUSTOMER_EMAIL: "qa@example.com",
  QA_CUSTOMER_ADDRESS: "Jalan Siwalankerto No. 100, Surabaya",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rkb-qa-artifacts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function createPassingDeps(): QaRunnerDeps {
  let msgSeq = 100;
  let pendingQrisMedia = false;
  let firstOrderPrompt = true;

  return {
    telegram: {
      sendAndWaitReply: async (text: string) => {
        msgSeq += 1;
        if (text === "/start") return { id: msgSeq, text: "Selamat datang!" };
        if (text === "/status") return { id: msgSeq, text: "Tidak ada pesanan aktif." };
        if (text === "/menu") return { id: msgSeq, text: "1. RKB-ARG-TESTER\n9. Argopuro" };
        if (text.includes("Gayo")) return { id: msgSeq, text: "Maaf, kami hanya menyediakan kopi Argopuro." };
        if (text.includes("V60")) return { id: msgSeq, text: "Dicatat, preferensi V60." };
        if (text === "/reset_preferensi") return { id: msgSeq, text: "Preferensi direset." };
        if (text === "QA Tester") return { id: msgSeq, text: "Silakan masukkan email Anda:" };
        if (text === "qa@example.com") return { id: msgSeq, text: "Silakan masukkan alamat Anda:" };
        if (text === "/order RKB-ARG-TESTER 100g" || text === "RKB-ARG-TESTER") {
          if (text === "/order RKB-ARG-TESTER 100g" && firstOrderPrompt) {
            firstOrderPrompt = false;
            return {
              id: msgSeq,
              text: "Pilih ukuran gilingan kopi:",
              buttons: ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"],
            };
          }
          return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
        }
        if (text.includes("Konfirmasi") || text.includes("Jalan") || text === "Jalan Siwalankerto No. 100, Surabaya") {
          return {
            id: msgSeq,
            text: "Ringkasan Pesanan\nGilingan: Giling Sedang",
            buttons: ["🛒 Konfirmasi Checkout", "Batalkan"],
          };
        }
        if (text === "/batal") {
          return { id: msgSeq, text: "Pesanan diajukan untuk dibatalkan." };
        }
        return { id: msgSeq, text: "OK Rp 1.000 Argopuro" };
      },
      clickButton: async (_msg, label) => {
        msgSeq += 1;
        if (label === "🛒 Konfirmasi Checkout" || label.includes("Konfirmasi & Bayar")) {
          pendingQrisMedia = true;
          return { id: msgSeq, text: "⏳ Sedang menyiapkan kode QRIS pembayaran...", hasMedia: false };
        }
        if (["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"].includes(label)) {
          return {
            id: msgSeq,
            text: "Konfirmasi Metode Seduh",
            buttons: ["✅ Konfirmasi Metode Seduh"],
          };
        }
        if (label === "✅ Konfirmasi Metode Seduh") {
          return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
        }
        return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
      },
      waitForMediaReply: async (minId) => {
        msgSeq = Math.max(msgSeq + 1, minId + 1);
        if (pendingQrisMedia) {
          pendingQrisMedia = false;
          return { id: msgSeq, text: "Total Tagihan: Rp 1.042\nBerlaku 30 menit", hasMedia: true };
        }
        return { id: msgSeq, text: "Pembayaran diterima! Ini invoice PDF Anda.", hasMedia: true };
      },
      downloadPdfMedia: async () => Buffer.from("%PDF-1.4\n%fake-tg-pdf\n"),
      close: async () => {},
    },
    gmail: {
      pollPdfAttachment: async () => Buffer.from("%PDF-1.4\n%fake-gmail-pdf\n"),
    },
    wf04: {
      triggerSettlement: async () => ({ ok: true, status: 200, body: "settled" }),
    },
  };
}

describe("TKT-002: QA artifact persistence and opt-in SSH system logs", () => {
  test("persistRunArtifacts writes redacted report.json, report.md, and events.jsonl", async () => {
    const baseDir = await makeTempDir();
    const secrets = ["secret-tg-hash-xyz", "secret-settle-789"];
    const report: QaLiveReport = {
      runId: "qa-1700000000000",
      timestampIso: "2026-12-09T02:30:45.123Z",
      overallStatus: "FAIL",
      botUsername: "rkbjemberchatbot",
      steps: [
        {
          id: "UF1-01",
          name: "Start command",
          status: "FAIL",
          latencyMs: 42,
          error: "Leaked secret-tg-hash-xyz in trace",
        },
      ],
      errors: [
        {
          stepId: "UF1-01",
          code: "QA_ASSERTION",
          message: "Failed with secret-settle-789",
        },
      ],
    };
    const events: QaTraceEvent[] = [
      {
        runId: "qa-1700000000000",
        timestampIso: "2026-12-09T02:30:45.123Z",
        stepId: "UF1-01",
        action: "send /start",
        latencyMs: 42,
        errorCode: "QA_ASSERTION",
        cause: "access_token=oauth-raw-token-999 secret-tg-hash-xyz",
      },
    ];

    const runDir = await persistRunArtifacts({ baseDir, report, events, secrets });
    expect(path.basename(runDir)).toBe("20261209T023045Z-qa-1700000000000");

    const jsonText = await readFile(path.join(runDir, "report.json"), "utf8");
    const mdText = await readFile(path.join(runDir, "report.md"), "utf8");
    const jsonlText = await readFile(path.join(runDir, "events.jsonl"), "utf8");

    for (const content of [jsonText, mdText, jsonlText]) {
      expect(content).not.toContain("secret-tg-hash-xyz");
      expect(content).not.toContain("secret-settle-789");
    }
    expect(jsonlText).not.toContain("oauth-raw-token-999");

    const parsedJson = JSON.parse(jsonText) as Record<string, unknown>;
    expect(parsedJson.runId).toBe("qa-1700000000000");
    expect(parsedJson.events).toBeUndefined();

    const lines = jsonlText.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsedEvent = JSON.parse(lines[0]!) as QaTraceEvent;
    expect(parsedEvent.stepId).toBe("UF1-01");
    expect(parsedEvent.cause).toContain("[REDACTED]");
  });

  test("collectSystemLogs invokes ssh with BatchMode, ConnectTimeout, allowlisted containers, and redacts output", async () => {
    const runDir = await makeTempDir();
    const calls: { cmd: string[]; timeoutMs: number }[] = [];
    const spawnFn: SystemLogSpawnFn = async (cmd, timeoutMs) => {
      calls.push({ cmd, timeoutMs });
      return {
        exitCode: 0,
        stdout: "bot log with secret-settle-789 and access_token=tok123\n",
        stderr: "",
      };
    };

    const logPath = await collectSystemLogs({
      sshHost: "ec2.example.com",
      sshUser: "ubuntu",
      sshKeyPath: "/tmp/key.pem",
      tailLines: 150,
      runDir,
      secrets: ["secret-settle-789"],
      spawnFn,
    });

    expect(logPath).toBe(path.join(runDir, "system-logs.txt"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeoutMs).toBe(15_000);
    const cmd = calls[0]!.cmd;
    expect(cmd[0]).toBe("ssh");
    expect(cmd).toContain("BatchMode=yes");
    expect(cmd).toContain("ConnectTimeout=10");
    expect(cmd).toContain("-i");
    expect(cmd).toContain("/tmp/key.pem");
    expect(cmd).toContain("ubuntu@ec2.example.com");

    const remoteCmd = cmd[cmd.length - 1]!;
    expect(remoteCmd).toContain("rkb-bot-prod");
    expect(remoteCmd).toContain("rkb-hermes-prod");
    expect(remoteCmd).toContain("rkb-n8n-prod");
    expect(remoteCmd).toContain("--tail 150");

    const content = await readFile(logPath, "utf8");
    expect(content).not.toContain("secret-settle-789");
    expect(content).not.toContain("tok123");
    expect(content).toContain("[REDACTED]");
  });

  test("collectSystemLogs handles SSH errors and non-zero exit non-blocking", async () => {
    const runDir1 = await makeTempDir();
    const failingExitSpawn: SystemLogSpawnFn = async () => ({
      exitCode: 255,
      stdout: "",
      stderr: "Permission denied for secret-tg-hash-xyz",
    });

    const p1 = await collectSystemLogs({
      sshHost: "ec2.example.com",
      runDir: runDir1,
      secrets: ["secret-tg-hash-xyz"],
      spawnFn: failingExitSpawn,
    });
    const c1 = await readFile(p1, "utf8");
    expect(c1).toContain("exitCode=255");
    expect(c1).not.toContain("secret-tg-hash-xyz");

    const runDir2 = await makeTempDir();
    const throwingSpawn: SystemLogSpawnFn = async () => {
      throw new Error("SSH timed out with secret-settle-789");
    };

    const p2 = await collectSystemLogs({
      sshHost: "ec2.example.com",
      runDir: runDir2,
      secrets: ["secret-settle-789"],
      spawnFn: throwingSpawn,
    });
    const c2 = await readFile(p2, "utf8");
    expect(c2).toContain("SSH system log collection failed");
    expect(c2).not.toContain("secret-settle-789");
  });

  test("runCli on PASS persists artifacts without invoking spawnFn", async () => {
    const outputBaseDir = await makeTempDir();
    let spawnCalled = false;
    const spawnFn: SystemLogSpawnFn = async () => {
      spawnCalled = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const result = await runCli(
      { ...VALID_ENV, QA_SYSTEM_LOG_SSH_HOST: "ec2.example.com" },
      async () => createPassingDeps(),
      { outputBaseDir, spawnFn },
    );

    expect(result.status).toBe("PASS");
    expect(result.exitCode).toBe(0);
    expect(result.artifactDir).toBeDefined();
    expect(spawnCalled).toBe(false);

    const files = await readdir(result.artifactDir!);
    expect(files.sort()).toEqual(["events.jsonl", "report.json", "report.md"]);
  });

  test("runCli on FAIL invokes spawnFn once, writes system-logs.txt, and returns exitCode 1 even if spawnFn throws", async () => {
    const outputBaseDir = await makeTempDir();
    let spawnCalls = 0;
    const spawnFn: SystemLogSpawnFn = async () => {
      spawnCalls += 1;
      throw new Error("ssh unreachable");
    };

    const failingDeps = createPassingDeps();
    failingDeps.telegram.sendAndWaitReply = async () => {
      throw new Error("Simulated MTProto failure");
    };

    const result = await runCli(
      { ...VALID_ENV, QA_SYSTEM_LOG_SSH_HOST: "ec2.example.com" },
      async () => failingDeps,
      { outputBaseDir, spawnFn },
    );

    expect(result.status).toBe("FAIL");
    expect(result.exitCode).toBe(1);
    expect(result.artifactDir).toBeDefined();
    expect(spawnCalls).toBe(1);

    const files = await readdir(result.artifactDir!);
    expect(files.sort()).toEqual(["events.jsonl", "report.json", "report.md", "system-logs.txt"]);
  });

  test("runCli when QA_LIVE_RUN is disabled writes zero directories or files", async () => {
    const outputBaseDir = await makeTempDir();
    const result = await runCli(
      { ...VALID_ENV, QA_LIVE_RUN: "" },
      async () => createPassingDeps(),
      { outputBaseDir },
    );

    expect(result.status).toBe("QA_LIVE_GATE_DISABLED");
    expect(result.exitCode).toBe(0);
    expect(result.artifactDir).toBeUndefined();
    const entries = await readdir(outputBaseDir);
    expect(entries).toEqual([]);
  });
});
