export interface QaEnvConfig {
  telegramApiId: number;
  telegramApiHash: string;
  telegramSessionString: string;
  telegramBotUsername: string;
  gmailClientId: string;
  gmailClientSecret: string;
  gmailRefreshToken: string;
  gmailFromFilter: string;
  n8nBaseUrl: string;
  settlementSecret: string;
  qaCustomerName: string;
  qaCustomerEmail: string;
  qaCustomerAddress: string;
  systemLogSshHost?: string;
  systemLogSshUser?: string;
  systemLogSshKeyPath?: string;
  systemLogTailLines?: number;
}

const REQUIRED_ENV_KEYS = [
  "TELEGRAM_API_ID",
  "TELEGRAM_API_HASH",
  "TELEGRAM_SESSION_STRING",
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "GMAIL_REFRESH_TOKEN",
  "N8N_BASE_URL",
  "SETTLEMENT_SECRET",
  "QA_CUSTOMER_NAME",
  "QA_CUSTOMER_EMAIL",
  "QA_CUSTOMER_ADDRESS",
] as const;

const DEFAULT_BOT_USERNAME = "rkbjemberchatbot";
const DEFAULT_GMAIL_FROM_FILTER = "invoice@rkb-chatbot-hobby.my.id";
const DEFAULT_SYSTEM_LOG_TAIL_LINES = 200;

function parsePositiveInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Validate and load QA harness configuration from environment variables.
 * Throws an Error listing only missing or invalid key names (never secret values).
 */
export function loadQaEnv(
  env: Record<string, string | undefined> = process.env,
): QaEnvConfig {
  const missing: string[] = [];
  for (const key of REQUIRED_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) {
      missing.push(key);
    }
  }

  const invalid: string[] = [];
  const rawApiId = env.TELEGRAM_API_ID?.trim() ?? "";
  let telegramApiId = 0;
  if (rawApiId) {
    const parsed = parsePositiveInt(rawApiId);
    if (parsed === undefined) {
      invalid.push("TELEGRAM_API_ID");
    } else {
      telegramApiId = parsed;
    }
  }

  const systemLogSshHost = env.QA_SYSTEM_LOG_SSH_HOST?.trim() || undefined;
  const systemLogSshUser = env.QA_SYSTEM_LOG_SSH_USER?.trim() || undefined;
  const systemLogSshKeyPath = env.QA_SYSTEM_LOG_SSH_KEY_PATH?.trim() || undefined;
  const rawTailLines = env.QA_SYSTEM_LOG_TAIL_LINES?.trim() ?? "";
  let systemLogTailLines: number | undefined = systemLogSshHost
    ? DEFAULT_SYSTEM_LOG_TAIL_LINES
    : undefined;
  if (rawTailLines) {
    const parsedTail = parsePositiveInt(rawTailLines);
    if (parsedTail === undefined) {
      invalid.push("QA_SYSTEM_LOG_TAIL_LINES");
    } else {
      systemLogTailLines = parsedTail;
    }
  }

  if (missing.length > 0 || invalid.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(`missing: ${missing.join(", ")}`);
    }
    if (invalid.length > 0) {
      parts.push(`invalid: ${invalid.join(", ")}`);
    }
    throw new Error(`Invalid QA environment configuration (${parts.join("; ")})`);
  }

  const botUsername = env.TELEGRAM_BOT_USERNAME?.trim() || DEFAULT_BOT_USERNAME;
  const gmailFromFilter = env.GMAIL_FROM_FILTER?.trim() || DEFAULT_GMAIL_FROM_FILTER;

  return {
    telegramApiId,
    telegramApiHash: env.TELEGRAM_API_HASH!.trim(),
    telegramSessionString: env.TELEGRAM_SESSION_STRING!.trim(),
    telegramBotUsername: botUsername,
    gmailClientId: env.GMAIL_CLIENT_ID!.trim(),
    gmailClientSecret: env.GMAIL_CLIENT_SECRET!.trim(),
    gmailRefreshToken: env.GMAIL_REFRESH_TOKEN!.trim(),
    gmailFromFilter,
    n8nBaseUrl: env.N8N_BASE_URL!.trim(),
    settlementSecret: env.SETTLEMENT_SECRET!.trim(),
    qaCustomerName: env.QA_CUSTOMER_NAME!.trim(),
    qaCustomerEmail: env.QA_CUSTOMER_EMAIL!.trim(),
    qaCustomerAddress: env.QA_CUSTOMER_ADDRESS!.trim(),
    ...(systemLogSshHost ? { systemLogSshHost } : {}),
    ...(systemLogSshUser ? { systemLogSshUser } : {}),
    ...(systemLogSshKeyPath ? { systemLogSshKeyPath } : {}),
    ...(systemLogTailLines !== undefined ? { systemLogTailLines } : {}),
  };
}

/**
 * Fail-closed gate for live MTProto / Gmail / WF-04 execution.
 */
export function isLiveRunEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.QA_LIVE_RUN === "1";
}

/**
 * Collect non-empty secret strings in deterministic order for log/report redaction.
 */
export function collectSecretValues(config: Partial<QaEnvConfig>): string[] {
  const candidates = [
    config.telegramApiHash,
    config.telegramSessionString,
    config.gmailClientSecret,
    config.gmailRefreshToken,
    config.settlementSecret,
  ];
  return candidates.filter((v): v is string => typeof v === "string" && v.length > 0);
}
