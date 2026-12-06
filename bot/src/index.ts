import { createRkbBot, registerBotCommands, registerWebhook } from "./bot";
import { loadBotConfig } from "./config";
import { BunRedisStore } from "./redis";
import { createWebhookHandler, resolveBotMode } from "./server";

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

  const mode = resolveBotMode(process.env.BOT_MODE, config.telegramWebhookUrl);
  const handler = createWebhookHandler({ bot, redis, config, mode });

  Bun.serve({
    port: config.port,
    fetch: handler,
  });

  console.info(`rkb-bot listening on port ${config.port} (mode=${mode})`);

  if (mode === "webhook") {
    await registerWebhook(bot, config);
  } else {
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    void bot
      .start({
        allowed_updates: ["message", "callback_query"],
        onStart: () => console.info("rkb-bot polling started"),
      })
      .catch((err) => {
        console.error("rkb-bot polling crashed", {
          error: err instanceof Error ? err.message : "unknown_error",
        });
        process.exit(1);
      });
  }
}

main().catch((err) => {
  console.error("rkb-bot startup failed", {
    error: err instanceof Error ? err.message : "unknown_error",
  });
  process.exit(1);
});
