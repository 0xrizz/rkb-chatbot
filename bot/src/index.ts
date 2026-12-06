import { createRkbBot, registerBotCommands, registerWebhook } from "./bot";
import { loadBotConfig } from "./config";
import { BunRedisStore } from "./redis";
import { createWebhookHandler } from "./server";

async function main(): Promise<void> {
  const config = loadBotConfig();
  const redis = new BunRedisStore(config.redisUrl);
  const bot = createRkbBot({ config, redis });

  bot.catch((err) => {
    const updateId = err.ctx?.update?.update_id ?? "unknown";
    const error = err.error;
    const errorClass = error instanceof Error ? error.name : typeof error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("rkb-bot middleware error", {
      update_id: updateId,
      error_class: errorClass,
      error: errorMessage,
    });
  });

  // Ensure botInfo is initialized before handling updates.
  await bot.init();
  await registerBotCommands(bot, config.adminChatIds);

  if (config.telegramWebhookUrl) {
    await registerWebhook(bot, config);
  }

  const handler = createWebhookHandler({ bot, redis, config });

  Bun.serve({
    port: config.port,
    fetch: handler,
  });

  console.info(`rkb-bot listening on port ${config.port}`);
}

main().catch((err) => {
  console.error("rkb-bot startup failed", {
    error: err instanceof Error ? err.message : "unknown_error",
  });
  process.exit(1);
});
