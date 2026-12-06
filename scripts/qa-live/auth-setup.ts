import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DEFAULT_REDIRECT_URI = "http://localhost";

/**
 * Build the Google OAuth2 authorization URL for offline gmail.readonly consent.
 */
export function buildGoogleAuthUrl(clientId: string, redirectUri: string): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("scope", GMAIL_READONLY_SCOPE);
  return url.toString();
}

/**
 * Exchange a Google OAuth2 authorization code for refresh/access tokens.
 */
export async function exchangeGoogleAuthCode(
  params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{ refresh_token?: string; access_token?: string }> {
  const body = new URLSearchParams({
    client_id: params.clientId,
    client_secret: params.clientSecret,
    code: params.code,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
  });

  const response = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  if (!response.ok) {
    throw new Error(`Google OAuth2 token exchange failed with HTTP ${response.status}`);
  }

  return (await response.json()) as {
    refresh_token?: string;
    access_token?: string;
  };
}

async function runInteractiveSetup(): Promise<void> {
  const rl = createInterface({ input, output });
  let client: TelegramClient | undefined;
  try {
    const rawApiId = (await rl.question("TELEGRAM_API_ID: ")).trim();
    const apiId = Number.parseInt(rawApiId, 10);
    if (!/^\d+$/.test(rawApiId) || apiId <= 0) {
      throw new Error("TELEGRAM_API_ID must be a positive integer");
    }

    const apiHash = (await rl.question("TELEGRAM_API_HASH: ")).trim();
    client = new TelegramClient(new StringSession(""), apiId, apiHash, {
      connectionRetries: 3,
    });

    await client.start({
      phoneNumber: async () => (await rl.question("Telegram phone number: ")).trim(),
      password: async () => (await rl.question("Telegram 2FA password (if any): ")).trim(),
      phoneCode: async () => (await rl.question("Telegram login code: ")).trim(),
      onError: (err) => {
        console.error("Telegram login error:", err.message);
      },
    });

    const sessionString = String(client.session.save());

    const gmailClientId = (await rl.question("GMAIL_CLIENT_ID: ")).trim();
    const gmailClientSecret = (await rl.question("GMAIL_CLIENT_SECRET: ")).trim();
    const authUrl = buildGoogleAuthUrl(gmailClientId, DEFAULT_REDIRECT_URI);

    console.log("\nOpen this URL in your browser and authorize Gmail read-only access:");
    console.log(authUrl);
    const code = (await rl.question("\nPaste the authorization code: ")).trim();
    const tokens = await exchangeGoogleAuthCode({
      clientId: gmailClientId,
      clientSecret: gmailClientSecret,
      code,
      redirectUri: DEFAULT_REDIRECT_URI,
    });

    if (!tokens.refresh_token) {
      throw new Error("Google OAuth2 response did not include refresh_token");
    }

    const n8nBaseUrl = (await rl.question("N8N_BASE_URL: ")).trim();
    const settlementSecret = (await rl.question("SETTLEMENT_SECRET: ")).trim();
    const qaCustomerName = (await rl.question("QA_CUSTOMER_NAME [QA Tester]: ")).trim() || "QA Tester";
    const qaCustomerEmail = (await rl.question("QA_CUSTOMER_EMAIL: ")).trim();
    const qaCustomerAddress =
      (await rl.question("QA_CUSTOMER_ADDRESS [Jalan Siwalankerto No. 100, Surabaya]: ")).trim() ||
      "Jalan Siwalankerto No. 100, Surabaya";

    const lines = [
      `TELEGRAM_API_ID=${apiId}`,
      `TELEGRAM_API_HASH=${apiHash}`,
      `TELEGRAM_SESSION_STRING=${sessionString}`,
      `GMAIL_CLIENT_ID=${gmailClientId}`,
      `GMAIL_CLIENT_SECRET=${gmailClientSecret}`,
      `GMAIL_REFRESH_TOKEN=${tokens.refresh_token}`,
      `N8N_BASE_URL=${n8nBaseUrl}`,
      `SETTLEMENT_SECRET=${settlementSecret}`,
      `QA_CUSTOMER_NAME=${qaCustomerName}`,
      `QA_CUSTOMER_EMAIL=${qaCustomerEmail}`,
      `QA_CUSTOMER_ADDRESS=${qaCustomerAddress}`,
    ];

    const outPath = resolve(import.meta.dir, ".env.qa.local");
    writeFileSync(outPath, `${lines.join("\n")}\n`, { mode: 0o600 });
    console.log(`Saved QA credentials to ${outPath}`);
  } finally {
    await client?.destroy();
    rl.close();
  }
}

if (import.meta.main) {
  await runInteractiveSetup();
}
