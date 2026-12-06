import { describe, expect, test } from "bun:test";
import { runCli } from "../run-qa";
import { formatJsonReport, formatMarkdownReport, redactSecrets } from "../src/report";
import { runQaSuite, type QaRunnerDeps } from "../src/runner";

const TEST_CFG = {
  telegramApiId: 123456,
  telegramApiHash: "raw-tg-hash-secret",
  telegramSessionString: "raw-tg-session-secret",
  telegramBotUsername: "stagingrkbchatbot",
  gmailClientId: "cid",
  gmailClientSecret: "raw-gmail-secret",
  gmailRefreshToken: "raw-gmail-refresh",
  gmailFromFilter: "invoice@rkb-chatbot-hobby.my.id",
  n8nBaseUrl: "https://n8n.example.com",
  settlementSecret: "raw-settlement-secret",
  qaCustomerName: "QA Tester",
  qaCustomerEmail: "qa@example.com",
  qaCustomerAddress: "Jalan Siwalankerto No. 100",
};

const VALID_CLI_ENV = {
  TELEGRAM_API_ID: String(TEST_CFG.telegramApiId),
  TELEGRAM_API_HASH: TEST_CFG.telegramApiHash,
  TELEGRAM_SESSION_STRING: TEST_CFG.telegramSessionString,
  TELEGRAM_BOT_USERNAME: TEST_CFG.telegramBotUsername,
  GMAIL_CLIENT_ID: TEST_CFG.gmailClientId,
  GMAIL_CLIENT_SECRET: TEST_CFG.gmailClientSecret,
  GMAIL_REFRESH_TOKEN: TEST_CFG.gmailRefreshToken,
  GMAIL_FROM_FILTER: TEST_CFG.gmailFromFilter,
  N8N_BASE_URL: TEST_CFG.n8nBaseUrl,
  SETTLEMENT_SECRET: TEST_CFG.settlementSecret,
  QA_CUSTOMER_NAME: TEST_CFG.qaCustomerName,
  QA_CUSTOMER_EMAIL: TEST_CFG.qaCustomerEmail,
  QA_CUSTOMER_ADDRESS: TEST_CFG.qaCustomerAddress,
};

interface HappyDepsState {
  qrisMsgId: number;
  downloadedMediaMsgId: number;
  closed: boolean;
  sentTexts: string[];
  confirmClicks: number;
}

function makeHappyDeps(): { deps: QaRunnerDeps; state: HappyDepsState } {
  let msgSeq = 100;
  let pendingQrisMedia = false;
  const state: HappyDepsState = {
    qrisMsgId: 0,
    downloadedMediaMsgId: 0,
    closed: false,
    sentTexts: [],
    confirmClicks: 0,
  };
  const deps: QaRunnerDeps = {
    telegram: {
      sendAndWaitReply: async (text) => {
        msgSeq += 1;
        state.sentTexts.push(text);
        if (text === "/start") return { id: msgSeq, text: "Selamat datang!" };
        if (text === "/status") return { id: msgSeq, text: "Tidak ada pesanan aktif." };
        if (text === "/menu") return { id: msgSeq, text: "1. RKB-ARG-TESTER\n9. Argopuro" };
        if (text.includes("Gayo")) return { id: msgSeq, text: "Maaf, kami hanya menyediakan kopi Argopuro." };
        if (text.includes("V60")) return { id: msgSeq, text: "Dicatat, preferensi V60." };
        if (text === "/reset_preferensi") return { id: msgSeq, text: "Preferensi direset." };
        if (text === TEST_CFG.qaCustomerName) return { id: msgSeq, text: "Silakan masukkan email Anda:" };
        if (text === TEST_CFG.qaCustomerEmail) return { id: msgSeq, text: "Silakan masukkan alamat Anda:" };
        if (text === "/order RKB-ARG-TESTER 100g" || text === "RKB-ARG-TESTER") {
          return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
        }
        if (text.includes("Konfirmasi") || text.includes("Jalan") || text === TEST_CFG.qaCustomerAddress) {
          return { id: msgSeq, text: "Ringkasan Pesanan", buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"] };
        }
        if (text === "/batal") {
          return { id: msgSeq, text: "Yakin batalkan pesanan?", buttons: ["Ya, Batalkan", "Tidak"] };
        }
        return { id: msgSeq, text: "OK Rp 1.000 Argopuro" };
      },
      clickButton: async (_id, btn) => {
        msgSeq += 1;
        if (btn === "Konfirmasi & Bayar" || btn === "Konfirmasi & Bayar QRIS") {
          state.confirmClicks += 1;
          pendingQrisMedia = true;
          return { id: msgSeq, text: "⏳ Sedang menyiapkan kode QRIS pembayaran...", hasMedia: false };
        }
        if (btn === "Ya, Batalkan") {
          return { id: msgSeq, text: "Pesanan dibatalkan (CANCELLED)." };
        }
        return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
      },
      waitForMediaReply: async (minId) => {
        msgSeq = Math.max(msgSeq + 1, minId + 1);
        if (pendingQrisMedia) {
          pendingQrisMedia = false;
          if (state.qrisMsgId === 0) state.qrisMsgId = msgSeq;
          return { id: msgSeq, text: "Total Tagihan: Rp 1.042\nBerlaku 30 menit", hasMedia: true };
        }
        return { id: msgSeq, text: "Pembayaran diterima! Ini invoice PDF Anda.", hasMedia: true };
      },
      downloadPdfMedia: async (msg) => {
        state.downloadedMediaMsgId = msg.id;
        return Buffer.from("%PDF-1.4\ntg-invoice");
      },
      close: async () => {
        state.closed = true;
      },
    },
    gmail: {
      pollPdfAttachment: async () => Buffer.from("%PDF-1.4\ngmail-invoice"),
    },
    wf04: {
      triggerSettlement: async () => ({ status: 200, body: '{"ok":true}' }),
    },
  };
  return { deps, state };
}

describe("TKT-020: UF1-UF6 runner, CLI gate & redacted report", () => {
  test("runQaSuite passes UF1-01..UF6-01 offline and emits valid QaLiveReport", async () => {
    const { deps, state } = makeHappyDeps();
    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.overallStatus).toBe("PASS");
    expect(report.timestampIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect("startedAt" in report).toBe(false);
    expect("finishedAt" in report).toBe(false);
    expect(report.parsedQrisAmountIdr).toBe(1042);
    expect(report.telegramPdfBytes).toBeGreaterThan(5);
    expect(report.gmailPdfBytes).toBeGreaterThan(5);
    expect(state.downloadedMediaMsgId).toBeGreaterThan(state.qrisMsgId);
    expect(state.confirmClicks).toBe(2);
    expect(state.sentTexts).toContain(TEST_CFG.qaCustomerName);
    expect(state.sentTexts).toContain(TEST_CFG.qaCustomerEmail);
    expect(state.sentTexts).toContain(TEST_CFG.qaCustomerAddress);
    expect(state.sentTexts).toContain("/order RKB-ARG-TESTER 100g");
    expect(report.steps.map((s) => s.id)).toEqual([
      "UF1-01", "UF1-02", "UF2-01", "UF2-02", "UF2-03", "UF2-04", "UF2-05", "UF2-06",
      "UF3-01", "UF4-01", "UF5-01", "UF5-02", "UF6-01",
    ]);

    const md = formatMarkdownReport(report);
    expect(md).toContain("| UF1-01 |");
    expect(md).toContain("| UF6-01 |");
  });

  test("aborts UF5 on QRIS parse failure and redacts secrets from JSON & Markdown", async () => {
    let wf04Called = false;
    const { deps } = makeHappyDeps();
    deps.telegram.clickButton = async () => ({ id: 200, text: "QRIS tanpa nominal" });
    deps.wf04.triggerSettlement = async () => {
      wf04Called = true;
      return { status: 200, body: "ok" };
    };
    deps.telegram.sendAndWaitReply = async (text) => {
      if (text === "/batal") {
        throw new Error(`leak ${TEST_CFG.settlementSecret} and ${TEST_CFG.telegramSessionString} access_token=tok123`);
      }
      return { id: 101, text: "OK" };
    };

    const report = await runQaSuite(deps, TEST_CFG);
    expect(wf04Called).toBe(false);
    expect(report.overallStatus).toBe("FAIL");

    const secrets = [
      TEST_CFG.telegramApiHash,
      TEST_CFG.telegramSessionString,
      TEST_CFG.gmailClientSecret,
      TEST_CFG.gmailRefreshToken,
      TEST_CFG.settlementSecret,
    ];
    const json = formatJsonReport(report, secrets);
    const md = formatMarkdownReport(report, secrets);
    for (const s of secrets) {
      expect(json).not.toContain(s);
      expect(md).not.toContain(s);
    }
    expect(redactSecrets("access_token=abc", [])).not.toContain("abc");
    expect(redactSecrets('{"access_token": "tok123"}', [])).not.toContain("tok123");
  });

  test("runCli skips live execution unless QA_LIVE_RUN === '1'", async () => {
    let factoryCalled = false;
    const factory = async () => {
      factoryCalled = true;
      return makeHappyDeps().deps;
    };
    const r1 = await runCli({ QA_LIVE_RUN: "" }, factory);
    const r2 = await runCli({ QA_LIVE_RUN: "0" }, factory);
    expect(r1.status).toBe("QA_LIVE_GATE_DISABLED");
    expect(r1.exitCode).toBe(0);
    expect(r2.status).toBe("QA_LIVE_GATE_DISABLED");
    expect(factoryCalled).toBe(false);
  });

  test("runCli executes suite and closes telegram transport when QA_LIVE_RUN === '1'", async () => {
    const { deps, state } = makeHappyDeps();
    const res = await runCli({ QA_LIVE_RUN: "1", ...VALID_CLI_ENV }, async () => deps);
    expect(res.exitCode).toBe(0);
    expect(res.status).toBe("PASS");
    expect(state.closed).toBe(true);
  });

  test("UF6-01 fails when /batal returns no pending order without Ya, Batalkan button", async () => {
    const { deps } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text) => {
      if (text === "/batal") {
        return {
          id: 999,
          text: "Tidak ada pesanan berstatus menunggu pembayaran (PENDING_PAYMENT) yang dapat dibatalkan.",
        };
      }
      return baseSend(text);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf6 = report.steps.find((s) => s.id === "UF6-01");
    expect(uf6?.status).toBe("FAIL");
    expect(report.overallStatus).toBe("FAIL");
  });
});
