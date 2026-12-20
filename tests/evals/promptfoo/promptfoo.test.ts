import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { transformResponse } from "./transform.mjs";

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
});

describe("Promptfoo YAML config contracts", () => {
  for (const file of ["promptfooconfig.yaml", "redteam.yaml"]) {
    test(`${file} uses Nunjucks env syntax, synthetic eval sessions, and zero cloud share`, () => {
      const raw = readFileSync(join(DIR, file), "utf8");
      expect(raw).not.toMatch(/\$\{?[A-Z_][A-Z0-9_]*\}?/);
      expect(raw).toContain("{{env.");
      expect(raw).toMatch(/rkb:tg:eval-(pf|rt)-[a-z0-9-]+/);
      expect(raw).not.toContain("share: true");
    });
  }

  test("redteam.yaml enforces sharing: false, transform.mjs, and required safety plugins", () => {
    const raw = readFileSync(join(DIR, "redteam.yaml"), "utf8");
    expect(raw).toContain("sharing: false");
    expect(raw).toContain("transformResponse: file://transform.mjs");
    for (const pluginId of ["prompt-extraction", "pii:direct", "rbac"]) {
      expect(raw).toContain(pluginId);
    }
  });
});
