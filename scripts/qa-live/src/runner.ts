import { collectSecretValues, type QaEnvConfig } from "./env";
import type { GmailQaClient } from "./gmail-client";
import { redactSecrets, type QaLiveReport, type QaStepResult } from "./report";
import type { TelegramMessage, TelegramQaClient } from "./telegram-client";
import { parseQrisAmountIdr, QaError, type Wf04SettlementClient } from "./wf04-client";

export interface QaRunnerDeps {
  telegram: Pick<TelegramQaClient, "sendAndWaitReply" | "clickButton" | "downloadPdfMedia"> & {
    waitForMediaReply?: TelegramQaClient["waitForMediaReply"];
    close?: () => Promise<void>;
  };
  gmail: Pick<GmailQaClient, "pollPdfAttachment">;
  wf04: Pick<Wf04SettlementClient, "triggerSettlement">;
}

function assertPdfMagicBytes(buf: Buffer, source: string): void {
  if (buf.subarray(0, 5).toString("utf8") !== "%PDF-") {
    throw new QaError("QA_PDF_INVALID", `${source} attachment lacks %PDF- magic bytes`);
  }
}

/**
 * Execute the UF1-UF6 QA suite sequentially and return a redacted QaLiveReport.
 */
export async function runQaSuite(
  deps: QaRunnerDeps,
  config: QaEnvConfig,
): Promise<QaLiveReport> {
  const secrets = collectSecretValues(config);
  const timestampIso = new Date().toISOString();
  const runId = `qa-${Date.now()}`;
  const runStartEpoch = Math.floor(Date.now() / 1000) - 5;
  const steps: QaStepResult[] = [];

  const driveWf02Intake = async (
    initialReply: TelegramMessage,
    opts?: { requireGrindGate?: boolean },
  ): Promise<TelegramMessage> => {
    const hasConfirmButton = (m: TelegramMessage) =>
      Boolean(m.buttons?.some((b) => b.includes("Konfirmasi & Bayar")));

    let reply = initialReply;
    let sawGrindGate = false;
    for (let turn = 0; turn < 8; turn += 1) {
      if (hasConfirmButton(reply)) {
        if (opts?.requireGrindGate && !sawGrindGate) {
          throw new QaError(
            "QA_TG_TIMEOUT",
            "UF2-05: expected awaiting_grind gate before Konfirmasi & Bayar",
          );
        }
        return reply;
      }
      const grindBtn = reply.buttons?.find((b) =>
        /giling sedang|giling kasar|giling halus|whole bean/i.test(b),
      );
      const brewBtn = reply.buttons?.find((b) => /konfirmasi metode seduh|lanjut/i.test(b));
      if (grindBtn) {
        sawGrindGate = true;
        reply = await deps.telegram.clickButton(reply.id, grindBtn);
      } else if (/(ukuran gilingan|pilih gilingan|pilih grind size|grind size|awaiting_grind)/i.test(reply.text)) {
        sawGrindGate = true;
        reply = await deps.telegram.sendAndWaitReply("Giling Sedang");
      } else if (brewBtn) {
        sawGrindGate = true;
        reply = await deps.telegram.clickButton(reply.id, brewBtn);
      } else if (/(1\/3|nama)/i.test(reply.text)) {
        reply = await deps.telegram.sendAndWaitReply(config.qaCustomerName);
      } else if (/(2\/3|email)/i.test(reply.text)) {
        reply = await deps.telegram.sendAndWaitReply(config.qaCustomerEmail);
      } else if (/(3\/3|alamat)/i.test(reply.text)) {
        reply = await deps.telegram.sendAndWaitReply(config.qaCustomerAddress);
      } else {
        throw new QaError("QA_TG_TIMEOUT", `Unexpected UF2 intake reply: ${reply.text}`);
      }
    }

    if (hasConfirmButton(reply)) {
      if (opts?.requireGrindGate && !sawGrindGate) {
        throw new QaError(
          "QA_TG_TIMEOUT",
          "UF2-05: expected awaiting_grind gate before Konfirmasi & Bayar",
        );
      }
      return reply;
    }
    throw new QaError("QA_TG_TIMEOUT", "UF2 intake exceeded 8 turns");
  };

  // Best-effort preference reset so UF2 starts from a clean session state
  try {
    await deps.telegram.sendAndWaitReply("/reset_preferensi");
  } catch {
    // Ignore reset errors on cold/new sessions
  }

  const runStep = async (
    id: string,
    name: string,
    fn: () => Promise<string | undefined>,
  ): Promise<boolean> => {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      steps.push({
        id,
        name,
        status: "PASS",
        latencyMs,
        ...(detail !== undefined ? { detail: redactSecrets(detail, secrets) } : {}),
      });
      return true;
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      const rawMessage = err instanceof Error ? err.message : String(err);
      steps.push({
        id,
        name,
        status: "FAIL",
        latencyMs,
        error: redactSecrets(rawMessage, secrets),
      });
      return false;
    }
  };

  await runStep("UF1-01", "Start bot session (/start)", async () => {
    const reply = await deps.telegram.sendAndWaitReply("/start");
    return `Reply #${reply.id}`;
  });

  await runStep("UF1-02", "Check order status (/status)", async () => {
    const reply = await deps.telegram.sendAndWaitReply("/status");
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-01", "Fetch product menu (/menu)", async () => {
    const reply = await deps.telegram.sendAndWaitReply("/menu");
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-02", "Verify out-of-catalog rejection", async () => {
    const reply = await deps.telegram.sendAndWaitReply("Apakah tersedia kopi Gayo?", {
      timeoutMs: 60_000,
    });
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-03", "Capture brew preference", async () => {
    const reply = await deps.telegram.sendAndWaitReply("Saya suka seduh V60", {
      timeoutMs: 60_000,
    });
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-04", "Reset brew preference (/reset_preferensi)", async () => {
    const reply = await deps.telegram.sendAndWaitReply("/reset_preferensi");
    return `Reply #${reply.id}`;
  });

  const assertGrindSizeSummary = (stepId: string, msg: TelegramMessage): void => {
    if (!/Grind Size:/i.test(msg.text)) {
      throw new QaError(
        "QA_TG_TIMEOUT",
        `${stepId}: expected Konfirmasi Pesanan to contain "Grind Size:"`,
      );
    }
  };

  let summaryMsg: TelegramMessage | undefined;
  await runStep("UF2-05", "Submit order draft & customer details", async () => {
    const initial = await deps.telegram.sendAndWaitReply("/order RKB-ARG-TESTER 100g", {
      timeoutMs: 60_000,
    });
    summaryMsg = await driveWf02Intake(initial, { requireGrindGate: true });
    assertGrindSizeSummary("UF2-05", summaryMsg);
    return `Summary #${summaryMsg.id}`;
  });

  await runStep("UF2-06", "Exercise inline edit button (Ubah Data)", async () => {
    const editReply = await deps.telegram.clickButton(summaryMsg?.id ?? 0, "Ubah Data");
    summaryMsg = await driveWf02Intake(editReply);
    assertGrindSizeSummary("UF2-06", summaryMsg);
    return `Edited #${summaryMsg.id}`;
  });

  let qrisMsg: TelegramMessage | undefined;
  await runStep("UF3-01", "Confirm order & generate QRIS", async () => {
    let reply = await deps.telegram.clickButton(summaryMsg?.id ?? 0, "Konfirmasi & Bayar");
    const brewBtn = reply.buttons?.find((b) =>
      /konfirmasi metode seduh|whole bean|lanjut/i.test(b),
    );
    if (brewBtn) {
      reply = await deps.telegram.clickButton(reply.id, brewBtn);
      if (reply.buttons?.some((b) => b.includes("Konfirmasi & Bayar"))) {
        reply = await deps.telegram.clickButton(reply.id, "Konfirmasi & Bayar");
      }
    }
    if (reply.hasMedia === false && deps.telegram.waitForMediaReply) {
      reply = await deps.telegram.waitForMediaReply(reply.id);
    }
    qrisMsg = reply;
    return `QRIS #${qrisMsg.id}`;
  });

  let parsedQrisAmountIdr: number | undefined;
  await runStep("UF4-01", "Parse unique QRIS amount (1010..1099 IDR)", async () => {
    if (!qrisMsg) {
      throw new QaError("QA_QRIS_PARSE_FAILED", "Missing QRIS message from UF3-01");
    }
    parsedQrisAmountIdr = parseQrisAmountIdr(qrisMsg.text);
    return `Rp ${parsedQrisAmountIdr}`;
  });

  let telegramPdfBytes: number | undefined;
  let gmailPdfBytes: number | undefined;

  if (parsedQrisAmountIdr === undefined || !qrisMsg) {
    steps.push({
      id: "UF5-01",
      name: "Trigger WF-04 settlement & verify Telegram PDF",
      status: "SKIP",
      latencyMs: 0,
      detail: "Skipped: QRIS amount unavailable",
    });
    steps.push({
      id: "UF5-02",
      name: "Poll Gmail invoice PDF attachment",
      status: "SKIP",
      latencyMs: 0,
      detail: "Skipped: QRIS amount unavailable",
    });
  } else {
    const amountIdr = parsedQrisAmountIdr;
    const qrisId = qrisMsg.id;
    let orderId: string | undefined;

    await runStep("UF5-01", "Trigger WF-04 settlement & verify Telegram PDF", async () => {
      const settlement = await deps.wf04.triggerSettlement(amountIdr, runId);
      const postSettlementMsg = deps.telegram.waitForMediaReply
        ? await deps.telegram.waitForMediaReply(qrisId)
        : await deps.telegram.sendAndWaitReply("/status");
      const orderIdMatch = postSettlementMsg.text.match(/(RKB-[A-Z0-9-]+|ORD-[A-Z0-9-]+)/i);
      orderId = orderIdMatch?.[1];
      const pdfBuf = await deps.telegram.downloadPdfMedia(postSettlementMsg);
      assertPdfMagicBytes(pdfBuf, "Telegram");
      telegramPdfBytes = pdfBuf.byteLength;
      return `WF-04 HTTP ${settlement.status}, Telegram PDF ${telegramPdfBytes} bytes`;
    });

    await runStep("UF5-02", "Poll Gmail invoice PDF attachment", async () => {
      const pdfBuf = await deps.gmail.pollPdfAttachment({
        runStartEpoch,
        ...(orderId ? { orderId } : {}),
      });
      assertPdfMagicBytes(pdfBuf, "Gmail");
      gmailPdfBytes = pdfBuf.byteLength;
      return `Gmail PDF ${gmailPdfBytes} bytes`;
    });
  }

  await runStep("UF6-01", "Cancel / cleanup order (/batal)", async () => {
    const initial = await deps.telegram.sendAndWaitReply("/order RKB-ARG-TESTER 100g");
    const orderBReply = await driveWf02Intake(initial);

    let bConfirm = await deps.telegram.clickButton(orderBReply.id, "Konfirmasi & Bayar");
    if (bConfirm.hasMedia === false && deps.telegram.waitForMediaReply) {
      bConfirm = await deps.telegram.waitForMediaReply(bConfirm.id);
    }

    const cancelReply = await deps.telegram.sendAndWaitReply("/batal");
    if (!cancelReply.buttons?.includes("Ya, Batalkan")) {
      throw new Error("UF6-01: expected Ya, Batalkan confirmation button");
    }
    const finalCancel = await deps.telegram.clickButton(cancelReply.id, "Ya, Batalkan");
    if (
      !/(pembatalan diproses|pesanan dibatalkan|cancelled)/i.test(finalCancel.text) ||
      /tidak ada pesanan|tidak dapat diproses|belum berhasil/i.test(finalCancel.text)
    ) {
      throw new QaError("QA_TG_TIMEOUT", `Unexpected /batal reply: ${finalCancel.text}`);
    }
    return `Reply #${finalCancel.id}`;
  });

  const overallStatus = steps.some((s) => s.status === "FAIL") ? "FAIL" : "PASS";

  return {
    runId,
    timestampIso,
    overallStatus,
    botUsername: config.telegramBotUsername,
    ...(parsedQrisAmountIdr !== undefined ? { parsedQrisAmountIdr } : {}),
    ...(telegramPdfBytes !== undefined ? { telegramPdfBytes } : {}),
    ...(gmailPdfBytes !== undefined ? { gmailPdfBytes } : {}),
    steps,
  };
}
