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

  test("parses optional QA_SYSTEM_LOG_SSH_* fields and defaults tailLines to 200 when host is set", () => {
    const withoutHost = loadQaEnv(VALID_ENV);
    expect(withoutHost.systemLogSshHost).toBeUndefined();
    expect(withoutHost.systemLogTailLines).toBeUndefined();

    const withHostDefault = loadQaEnv({
      ...VALID_ENV,
      QA_SYSTEM_LOG_SSH_HOST: "  ec2.example.com  ",
    });
    expect(withHostDefault.systemLogSshHost).toBe("ec2.example.com");
    expect(withHostDefault.systemLogTailLines).toBe(200);

    const withAllSsh = loadQaEnv({
      ...VALID_ENV,
      QA_SYSTEM_LOG_SSH_HOST: "10.0.0.5",
      QA_SYSTEM_LOG_SSH_USER: "ubuntu",
      QA_SYSTEM_LOG_SSH_KEY_PATH: "/home/qa/.ssh/id_ed25519",
      QA_SYSTEM_LOG_TAIL_LINES: "500",
    });
    expect(withAllSsh.systemLogSshHost).toBe("10.0.0.5");
    expect(withAllSsh.systemLogSshUser).toBe("ubuntu");
    expect(withAllSsh.systemLogSshKeyPath).toBe("/home/qa/.ssh/id_ed25519");
    expect(withAllSsh.systemLogTailLines).toBe(500);
  });

  test("rejects non-positive or non-integer QA_SYSTEM_LOG_TAIL_LINES without leaking secrets", () => {
    for (const badValue of ["0", "-10", "abc", "12.5"]) {
      let caught: Error | undefined;
      try {
        loadQaEnv({
          ...VALID_ENV,
          QA_SYSTEM_LOG_SSH_HOST: "ec2.example.com",
          QA_SYSTEM_LOG_TAIL_LINES: badValue,
        });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeDefined();
      expect(caught?.message).toContain("QA_SYSTEM_LOG_TAIL_LINES");
      expect(caught?.message).not.toContain("secret-tg-hash-xyz");
    }
  });
});
