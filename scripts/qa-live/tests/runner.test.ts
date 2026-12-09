import { describe, expect, test } from "bun:test";
import { runCli } from "../run-qa";
import type { GmailPollOptions } from "../src/gmail-client";
import { formatJsonReport, formatMarkdownReport, redactSecrets } from "../src/report";
import { isTrailingCheckoutAck, runQaSuite, type QaRunnerDeps } from "../src/runner";
import { TelegramQaClient, type TelegramMessage, type TelegramTransport } from "../src/telegram-client";
import { QaError } from "../src/wf04-client";

const TEST_CFG = {
  telegramApiId: 123456,
  telegramApiHash: "raw-tg-hash-secret",
  telegramSessionString: "raw-tg-session-secret",
  telegramBotUsername: "rkbjemberchatbot",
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
  sendCalls: Array<{ text: string; timeoutMs?: number }>;
  gmailPollOpts: Array<GmailPollOptions | undefined>;
  confirmClicks: number;
  clickedButtons: string[];
}

function makeHappyDeps(): { deps: QaRunnerDeps; state: HappyDepsState } {
  let msgSeq = 100;
  let pendingQrisMedia = false;
  let firstOrderPrompt = true;
  const state: HappyDepsState = {
    qrisMsgId: 0,
    downloadedMediaMsgId: 0,
    closed: false,
    sentTexts: [],
    sendCalls: [],
    gmailPollOpts: [],
    confirmClicks: 0,
    clickedButtons: [],
  };
  const deps: QaRunnerDeps = {
    telegram: {
      sendAndWaitReply: async (text, opts) => {
        msgSeq += 1;
        state.sentTexts.push(text);
        state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
        if (text === "/start") return { id: msgSeq, text: "Selamat datang!" };
        if (text === "/status") return { id: msgSeq, text: "Tidak ada pesanan aktif." };
        if (text === "/menu") return { id: msgSeq, text: "1. RKB-ARG-TESTER\n9. Argopuro" };
        if (text.includes("Gayo")) return { id: msgSeq, text: "Maaf, kami hanya menyediakan kopi Argopuro." };
        if (text.includes("V60")) return { id: msgSeq, text: "Dicatat, preferensi V60." };
        if (text === "/reset_preferensi") return { id: msgSeq, text: "Preferensi direset." };
        if (text === TEST_CFG.qaCustomerName) return { id: msgSeq, text: "Silakan masukkan email Anda:" };
        if (text === TEST_CFG.qaCustomerEmail) return { id: msgSeq, text: "Silakan masukkan alamat Anda:" };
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
        if (text.includes("Konfirmasi") || text.includes("Jalan") || text === TEST_CFG.qaCustomerAddress) {
          return {
            id: msgSeq,
            text: "Ringkasan Pesanan\nGrind Size: Giling Sedang",
            buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"],
          };
        }
        if (text === "/batal") {
          return { id: msgSeq, text: "Yakin batalkan pesanan?", buttons: ["Ya, Batalkan", "Tidak"] };
        }
        return { id: msgSeq, text: "OK Rp 1.000 Argopuro" };
      },
      clickButton: async (_id, btn) => {
        msgSeq += 1;
        state.clickedButtons.push(btn);
        if (btn === "Konfirmasi & Bayar" || btn === "Konfirmasi & Bayar QRIS") {
          state.confirmClicks += 1;
          pendingQrisMedia = true;
          return { id: msgSeq, text: "⏳ Sedang menyiapkan kode QRIS pembayaran...", hasMedia: false };
        }
        if (
          btn === "Whole Bean" ||
          btn === "Giling Kasar" ||
          btn === "Giling Sedang" ||
          btn === "Giling Halus"
        ) {
          return {
            id: msgSeq,
            text: "Konfirmasi Metode Seduh",
            buttons: ["Konfirmasi Metode Seduh"],
          };
        }
        if (btn === "Konfirmasi Metode Seduh") {
          return { id: msgSeq, text: "Silakan masukkan nama Anda:" };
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
      pollPdfAttachment: async (opts) => {
        state.gmailPollOpts.push(opts);
        return Buffer.from("%PDF-1.4\ngmail-invoice");
      },
    },
    wf04: {
      triggerSettlement: async () => ({ status: 200, body: '{"code":"RKB_SETTLEMENT_PAID"}' }),
    },
  };
  return { deps, state };
}

function makeBotAlignedDeps(): { deps: QaRunnerDeps; state: HappyDepsState } {
  let msgSeq = 1000;
  let pendingQrisMedia = false;
  let grind = "Belum dipilih";
  let brewConfirmed = false;
  let hasDetails = false;
  const state: HappyDepsState = {
    qrisMsgId: 0,
    downloadedMediaMsgId: 0,
    closed: false,
    sentTexts: [],
    sendCalls: [],
    gmailPollOpts: [],
    confirmClicks: 0,
    clickedButtons: [],
  };

  const renderSummaryMsg = (): { id: number; text: string; buttons: string[] } => {
    const buttons = ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"].map((g) =>
      g === grind ? `✓ ${g}` : g,
    );
    if (grind !== "Belum dipilih" && grind !== "Whole Bean" && !brewConfirmed) {
      buttons.push("✅ Konfirmasi Metode Seduh");
    }
    if (grind !== "Belum dipilih" && (grind === "Whole Bean" || brewConfirmed) && hasDetails) {
      buttons.push("🛒 Konfirmasi Checkout");
    }
    buttons.push("⬅️ Menu");
    const lines = [
      "Ringkasan Draft Pesanan",
      "• Produk: RKB-ARG-TESTER (100g)",
      `• Gilingan: ${grind}`,
    ];
    if (hasDetails) {
      lines.push(
        `• Nama: ${TEST_CFG.qaCustomerName}`,
        `• Email: ${TEST_CFG.qaCustomerEmail}`,
        `• Alamat: ${TEST_CFG.qaCustomerAddress}`,
      );
    }
    return { id: msgSeq, text: lines.join("\n"), buttons };
  };

  const deps: QaRunnerDeps = {
    telegram: {
      sendAndWaitReply: async (text, opts) => {
        msgSeq += 1;
        state.sentTexts.push(text);
        state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
        if (text === "/start") return { id: msgSeq, text: "Selamat datang!" };
        if (text === "/status") return { id: msgSeq, text: "Tidak ada pesanan aktif." };
        if (text === "/menu") return { id: msgSeq, text: "1. RKB-ARG-TESTER\n9. Argopuro" };
        if (text.includes("Gayo")) return { id: msgSeq, text: "Maaf, kami hanya menyediakan kopi Argopuro." };
        if (text.includes("V60")) return { id: msgSeq, text: "Dicatat, preferensi V60." };
        if (text === "/reset_preferensi") {
          grind = "Belum dipilih";
          brewConfirmed = false;
          hasDetails = false;
          return { id: msgSeq, text: "Preferensi direset." };
        }
        if (text === "/order RKB-ARG-TESTER 100g") {
          return renderSummaryMsg();
        }
        if (text === TEST_CFG.qaCustomerName) {
          return {
            id: msgSeq,
            text: "Silakan masukkan alamat email untuk pengiriman invoice (contoh: nama@domain.com, ketik /cancel untuk membatalkan):",
          };
        }
        if (text === TEST_CFG.qaCustomerEmail) {
          return {
            id: msgSeq,
            text: "Silakan masukkan alamat pengiriman lengkap (5–500 karakter, ketik /cancel untuk membatalkan):",
          };
        }
        if (text === TEST_CFG.qaCustomerAddress) {
          hasDetails = true;
          return renderSummaryMsg();
        }
        if (text === "/batal") {
          return {
            id: msgSeq,
            text: "Pesanan <code>RKB-123</code> telah diajukan untuk dibatalkan.",
          };
        }
        return { id: msgSeq, text: "OK" };
      },
      clickButton: async (_id, btn) => {
        msgSeq += 1;
        state.clickedButtons.push(btn);
        if (btn === "🛒 Konfirmasi Checkout") {
          state.confirmClicks += 1;
          pendingQrisMedia = true;
          return { id: msgSeq, text: "⏳ Sedang menyiapkan kode QRIS pembayaran...", hasMedia: false };
        }
        if (["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"].includes(btn)) {
          grind = btn;
          brewConfirmed = btn === "Whole Bean";
          if (brewConfirmed && !hasDetails) {
            return {
              id: msgSeq,
              text: "Silakan masukkan nama lengkap penerima pesanan (2–100 karakter, ketik /cancel untuk membatalkan):",
            };
          }
          return renderSummaryMsg();
        }
        if (btn === "✅ Konfirmasi Metode Seduh") {
          brewConfirmed = true;
          if (!hasDetails) {
            return {
              id: msgSeq,
              text: "Silakan masukkan nama lengkap penerima pesanan (2–100 karakter, ketik /cancel untuk membatalkan):",
            };
          }
          return renderSummaryMsg();
        }
        return renderSummaryMsg();
      },
      waitForMediaReply: async (minId) => {
        msgSeq = Math.max(msgSeq + 1, minId + 1);
        if (pendingQrisMedia) {
          pendingQrisMedia = false;
          if (state.qrisMsgId === 0) state.qrisMsgId = msgSeq;
          return { id: msgSeq, text: "Total Tagihan: Rp 1.042\nBerlaku 30 menit", hasMedia: true };
        }
        return { id: msgSeq, text: "Pembayaran diterima! Ini invoice PDF Anda. RKB-123", hasMedia: true };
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
      pollPdfAttachment: async (opts) => {
        state.gmailPollOpts.push(opts);
        return Buffer.from("%PDF-1.4\ngmail-invoice");
      },
    },
    wf04: {
      triggerSettlement: async () => ({ status: 200, body: '{"code":"RKB_SETTLEMENT_PAID"}' }),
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
    expect(state.sentTexts[0]).toBe("/reset_preferensi");
    expect(state.sentTexts.indexOf("/reset_preferensi")).toBeLessThan(state.sentTexts.indexOf("/menu"));
    expect(state.sendCalls.find((c) => c.text.includes("Gayo"))?.timeoutMs).toBe(60_000);
    expect(state.sendCalls.find((c) => c.text.includes("V60"))?.timeoutMs).toBe(60_000);
    expect(state.gmailPollOpts[0]?.runStartEpoch).toEqual(expect.any(Number));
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

  test("UF2-05 observes awaiting_grind, clicks grind + Konfirmasi Metode Seduh, and completes within 8 turns", async () => {
    const { deps, state } = makeHappyDeps();
    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.overallStatus).toBe("PASS");
    expect(report.steps.find((s) => s.id === "UF2-05")?.status).toBe("PASS");
    expect(
      state.clickedButtons.some((b) =>
        ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"].includes(b),
      ),
    ).toBe(true);
    expect(state.clickedButtons).toContain("Konfirmasi Metode Seduh");
  });

  test("UF2-05 fails with QA_TG_TIMEOUT if awaiting_grind is skipped after /reset_preferensi", async () => {
    const { deps, state } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text === "/order RKB-ARG-TESTER 100g") {
        state.sentTexts.push(text);
        state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
        return {
          id: 500,
          text: "Konfirmasi Pesanan",
          buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"],
        };
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf2_05 = report.steps.find((s) => s.id === "UF2-05");
    expect(uf2_05?.status).toBe("FAIL");
    expect(uf2_05?.error).toContain("awaiting_grind");
    expect(report.overallStatus).toBe("FAIL");
  });

  test("UF2-05 skips Nama/Email/Alamat when /order returns Konfirmasi Pesanan after awaiting_grind", async () => {
    const { deps, state } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    const baseClick = deps.telegram.clickButton;
    let firstOrder = true;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text === "/order RKB-ARG-TESTER 100g") {
        state.sentTexts.push(text);
        state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
        if (firstOrder) {
          firstOrder = false;
          return {
            id: 500,
            text: "Pilih ukuran gilingan kopi:",
            buttons: ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"],
          };
        }
        return {
          id: 505,
          text: "Konfirmasi Pesanan\nGrind Size: Giling Sedang",
          buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"],
        };
      }
      return baseSend(text, opts);
    };
    deps.telegram.clickButton = async (msgId, btn) => {
      if (btn === "Konfirmasi Metode Seduh") {
        state.clickedButtons.push(btn);
        return {
          id: 502,
          text: "Konfirmasi Pesanan\nGrind Size: Giling Sedang",
          buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"],
        };
      }
      return baseClick(msgId, btn);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.overallStatus).toBe("PASS");
    expect(report.steps.find((s) => s.id === "UF2-05")?.status).toBe("PASS");
    // Nama/Email/Alamat should only be sent once (during UF2-06 Ubah Data), not during UF2-05 or UF6-01
    expect(state.sentTexts.filter((t) => t === TEST_CFG.qaCustomerName)).toHaveLength(1);
    expect(state.sentTexts.filter((t) => t === TEST_CFG.qaCustomerEmail)).toHaveLength(1);
    expect(state.sentTexts.filter((t) => t === TEST_CFG.qaCustomerAddress)).toHaveLength(1);
  });

  test("UF2-05 and UF3-01 handle Konfirmasi Metode Seduh button dynamically and fail fast after 8 turns", async () => {
    const { deps, state } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    const baseClick = deps.telegram.clickButton;
    let firstOrderInSuite = true;
    let firstConfirmClick = true;

    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text === "/order RKB-ARG-TESTER 100g" && firstOrderInSuite) {
        firstOrderInSuite = false;
        state.sentTexts.push(text);
        state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
        return {
          id: 600,
          text: "Pilih metode seduh:",
          buttons: ["Konfirmasi Metode Seduh", "Whole Bean"],
        };
      }
      return baseSend(text, opts);
    };

    deps.telegram.clickButton = async (msgId, btn) => {
      if (btn === "Konfirmasi Metode Seduh") {
        state.clickedButtons.push(btn);
        return {
          id: 601,
          text: "Konfirmasi Pesanan\nGrind Size: Giling Sedang",
          buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data"],
        };
      }
      if ((btn === "Konfirmasi & Bayar" || btn === "Konfirmasi & Bayar QRIS") && firstConfirmClick) {
        firstConfirmClick = false;
        state.clickedButtons.push(btn);
        return {
          id: 602,
          text: "Silakan konfirmasi metode seduh terlebih dahulu.",
          buttons: ["Konfirmasi Metode Seduh"],
        };
      }
      return baseClick(msgId, btn);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.overallStatus).toBe("PASS");
    expect(state.clickedButtons).toContain("Konfirmasi Metode Seduh");

    // Now test fail-fast (> 8 turns) when intake loops indefinitely
    const { deps: loopDeps } = makeHappyDeps();
    loopDeps.telegram.sendAndWaitReply = async (text) => {
      if (text === "/order RKB-ARG-TESTER 100g" || text === TEST_CFG.qaCustomerName) {
        return { id: 700, text: "1/3 Silakan masukkan nama Anda:" };
      }
      return { id: 701, text: "OK" };
    };
    const loopReport = await runQaSuite(loopDeps, TEST_CFG);
    const uf2_05 = loopReport.steps.find((s) => s.id === "UF2-05");
    expect(uf2_05?.status).toBe("FAIL");
    expect(uf2_05?.error).toContain("exceeded 8 turns");
  });

  test("UF5-01 fails immediately when wf04.triggerSettlement throws QA_WF04_REJECTED", async () => {
    const { deps } = makeHappyDeps();
    let downloadedAfterReject = false;
    deps.wf04.triggerSettlement = async () => {
      throw new QaError("QA_WF04_REJECTED", "WF-04 rejected settlement: HTTP 401");
    };
    deps.telegram.downloadPdfMedia = async () => {
      downloadedAfterReject = true;
      return Buffer.from("%PDF-1.4\ntg-invoice");
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf5_01 = report.steps.find((s) => s.id === "UF5-01");
    expect(uf5_01?.status).toBe("FAIL");
    expect(uf5_01?.error).toContain("WF-04 rejected settlement");
    expect(downloadedAfterReject).toBe(false);
    expect(report.overallStatus).toBe("FAIL");
  });

  test("UF2-05 fails with QA_TG_TIMEOUT if Konfirmasi Pesanan omits Grind Size:", async () => {
    const { deps, state } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text === TEST_CFG.qaCustomerAddress) {
        state.sentTexts.push(text);
        state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
        return {
          id: 510,
          text: "Konfirmasi Pesanan\nTotal: Rp 1.000",
          buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"],
        };
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf2_05 = report.steps.find((s) => s.id === "UF2-05");
    expect(uf2_05?.status).toBe("FAIL");
    expect(uf2_05?.error).toContain("Grind Size:");
    expect(report.overallStatus).toBe("FAIL");
  });

  test("UF2-06 fails with QA_TG_TIMEOUT if Konfirmasi Pesanan omits Grind Size:", async () => {
    const { deps, state } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    let addressCount = 0;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text === TEST_CFG.qaCustomerAddress) {
        addressCount += 1;
        if (addressCount === 2) {
          state.sentTexts.push(text);
          state.sendCalls.push({ text, timeoutMs: opts?.timeoutMs });
          return {
            id: 520,
            text: "Konfirmasi Pesanan\nTotal: Rp 1.000",
            buttons: ["Konfirmasi & Bayar QRIS", "Ubah Data", "Batalkan"],
          };
        }
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.steps.find((s) => s.id === "UF2-05")?.status).toBe("PASS");
    const uf2_06 = report.steps.find((s) => s.id === "UF2-06");
    expect(uf2_06?.status).toBe("FAIL");
    expect(uf2_06?.error).toContain("Grind Size:");
    expect(report.overallStatus).toBe("FAIL");
  });

  test("UF2-05, UF2-06, UF3-01, and UF6-01 pass against bot/src/templates.ts and direct /batal", async () => {
    const { deps, state } = makeBotAlignedDeps();
    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.errors).toEqual([]);
    expect(report.overallStatus).toBe("PASS");
    expect(report.steps.find((s) => s.id === "UF2-05")?.status).toBe("PASS");
    expect(report.steps.find((s) => s.id === "UF2-06")?.status).toBe("PASS");
    expect(report.steps.find((s) => s.id === "UF3-01")?.status).toBe("PASS");
    expect(report.steps.find((s) => s.id === "UF6-01")?.status).toBe("PASS");
    expect(state.clickedButtons).toContain("🛒 Konfirmasi Checkout");
    expect(report.events.some((e) => e.stepId === "UF3-01" && e.action.includes("Konfirmasi Checkout"))).toBe(true);
  });

  test("failing step populates report.errors[] and redacted QaTraceEvent[]", async () => {
    const { deps } = makeHappyDeps();
    deps.wf04.triggerSettlement = async () => {
      const err = new QaError("QA_WF04_REJECTED", `rejected ${TEST_CFG.settlementSecret}`);
      (err as Error & { cause?: unknown }).cause = new Error(`upstream ${TEST_CFG.telegramSessionString}`);
      throw err;
    };
    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.overallStatus).toBe("FAIL");
    expect(report.errors.some((e) => e.stepId === "UF5-01" && e.code === "QA_WF04_REJECTED")).toBe(true);
    const serialized = JSON.stringify({ errors: report.errors, events: report.events });
    expect(serialized).not.toContain(TEST_CFG.settlementSecret);
    expect(serialized).not.toContain(TEST_CFG.telegramSessionString);
    const jsonOut = formatJsonReport(report, [TEST_CFG.settlementSecret]);
    expect(JSON.parse(jsonOut).events).toBeUndefined();
    expect(JSON.parse(jsonOut).errors.length).toBeGreaterThan(0);
  });
});

describe("TKT-001 (automated-qa-bot): UF6-01 /batal reply filtering & 60s timeout alignment", () => {
  test("UF2-04 and UF6-01 pass timeoutMs >= 60_000 to sendAndWaitReply", async () => {
    const { deps, state } = makeHappyDeps();
    const report = await runQaSuite(deps, TEST_CFG);
    expect(report.overallStatus).toBe("PASS");

    const resetCalls = state.sendCalls.filter((c) => c.text === "/reset_preferensi");
    expect(resetCalls.length).toBeGreaterThanOrEqual(2);
    expect(resetCalls[1]?.timeoutMs).toBeGreaterThanOrEqual(60_000);

    const orderCalls = state.sendCalls.filter((c) => c.text === "/order RKB-ARG-TESTER 100g");
    expect(orderCalls).toHaveLength(2);
    expect(orderCalls[1]?.timeoutMs).toBeGreaterThanOrEqual(60_000);

    const batalCall = state.sendCalls.find((c) => c.text === "/batal");
    expect(batalCall?.timeoutMs).toBeGreaterThanOrEqual(60_000);
  });

  test("TelegramQaClient.sendAndWaitReply skips trailing Pesanan diterima! ack via match and resolves #102", async () => {
    let sendCalls = 0;
    const observedMinIds: number[] = [];
    const transport: TelegramTransport = {
      sendMessage: async (_bot, text) => {
        sendCalls += 1;
        return { id: 100, text };
      },
      waitNewMessage: async (_bot, minId) => {
        observedMinIds.push(minId);
        if (minId === 100) {
          return { id: 101, text: "Pesanan diterima!\nID: ORD-1" };
        }
        if (minId === 101) {
          return { id: 102, text: "Pesanan diajukan untuk dibatalkan." };
        }
        return null;
      },
      getMessages: async () => [],
      clickButton: async () => ({ id: 200, text: "ok" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };

    const client = new TelegramQaClient(transport, "rkbjemberchatbot");
    const reply = await client.sendAndWaitReply("/batal", {
      timeoutMs: 60_000,
      match: (m) => !isTrailingCheckoutAck(m.text),
    });

    expect(sendCalls).toBe(1);
    expect(observedMinIds).toEqual([100, 101]);
    expect(reply.id).toBe(102);
    expect(reply.text).toBe("Pesanan diajukan untuk dibatalkan.");
  });

  test("TelegramQaClient.sendAndWaitReply fails fast on explicit /batal error and throws QA_TG_TIMEOUT if only Pesanan diterima! arrives", async () => {
    let waitCallsA = 0;
    const errorTransport: TelegramTransport = {
      sendMessage: async (_bot, text) => ({ id: 100, text }),
      waitNewMessage: async () => {
        waitCallsA += 1;
        return { id: 101, text: "Tidak ada pesanan aktif untuk dibatalkan." };
      },
      getMessages: async () => [],
      clickButton: async () => ({ id: 200, text: "ok" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };

    const errorClient = new TelegramQaClient(errorTransport, "rkbjemberchatbot");
    const errReply = await errorClient.sendAndWaitReply("/batal", {
      timeoutMs: 500,
      match: (m) => !isTrailingCheckoutAck(m.text),
    });
    expect(waitCallsA).toBe(1);
    expect(errReply.id).toBe(101);
    expect(errReply.text).toBe("Tidak ada pesanan aktif untuk dibatalkan.");

    const ackOnlyTransport: TelegramTransport = {
      sendMessage: async (_bot, text) => ({ id: 100, text }),
      waitNewMessage: async (_bot, minId) => {
        if (minId === 100) {
          return { id: 101, text: "Pesanan diterima!\nID: ORD-1" };
        }
        return null;
      },
      getMessages: async () => [{ id: 101, text: "Pesanan diterima!\nID: ORD-1" }],
      clickButton: async () => ({ id: 200, text: "ok" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };

    const timeoutClient = new TelegramQaClient(ackOnlyTransport, "rkbjemberchatbot");
    try {
      await timeoutClient.sendAndWaitReply("/batal", {
        timeoutMs: 50,
        match: (m) => !isTrailingCheckoutAck(m.text),
      });
      expect.unreachable("Expected QA_TG_TIMEOUT");
    } catch (err) {
      expect(err).toBeInstanceOf(QaError);
      expect((err as QaError).code).toBe("QA_TG_TIMEOUT");
    }
  });

  test("runQaSuite UF6-01 passes when sendAndWaitReply filters with opts.match and skips trailing Pesanan diterima!", async () => {
    const { deps } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    let receivedMatchFn = false;

    deps.telegram.sendAndWaitReply = async (
      text: string,
      opts?: { timeoutMs?: number; match?: (msg: TelegramMessage) => boolean },
    ) => {
      if (text === "/batal") {
        receivedMatchFn = typeof opts?.match === "function";
        const candidates: TelegramMessage[] = [
          { id: 901, text: "Pesanan diterima!\nID: ORD-1" },
          { id: 902, text: "Pesanan diajukan untuk dibatalkan." },
        ];
        const matched = candidates.find((m) => !opts?.match || opts.match(m));
        if (!matched) {
          throw new QaError("QA_TG_TIMEOUT", "No matching reply for /batal");
        }
        return matched;
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf6 = report.steps.find((s) => s.id === "UF6-01");
    expect(receivedMatchFn).toBe(true);
    expect(uf6?.status).toBe("PASS");
    expect(uf6?.detail).toBe("Reply #902");
    expect(report.overallStatus).toBe("PASS");
  });

  test("TelegramQaClient.sendAndWaitReply drains trailing Pesanan diterima! when transport.sendAndWait is defined", async () => {
    let sendAndWaitCalls = 0;
    const observedWaitMinIds: number[] = [];
    const transport: TelegramTransport = {
      sendMessage: async (_bot, text) => ({ id: 100, text }),
      sendAndWait: async () => {
        sendAndWaitCalls += 1;
        return { id: 101, text: "Pesanan diterima!\nID: ORD-1" };
      },
      waitNewMessage: async (_bot, minId) => {
        observedWaitMinIds.push(minId);
        if (minId === 101) {
          return { id: 102, text: "Pesanan diajukan untuk dibatalkan." };
        }
        return null;
      },
      getMessages: async () => [],
      clickButton: async () => ({ id: 200, text: "ok" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };

    const client = new TelegramQaClient(transport, "rkbjemberchatbot");
    const reply = await client.sendAndWaitReply("/batal", {
      timeoutMs: 60_000,
      match: (m) => !isTrailingCheckoutAck(m.text),
    });

    expect(sendAndWaitCalls).toBe(1);
    expect(observedWaitMinIds).toEqual([101]);
    expect(reply.id).toBe(102);
    expect(reply.text).toBe("Pesanan diajukan untuk dibatalkan.");
  });

  test("TelegramQaClient.sendAndWaitReply with transport.sendAndWait fails fast on explicit /batal error and throws QA_TG_TIMEOUT if only Pesanan diterima! arrives", async () => {
    let sendAndWaitCallsA = 0;
    let waitCallsA = 0;
    const errorTransport: TelegramTransport = {
      sendMessage: async (_bot, text) => ({ id: 100, text }),
      sendAndWait: async () => {
        sendAndWaitCallsA += 1;
        return { id: 101, text: "Tidak ada pesanan aktif untuk dibatalkan." };
      },
      waitNewMessage: async () => {
        waitCallsA += 1;
        return null;
      },
      getMessages: async () => [],
      clickButton: async () => ({ id: 200, text: "ok" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };

    const errorClient = new TelegramQaClient(errorTransport, "rkbjemberchatbot");
    const errReply = await errorClient.sendAndWaitReply("/batal", {
      timeoutMs: 500,
      match: (m) => !isTrailingCheckoutAck(m.text),
    });
    expect(sendAndWaitCallsA).toBe(1);
    expect(waitCallsA).toBe(0);
    expect(errReply.id).toBe(101);
    expect(errReply.text).toBe("Tidak ada pesanan aktif untuk dibatalkan.");

    const ackOnlyTransport: TelegramTransport = {
      sendMessage: async (_bot, text) => ({ id: 100, text }),
      sendAndWait: async () => ({ id: 101, text: "Pesanan diterima!\nID: ORD-1" }),
      waitNewMessage: async () => null,
      getMessages: async () => [{ id: 101, text: "Pesanan diterima!\nID: ORD-1" }],
      clickButton: async () => ({ id: 200, text: "ok" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };

    const timeoutClient = new TelegramQaClient(ackOnlyTransport, "rkbjemberchatbot");
    try {
      await timeoutClient.sendAndWaitReply("/batal", {
        timeoutMs: 50,
        match: (m) => !isTrailingCheckoutAck(m.text),
      });
      expect.unreachable("Expected QA_TG_TIMEOUT");
    } catch (err) {
      expect(err).toBeInstanceOf(QaError);
      expect((err as QaError).code).toBe("QA_TG_TIMEOUT");
    }
  });
});

describe("TKT-001 (TECH-069): UF2-02 & UF2-03 semantic assertions with QA_ASSERTION_FAILED", () => {
  test("UF2-02 fails with QA_ASSERTION_FAILED when bot replies without Argopuro-only rejection", async () => {
    const { deps } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text.includes("Gayo")) {
        return { id: 801, text: "Tersedia kopi Gayo 100g" };
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf2_02 = report.steps.find((s) => s.id === "UF2-02");
    expect(uf2_02?.status).toBe("FAIL");
    expect(report.overallStatus).toBe("FAIL");
    expect(
      report.errors.some((e) => e.stepId === "UF2-02" && e.code === "QA_ASSERTION_FAILED"),
    ).toBe(true);
  });

  test("UF2-03 fails with QA_ASSERTION_FAILED on empty or whitespace-only reply", async () => {
    for (const emptyReply of ["", "   "]) {
      const { deps } = makeHappyDeps();
      const baseSend = deps.telegram.sendAndWaitReply;
      deps.telegram.sendAndWaitReply = async (text, opts) => {
        if (text.includes("V60")) {
          return { id: 802, text: emptyReply };
        }
        return baseSend(text, opts);
      };

      const report = await runQaSuite(deps, TEST_CFG);
      const uf2_03 = report.steps.find((s) => s.id === "UF2-03");
      expect(uf2_03?.status).toBe("FAIL");
      expect(report.overallStatus).toBe("FAIL");
      expect(
        report.errors.some((e) => e.stepId === "UF2-03" && e.code === "QA_ASSERTION_FAILED"),
      ).toBe(true);
    }
  });

  test("UF2-03 fails with QA_ASSERTION_FAILED on ORIGIN_REJECTED boilerplate reply", async () => {
    const { deps } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text.includes("V60")) {
        return {
          id: 803,
          text: "Maaf, Rumah Kopi Banjarsengon hanya menyediakan kopi single-origin Gunung Argopuro (Java Rengganis).",
        };
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf2_03 = report.steps.find((s) => s.id === "UF2-03");
    expect(uf2_03?.status).toBe("FAIL");
    expect(report.overallStatus).toBe("FAIL");
    expect(
      report.errors.some((e) => e.stepId === "UF2-03" && e.code === "QA_ASSERTION_FAILED"),
    ).toBe(true);
  });

  test("UF2-03 fails with QA_ASSERTION_FAILED on Hermes busy fallback error reply", async () => {
    const { deps } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text.includes("V60")) {
        return {
          id: 804,
          text: "Maaf, sistem sedang sibuk. Silakan coba lagi beberapa saat.",
        };
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf2_03 = report.steps.find((s) => s.id === "UF2-03");
    expect(uf2_03?.status).toBe("FAIL");
    expect(report.overallStatus).toBe("FAIL");
    expect(
      report.errors.some((e) => e.stepId === "UF2-03" && e.code === "QA_ASSERTION_FAILED"),
    ).toBe(true);
  });

  test("UF2-03 fails with QA_ASSERTION_FAILED on Hermes generic error fallback reply", async () => {
    const { deps } = makeHappyDeps();
    const baseSend = deps.telegram.sendAndWaitReply;
    deps.telegram.sendAndWaitReply = async (text, opts) => {
      if (text.includes("V60")) {
        return {
          id: 805,
          text: "Maaf, terjadi kendala saat memproses permintaan Anda.",
        };
      }
      return baseSend(text, opts);
    };

    const report = await runQaSuite(deps, TEST_CFG);
    const uf2_03 = report.steps.find((s) => s.id === "UF2-03");
    expect(uf2_03?.status).toBe("FAIL");
    expect(report.overallStatus).toBe("FAIL");
    expect(
      report.errors.some((e) => e.stepId === "UF2-03" && e.code === "QA_ASSERTION_FAILED"),
    ).toBe(true);
  });
});
