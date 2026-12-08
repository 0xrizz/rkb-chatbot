import { describe, expect, test } from "bun:test";
import { collectSecretValues, isLiveRunEnabled, loadQaEnv } from "../src/env";

const VALID_ENV: Record<string, string> = {
  TELEGRAM_API_ID: "123456",
  TELEGRAM_API_HASH: "secret-tg-hash-xyz",
  TELEGRAM_SESSION_STRING: "secret-tg-session-abc",
  GMAIL_CLIENT_ID: "client-id.apps.googleusercontent.com",
  GMAIL_CLIENT_SECRET: "secret-gmail-cs-123",
  GMAIL_REFRESH_TOKEN: "secret-gmail-rt-456",
  N8N_BASE_URL: "https://n8n-staging.example.com",
  SETTLEMENT_SECRET: "secret-settle-789",
  QA_CUSTOMER_NAME: "QA Tester",
  QA_CUSTOMER_EMAIL: "qa@example.com",
  QA_CUSTOMER_ADDRESS: "Jalan Siwalankerto No. 100, Surabaya",
};

describe("TKT-018: QA env loader & live gate", () => {
  test("loads valid config with default botUsername and fromFilter", () => {
    const cfg = loadQaEnv(VALID_ENV);
    expect(cfg.telegramApiId).toBe(123456);
    expect(cfg.telegramBotUsername).toBe("rkbjemberchatbot");
    expect(cfg.gmailFromFilter).toBe("invoice@rkb-chatbot-hobby.my.id");
    expect(collectSecretValues(cfg)).toEqual([
      "secret-tg-hash-xyz",
      "secret-tg-session-abc",
      "secret-gmail-cs-123",
      "secret-gmail-rt-456",
      "secret-settle-789",
    ]);
  });

  test("resolves TELEGRAM_BOT_USERNAME fallback when empty and preserves explicit override", () => {
    expect(loadQaEnv({ ...VALID_ENV, TELEGRAM_BOT_USERNAME: "" }).telegramBotUsername).toBe(
      "rkbjemberchatbot",
    );
    expect(
      loadQaEnv({ ...VALID_ENV, TELEGRAM_BOT_USERNAME: "stagingrkbchatbot" }).telegramBotUsername,
    ).toBe("stagingrkbchatbot");
  });

  test("rejects missing SETTLEMENT_SECRET without echoing TELEGRAM_API_HASH", () => {
    const { SETTLEMENT_SECRET: _, ...missing } = VALID_ENV;
    let caught: Error | undefined;
    try {
      loadQaEnv(missing);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).toContain("SETTLEMENT_SECRET");
    expect(caught?.message).not.toContain("secret-tg-hash-xyz");
  });

  test("rejects non-numeric TELEGRAM_API_ID without leaking secrets", () => {
    expect(() =>
      loadQaEnv({ ...VALID_ENV, TELEGRAM_API_ID: "not-a-number" }),
    ).toThrow("TELEGRAM_API_ID");
  });

  test("isLiveRunEnabled requires exact QA_LIVE_RUN === '1'", () => {
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "1" })).toBe(true);
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "0" })).toBe(false);
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "true" })).toBe(false);
    expect(isLiveRunEnabled({ QA_LIVE_RUN: "" })).toBe(false);
    expect(isLiveRunEnabled({})).toBe(false);
  });
});
