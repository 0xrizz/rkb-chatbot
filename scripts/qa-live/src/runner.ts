import { collectSecretValues, type QaEnvConfig } from "./env";
import type { GmailQaClient } from "./gmail-client";
import {
  redactSecrets,
  type QaErrorSummary,
  type QaLiveReport,
  type QaStepResult,
  type QaTraceEvent,
  type QaTraceReply,
} from "./report";

export interface QaSuiteResult extends QaLiveReport {
  events: QaTraceEvent[];
}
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

function formatCause(cause: unknown): string | undefined {
  if (cause === undefined) return undefined;
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

function hasConfirmButton(m: TelegramMessage | undefined): boolean {
  return Boolean(
    m?.buttons?.some((b) => b.includes("Konfirmasi Checkout") || b.includes("Konfirmasi & Bayar")),
  );
}

function findConfirmButton(m: TelegramMessage | undefined): string {
  return (
    m?.buttons?.find((b) => b.includes("Konfirmasi Checkout") || b.includes("Konfirmasi & Bayar")) ??
    "🛒 Konfirmasi Checkout"
  );
}

/**
 * Returns true if a Telegram message is a trailing checkout acknowledgment
 * ("Pesanan diterima!") that should be skipped when waiting for a /batal reply.
 */
export function isTrailingCheckoutAck(text: string): boolean {
  return /^\s*Pesanan diterima!/i.test(text);
}

/**
 * Execute the UF1-UF6 QA suite sequentially and return a redacted QaSuiteResult.
 */
export async function runQaSuite(
  deps: QaRunnerDeps,
  config: QaEnvConfig,
): Promise<QaSuiteResult> {
  const secrets = collectSecretValues(config);
  const timestampIso = new Date().toISOString();
  const runId = `qa-${Date.now()}`;
  const runStartEpoch = Math.floor(Date.now() / 1000) - 5;
  const steps: QaStepResult[] = [];
  const errors: QaErrorSummary[] = [];
  const events: QaTraceEvent[] = [];
  let activeStepId = "PRELUDE";

  const recordTrace = (event: Omit<QaTraceEvent, "runId" | "timestampIso">): void => {
    const reply: QaTraceReply | undefined = event.reply
      ? {
          id: event.reply.id,
          text: redactSecrets(event.reply.text, secrets),
          ...(event.reply.buttons ? { buttons: event.reply.buttons } : {}),
          ...(event.reply.hasMedia !== undefined ? { hasMedia: event.reply.hasMedia } : {}),
        }
      : undefined;
    events.push({
      runId,
      timestampIso: new Date().toISOString(),
      stepId: event.stepId,
      action: redactSecrets(event.action, secrets),
      ...(reply ? { reply } : {}),
      latencyMs: event.latencyMs,
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      ...(event.stack ? { stack: redactSecrets(event.stack, secrets) } : {}),
      ...(event.cause ? { cause: redactSecrets(event.cause, secrets) } : {}),
    });
  };

  const sendAndWaitReply = async (
    text: string,
    opts?: { timeoutMs?: number; match?: (msg: TelegramMessage) => boolean },
  ): Promise<TelegramMessage> => {
    const t0 = performance.now();
    const reply = await deps.telegram.sendAndWaitReply(text, opts);
    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    recordTrace({
      stepId: activeStepId,
      action: `send:${text}`,
      reply,
      latencyMs,
    });
    return reply;
  };

  const clickButton = async (msgId: number, buttonLabel: string): Promise<TelegramMessage> => {
    const t0 = performance.now();
    const reply = await deps.telegram.clickButton(msgId, buttonLabel);
    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    recordTrace({
      stepId: activeStepId,
      action: `click:${buttonLabel}`,
      reply,
      latencyMs,
    });
    return reply;
  };

  const driveWf02Intake = async (
    initialReply: TelegramMessage,
    opts?: { requireGrindGate?: boolean },
  ): Promise<TelegramMessage> => {
    let reply = initialReply;
    let sawGrindGate = false;
    for (let turn = 0; turn < 8; turn += 1) {
      if (hasConfirmButton(reply)) {
        if (opts?.requireGrindGate && !sawGrindGate) {
          throw new QaError(
            "QA_TG_TIMEOUT",
            "UF2-05: expected awaiting_grind gate before Konfirmasi Checkout",
          );
        }
        return reply;
      }
      const grindBtn = reply.buttons?.find(
        (b) =>
          /giling sedang|giling kasar|giling halus|whole bean/i.test(b) && !b.startsWith("✓"),
      );
      const brewBtn = reply.buttons?.find((b) => /konfirmasi metode seduh|lanjut/i.test(b));
      if (brewBtn) {
        sawGrindGate = true;
        reply = await clickButton(reply.id, brewBtn);
      } else if (grindBtn) {
        sawGrindGate = true;
        reply = await clickButton(reply.id, grindBtn);
      } else if (/(ukuran gilingan|pilih gilingan|pilih grind size|grind size|awaiting_grind)/i.test(reply.text)) {
        sawGrindGate = true;
        reply = await sendAndWaitReply("Giling Sedang");
      } else if (/(1\/3|nama lengkap|masukkan\s+(?:<b>)?nama)/i.test(reply.text)) {
        reply = await sendAndWaitReply(config.qaCustomerName);
      } else if (/(2\/3|alamat email|masukkan\s+(?:<b>)?(?:alamat\s+)?email)/i.test(reply.text)) {
        reply = await sendAndWaitReply(config.qaCustomerEmail);
      } else if (/(3\/3|alamat pengiriman|masukkan\s+(?:<b>)?alamat(?!\s*email))/i.test(reply.text)) {
        reply = await sendAndWaitReply(config.qaCustomerAddress);
      } else {
        throw new QaError("QA_TG_TIMEOUT", `Unexpected UF2 intake reply: ${reply.text}`);
      }
    }

    if (hasConfirmButton(reply)) {
      if (opts?.requireGrindGate && !sawGrindGate) {
        throw new QaError(
          "QA_TG_TIMEOUT",
          "UF2-05: expected awaiting_grind gate before Konfirmasi Checkout",
        );
      }
      return reply;
    }
    throw new QaError("QA_TG_TIMEOUT", "UF2 intake exceeded 8 turns");
  };

  // Best-effort preference reset so UF2 starts from a clean session state
  try {
    await sendAndWaitReply("/reset_preferensi");
  } catch {
    // Ignore reset errors on cold/new sessions
  }

  const runStep = async (
    id: string,
    name: string,
    fn: () => Promise<string | undefined>,
  ): Promise<boolean> => {
    const t0 = performance.now();
    activeStepId = id;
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
      const code = err instanceof QaError ? err.code : "QA_STEP_ERROR";
      const message = redactSecrets(rawMessage, secrets);
      const stack = err instanceof Error && err.stack ? redactSecrets(err.stack, secrets) : undefined;
      const rawCause =
        err instanceof Error && "cause" in err
          ? formatCause((err as Error & { cause?: unknown }).cause)
          : undefined;
      const cause = rawCause !== undefined ? redactSecrets(rawCause, secrets) : undefined;
      errors.push({
        stepId: id,
        code,
        message,
        ...(stack ? { stack } : {}),
        ...(cause ? { cause } : {}),
      });
      recordTrace({
        stepId: id,
        action: `error:${name}`,
        latencyMs,
        errorCode: code,
        ...(stack ? { stack } : {}),
        ...(cause ? { cause } : {}),
      });
      steps.push({
        id,
        name,
        status: "FAIL",
        latencyMs,
        error: message,
      });
      return false;
    }
  };

  await runStep("UF1-01", "Start bot session (/start)", async () => {
    const reply = await sendAndWaitReply("/start");
    return `Reply #${reply.id}`;
  });

  await runStep("UF1-02", "Check order status (/status)", async () => {
    const reply = await sendAndWaitReply("/status");
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-01", "Fetch product menu (/menu)", async () => {
    const reply = await sendAndWaitReply("/menu");
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-02", "Verify out-of-catalog rejection", async () => {
    const reply = await sendAndWaitReply("Apakah tersedia kopi Gayo?", {
      timeoutMs: 60_000,
    });
    if (!/hanya menyediakan.*argopuro/i.test(reply.text)) {
      throw new QaError(
        "QA_ASSERTION_FAILED",
        "UF2-02 expected Argopuro-only rejection for Gayo query",
      );
    }
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-03", "Capture brew preference", async () => {
    const reply = await sendAndWaitReply("Saya suka seduh V60", {
      timeoutMs: 60_000,
    });
    if (reply.text.trim().length === 0) {
      throw new QaError("QA_ASSERTION_FAILED", "UF2-03 received empty reply");
    }
    if (
      /(hanya menyediakan kopi single-origin|maaf, rumah kopi banjarsengon hanya menyediakan)/i.test(
        reply.text,
      )
    ) {
      throw new QaError("QA_ASSERTION_FAILED", "UF2-03 received ORIGIN_REJECTED boilerplate");
    }
    if (/(sedang sibuk|gagal menghubungi|terjadi kendala)/i.test(reply.text)) {
      throw new QaError("QA_ASSERTION_FAILED", "UF2-03 received Hermes fallback error");
    }
    return `Reply #${reply.id}`;
  });

  await runStep("UF2-04", "Reset brew preference (/reset_preferensi)", async () => {
    const reply = await sendAndWaitReply("/reset_preferensi", { timeoutMs: 60_000 });
    return `Reply #${reply.id}`;
  });

  const assertGrindSizeSummary = (stepId: string, msg: TelegramMessage): void => {
    if (!/Gilingan:|Grind Size:/i.test(msg.text)) {
      throw new QaError(
        "QA_TG_TIMEOUT",
        `${stepId}: expected Konfirmasi Pesanan to contain "Gilingan:" or "Grind Size:"`,
      );
    }
  };

  let summaryMsg: TelegramMessage | undefined;
  await runStep("UF2-05", "Submit order draft & customer details", async () => {
    const initial = await sendAndWaitReply("/order RKB-ARG-TESTER 100g", {
      timeoutMs: 60_000,
    });
    summaryMsg = await driveWf02Intake(initial, { requireGrindGate: true });
    assertGrindSizeSummary("UF2-05", summaryMsg);
    return `Summary #${summaryMsg.id}`;
  });

  await runStep("UF2-06", "Exercise inline edit / grind toggle on summary", async () => {
    if (summaryMsg?.buttons?.includes("Ubah Data")) {
      const editReply = await clickButton(summaryMsg.id, "Ubah Data");
      summaryMsg = await driveWf02Intake(editReply);
    } else {
      const altGrindBtn =
        summaryMsg?.buttons?.find(
          (b) =>
            /giling kasar|giling sedang|giling halus|whole bean/i.test(b) && !b.startsWith("✓"),
        ) ?? "Giling Kasar";
      const grindReply = await clickButton(summaryMsg?.id ?? 0, altGrindBtn);
      summaryMsg = await driveWf02Intake(grindReply);
    }
    assertGrindSizeSummary("UF2-06", summaryMsg);
    return `Edited #${summaryMsg.id}`;
  });

  let qrisMsg: TelegramMessage | undefined;
  await runStep("UF3-01", "Confirm order & generate QRIS", async () => {
    const confirmLabel = findConfirmButton(summaryMsg);
    let reply = await clickButton(summaryMsg?.id ?? 0, confirmLabel);
    const brewBtn = reply.buttons?.find((b) =>
      /konfirmasi metode seduh|whole bean|lanjut/i.test(b),
    );
    if (brewBtn) {
      reply = await clickButton(reply.id, brewBtn);
      if (hasConfirmButton(reply)) {
        reply = await clickButton(reply.id, findConfirmButton(reply));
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
        : await sendAndWaitReply("/status");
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
    const initial = await sendAndWaitReply("/order RKB-ARG-TESTER 100g", { timeoutMs: 60_000 });
    const orderBReply = await driveWf02Intake(initial);

    let bConfirm = await clickButton(orderBReply.id, findConfirmButton(orderBReply));
    if (bConfirm.hasMedia === false && deps.telegram.waitForMediaReply) {
      bConfirm = await deps.telegram.waitForMediaReply(bConfirm.id);
    }

    const cancelReply = await sendAndWaitReply("/batal", {
      timeoutMs: 60_000,
      match: (msg) => !isTrailingCheckoutAck(msg.text),
    });
    const finalCancel = cancelReply.buttons?.includes("Ya, Batalkan")
      ? await clickButton(cancelReply.id, "Ya, Batalkan")
      : cancelReply;
    if (
      !/(diajukan untuk dibatalkan|pembatalan diproses|pesanan dibatalkan|cancelled)/i.test(
        finalCancel.text,
      ) ||
      /(tidak ada pesanan|gagal membatalkan|tidak dapat diproses|belum berhasil)/i.test(
        finalCancel.text,
      )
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
    errors,
    events,
  };
}
