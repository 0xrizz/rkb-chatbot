import { describe, expect, test } from "bun:test";
import { GmailQaClient } from "../src/gmail-client";
import { TelegramQaClient, type TelegramTransport } from "../src/telegram-client";
import { Wf04SettlementClient, parseQrisAmountIdr, type FetchLike } from "../src/wf04-client";

const BASE_CONFIG = {
  telegramApiId: 123456,
  telegramApiHash: "tg-hash",
  telegramSessionString: "tg-session",
  telegramBotUsername: "stagingrkbchatbot",
  gmailClientId: "cid",
  gmailClientSecret: "csecret",
  gmailRefreshToken: "rtoken",
  gmailFromFilter: "invoice@rkb-chatbot-hobby.my.id",
  n8nBaseUrl: "https://n8n.example.com",
  settlementSecret: "settle-secret",
  qaCustomerName: "QA",
  qaCustomerEmail: "qa@example.com",
  qaCustomerAddress: "Surabaya",
};

describe("TKT-019: QRIS parser & WF-04 client", () => {
  test("parses Rp 1.042 and posts x-settlement-secret to WF-04", async () => {
    const amount = parseQrisAmountIdr("Total Tagihan: Rp 1.042\nBerlaku 30 menit");
    expect(amount).toBe(1042);

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = new Wf04SettlementClient(BASE_CONFIG, mockFetch);
    const res = await client.triggerSettlement(amount, "qa-live-run1");
    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://n8n.example.com/webhook/settlement-matching");
    expect(capturedHeaders["x-settlement-secret"]).toBe("settle-secret");
    expect(capturedBody.amount_paid).toBe(1042);
    expect(capturedBody.settlement_ref_id).toBe("qa-live-run1");
  });

  test("rejects QRIS amounts outside 1010..1099 with QA_QRIS_PARSE_FAILED", () => {
    expect(() => parseQrisAmountIdr("Total: Rp 999")).toThrow(/QA_QRIS_PARSE_FAILED/);
    expect(() => parseQrisAmountIdr("Total: Rp 1.100")).toThrow(/QA_QRIS_PARSE_FAILED/);
    expect(() => parseQrisAmountIdr("Total: Rp 1.042.000")).toThrow(/QA_QRIS_PARSE_FAILED/);
    expect(() => parseQrisAmountIdr("Total: Rp 1.0420")).toThrow(/QA_QRIS_PARSE_FAILED/);
    expect(() => parseQrisAmountIdr("No price here")).toThrow(/QA_QRIS_PARSE_FAILED/);
  });
});

describe("TKT-019: Gmail REST v1 client", () => {
  test("decodes URL-safe base64 attachment and verifies %PDF- header", async () => {
    const pdfRaw = Buffer.from("%PDF-1.4\n1 0 obj\n", "utf8");
    const base64url = pdfRaw.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
      }
      if (url.endsWith("/messages?q=from%3Ainvoice%40rkb-chatbot-hobby.my.id&maxResults=5")) {
        return new Response(JSON.stringify({ messages: [{ id: "msg-1" }] }), { status: 200 });
      }
      if (url.endsWith("/messages/msg-1")) {
        return new Response(
          JSON.stringify({
            payload: { parts: [{ mimeType: "application/pdf", body: { attachmentId: "att-1" } }] },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/messages/msg-1/attachments/att-1")) {
        return new Response(JSON.stringify({ data: base64url }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    const pdf = await gmail.pollPdfAttachment({ timeoutMs: 200, pollIntervalMs: 10 });
    expect(pdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });

  test("fails with QA_GMAIL_AUTH_FAILED on 400 invalid_grant", async () => {
    const mockFetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    await expect(gmail.refreshAccessToken()).rejects.toThrow(/QA_GMAIL_AUTH_FAILED/);
  });

  test("fails with QA_PDF_INVALID when attachment lacks %PDF- magic bytes", async () => {
    const badB64Url = Buffer.from("NOT_A_PDF", "utf8").toString("base64url");
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
      }
      if (url.includes("/messages?")) {
        return new Response(JSON.stringify({ messages: [{ id: "msg-1" }] }), { status: 200 });
      }
      if (url.endsWith("/messages/msg-1")) {
        return new Response(
          JSON.stringify({
            payload: { parts: [{ mimeType: "application/pdf", body: { attachmentId: "att-1" } }] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: badB64Url }), { status: 200 });
    };
    const gmail = new GmailQaClient(BASE_CONFIG, mockFetch);
    await expect(gmail.pollPdfAttachment({ timeoutMs: 200, pollIntervalMs: 10 })).rejects.toThrow(/QA_PDF_INVALID/);
  });
});

describe("TKT-019: Telegram GramJS adapter", () => {
  test("falls back to getMessages when NewMessage misses and fails fast on FloodWait > 60s", async () => {
    const transport: TelegramTransport = {
      sendMessage: async () => ({ id: 10, text: "/start" }),
      waitNewMessage: async () => null,
      getMessages: async (_bot, minId) => [{ id: minId + 1, text: "Halo! Pilih menu" }],
      clickButton: async () => ({ id: 12, text: "QRIS" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
    };
    const tg = new TelegramQaClient(transport, "stagingrkbchatbot");
    const reply = await tg.sendAndWaitReply("/start", { timeoutMs: 20 });
    expect(reply.text).toContain("Halo!");

    const floodTransport: TelegramTransport = {
      ...transport,
      sendMessage: async () => {
        const err = new Error("A wait of 65 seconds is required") as Error & { seconds: number };
        err.name = "FloodWaitError";
        err.seconds = 65;
        throw err;
      },
    };
    const floodTg = new TelegramQaClient(floodTransport, "stagingrkbchatbot");
    await expect(floodTg.sendAndWaitReply("/start")).rejects.toThrow(/QA_TG_FLOOD_WAIT/);
  });

  test("waitForMediaReply skips non-media messages and close() delegates to transport", async () => {
    let closed = false;
    let pollCount = 0;
    const transport: TelegramTransport = {
      sendMessage: async () => ({ id: 10, text: "/start" }),
      waitNewMessage: async (_bot, minId) => {
        if (minId === 50) return { id: 51, text: "Pembayaran terverifikasi", hasMedia: false };
        return null;
      },
      getMessages: async () => {
        pollCount += 1;
        if (pollCount >= 2) {
          return [{ id: 52, text: "Invoice", hasMedia: true }];
        }
        return [{ id: 51, text: "Pembayaran terverifikasi", hasMedia: false }];
      },
      clickButton: async () => ({ id: 12, text: "QRIS" }),
      downloadMedia: async () => Buffer.from("%PDF-1.4"),
      close: async () => {
        closed = true;
      },
    };
    const tg = new TelegramQaClient(transport, "stagingrkbchatbot");
    const mediaMsg = await tg.waitForMediaReply(50, { timeoutMs: 200, pollIntervalMs: 10 });
    expect(mediaMsg.id).toBe(52);
    expect(mediaMsg.hasMedia).toBe(true);
    await tg.close();
    expect(closed).toBe(true);
  });
});
