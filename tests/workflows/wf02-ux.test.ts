import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF01_PATH = path.join(REPO_ROOT, "workflows", "wf01-ingress.json");
const WF02_PATH = path.join(REPO_ROOT, "workflows", "wf02-intake.json");
const WF08_PATH = path.join(REPO_ROOT, "workflows", "wf08-proactive-outreach.json");

interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  onError?: string;
  parameters: Record<string, unknown>;
}

interface N8nConnectionTarget {
  node: string;
  type: string;
  index: number;
}

interface N8nWorkflow {
  name: string;
  active: boolean;
  nodes: N8nNode[];
  connections: Record<string, { main?: N8nConnectionTarget[][] }>;
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

function loadWorkflow(filePath: string): N8nWorkflow {
  return JSON.parse(readFileSync(filePath, "utf8")) as N8nWorkflow;
}

async function runCodeNode(
  jsCode: string,
  inputJson: Record<string, unknown>,
  envVars: Record<string, string | undefined> = {},
  nodeOutputs: Record<string, Record<string, unknown>> = {},
): Promise<Array<{ json: Record<string, unknown> }>> {
  const $input = {
    first: () => ({ json: inputJson }),
    all: () => [{ json: inputJson }],
  };
  const $ = (nodeName: string) => ({
    first: () => ({ json: nodeOutputs[nodeName] ?? {} }),
    all: () => (nodeOutputs[nodeName] ? [{ json: nodeOutputs[nodeName] }] : []),
  });
  const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
  return runner($input, $, { id: "exec-ux-test-1" }, envVars, nodeRequire);
}

function evalN8nExpr(
  rawExpr: unknown,
  currentJson: Record<string, unknown>,
  nodeOutputs: Record<string, Record<string, unknown>> = {},
  envVars: Record<string, string | undefined> = {},
): unknown {
  if (typeof rawExpr !== "string" || !rawExpr.startsWith("={{")) {
    return rawExpr;
  }
  const inner = rawExpr.slice(3, -2).trim();
  const $ = (nodeName: string) => ({
    first: () => ({ json: nodeOutputs[nodeName] ?? {} }),
    all: () => (nodeOutputs[nodeName] ? [{ json: nodeOutputs[nodeName] }] : []),
  });
  const fn = new Function("$json", "$", "$execution", "$env", `return (${inner});`) as (
    j: Record<string, unknown>,
    ref: typeof $,
    exec: { id: string },
    envObj: Record<string, string | undefined>,
  ) => unknown;
  return fn(currentJson, $, { id: "exec-ux-test-1" }, envVars);
}

describe("WF-01 Metadata Pass-Through (RKB-UX-103)", () => {
  test("WF-01 stays active: false and <= 25 nodes", () => {
    const wf01 = loadWorkflow(WF01_PATH);
    expect(wf01.active).toBe(false);
    expect(wf01.nodes.length).toBeLessThanOrEqual(25);
  });

  test("wf01-verify-input extracts message_id, from_id, and customer_name for message and callback_query", async () => {
    const wf01 = loadWorkflow(WF01_PATH);
    const verifyNode = wf01.nodes.find((n) => n.id === "wf01-verify-input");
    expect(verifyNode).toBeDefined();
    const jsCode = String(verifyNode?.parameters.jsCode ?? "");

    const msgOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "secret-123" },
        body: {
          update_id: 1001,
          message: {
            message_id: 555,
            from: { id: 777, first_name: "Budi" },
            chat: { id: 777 },
            text: "Halo",
          },
        },
      },
      { TELEGRAM_WEBHOOK_SECRET: "secret-123" },
    );
    expect(msgOut[0]?.json.message_id).toBe(555);
    expect(msgOut[0]?.json.from_id).toBe(777);
    expect(msgOut[0]?.json.customer_name).toBe("Budi");

    const cbOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "secret-123" },
        body: {
          update_id: 1002,
          callback_query: {
            id: "cb-1",
            from: { id: 888, first_name: "Siti" },
            message: { message_id: 666, chat: { id: 888 } },
            data: "menu",
          },
        },
      },
      { TELEGRAM_WEBHOOK_SECRET: "secret-123" },
    );
    expect(cbOut[0]?.json.message_id).toBe(666);
    expect(cbOut[0]?.json.from_id).toBe(888);
    expect(cbOut[0]?.json.customer_name).toBe("Siti");
  });

  test("wf01-dispatch-wf02 forwards message_id, from_id, and customer_name", () => {
    const wf01 = loadWorkflow(WF01_PATH);
    const dispatchNode = wf01.nodes.find((n) => n.id === "wf01-dispatch-wf02");
    expect(dispatchNode).toBeDefined();
    const inputs = (
      dispatchNode?.parameters.workflowInputs as { value?: Record<string, string> } | undefined
    )?.value;
    expect(inputs?.message_id).toBe("={{ $json.message_id }}");
    expect(inputs?.from_id).toBe("={{ $json.from_id }}");
    expect(inputs?.customer_name).toBe("={{ $json.customer_name }}");
  });
});

describe("WF-02 Dynamic Telegram UX (RKB-UX-103)", () => {
  test("WF-02 stays active: false, <= 25 nodes, and declares metadata inputs", () => {
    const wf02 = loadWorkflow(WF02_PATH);
    expect(wf02.active).toBe(false);
    expect(wf02.nodes.length).toBeLessThanOrEqual(25);

    const trigger = wf02.nodes.find((n) => n.id === "wf02-trigger");
    const values = (
      trigger?.parameters.workflowInputs as { values?: Array<{ name: string }> } | undefined
    )?.values;
    const names = values?.map((v) => v.name) ?? [];
    expect(names).toContain("message_id");
    expect(names).toContain("from_id");
    expect(names).toContain("customer_name");
  });

  test("WF-02 emits sendChatAction(typing) non-blockingly before calling Hermes only when chat_id is valid", () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const typingNode = wf02.nodes.find((n) => n.id === "wf02-send-typing");
    expect(typingNode).toBeDefined();
    expect(typingNode?.type).toBe("n8n-nodes-base.httpRequest");
    expect(typingNode?.onError).toBe("continueRegularOutput");
    expect((typingNode as unknown as { continueOnFail?: unknown })?.continueOnFail).toBeUndefined();
    expect(String(typingNode?.parameters.url ?? "")).toContain("/sendChatAction");
    expect(String(typingNode?.parameters.jsonBody ?? "")).toContain("typing");

    const shouldCallTargets =
      wf02.connections["Should Call Hermes?"]?.main?.[0]?.map((t) => t.node) ?? [];
    expect(shouldCallTargets).toContain("Has Valid Chat ID for Typing?");

    const typingGateBranches = wf02.connections["Has Valid Chat ID for Typing?"]?.main ?? [];
    expect(typingGateBranches[0]?.map((t) => t.node)).toContain(typingNode?.name);
    expect(typingGateBranches[1]?.map((t) => t.node)).toContain("Call Hermes Coprocessor");

    const typingTargets =
      wf02.connections[typingNode?.name ?? ""]?.main?.[0]?.map((t) => t.node) ?? [];
    expect(typingTargets).toContain("Call Hermes Coprocessor");
  });

  test("wf02-format-reply preserves allowlisted HTML without double-escaping and builds rkb_ux inline_keyboard", async () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const formatNode = wf02.nodes.find((n) => n.id === "wf02-format-reply");
    expect(formatNode).toBeDefined();
    const jsCode = String(formatNode?.parameters.jsCode ?? "");

    const out = await runCodeNode(jsCode, {
      chat_id: 777,
      message_id: 555,
      callback_query_id: "",
      rawReply:
        '<b>Argopuro</b> & <i>Cikasur</i> <script>alert(1)</script> <code>AGP-250</code> <a href="https://rkb.id">Menu</a>',
      rkb_ux: {
        editInPlace: true,
        microCta: [
          { label: "Pesan 250g", verb: "order", callbackData: "order:AGP-250:deadbeef" },
          { label: "Menu", verb: "menu", callbackData: "menu" },
        ],
      },
    });

    const json = out[0]?.json;
    expect(json?.text).toContain("<b>Argopuro</b>");
    expect(json?.text).toContain("<i>Cikasur</i>");
    expect(json?.text).toContain("<code>AGP-250</code>");
    expect(json?.text).toContain('<a href="https://rkb.id">Menu</a>');
    expect(json?.text).toContain("&amp;");
    expect(json?.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(json?.text).not.toContain("&lt;b&gt;");
    expect(json?.tg_method).toBe("editMessageText");
    expect(json?.message_id).toBe(555);
    expect(json?.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "Pesan 250g", callback_data: "order:AGP-250:deadbeef" },
          { text: "Menu", callback_data: "menu" },
        ],
      ],
    });
  });

  test("wf02-send-tg parameterizes sendMessage and editMessageText in 1 HTTP Request node", () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const sendTgNode = wf02.nodes.find((n) => n.id === "wf02-send-tg");
    expect(sendTgNode).toBeDefined();
    expect(String(sendTgNode?.parameters.url ?? "")).toContain("tg_method");
    expect(String(sendTgNode?.parameters.jsonBody ?? "")).toContain("editMessageText");
  });

  test("wf02-log-err handles Safe Edit (400 not modified, 400 can't be edited) and HTML plain-text fallback", async () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const logErrNode = wf02.nodes.find((n) => n.id === "wf02-log-err");
    expect(logErrNode).toBeDefined();
    const jsCode = String(logErrNode?.parameters.jsCode ?? "");

    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        calls.push({ path: url.pathname, body });
        return Response.json({ ok: true, result: { message_id: 999 } });
      },
    });

    try {
      const baseEnv = {
        TELEGRAM_API_BASE: `http://127.0.0.1:${server.port}`,
        TELEGRAM_BOT_TOKEN: "test-token-123",
      };

      // 1. 400 message is not modified -> swallowed as success
      const notModifiedOut = await runCodeNode(
        jsCode,
        { statusCode: 400, body: JSON.stringify({ ok: false, description: "Bad Request: message is not modified" }) },
        baseEnv,
        { "Has Valid Chat ID?": { chat_id: 777, message_id: 555, tg_method: "editMessageText", text: "<b>Hi</b>", parse_mode: "HTML" } },
      );
      expect(notModifiedOut[0]?.json.delivered).toBe(true);
      expect(notModifiedOut[0]?.json.deliveryMode).toBe("edit_not_modified");
      expect(calls.length).toBe(0);

      // 2. 400 message can't be edited -> fallback to /sendMessage
      const cantEditOut = await runCodeNode(
        jsCode,
        { statusCode: 400, body: JSON.stringify({ ok: false, description: "Bad Request: message can't be edited" }) },
        baseEnv,
        { "Has Valid Chat ID?": { chat_id: 777, message_id: 555, tg_method: "editMessageText", text: "<b>Hi</b>", parse_mode: "HTML" } },
      );
      expect(cantEditOut[0]?.json.delivered).toBe(true);
      expect(calls[0]?.path).toBe("/bottest-token-123/sendMessage");
      expect(calls[0]?.body.parse_mode).toBe("HTML");

      // 3. 400 can't parse entities -> retry plain text without parse_mode
      const parseErrOut = await runCodeNode(
        jsCode,
        { statusCode: 400, body: JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }) },
        baseEnv,
        { "Has Valid Chat ID?": { chat_id: 777, tg_method: "sendMessage", text: "<b>Broken <tag", parse_mode: "HTML" } },
      );
      expect(parseErrOut[0]?.json.delivered).toBe(true);
      expect(parseErrOut[0]?.json.deliveryMode).toBe("plain_fallback");
      expect(calls[1]?.path).toBe("/bottest-token-123/sendMessage");
      expect(calls[1]?.body.parse_mode).toBeUndefined();
      expect(calls[1]?.body.text).toBe("Broken <tag");
    } finally {
      server.stop(true);
    }
  });

  test("wf02-route-deterministic rejects sensitive callbacks when fromId != chatId and routes verified order:* to WF-07", async () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const routeNode = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
    expect(routeNode).toBeDefined();
    const jsCode = String(routeNode?.parameters.jsCode ?? "");

    // Unauthorized: from_id !== chat_id
    for (const cbData of ["order:RKB-ARG-250:deadbeef", "optout:1", "reset:profile", "reset"]) {
      const unauthOut = await runCodeNode(jsCode, {}, {}, {
        "When Called by WF-01": {
          chat_id: 777,
          from_id: 999,
          callback_data: cbData,
          text: cbData,
        },
      });
      expect(unauthOut[0]?.json.handled).toBe(true);
      expect(unauthOut[0]?.json.code).toBe("RKB_CALLBACK_UNAUTHORIZED");
      expect(unauthOut[0]?.json.deterministic_route).not.toBe("checkout_delegate");
    }

    // Authorized: from_id === chat_id with default qty_kg "0.25"
    const authOut = await runCodeNode(jsCode, {}, {}, {
      "When Called by WF-01": {
        chat_id: 777,
        from_id: 777,
        customer_name: "Budi",
        callback_data: "order:RKB-ARG-250:deadbeef",
        text: "order:RKB-ARG-250:deadbeef",
        trace_id: "trace-1",
      },
    });
    expect(authOut[0]?.json.handled).toBe(true);
    expect(authOut[0]?.json.deterministic_route).toBe("checkout_delegate");
    expect(authOut[0]?.json.items).toEqual([{ sku: "RKB-ARG-250", qty_kg: "0.25" }]);

    // Weight tier conversions
    for (const [tier, expectedKg] of [
      ["100g", "0.1"],
      ["200g", "0.2"],
      ["250g", "0.25"],
      ["1kg", "1"],
    ] as const) {
      const tierOut = await runCodeNode(jsCode, {}, {}, {
        "When Called by WF-01": {
          chat_id: 777,
          from_id: 777,
          callback_data: `order:RKB-ARG-CIKAS:${tier}`,
          text: `order:RKB-ARG-CIKAS:${tier}`,
          trace_id: `trace-${tier}`,
        },
      });
      expect(tierOut[0]?.json.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: expectedKg }]);
    }

    // Authorized reset / reset:profile routes to Hermes /reset_preferensi instead of short-circuiting
    for (const resetCb of ["reset", "reset:profile"] as const) {
      const resetOut = await runCodeNode(jsCode, {}, {}, {
        "When Called by WF-01": {
          chat_id: 777,
          from_id: 777,
          callback_data: resetCb,
          text: resetCb,
        },
      });
      expect(resetOut[0]?.json.handled).toBe(false);
      expect(resetOut[0]?.json.deterministic_route).toBe("hermes");
      expect(resetOut[0]?.json.text).toBe("/reset_preferensi");
    }

    // Bare /order without SKU does not delegate empty items to WF-07
    const bareOrderOut = await runCodeNode(jsCode, {}, {}, {
      "When Called by WF-01": {
        chat_id: 777,
        from_id: 777,
        callback_data: "",
        text: "/order",
      },
    });
    expect(bareOrderOut[0]?.json.deterministic_route).not.toBe("checkout_delegate");
    expect(bareOrderOut[0]?.json.items).toBeUndefined();

    // WF-07 executeWorkflow node wired
    const wf07Node = wf02.nodes.find((n) => n.id === "wf02-invoke-wf07");
    expect(wf07Node).toBeDefined();
    expect(wf07Node?.type).toBe("n8n-nodes-base.executeWorkflow");
  });
});

describe("OpenAI Wire Adaptation for WF-02 & WF-08 (RKB-MIG-105)", () => {
  function startMockRedisServer(initialKv: Record<string, string> = {}) {
    const net = nodeRequire("node:net") as typeof import("node:net");
    const store = new Map<string, string>(Object.entries(initialKv));
    const commands: string[][] = [];

    const parseResp = (buf: Buffer): string[] | null => {
      const str = buf.toString("utf8");
      if (!str.startsWith("*")) return null;
      const lines = str.split("\r\n");
      const count = Number(lines[0]?.slice(1) ?? "0");
      const args: string[] = [];
      let idx = 1;
      for (let i = 0; i < count; i++) {
        if (!lines[idx]?.startsWith("$")) return null;
        args.push(lines[idx + 1] ?? "");
        idx += 2;
      }
      return args;
    };

    const server = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const args = parseResp(chunk);
        if (!args) return;
        commands.push(args);
        const cmd = (args[0] ?? "").toUpperCase();
        if (cmd === "GET") {
          const val = store.get(args[1] ?? "");
          if (val === undefined) socket.write("$-1\r\n");
          else socket.write(`$${Buffer.byteLength(val, "utf8")}\r\n${val}\r\n`);
        } else if (cmd === "SET") {
          const key = args[1] ?? "";
          const val = args[2] ?? "";
          const hasNx = args.slice(3).some((a) => a.toUpperCase() === "NX");
          if (hasNx && store.has(key)) {
            socket.write("$-1\r\n");
          } else {
            store.set(key, val);
            socket.write("+OK\r\n");
          }
        } else if (cmd === "INCR") {
          const key = args[1] ?? "";
          const next = (Number(store.get(key) ?? "0") || 0) + 1;
          store.set(key, String(next));
          socket.write(`:${next}\r\n`);
        } else if (cmd === "EVAL") {
          socket.write("$8\r\nCLOSED:0\r\n");
        } else {
          socket.write("+OK\r\n");
        }
      });
    });

    return new Promise<{
      port: number;
      store: Map<string, string>;
      commands: string[][];
      close: () => void;
    }>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({ port, store, commands, close: () => server.close() });
      });
    });
  }

  test("WF-02 Call Hermes Coprocessor declares Authorization, X-Hermes-Session-Id, and X-Hermes-Session-Key headers", () => {
    const wf02 = loadWorkflow(WF02_PATH);
    expect(wf02.active).toBe(false);
    expect(wf02.nodes.length).toBeLessThanOrEqual(25);

    const callNode = wf02.nodes.find((n) => n.id === "wf02-call-hermes");
    expect(callNode).toBeDefined();
    expect(String(callNode?.parameters.url ?? "")).toContain("/v1/chat/completions");

    const headerParams =
      (callNode?.parameters.headerParameters as {
        parameters?: Array<{ name: string; value: string }>;
      })?.parameters ?? [];
    const byName = new Map(headerParams.map((h) => [h.name, h.value]));

    expect(byName.get("Authorization")).toContain("Bearer");
    expect(byName.get("Authorization")).toContain("API_SERVER_KEY");
    expect(byName.get("X-Hermes-Session-Id")).toContain("hermes_session_id");
    expect(byName.get("X-Hermes-Session-Key")).toContain("hermes_session_key");
  });

  test("WF-02 rotates session_epoch:<chat_id> on /reset_preferensi and binds X-Hermes-Session-Id rkb:tg:<chat_id>:v2", async () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const routeNode = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
    const cbNode = wf02.nodes.find((n) => n.id === "wf02-cb-check");
    expect(routeNode).toBeDefined();
    expect(cbNode).toBeDefined();

    const redis = await startMockRedisServer();
    try {
      const envVars = { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redis.port) };

      // Before reset: default epoch is 1 -> rkb:tg:1001:v1
      const beforeCb = await runCodeNode(
        String(cbNode?.parameters.jsCode ?? ""),
        { chat_id: 1001, text: "Halo" },
        envVars,
        { "When Called by WF-01": { chat_id: 1001, text: "Halo" } },
      );
      expect(beforeCb[0]?.json.hermes_session_id).toBe("rkb:tg:1001:v1");
      expect(beforeCb[0]?.json.hermes_session_key).toBe("rkb:tg:1001:v1");

      // /reset_preferensi increments session_epoch:1001 -> v2
      const resetOut = await runCodeNode(
        String(routeNode?.parameters.jsCode ?? ""),
        {},
        envVars,
        {
          "When Called by WF-01": {
            chat_id: 1001,
            from_id: 1001,
            callback_data: "",
            text: "/reset_preferensi",
          },
        },
      );
      expect(resetOut[0]?.json.deterministic_route).toBe("hermes");
      expect(redis.store.get("session_epoch:1001")).toBe("2");

      const afterCb = await runCodeNode(
        String(cbNode?.parameters.jsCode ?? ""),
        { chat_id: 1001, text: "/reset_preferensi" },
        envVars,
        { "When Called by WF-01": { chat_id: 1001, text: "/reset_preferensi" } },
      );
      expect(afterCb[0]?.json.hermes_session_id).toBe("rkb:tg:1001:v2");
      expect(afterCb[0]?.json.hermes_session_key).toBe("rkb:tg:1001:v2");
    } finally {
      redis.close();
    }
  });

  test("WF-02 Evaluate Hermes Response parses structured JSON, routes domain_status, and falls back to plain text", async () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const evalNode = wf02.nodes.find((n) => n.id === "wf02-eval-hermes");
    expect(evalNode).toBeDefined();
    const jsCode = String(evalNode?.parameters.jsCode ?? "");
    const baseCtx = { "Check Circuit Breaker State": { chat_id: 1001, trace_id: "t-1" } };

    // 1. Structured JSON with OK + rkb_ux
    const structuredOk = await runCodeNode(
      jsCode,
      {
        statusCode: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  reply: "<b>Cikasur 100g</b> tersedia.",
                  domain_status: "OK",
                  rkb_ux: {
                    editInPlace: false,
                    microCta: [{ label: "Pesan Cikasur", callback_data: "order:RKB-ARG-CIKAS:100g" }],
                  },
                }),
              },
            },
          ],
        }),
      },
      {},
      baseCtx,
    );
    expect(structuredOk[0]?.json.outcome).toBe("SUCCESS");
    expect(structuredOk[0]?.json.domain_status).toBe("OK");
    expect(structuredOk[0]?.json.rawReply).toBe("<b>Cikasur 100g</b> tersedia.");
    expect(structuredOk[0]?.json.rkb_ux).toEqual({
      editInPlace: false,
      microCta: [{ label: "Pesan Cikasur", callback_data: "order:RKB-ARG-CIKAS:100g" }],
    });

    // 2. Structured JSON with ORIGIN_REJECTED & VALIDATION_FAILED
    const originRej = await runCodeNode(
      jsCode,
      {
        statusCode: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "Maaf, RKB hanya melayani kopi Argopuro.",
                  domain_status: "ORIGIN_REJECTED",
                  rkb_ux: null,
                }),
              },
            },
          ],
        }),
      },
      {},
      baseCtx,
    );
    expect(originRej[0]?.json.outcome).toBe("DOMAIN_REJECTED");
    expect(originRej[0]?.json.domain_status).toBe("ORIGIN_REJECTED");
    expect(originRej[0]?.json.errorCode).toBe("RKB_ORIGIN_REJECTED");
    expect(originRej[0]?.json.actionRequired).toBe("NONE");

    const valFail = await runCodeNode(
      jsCode,
      {
        statusCode: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "Pilih metode seduh Anda.",
                  domain_status: "VALIDATION_FAILED",
                  rkb_ux: null,
                }),
              },
            },
          ],
        }),
      },
      {},
      baseCtx,
    );
    expect(valFail[0]?.json.outcome).toBe("DOMAIN_REJECTED");
    expect(valFail[0]?.json.domain_status).toBe("VALIDATION_FAILED");
    expect(valFail[0]?.json.errorCode).toBe("RKB_VALIDATION_FAILED");
    expect(valFail[0]?.json.actionRequired).toBe("EMIT_INLINE_KEYBOARD");

    // 3. Plain text / malformed JSON fallback
    for (const rawContent of [
      "Halo! Cikasur Natural cocok untuk V60.",
      "{invalid json response from model",
    ]) {
      const fallbackOut = await runCodeNode(
        jsCode,
        {
          statusCode: 200,
          body: JSON.stringify({
            choices: [{ message: { role: "assistant", content: rawContent } }],
          }),
        },
        {},
        baseCtx,
      );
      expect(fallbackOut[0]?.json.outcome).toBe("SUCCESS");
      expect(fallbackOut[0]?.json.rawReply).toBe(rawContent);
      expect(fallbackOut[0]?.json.rkb_ux).toBeNull();
      expect(fallbackOut[0]?.json.domain_status).toBe("OK");
    }
  });

  test("WF-08 Fetch Read-Only Hermes Copy targets /v1/chat/completions with outreach session headers and parses choices[0].message.content", async () => {
    const wf08 = loadWorkflow(WF08_PATH);
    expect(wf08.active).toBe(false);
    expect(wf08.nodes.length).toBeLessThanOrEqual(25);

    const fetchNode = wf08.nodes.find((n) => n.id === "wf08-fetch-hermes-copy");
    expect(fetchNode).toBeDefined();
    expect(String(fetchNode?.parameters.url ?? "")).toContain("/v1/chat/completions");
    expect(String(fetchNode?.parameters.url ?? "")).not.toContain("/v1/outreach/copy");

    const headerParams =
      (fetchNode?.parameters.headerParameters as {
        parameters?: Array<{ name: string; value: string }>;
      })?.parameters ?? [];
    const byName = new Map(headerParams.map((h) => [h.name, h.value]));
    expect(byName.get("Authorization")).toContain("Bearer");
    expect(byName.get("Authorization")).toContain("API_SERVER_KEY");
    expect(byName.get("X-Hermes-Session-Id")).toContain("rkb:outreach:");
    expect(byName.get("X-Hermes-Session-Key")).toContain("rkb:outreach:");

    const prepareNode = wf08.nodes.find((n) => n.id === "wf08-prepare-tg-payload");
    expect(prepareNode).toBeDefined();
    const prepCode = String(prepareNode?.parameters.jsCode ?? "");

    const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", prepCode);
    const mockEligible = [{ json: { chatId: "1001", trigger: "qris", orderId: "ORD-99" } }];
    const $ = (name: string) => ({
      all: () => (name === "Eligible After Lua Cap?" ? mockEligible : []),
      itemMatching: (idx: number) => mockEligible[idx],
    });

    const plainOut = await runner(
      {
        all: () => [
          {
            json: {
              choices: [{ message: { content: "Halo Kak, QRIS pesanan ORD-99 segera berakhir." } }],
            },
            pairedItem: { item: 0 },
          },
        ],
      },
      $,
      { id: "exec-wf08-1" },
      {},
      nodeRequire,
    );
    expect(plainOut[0]?.json.chatId).toBe("1001");
    expect(plainOut[0]?.json.text).toBe("Halo Kak, QRIS pesanan ORD-99 segera berakhir.");
    expect(plainOut[0]?.json.fallbackUsed).toBe(false);
  });

  test("WF-02 and WF-08 payloads resolve $env.ROUTER_MODEL with ag/gemini-4-hydrogen-low fallback and WF-08 single-turn prompt", () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const wf08 = loadWorkflow(WF08_PATH);
    expect(wf02.active).toBe(false);
    expect(wf02.nodes.length).toBeLessThanOrEqual(25);
    expect(wf08.active).toBe(false);
    expect(wf08.nodes.length).toBeLessThanOrEqual(25);

    const callNode = wf02.nodes.find((n) => n.id === "wf02-call-hermes");
    const fetchNode = wf08.nodes.find((n) => n.id === "wf08-fetch-hermes-copy");
    expect((callNode?.parameters.options as { timeout?: number })?.timeout).toBe(4000);
    expect((fetchNode?.parameters.options as { timeout?: number })?.timeout).toBe(3000);

    const wf02Default = JSON.parse(
      String(
        evalN8nExpr(
          callNode?.parameters.jsonBody,
          {},
          { "Check Circuit Breaker State": { chat_id: 1001, text: "Halo" } },
          {},
        ),
      ),
    ) as { model: string };
    const wf02Override = JSON.parse(
      String(
        evalN8nExpr(
          callNode?.parameters.jsonBody,
          {},
          { "Check Circuit Breaker State": { chat_id: 1001, text: "Halo" } },
          { ROUTER_MODEL: "custom/model-override" },
        ),
      ),
    ) as { model: string };
    expect(wf02Default.model).toBe("ag/gemini-4-hydrogen-low");
    expect(wf02Override.model).toBe("custom/model-override");

    const wf08Default = JSON.parse(
      String(
        evalN8nExpr(
          fetchNode?.parameters.jsonBody,
          { chatId: "1001", trigger: "qris", orderId: "ORD-1", minutesRemaining: 10 },
          {},
          {},
        ),
      ),
    ) as { model: string; messages: Array<{ content: string }> };
    const wf08Override = JSON.parse(
      String(
        evalN8nExpr(
          fetchNode?.parameters.jsonBody,
          { chatId: "1001", trigger: "qris" },
          {},
          { ROUTER_MODEL: "custom/model-override" },
        ),
      ),
    ) as { model: string };
    expect(wf08Default.model).toBe("ag/gemini-4-hydrogen-low");
    expect(wf08Override.model).toBe("custom/model-override");
    expect(wf08Default.messages[0]?.content).toContain("Jawab langsung 1 turn tanpa memanggil tool");
  });
});
