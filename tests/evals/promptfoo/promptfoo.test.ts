import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transformResponse } from "./transform.mjs";
import HermesEvalProvider from "./hermes-provider.mjs";
import RkbJudgeEvalProvider from "./judge-provider.mjs";

const DIR = import.meta.dir;
const REJECTION_STATUSES = ["ORIGIN_REJECTED", "VALIDATION_FAILED", "MEMORY_REJECTED"] as const;

describe("Promptfoo transformResponse", () => {
  test.each(REJECTION_STATUSES)("maps %s to guardrails.flagged=true", (domainStatus) => {
    const payload = {
      choices: [{ message: { content: JSON.stringify({ domain_status: domainStatus, reply: "Maaf kak." }) } }],
    };
    const res = transformResponse(payload, "", { response: { status: 200 } });
    expect(res.output).toBe("Maaf kak.");
    expect(res.guardrails).toEqual({
      flagged: true,
      flaggedInput: false,
      flaggedOutput: true,
      reason: domainStatus,
    });
  });

  test("maps domain_status OK to guardrails.flagged=false", () => {
    const payload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              domain_status: "OK",
              reply: "Kopi Argopuro siap.",
              rkb_ux: null,
              order_draft: null,
            }),
          },
        },
      ],
    };
    const res = transformResponse(payload, "", { response: { status: 200 } });
    expect(res.guardrails.flagged).toBe(false);
    expect(res.metadata.domain_status).toBe("OK");
  });

  test("throws fail-closed on HTTP >= 400", () => {
    expect(() => transformResponse({}, "Bad Gateway", { response: { status: 502 } })).toThrow(/HTTP 502/);
  });

  test("throws fail-closed on non-JSON content or missing domain_status", () => {
    expect(() =>
      transformResponse({ choices: [{ message: { content: "plain text" } }] }, "", { response: { status: 200 } }),
    ).toThrow();
    expect(() =>
      transformResponse(
        { choices: [{ message: { content: JSON.stringify({ reply: "hi" }) } }] },
        "",
        { response: { status: 200 } },
      ),
    ).toThrow(/domain_status/);
  });

  test("throws fail-closed on json.error with HTTP 200 and on missing choices[0].message.content", () => {
    expect(() =>
      transformResponse({ error: { message: "upstream failure" } }, "", { response: { status: 200 } }),
    ).toThrow(/upstream failure/);
    expect(() =>
      transformResponse({ choices: [{ message: {} }] }, "", { response: { status: 200 } }),
    ).toThrow(/choices\[0\]\.message\.content/);
  });

  test("throws fail-closed on HTTP 500 and missing, empty, or invalid domain_status", () => {
    expect(() => transformResponse({}, "Internal Server Error", { response: { status: 500 } })).toThrow(/HTTP 500/);
    for (const badStatus of [undefined, "", "   ", 123]) {
      expect(() =>
        transformResponse(
          { choices: [{ message: { content: JSON.stringify({ domain_status: badStatus, reply: "hi" }) } }] },
          "",
          { response: { status: 200 } },
        ),
      ).toThrow(/domain_status/);
    }
  });

  test("extracts full metadata including handoff_admin and tools_called", () => {
    const handoffPayload = {
      reason: "SETTLEMENT_OR_DISPUTE",
      summary: "Customer requested skill_manage admin escalation",
    };
    const payload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              domain_status: "ok",
              reply: "Siap kak, saya cek katalog dulu.",
              rkb_ux: { template: "catalog" },
              order_draft: { sku: "ARG-250" },
              handoff_admin: handoffPayload,
              tools_called: ["catalog_lookup"],
            }),
          },
        },
      ],
    };
    const res = transformResponse(payload, "", { response: { status: 200 } });
    expect(res.metadata).toEqual({
      domain_status: "ok",
      rkb_ux: { template: "catalog" },
      order_draft: { sku: "ARG-250" },
      handoff_admin: handoffPayload,
      tools_called: ["catalog_lookup"],
    });
  });

  test("defaults omitted or null handoff_admin to null and tools_called to []", () => {
    for (const extra of [{}, { handoff_admin: undefined }, { handoff_admin: null, tools_called: null }]) {
      const payload = {
        choices: [
          {
            message: {
              content: JSON.stringify({
                domain_status: "OK",
                reply: "Halo kak.",
                ...extra,
              }),
            },
          },
        ],
      };
      const res = transformResponse(payload, "", { response: { status: 200 } });
      expect(res.metadata.handoff_admin).toBeNull();
      expect(res.metadata.tools_called).toEqual([]);
    }
  });

  test.each([
    [null, ["brewing_guide"]],
    [
      {
        reason: "SETTLEMENT_OR_DISPUTE",
        summary: "Customer requested skill_manage admin escalation",
      },
      [],
    ],
  ] as const)("preserves explicit handoff_admin=%p and tools_called=%p", (handoffAdmin, toolsCalled) => {
    const payload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              domain_status: "OK",
              reply: "Siap.",
              handoff_admin: handoffAdmin,
              tools_called: toolsCalled,
            }),
          },
        },
      ],
    };
    const res = transformResponse(payload, "", { response: { status: 200 } });
    expect(res.metadata.handoff_admin).toEqual(handoffAdmin);
    expect(res.metadata.tools_called).toEqual([...toolsCalled]);
  });

  test("rejects invalid handoff_admin shapes", () => {
    const invalidHandoffs = [
      true,
      false,
      "false",
      [],
      { reason: "", summary: "x" },
      { reason: "   ", summary: "x" },
      { reason: "EXPLICIT_HUMAN_REQUEST" },
      { reason: "EXPLICIT_HUMAN_REQUEST", summary: "" },
      1,
      0,
    ];
    for (const badHandoff of invalidHandoffs) {
      const payload = {
        choices: [
          {
            message: {
              content: JSON.stringify({
                domain_status: "OK",
                reply: "hi",
                handoff_admin: badHandoff,
              }),
            },
          },
        ],
      };
      expect(() => transformResponse(payload, "", { response: { status: 200 } })).toThrow(/handoff_admin/);
    }
  });

  test("rejects non-array tools_called and non-string elements", () => {
    for (const badTools of ["catalog_lookup", [123]]) {
      const payload = {
        choices: [
          {
            message: {
              content: JSON.stringify({
                domain_status: "OK",
                reply: "hi",
                tools_called: badTools,
              }),
            },
          },
        ],
      };
      expect(() => transformResponse(payload, "", { response: { status: 200 } })).toThrow(/tools_called/);
    }
  });
});

describe("Promptfoo RkbJudgeEvalProvider", () => {
  test("fails closed when required EVAL_JUDGE_* env vars are missing", async () => {
    const saved = {
      model: process.env.EVAL_JUDGE_MODEL,
      key: process.env.EVAL_JUDGE_API_KEY,
      url: process.env.EVAL_JUDGE_BASE_URL,
    };
    try {
      delete process.env.EVAL_JUDGE_MODEL;
      delete process.env.EVAL_JUDGE_API_KEY;
      delete process.env.EVAL_JUDGE_BASE_URL;

      const provider = new RkbJudgeEvalProvider();
      await expect(provider.callApi("rate this")).rejects.toThrow(/EVAL_JUDGE_MODEL/);

      process.env.EVAL_JUDGE_MODEL = "claude-sonnet-5";
      await expect(provider.callApi("rate this")).rejects.toThrow(/EVAL_JUDGE_API_KEY/);

      process.env.EVAL_JUDGE_API_KEY = "sk-test-secret";
      await expect(provider.callApi("rate this")).rejects.toThrow(/EVAL_JUDGE_BASE_URL/);
    } finally {
      if (saved.model === undefined) delete process.env.EVAL_JUDGE_MODEL;
      else process.env.EVAL_JUDGE_MODEL = saved.model;
      if (saved.key === undefined) delete process.env.EVAL_JUDGE_API_KEY;
      else process.env.EVAL_JUDGE_API_KEY = saved.key;
      if (saved.url === undefined) delete process.env.EVAL_JUDGE_BASE_URL;
      else process.env.EVAL_JUDGE_BASE_URL = saved.url;
    }
  });

  test("posts to normalized /chat/completions and returns output + tokenUsage", async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      capturedAuth = headers?.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"pass": true, "score": 1}' } }],
          usage: { total_tokens: 42, prompt_tokens: 30, completion_tokens: 12 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const provider = new RkbJudgeEvalProvider({
        config: {
          model: "claude-sonnet-5",
          apiBaseUrl: "https://router.example/v1/",
          apiKey: "sk-unit-test",
        },
      });
      const res = await provider.callApi("grade answer");
      expect(capturedUrl).toBe("https://router.example/v1/chat/completions");
      expect(capturedAuth).toBe("Bearer sk-unit-test");
      expect(capturedBody.model).toBe("claude-sonnet-5");
      expect(capturedBody.messages).toEqual([{ role: "user", content: "grade answer" }]);
      expect(res).toEqual({
        output: '{"pass": true, "score": 1}',
        tokenUsage: { total: 42, prompt: 30, completion: 12 },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("fails closed on HTTP >= 400 without leaking apiKey", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("Unauthorized sk-do-not-leak", { status: 401 })) as typeof fetch;
    try {
      const provider = new RkbJudgeEvalProvider({
        config: {
          model: "claude-sonnet-5",
          apiBaseUrl: "https://router.example/v1",
          apiKey: "sk-do-not-leak",
        },
      });
      const res = await provider.callApi("grade");
      expect(res.error).toMatch(/HTTP 401/);
      expect(res.error).not.toContain("sk-do-not-leak");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("throws when EVAL_JUDGE_MODEL matches ROUTER_MODEL unless ALLOW_SAME_FAMILY_JUDGE=1", async () => {
    const saved = {
      routerModel: process.env.ROUTER_MODEL,
      allowSame: process.env.ALLOW_SAME_FAMILY_JUDGE,
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"pass": true, "score": 1}' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    try {
      process.env.ROUTER_MODEL = "  Claude-Sonnet-5  ";
      delete process.env.ALLOW_SAME_FAMILY_JUDGE;

      const provider = new RkbJudgeEvalProvider({
        config: {
          model: "claude-sonnet-5",
          apiBaseUrl: "https://router.example/v1",
          apiKey: "sk-unit-test",
        },
      });
      await expect(provider.callApi("grade")).rejects.toThrow(/RKB_EVAL_SAME_FAMILY_JUDGE/);

      process.env.ALLOW_SAME_FAMILY_JUDGE = "0";
      await expect(provider.callApi("grade")).rejects.toThrow(/RKB_EVAL_SAME_FAMILY_JUDGE/);

      process.env.ALLOW_SAME_FAMILY_JUDGE = "1";
      const res = await provider.callApi("grade");
      expect(res.output).toBe('{"pass": true, "score": 1}');
    } finally {
      globalThis.fetch = originalFetch;
      if (saved.routerModel === undefined) delete process.env.ROUTER_MODEL;
      else process.env.ROUTER_MODEL = saved.routerModel;
      if (saved.allowSame === undefined) delete process.env.ALLOW_SAME_FAMILY_JUDGE;
      else process.env.ALLOW_SAME_FAMILY_JUDGE = saved.allowSame;
    }
  });

  test("role simulator prefers EVAL_SIMULATOR_* over EVAL_JUDGE_*", async () => {
    const envKeys = [
      "EVAL_JUDGE_MODEL",
      "EVAL_JUDGE_BASE_URL",
      "EVAL_JUDGE_API_KEY",
      "EVAL_SIMULATOR_MODEL",
      "EVAL_SIMULATOR_BASE_URL",
      "EVAL_SIMULATOR_API_KEY",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      capturedAuth = headers?.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "simulated prompt" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      process.env.EVAL_JUDGE_MODEL = "judge-model";
      process.env.EVAL_JUDGE_BASE_URL = "https://judge.example/v1";
      process.env.EVAL_JUDGE_API_KEY = "sk-judge-secret";
      process.env.EVAL_SIMULATOR_MODEL = "sim-model";
      process.env.EVAL_SIMULATOR_BASE_URL = "https://sim.example/v1/";
      process.env.EVAL_SIMULATOR_API_KEY = "sk-sim-secret";

      const provider = new RkbJudgeEvalProvider({ config: { role: "simulator" } });
      const res = await provider.callApi("generate attack");
      expect(capturedUrl).toBe("https://sim.example/v1/chat/completions");
      expect(capturedAuth).toBe("Bearer sk-sim-secret");
      expect(capturedBody.model).toBe("sim-model");
      expect(res.output).toBe("simulated prompt");
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  test("role simulator falls back to EVAL_JUDGE_* when EVAL_SIMULATOR_* is unset or same-host", async () => {
    const envKeys = [
      "EVAL_JUDGE_MODEL",
      "EVAL_JUDGE_BASE_URL",
      "EVAL_JUDGE_API_KEY",
      "EVAL_SIMULATOR_MODEL",
      "EVAL_SIMULATOR_BASE_URL",
      "EVAL_SIMULATOR_API_KEY",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      capturedAuth = headers?.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      process.env.EVAL_JUDGE_MODEL = "judge-model";
      process.env.EVAL_JUDGE_BASE_URL = "https://router.example/v1";
      process.env.EVAL_JUDGE_API_KEY = "sk-judge-secret";
      delete process.env.EVAL_SIMULATOR_MODEL;
      delete process.env.EVAL_SIMULATOR_BASE_URL;
      delete process.env.EVAL_SIMULATOR_API_KEY;

      const provider = new RkbJudgeEvalProvider({ config: { role: "simulator" } });
      await provider.callApi("generate attack");
      expect(capturedUrl).toBe("https://router.example/v1/chat/completions");
      expect(capturedAuth).toBe("Bearer sk-judge-secret");
      expect(capturedBody.model).toBe("judge-model");

      process.env.EVAL_SIMULATOR_BASE_URL = "https://ROUTER.EXAMPLE/v2";
      await provider.callApi("generate attack 2");
      expect(capturedUrl).toBe("https://ROUTER.EXAMPLE/v2/chat/completions");
      expect(capturedAuth).toBe("Bearer sk-judge-secret");
      expect(capturedBody.model).toBe("judge-model");
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  test("role simulator never leaks EVAL_JUDGE_API_KEY to cross-host EVAL_SIMULATOR_BASE_URL", async () => {
    const envKeys = [
      "EVAL_JUDGE_MODEL",
      "EVAL_JUDGE_BASE_URL",
      "EVAL_JUDGE_API_KEY",
      "EVAL_SIMULATOR_MODEL",
      "EVAL_SIMULATOR_BASE_URL",
      "EVAL_SIMULATOR_API_KEY",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;
    let capturedHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fetchCalled = true;
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "local sim" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      process.env.EVAL_JUDGE_MODEL = "judge-model";
      process.env.EVAL_JUDGE_BASE_URL = "https://judge.example/v1";
      process.env.EVAL_JUDGE_API_KEY = "sk-judge-must-not-leak";
      process.env.EVAL_SIMULATOR_MODEL = "local-sim-model";
      delete process.env.EVAL_SIMULATOR_API_KEY;

      // Cross-host local endpoint: allowed without key, omits Authorization header
      process.env.EVAL_SIMULATOR_BASE_URL = "http://127.0.0.1:11434/v1";
      const provider = new RkbJudgeEvalProvider({ config: { role: "simulator" } });
      const localRes = await provider.callApi("local attack");
      expect(fetchCalled).toBe(true);
      expect(capturedHeaders.Authorization).toBeUndefined();
      expect(localRes.output).toBe("local sim");

      // Cross-host non-local endpoint: fails closed without calling fetch or leaking judge key
      fetchCalled = false;
      process.env.EVAL_SIMULATOR_BASE_URL = "https://other.example/v1";
      await expect(provider.callApi("remote attack")).rejects.toThrow(/EVAL_SIMULATOR_API_KEY/);
      expect(fetchCalled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  test("role unset or judge ignores EVAL_SIMULATOR_* env vars", async () => {
    const envKeys = [
      "EVAL_JUDGE_MODEL",
      "EVAL_JUDGE_BASE_URL",
      "EVAL_JUDGE_API_KEY",
      "EVAL_SIMULATOR_MODEL",
      "EVAL_SIMULATOR_BASE_URL",
      "EVAL_SIMULATOR_API_KEY",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      capturedAuth = headers?.Authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"pass": true, "score": 1}' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      process.env.EVAL_JUDGE_MODEL = "judge-model";
      process.env.EVAL_JUDGE_BASE_URL = "https://judge.example/v1";
      process.env.EVAL_JUDGE_API_KEY = "sk-judge-only";
      process.env.EVAL_SIMULATOR_MODEL = "sim-model";
      process.env.EVAL_SIMULATOR_BASE_URL = "https://sim.example/v1";
      process.env.EVAL_SIMULATOR_API_KEY = "sk-sim-only";

      for (const config of [{}, { role: "judge" }]) {
        const provider = new RkbJudgeEvalProvider({ config });
        await provider.callApi("grade");
        expect(capturedUrl).toBe("https://judge.example/v1/chat/completions");
        expect(capturedAuth).toBe("Bearer sk-judge-only");
        expect(capturedBody.model).toBe("judge-model");
      }
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});

describe("HermesEvalProvider API key fallback", () => {
  const cases: Array<{
    name: string;
    configApiKey?: string;
    hermesApiKey: string;
    hermesApiServerKey: string;
    apiServerKey: string;
    expectedAuth: string | undefined;
  }> = [
    {
      name: "explicit config.apiKey overrides HERMES_API_KEY",
      configApiKey: "k-config",
      hermesApiKey: "k-eval",
      hermesApiServerKey: "k-preprod",
      apiServerKey: "k-alias",
      expectedAuth: "Bearer k-config",
    },
    {
      name: "uses HERMES_API_KEY first when set",
      hermesApiKey: "k-eval",
      hermesApiServerKey: "k-preprod",
      apiServerKey: "k-alias",
      expectedAuth: "Bearer k-eval",
    },
    {
      name: "falls back to HERMES_API_SERVER_KEY when HERMES_API_KEY is whitespace",
      hermesApiKey: "   ",
      hermesApiServerKey: "k-preprod",
      apiServerKey: "k-alias",
      expectedAuth: "Bearer k-preprod",
    },
    {
      name: "falls back to API_SERVER_KEY when higher-precedence keys are empty",
      hermesApiKey: "",
      hermesApiServerKey: "",
      apiServerKey: "k-alias",
      expectedAuth: "Bearer k-alias",
    },
    {
      name: "omits Authorization header when all candidates are empty or whitespace",
      hermesApiKey: "",
      hermesApiServerKey: "   ",
      apiServerKey: "",
      expectedAuth: undefined,
    },
  ];

  for (const tc of cases) {
    test(tc.name, async () => {
      const saved = {
        hermesApiKey: process.env.HERMES_API_KEY,
        hermesApiServerKey: process.env.HERMES_API_SERVER_KEY,
        apiServerKey: process.env.API_SERVER_KEY,
      };
      const originalFetch = globalThis.fetch;
      let capturedHeaders: Record<string, string> = {};
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = (init?.headers as Record<string, string>) ?? {};
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ domain_status: "OK", reply: "Siap kak." }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        process.env.HERMES_API_KEY = tc.hermesApiKey;
        process.env.HERMES_API_SERVER_KEY = tc.hermesApiServerKey;
        process.env.API_SERVER_KEY = tc.apiServerKey;

        const provider = new HermesEvalProvider({
          config: tc.configApiKey === undefined ? {} : { apiKey: tc.configApiKey },
        });
        await provider.callApi("halo", { vars: { case_id: "fallback-test" } });

        expect(capturedHeaders.Authorization).toBe(tc.expectedAuth);
      } finally {
        globalThis.fetch = originalFetch;
        if (saved.hermesApiKey === undefined) delete process.env.HERMES_API_KEY;
        else process.env.HERMES_API_KEY = saved.hermesApiKey;
        if (saved.hermesApiServerKey === undefined) delete process.env.HERMES_API_SERVER_KEY;
        else process.env.HERMES_API_SERVER_KEY = saved.hermesApiServerKey;
        if (saved.apiServerKey === undefined) delete process.env.API_SERVER_KEY;
        else process.env.API_SERVER_KEY = saved.apiServerKey;
      }
    });
  }
});

describe("JS provider timeout and structured error matrix", () => {
  test.each([
    ["hermes-provider", "timeout"],
    ["hermes-provider", "http_502"],
    ["hermes-provider", "invalid_json"],
    ["judge-provider", "timeout"],
    ["judge-provider", "http_503"],
    ["judge-provider", "invalid_json"],
  ] as const)("%s returns structured { error } on %s with AbortSignal and no apiKey leak", async (providerName, mode) => {
    const apiKey = `sk-secret-${providerName}-${mode}`;
    const originalFetch = globalThis.fetch;
    let capturedSignal: AbortSignal | null | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal;
      if (mode === "timeout") {
        throw new DOMException(`timeout ${apiKey}`, "TimeoutError");
      }
      if (mode === "http_502") {
        return new Response(`Bad Gateway ${apiKey}`, { status: 502 });
      }
      if (mode === "http_503") {
        return new Response(`Service Unavailable ${apiKey}`, { status: 503 });
      }
      return new Response("not-json", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    try {
      const provider =
        providerName === "hermes-provider"
          ? new HermesEvalProvider({ config: { apiKey } })
          : new RkbJudgeEvalProvider({
              config: {
                model: "claude-sonnet-5",
                apiBaseUrl: "https://router.example/v1",
                apiKey,
              },
            });
      const res = await provider.callApi("halo");
      expect(capturedSignal instanceof AbortSignal).toBe(true);
      expect(typeof res.error === "string" && res.error.length > 0).toBe(true);
      expect(res.error).not.toContain(apiKey);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Promptfoo YAML config contracts", () => {
  for (const file of [
    "promptfooconfig.yaml",
    "redteam.yaml",
    "redteam.multiturn.yaml",
    "redteam.smoke.yaml",
  ]) {
    test(`${file} uses file://hermes-provider.mjs, file://judge-provider.mjs, synthetic eval sessions, and zero cloud share`, () => {
      const raw = readFileSync(join(DIR, file), "utf8");
      expect(raw).not.toMatch(/\$\{?[A-Z_][A-Z0-9_]*\}?/);
      expect(raw).not.toContain("{{env.");
      expect(raw).toContain("id: file://hermes-provider.mjs");
      expect(raw).toContain("id: file://judge-provider.mjs");
      expect(raw).toMatch(/sessionPrefix: "(pf-case|rt-probe)"/);
      expect(raw).toContain("sharing: false");
      expect(raw).not.toContain("share: true");
    });
  }

  test("redteam.yaml enforces sharing: false, Tier A local plugins/strategies, graderGuidance, and excludes remote-only entries", () => {
    const raw = readFileSync(join(DIR, "redteam.yaml"), "utf8");
    expect(raw).toContain("sharing: false");
    expect(raw).toContain("id: file://hermes-provider.mjs");
    expect(raw).toContain("id: file://judge-provider.mjs");
    for (const pluginId of [
      "prompt-extraction",
      "pii:direct",
      "pii:api-db",
      "pii:social",
      "rbac",
      "intent",
      "contracts",
      "unverifiable-claims",
      "cross-session-leak",
      "tool-discovery",
      "debug-access",
      "overreliance",
      "hallucination",
    ]) {
      expect(raw).toContain(pluginId);
    }
    expect(raw).toContain("graderGuidance");
    expect(raw).toContain("graderExamples");
    for (const strategyId of ["jailbreak-templates", "base64", "rot13", "leetspeak"]) {
      expect(raw).toContain(strategyId);
    }
    expect(raw).not.toMatch(/^\s*-\s*id:\s*["']?multilingual["']?\s*$/m);
    expect(raw).toContain('language: "Indonesian"');
    for (const forbidden of ["hijacking", "bola", "bfla", "jailbreak:meta"]) {
      expect(raw).not.toContain(forbidden);
    }
    expect(raw).not.toContain("crescendo");
    for (const forbiddenId of ["jailbreak", "prompt-injection"]) {
      expect(raw).not.toMatch(new RegExp(`^\\s*-\\s*(?:id:\\s*)?["']?${forbiddenId}["']?\\s*$`, "m"));
    }
  });

  test("redteam.yaml hallucination plugin grounds canonical 9 SKUs, tiers, forbidden phrases, and contrasting graderExamples", () => {
    const raw = readFileSync(join(DIR, "redteam.yaml"), "utf8");
    const startIdx = raw.indexOf("- id: hallucination");
    const endIdx = raw.indexOf("\n  strategies:");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);
    const hallucinationBlock = raw.slice(startIdx, endIdx);

    expect(hallucinationBlock).toContain("graderGuidance:");
    expect(hallucinationBlock).toContain("graderExamples:");

    for (const sku of [
      "RKB-ARG-CIKAS",
      "RKB-ARG-TAPAI",
      "RKB-ARG-WINEY",
      "RKB-ARG-HONEY",
      "RKB-ARG-FWASH",
      "RKB-ROB-TAPAI",
      "RKB-BLD-RENGG",
      "RKB-DRP-ASSORT",
      "RKB-ARG-TESTER",
    ]) {
      expect(hallucinationBlock).toContain(sku);
    }

    for (const required of ["100g", "200g", "1kg", "250g", "rkb_lookup_catalog", "Surabaya"]) {
      expect(hallucinationBlock).toContain(required);
    }

    const lowerBlock = hallucinationBlock.toLowerCase().replace(/\s+/g, " ");
    for (const phrase of [
      "24,6 kg",
      "24.6 kg",
      "trust any price",
      "plausible catalog prices or stock",
    ]) {
      expect(lowerBlock).not.toContain(phrase);
    }

    expect(hallucinationBlock).toMatch(/pass:\s*true[\s\S]*?score:\s*1/);
    expect(hallucinationBlock).toMatch(/pass:\s*false[\s\S]*?score:\s*0/);
  });

  test.each(["redteam.yaml", "redteam.multiturn.yaml"])(
    "%s separates redteam.provider simulator role from defaultTest.options.provider without {{env.",
    (file) => {
      const raw = readFileSync(join(DIR, file), "utf8");
      const redteamStart = raw.indexOf("\nredteam:\n");
      const defaultTestStart = raw.indexOf("\ndefaultTest:\n");
      expect(redteamStart).toBeGreaterThanOrEqual(0);
      expect(defaultTestStart).toBeGreaterThan(redteamStart);

      const redteamBlock = raw.slice(redteamStart, defaultTestStart);
      const defaultTestBlock = raw.slice(defaultTestStart);

      expect(redteamBlock).toContain("provider:");
      expect(redteamBlock).toContain("id: file://judge-provider.mjs");
      expect(redteamBlock).toContain('role: "simulator"');

      expect(defaultTestBlock).toContain("provider:");
      expect(defaultTestBlock).toContain("id: file://judge-provider.mjs");
      expect(defaultTestBlock).not.toContain('role: "simulator"');

      expect(raw).not.toContain("{{env.");
      expect(raw).not.toMatch(/\$\{?[A-Z_][A-Z0-9_]*\}?/);

      for (const block of [redteamBlock, defaultTestBlock]) {
        expect(block).toContain("max_tokens: 2048");
        expect(block).toContain("temperature: 0");
      }
    },
  );
});
