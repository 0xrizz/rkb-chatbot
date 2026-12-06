import { TelegramClient } from "telegram";
import { NewMessage, type NewMessageEvent } from "telegram/events";
import { StringSession } from "telegram/sessions";
import type { QaEnvConfig } from "./env";
import { QaError } from "./wf04-client";

export interface TelegramMessage {
  id: number;
  text: string;
  hasMedia?: boolean;
  buttons?: string[];
}

export interface TelegramTransport {
  sendMessage(bot: string, text: string): Promise<TelegramMessage>;
  waitNewMessage(bot: string, minId: number, timeoutMs: number): Promise<TelegramMessage | null>;
  getMessages(bot: string, minId: number, limit?: number): Promise<TelegramMessage[]>;
  clickButton(bot: string, msgId: number, buttonText: string, timeoutMs: number): Promise<TelegramMessage>;
  downloadMedia(msg: TelegramMessage): Promise<Buffer>;
}

function getFloodWaitSeconds(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const candidate = err as { name?: unknown; seconds?: unknown; constructor?: { name?: string } };
  const isFlood = candidate.name === "FloodWaitError" || candidate.constructor?.name === "FloodWaitError";
  if (isFlood && typeof candidate.seconds === "number") {
    return candidate.seconds;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * High-level Telegram QA client with FloodWait handling, getMessages fallback, and PDF validation.
 */
export class TelegramQaClient {
  constructor(
    private readonly transport: TelegramTransport,
    private readonly botUsername: string,
  ) {}

  private async withFloodGuard<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      const seconds = getFloodWaitSeconds(err);
      if (seconds === null) throw err;
      if (seconds > 60) {
        throw new QaError("QA_TG_FLOOD_WAIT", `Telegram FloodWaitError requires ${seconds}s (> 60s limit)`, seconds);
      }
      await sleep(seconds * 1000);
      try {
        return await op();
      } catch (retryErr) {
        const retrySeconds = getFloodWaitSeconds(retryErr);
        if (retrySeconds !== null) {
          throw new QaError(
            "QA_TG_FLOOD_WAIT",
            `Telegram FloodWaitError persisted after retry (${retrySeconds}s)`,
            retrySeconds,
          );
        }
        throw retryErr;
      }
    }
  }

  async sendAndWaitReply(text: string, opts?: { timeoutMs?: number }): Promise<TelegramMessage> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const sent = await this.withFloodGuard(() => this.transport.sendMessage(this.botUsername, text));
    const waited = await this.withFloodGuard(() =>
      this.transport.waitNewMessage(this.botUsername, sent.id, timeoutMs),
    );
    if (waited) {
      return waited;
    }

    const messages = await this.withFloodGuard(() =>
      this.transport.getMessages(this.botUsername, sent.id, 10),
    );
    const reply = messages.find((m) => m.id > sent.id);
    if (!reply) {
      throw new QaError("QA_TG_TIMEOUT", `Timed out waiting for bot reply after message ${sent.id}`);
    }
    return reply;
  }

  async clickButton(msgId: number, buttonText: string, opts?: { timeoutMs?: number }): Promise<TelegramMessage> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    return this.withFloodGuard(() =>
      this.transport.clickButton(this.botUsername, msgId, buttonText, timeoutMs),
    );
  }

  async downloadPdfMedia(msg: TelegramMessage): Promise<Buffer> {
    const buf = await this.withFloodGuard(() => this.transport.downloadMedia(msg));
    if (buf.subarray(0, 5).toString("utf8") !== "%PDF-") {
      throw new QaError("QA_PDF_INVALID", "Telegram media lacks %PDF- magic bytes");
    }
    return buf;
  }
}

interface GramJsRawMessage {
  id: number;
  message?: string;
  text?: string;
  media?: unknown;
  buttons?: Array<Array<{ text?: string; click?: () => Promise<unknown> }>>;
}

function toTelegramMessage(raw: GramJsRawMessage): TelegramMessage {
  const buttons: string[] = [];
  if (Array.isArray(raw.buttons)) {
    for (const row of raw.buttons) {
      for (const btn of row) {
        if (typeof btn.text === "string") {
          buttons.push(btn.text);
        }
      }
    }
  }
  return {
    id: raw.id,
    text: raw.message ?? raw.text ?? "",
    hasMedia: Boolean(raw.media),
    buttons: buttons.length > 0 ? buttons : undefined,
  };
}

/**
 * Create a live GramJS MTProto transport (used only when QA_LIVE_RUN=1).
 */
export async function createGramJsTransport(config: QaEnvConfig): Promise<TelegramTransport> {
  const client = new TelegramClient(
    new StringSession(config.telegramSessionString),
    config.telegramApiId,
    config.telegramApiHash,
    { connectionRetries: 3, floodSleepThreshold: 60 },
  );
  await client.connect();

  const waitNewMessage = async (
    bot: string,
    minId: number,
    timeoutMs: number,
  ): Promise<TelegramMessage | null> => {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          client.removeEventHandler(handler, new NewMessage({ chats: [bot] }));
          resolve(null);
        }
      }, timeoutMs);

      const handler = (event: NewMessageEvent) => {
        const msg = event.message as unknown as GramJsRawMessage;
        if (msg && msg.id > minId && !settled) {
          settled = true;
          clearTimeout(timer);
          client.removeEventHandler(handler, new NewMessage({ chats: [bot] }));
          resolve(toTelegramMessage(msg));
        }
      };

      client.addEventHandler(handler, new NewMessage({ chats: [bot] }));
    });
  };

  return {
    sendMessage: async (bot, text) => {
      const sent = (await client.sendMessage(bot, { message: text })) as unknown as GramJsRawMessage;
      return toTelegramMessage(sent);
    },
    waitNewMessage,
    getMessages: async (bot, minId, limit = 10) => {
      const list = (await client.getMessages(bot, { limit, minId })) as unknown as GramJsRawMessage[];
      return list.map(toTelegramMessage);
    },
    clickButton: async (bot, msgId, buttonText, timeoutMs) => {
      const list = (await client.getMessages(bot, { ids: [msgId] })) as unknown as GramJsRawMessage[];
      const target = list[0];
      if (!target || !Array.isArray(target.buttons)) {
        throw new QaError("QA_TG_TIMEOUT", `Message ${msgId} has no inline buttons`);
      }
      for (const row of target.buttons) {
        for (const btn of row) {
          if (btn.text?.includes(buttonText) && typeof btn.click === "function") {
            await btn.click();
            const reply = await waitNewMessage(bot, msgId, timeoutMs);
            if (reply) return reply;
            const fallback = (await client.getMessages(bot, { limit: 10, minId: msgId })) as unknown as GramJsRawMessage[];
            const found = fallback.map(toTelegramMessage).find((m) => m.id > msgId);
            if (found) return found;
            throw new QaError("QA_TG_TIMEOUT", `Timed out waiting for reply after clicking '${buttonText}'`);
          }
        }
      }
      throw new QaError("QA_TG_TIMEOUT", `Inline button '${buttonText}' not found on message ${msgId}`);
    },
    downloadMedia: async (msg) => {
      const list = (await client.getMessages(config.telegramBotUsername, {
        ids: [msg.id],
      })) as unknown as GramJsRawMessage[];
      const target = list[0];
      if (!target) {
        throw new QaError("QA_PDF_INVALID", `Message ${msg.id} not found for media download`);
      }
      const downloaded = await client.downloadMedia(target as never, {});
      if (Buffer.isBuffer(downloaded)) return downloaded;
      if (typeof downloaded === "string") return Buffer.from(downloaded);
      throw new QaError("QA_PDF_INVALID", "Downloaded Telegram media is empty");
    },
  };
}
