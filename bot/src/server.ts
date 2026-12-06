import { createHash, timingSafeEqual } from "node:crypto";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { BotConfig } from "./config";
import { acquireUpdateIdempotency, type RedisStore } from "./redis";

export type BotIngressMode = "polling" | "webhook";

export function resolveBotMode(
  rawMode: string | undefined,
  telegramWebhookUrl: string,
): BotIngressMode {
  const normalized = rawMode?.trim().toLowerCase() ?? "";
  if (!normalized) {
    return telegramWebhookUrl.trim() ? "webhook" : "polling";
  }
  if (normalized === "polling" || normalized === "webhook") {
    return normalized;
  }
  throw new Error(`Invalid BOT_MODE: "${rawMode}". Expected "polling" or "webhook".`);
}

export interface WebhookServerDeps {
  bot: Bot;
  redis: RedisStore;
  config: BotConfig;
  mode?: BotIngressMode;
  onDispatch?: (promise: Promise<void>) => void;
}

export function verifyTelegramWebhookSecret(
  provided: string | null,
  expected: string,
): boolean {
  if (!provided || !expected) {
    return false;
  }
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function createWebhookHandler(
  deps: WebhookServerDeps,
): (req: Request) => Promise<Response> {
  const { bot, redis, config, onDispatch } = deps;
  const mode = deps.mode ?? resolveBotMode(process.env.BOT_MODE, config.telegramWebhookUrl);

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "rkb-bot", mode }, { status: 200 });
    }

    if (req.method !== "POST" || url.pathname !== "/webhook/tg") {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }

    const providedSecret = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!verifyTelegramWebhookSecret(providedSecret, config.telegramWebhookSecret)) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }

    let update: Update;
    try {
      update = (await req.json()) as Update;
    } catch {
      return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }

    if (typeof update?.update_id !== "number" || !Number.isInteger(update.update_id)) {
      return Response.json({ ok: false, error: "invalid_update_id" }, { status: 400 });
    }

    let acquired: boolean;
    try {
      acquired = await acquireUpdateIdempotency(redis, update.update_id);
    } catch {
      return Response.json({ ok: false, error: "redis_unavailable" }, { status: 503 });
    }

    if (!acquired) {
      return Response.json(
        { ok: true, status: "duplicate", update_id: update.update_id },
        { status: 200 },
      );
    }

    const dispatchPromise = Promise.resolve(bot.handleUpdate(update)).catch((err) => {
      console.error("Failed to handle Telegram update", {
        update_id: update.update_id,
        error: err instanceof Error ? err.message : "unknown_error",
      });
    });

    if (onDispatch) {
      onDispatch(dispatchPromise);
    }

    return Response.json(
      { ok: true, status: "accepted", update_id: update.update_id },
      { status: 200 },
    );
  };
}
