export interface BotConfig {
  telegramBotToken: string;
  telegramWebhookSecret: string;
  telegramApiBase: string;
  telegramWebhookUrl: string;
  redisUrl: string;
  hermesBaseUrl: string;
  apiServerKey: string;
  n8nBaseUrl: string;
  internalWebhookSecret: string;
  settlementSecret: string;
  adminChatIds: readonly number[];
  hermesTimeoutMs: number;
  port: number;
}

export function loadBotConfig(
  env: Record<string, string | undefined> = process.env,
): BotConfig {
  const adminChatIds = (env.ADMIN_CHAT_ID ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => Number(part))
    .filter((id) => Number.isInteger(id) && id !== 0);

  const rawTimeout = Number(env.HERMES_TIMEOUT_MS);
  const hermesTimeoutMs = Math.max(
    5500,
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 45000,
  );

  const rawPort = Number(env.PORT);
  const port = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 3000;

  return {
    telegramBotToken: env.TELEGRAM_BOT_TOKEN ?? "",
    telegramWebhookSecret: env.TELEGRAM_WEBHOOK_SECRET ?? "",
    telegramApiBase: (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(/\/+$/, ""),
    telegramWebhookUrl: env.TELEGRAM_WEBHOOK_URL ?? "",
    redisUrl: env.REDIS_URL ?? "redis://rkb-redis:6379",
    hermesBaseUrl: (env.HERMES_BASE_URL ?? "http://hermes:8642").replace(/\/+$/, ""),
    apiServerKey: env.API_SERVER_KEY?.trim() ?? "",
    n8nBaseUrl: (env.N8N_BASE_URL ?? "http://n8n:5678").replace(/\/+$/, ""),
    internalWebhookSecret: env.INTERNAL_WEBHOOK_SECRET || env.SETTLEMENT_SECRET || "",
    settlementSecret: env.SETTLEMENT_SECRET ?? "",
    adminChatIds,
    hermesTimeoutMs,
    port,
  };
}
