import { expect, test } from "bun:test";
import { callHermes, parseHermesWireEnvelope } from "../src/clients";
import { loadBotConfig } from "../src/config";

test("loadBotConfig defaults hermesTimeoutMs to 60000, enforces 5500 floor, and trims API_SERVER_KEY", () => {
  const cfg = loadBotConfig({ API_SERVER_KEY: "  secret-key-123  " });
  expect(cfg.apiServerKey).toBe("secret-key-123");
  expect(cfg.hermesTimeoutMs).toBe(60000);

  const emptyCfg = loadBotConfig({});
  expect(emptyCfg.apiServerKey).toBe("");
  expect(emptyCfg.hermesTimeoutMs).toBe(60000);

  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "" }).hermesTimeoutMs).toBe(60000);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "0" }).hermesTimeoutMs).toBe(60000);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "abc" }).hermesTimeoutMs).toBe(60000);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "1000" }).hermesTimeoutMs).toBe(5500);
  expect(loadBotConfig({ HERMES_TIMEOUT_MS: "75000" }).hermesTimeoutMs).toBe(75000);
});

test("callHermes sends Bearer auth + X-Hermes-Session-Id and preserves HTML", async () => {
  const cfg = loadBotConfig({ API_SERVER_KEY: "secret-key-123" });
  let capturedHeaders: Headers | undefined;
  let capturedUrl: string | undefined;
  let capturedBody: Record<string, unknown> | undefined;

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedHeaders = new Headers(init?.headers);
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                reply: "<b>Argopuro</b> Cikasur tersedia.",
                domain_status: "OK",
                rkb_ux: {
                  editInPlace: false,
                  microCta: [{ label: "Detail", callback_data: "detail:RKB-ARG-CIKAS" }],
                },
                order_draft: null,
                handoff_admin: null,
              }),
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const env = await callHermes(cfg, { chatId: 1001, sessionVersion: 2, text: "halo" }, mockFetch);
  expect(capturedUrl).toBe("http://hermes:8642/v1/chat/completions");
  expect(capturedHeaders?.get("Authorization")).toBe("Bearer secret-key-123");
  expect(capturedHeaders?.get("X-Hermes-Session-Id")).toBe("rkb:tg:1001:v2");
  expect(capturedBody?.user).toBe("1001");
  expect(env.reply).toBe("<b>Argopuro</b> Cikasur tersedia.");
  expect(env.domain_status).toBe("OK");
  expect(env.rkb_ux).toEqual({
    editInPlace: false,
    microCta: [{ label: "Detail", callback_data: "detail:RKB-ARG-CIKAS" }],
  });
});

test("callHermes omits Authorization header when apiServerKey is empty", async () => {
  const cfg = loadBotConfig({});
  let capturedHeaders: Headers | undefined;

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "Halo kak!" } }],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const env = await callHermes(cfg, { chatId: 1002, sessionVersion: 1, text: "hi" }, mockFetch);
  expect(capturedHeaders?.has("Authorization")).toBe(false);
  expect(capturedHeaders?.get("X-Hermes-Session-Id")).toBe("rkb:tg:1002:v1");
  expect(env.reply).toBe("Halo kak!");
});

test("callHermes throws on non-2xx HTTP status", async () => {
  const cfg = loadBotConfig({ API_SERVER_KEY: "secret-key-123" });
  const mockFetch = (async () =>
    new Response("Service Unavailable", { status: 503 })) as unknown as typeof fetch;

  await expect(
    callHermes(cfg, { chatId: 1001, sessionVersion: 1, text: "halo" }, mockFetch),
  ).rejects.toThrow(/503/);
});

test("parseHermesWireEnvelope parses JSON envelope and preserves HTML verbatim", () => {
  const raw = JSON.stringify({
    reply: "<b>Hi</b> &amp; welcome",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });
  const env = parseHermesWireEnvelope(raw);
  expect(env).toEqual({
    reply: "<b>Hi</b> &amp; welcome",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });
});

test("parseHermesWireEnvelope falls back safely on plain-text or malformed JSON", () => {
  const plain = parseHermesWireEnvelope("Halo kak, ada yang bisa dibantu?");
  expect(plain).toEqual({
    reply: "Halo kak, ada yang bisa dibantu?",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });

  const malformed = parseHermesWireEnvelope("{not valid json");
  expect(malformed).toEqual({
    reply: "{not valid json",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });
});

test("parseHermesWireEnvelope sanitizes malformed rkb_ux, order_draft, and handoff_admin to null", () => {
  const env1 = parseHermesWireEnvelope(
    JSON.stringify({
      reply: "<b>Menu</b>",
      domain_status: "OK",
      rkb_ux: "none",
      order_draft: ["bad"],
      handoff_admin: 123,
    }),
  );
  expect(env1).toEqual({
    reply: "<b>Menu</b>",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });

  const env2 = parseHermesWireEnvelope(
    JSON.stringify({
      reply: "<b>Menu</b>",
      domain_status: "OK",
      rkb_ux: { editInPlace: true, microCta: "not-an-array" },
      order_draft: { sku: "RKB-ARG-CIKAS" },
      handoff_admin: { reason: "DISPUTE" },
    }),
  );
  expect(env2).toEqual({
    reply: "<b>Menu</b>",
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });
});

test("parseHermesWireEnvelope strips closed and unclosed Markdown fences and recovers prose-wrapped JSON", () => {
  const closedFenced =
    '```json\n{"reply":"<b>Halo</b>","domain_status":"OK","rkb_ux":{"editInPlace":false,"microCta":[{"label":"Cek","callback_data":"detail:RKB-ARG-CIKAS"}]},"order_draft":null,"handoff_admin":null}\n```';
  const envClosed = parseHermesWireEnvelope(closedFenced);
  expect(envClosed.reply).toBe("<b>Halo</b>");
  expect(envClosed.rkb_ux).toEqual({
    editInPlace: false,
    microCta: [{ label: "Cek", callback_data: "detail:RKB-ARG-CIKAS" }],
  });

  const unclosedFenced =
    '```json\n{"reply":"<b>Argopuro</b>","domain_status":"OK","rkb_ux":null,"order_draft":null,"handoff_admin":null}';
  const envUnclosed = parseHermesWireEnvelope(unclosedFenced);
  expect(envUnclosed.reply).toBe("<b>Argopuro</b>");

  const proseWrapped =
    'Berikut rekomendasinya:\n{"reply":"<b>Tapai</b>","domain_status":"OK","rkb_ux":null,"order_draft":null,"handoff_admin":null}\nSemoga membantu!';
  const envProse = parseHermesWireEnvelope(proseWrapped);
  expect(envProse.reply).toBe("<b>Tapai</b>");
});

test("parseHermesWireEnvelope preserves inner <pre> HTML tags and falls back on malformed fenced JSON", () => {
  const fencedWithPre =
    '```json\n{"reply":"<pre>RKB-ARG-CIKAS</pre>","domain_status":"OK","rkb_ux":null,"order_draft":null,"handoff_admin":null}\n```';
  const envPre = parseHermesWireEnvelope(fencedWithPre);
  expect(envPre.reply).toBe("<pre>RKB-ARG-CIKAS</pre>");

  const malformedFenced = "```json\n{not valid json";
  const envMalformed = parseHermesWireEnvelope(malformedFenced);
  expect(envMalformed).toEqual({
    reply: malformedFenced,
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  });
});
