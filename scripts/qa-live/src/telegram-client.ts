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
  sendAndWait?(bot: string, text: string, timeoutMs: number): Promise<TelegramMessage | null>;
  waitNewMessage(bot: string, minId: number, timeoutMs: number): Promise<TelegramMessage | null>;
  getMessages(bot: string, minId: number, limit?: number): Promise<TelegramMessage[]>;
  clickButton(bot: string, msgId: number, buttonText: string, timeoutMs: number): Promise<TelegramMessage>;
  downloadMedia(msg: TelegramMessage): Promise<Buffer>;
  waitForMediaReply?(
    bot: string,
    minId: number,
    opts?: { timeoutMs?: number; pollIntervalMs?: number },
  ): Promise<TelegramMessage>;
  close?(): Promise<void>;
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
    if (this.transport.sendAndWait) {
      const reply = await this.withFloodGuard(() =>
        this.transport.sendAndWait!(this.botUsername, text, timeoutMs),
      );
      if (reply) {
        return reply;
      }
      throw new QaError("QA_TG_TIMEOUT", `Timed out waiting for bot reply after sending '${text}'`);
    }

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

  async waitForMediaReply(
    minId: number,
    opts?: { timeoutMs?: number; pollIntervalMs?: number },
  ): Promise<TelegramMessage> {
    if (this.transport.waitForMediaReply) {
      return this.withFloodGuard(() =>
        this.transport.waitForMediaReply!(this.botUsername, minId, opts),
      );
    }

    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const pollIntervalMs = opts?.pollIntervalMs ?? 1_000;
    const deadline = Date.now() + timeoutMs;
    let cursorId = minId;

    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const waited = await this.withFloodGuard(() =>
        this.transport.waitNewMessage(this.botUsername, cursorId, Math.min(remaining, pollIntervalMs)),
      );
      if (waited && waited.id > minId) {
        if (waited.hasMedia !== false) {
          return waited;
        }
        cursorId = Math.max(cursorId, waited.id);
      }

      const messages = await this.withFloodGuard(() =>
        this.transport.getMessages(this.botUsername, minId, 10),
      );
      const mediaReply = messages.find((m) => m.id > minId && m.hasMedia !== false);
      if (mediaReply) {
        return mediaReply;
      }

      if (waited !== null) {
        const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
        if (sleepMs > 0) {
          await sleep(sleepMs);
        }
      }
    }

    throw new QaError("QA_TG_TIMEOUT", `Timed out waiting for media reply after message ${minId}`);
  }

  async close(): Promise<void> {
    await this.transport.close?.();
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

  const startWaitNewMessage = (
    bot: string,
    getMinId: () => number | null,
    timeoutMs: number,
  ): { promise: Promise<TelegramMessage | null>; cancel: () => void } => {
    const eventFilter = new NewMessage({ chats: [bot], incoming: true });
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const buffered: TelegramMessage[] = [];
    let resolvePromise: (value: TelegramMessage | null) => void = () => {};

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      client.removeEventHandler(handler, eventFilter);
    };

    const handler = (event: NewMessageEvent) => {
      const raw = event.message as unknown as GramJsRawMessage;
      if (!raw || settled) return;
      const msg = toTelegramMessage(raw);
      const minId = getMinId();
      if (minId === null) {
        buffered.push(msg);
        return;
      }
      if (msg.id > minId) {
        settled = true;
        cleanup();
        resolvePromise(msg);
      }
    };

    client.addEventHandler(handler, eventFilter);

    const promise = new Promise<TelegramMessage | null>((resolve) => {
      resolvePromise = (val) => {
        const minId = getMinId();
        if (val === null && minId !== null) {
          const hit = buffered.find((m) => m.id > minId);
          if (hit) {
            resolve(hit);
            return;
          }
        }
        resolve(val);
      };
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          resolvePromise(null);
        }
      }, timeoutMs);
    });

    const cancel = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolvePromise(null);
      }
    };

    return { promise, cancel };
  };

  const waitNewMessage = async (
    bot: string,
    minId: number,
    timeoutMs: number,
  ): Promise<TelegramMessage | null> => {
    return startWaitNewMessage(bot, () => minId, timeoutMs).promise;
  };

  return {
    sendMessage: async (bot, text) => {
      const sent = (await client.sendMessage(bot, { message: text })) as unknown as GramJsRawMessage;
      return toTelegramMessage(sent);
    },
    sendAndWait: async (bot, text, timeoutMs) => {
      let sentId: number | null = null;
      const waiter = startWaitNewMessage(bot, () => sentId, timeoutMs);
      try {
        const sent = (await client.sendMessage(bot, { message: text })) as unknown as GramJsRawMessage;
        sentId = sent.id;
        const waited = await waiter.promise;
        if (waited) return waited;
        const list = (await client.getMessages(bot, { limit: 10, minId: sent.id })) as unknown as GramJsRawMessage[];
        return list.map(toTelegramMessage).find((m) => m.id > sent.id) ?? null;
      } catch (err) {
        waiter.cancel();
        throw err;
      }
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
            const waiter = startWaitNewMessage(bot, () => msgId, timeoutMs);
            try {
              await btn.click();
              const reply = await waiter.promise;
              if (reply) return reply;
            } catch (err) {
              waiter.cancel();
              throw err;
            }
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
    close: async () => {
      await client.destroy();
    },
  };
}
