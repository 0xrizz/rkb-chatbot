import { createRkbBot, registerBotCommands, registerWebhook } from "./bot";
import { loadBotConfig } from "./config";
import { BunRedisStore } from "./redis";
import { createWebhookHandler } from "./server";

async function main(): Promise<void> {
  const config = loadBotConfig();
  const redis = new BunRedisStore(config.redisUrl);
  const bot = createRkbBot({ config, redis });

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
