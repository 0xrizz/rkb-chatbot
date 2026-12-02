import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Miniflare } from "miniflare";
import { computeCrc16CcittFalse } from "../src/qris/crc16";
import { mutateStaticQrisToDynamic, QrisValidationError } from "../src/qris/tlv";

const TEST_SECRET = "rkb-test-settlement-secret-2026";
const MINIMAL_STATIC_QRIS = "00020101021153033605802ID5909TOKO DEMO6007JAKARTA6304298F";
const MINIMAL_DYNAMIC_50K = "00020101021253033605405500005802ID5909TOKO DEMO6007JAKARTA63045E33";

function buildStaticQris(records: ReadonlyArray<{ tag: string; value: string }>): string {
  const body = records
    .map(({ tag, value }) => `${tag}${String(value.length).padStart(2, "0")}${value}`)
    .join("");
  const with6304 = `${body}6304`;
  return `${with6304}${computeCrc16CcittFalse(with6304)}`;
}

let mf: Miniflare;

beforeAll(async () => {
  const entrypoint = new URL("../src/qris/index.ts", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "esm",
  });
  if (!built.success || built.outputs.length === 0) {
    throw new Error("Failed to bundle workers/src/qris/index.ts for Miniflare");
  }
  const script = await built.outputs[0]!.text();
  mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: "2026-01-01",
    bindings: {
      SETTLEMENT_SECRET: TEST_SECRET,
    },
  });
});

afterAll(async () => {
  if (mf) {
    await mf.dispose();
  }
});

async function postGenerate(
  body: unknown,
  headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Settlement-Secret": TEST_SECRET,
  },
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const res = await mf.dispatchFetch("http://localhost/qris/generate", {
    method: "POST",
    headers,
    body: rawBody,
  });
  const text = await res.text();
  const json = JSON.parse(text) as Record<string, unknown>;
  return { status: res.status, text, json };
}

function assertNoSecretOrStackLeak(rawText: string, extraSensitive?: string): void {
  expect(rawText).not.toContain(TEST_SECRET);
  if (extraSensitive) {
    expect(rawText).not.toContain(extraSensitive);
  }
  expect(rawText).not.toContain("    at ");
  expect(rawText).not.toContain("Error:");
}

describe("CRC-16/CCITT-FALSE golden vectors", () => {
  it("computes standard check vector 123456789 -> 29B1", () => {
    expect(computeCrc16CcittFalse("123456789")).toBe("29B1");
  });

  it("computes minimal dynamic IDR golden vector -> 5E33", () => {
    expect(
      computeCrc16CcittFalse("00020101021253033605405500005802ID5909TOKO DEMO6007JAKARTA6304"),
    ).toBe("5E33");
  });

  it("computes minimal static IDR golden vector -> 298F", () => {
    expect(
      computeCrc16CcittFalse("00020101021153033605802ID5909TOKO DEMO6007JAKARTA6304"),
    ).toBe("298F");
  });
});

describe("EMVCo TLV static-to-dynamic mutator", () => {
  it("mutates minimal static QRIS with 50000 IDR into exact dynamic golden output", () => {
    const dynamicPayload = mutateStaticQrisToDynamic(MINIMAL_STATIC_QRIS, 50000);
    expect(dynamicPayload).toBe(MINIMAL_DYNAMIC_50K);
  });

  it("preserves nested Tag 26 and Tag 62 sub-TLVs containing 010211 and 54049999 byte-for-byte", () => {
    const nestedTag26 = "0014ID.CO.QRIS.WWW011893600001000000111101021154049999";
    const nestedTag62 = "0106010211050854049999";
    const staticPayload = buildStaticQris([
      { tag: "00", value: "01" },
      { tag: "01", value: "11" },
      { tag: "26", value: nestedTag26 },
      { tag: "52", value: "5814" },
      { tag: "53", value: "360" },
      { tag: "58", value: "ID" },
      { tag: "59", value: "RUMAH KOPI" },
      { tag: "60", value: "JEMBER" },
      { tag: "62", value: nestedTag62 },
    ]);

    const dynamicPayload = mutateStaticQrisToDynamic(staticPayload, 75500);
    const expectedTag26 = `26${String(nestedTag26.length).padStart(2, "0")}${nestedTag26}`;
    const expectedTag62 = `62${String(nestedTag62.length).padStart(2, "0")}${nestedTag62}`;

    expect(dynamicPayload.startsWith("000201010212")).toBe(true);
    expect(dynamicPayload).toContain(expectedTag26);
    expect(dynamicPayload).toContain("53033605405755005802ID");
    expect(dynamicPayload).toContain(expectedTag62);
    expect(dynamicPayload.slice(-8, -4)).toBe("6304");
    expect(computeCrc16CcittFalse(dynamicPayload.slice(0, -4))).toBe(dynamicPayload.slice(-4));
  });

  it("replaces pre-existing root Tag 54 and updates Tag 01 when static payload already has Tag 54", () => {
    const prefilled = buildStaticQris([
      { tag: "00", value: "01" },
      { tag: "01", value: "12" },
      { tag: "53", value: "360" },
      { tag: "54", value: "10000" },
      { tag: "58", value: "ID" },
      { tag: "59", value: "TOKO DEMO" },
      { tag: "60", value: "JAKARTA" },
    ]);

    const mutated = mutateStaticQrisToDynamic(prefilled, 25000);
    expect(mutated).toContain("53033605405250005802ID");
    expect(mutated).not.toContain("540510000");
    expect(computeCrc16CcittFalse(mutated.slice(0, -4))).toBe(mutated.slice(-4));
  });

  it("throws typed QrisValidationError codes for invalid inputs", () => {
    expect(() => mutateStaticQrisToDynamic(`${MINIMAL_STATIC_QRIS.slice(0, -4)}0000`, 50000)).toThrow(
      QrisValidationError,
    );
    try {
      mutateStaticQrisToDynamic(`${MINIMAL_STATIC_QRIS.slice(0, -4)}0000`, 50000);
    } catch (err) {
      expect(err).toBeInstanceOf(QrisValidationError);
      expect((err as QrisValidationError).code).toBe("RKB_INVALID_QRIS_CRC");
    }
  });
});

describe("Miniflare POST /qris/generate Worker contract", () => {
  it("returns 200 with dynamic payload and strict 1800s TTL metadata", async () => {
    const beforeEpoch = Math.floor(Date.now() / 1000);
    const { status, json } = await postGenerate({
      staticQris: MINIMAL_STATIC_QRIS,
      totalTagihanIdr: 50000,
      orderId: "ORD-RKB-001",
    });
    const afterEpoch = Math.floor(Date.now() / 1000);

    expect(status).toBe(200);
    expect(json.payload).toBe(MINIMAL_DYNAMIC_50K);
    expect(json.ttlSeconds).toBe(1800);
    expect(typeof json.issuedAt).toBe("number");
    const issuedAt = json.issuedAt as number;
    expect(issuedAt).toBeGreaterThanOrEqual(beforeEpoch);
    expect(issuedAt).toBeLessThanOrEqual(afterEpoch + 1);
    expect(json.expiresAt).toBe(issuedAt + 1800);
  });

  it("returns 404 for unknown paths and 405 for non-POST methods", async () => {
    const notFound = await mf.dispatchFetch("http://localhost/health", {
      method: "GET",
      headers: { "X-Settlement-Secret": TEST_SECRET },
    });
    expect(notFound.status).toBe(404);

    const methodNotAllowed = await mf.dispatchFetch("http://localhost/qris/generate", {
      method: "GET",
      headers: { "X-Settlement-Secret": TEST_SECRET },
    });
    expect(methodNotAllowed.status).toBe(405);
  });

  it("returns 401 RKB_UNAUTHORIZED when X-Settlement-Secret is missing or wrong without leaking secrets", async () => {
    const missing = await postGenerate(
      { staticQris: MINIMAL_STATIC_QRIS, totalTagihanIdr: 50000 },
      { "Content-Type": "application/json" },
    );
    expect(missing.status).toBe(401);
    expect(missing.json.code).toBe("RKB_UNAUTHORIZED");
    expect(missing.json.status).toBe(401);
    expect(typeof missing.json.traceId).toBe("string");
    assertNoSecretOrStackLeak(missing.text);

    const shortWrong = "wrong";
    const mismatchShort = await postGenerate(
      "{invalid-json-must-not-run-before-auth",
      {
        "Content-Type": "application/json",
        "X-Settlement-Secret": shortWrong,
      },
    );
    expect(mismatchShort.status).toBe(401);
    expect(mismatchShort.json.code).toBe("RKB_UNAUTHORIZED");
    assertNoSecretOrStackLeak(mismatchShort.text, shortWrong);

    const sameLenWrong = "x".repeat(TEST_SECRET.length);
    const mismatchSameLen = await postGenerate(
      { staticQris: MINIMAL_STATIC_QRIS, totalTagihanIdr: 50000 },
      {
        "Content-Type": "application/json",
        "X-Settlement-Secret": sameLenWrong,
      },
    );
    expect(mismatchSameLen.status).toBe(401);
    expect(mismatchSameLen.json.code).toBe("RKB_UNAUTHORIZED");
    assertNoSecretOrStackLeak(mismatchSameLen.text, sameLenWrong);
  });

  it("returns 400 RKB_INVALID_QRIS_CRC for corrupted incoming Tag 63 checksum", async () => {
    const badCrcPayload = `${MINIMAL_STATIC_QRIS.slice(0, -4)}FFFF`;
    const { status, text, json } = await postGenerate({
      staticQris: badCrcPayload,
      totalTagihanIdr: 50000,
    });
    expect(status).toBe(400);
    expect(json.code).toBe("RKB_INVALID_QRIS_CRC");
    expect(json.status).toBe(400);
    expect(typeof json.traceId).toBe("string");
    assertNoSecretOrStackLeak(text);
  });

  it("returns 400 RKB_INVALID_CURRENCY when Tag 53 is not 360", async () => {
    const nonIdr = buildStaticQris([
      { tag: "00", value: "01" },
      { tag: "01", value: "11" },
      { tag: "53", value: "840" },
      { tag: "58", value: "US" },
      { tag: "59", value: "DEMO" },
      { tag: "60", value: "NYC" },
    ]);
    const { status, text, json } = await postGenerate({
      staticQris: nonIdr,
      totalTagihanIdr: 50000,
    });
    expect(status).toBe(400);
    expect(json.code).toBe("RKB_INVALID_CURRENCY");
    assertNoSecretOrStackLeak(text);
  });

  it("returns 400 RKB_INVALID_AMOUNT for 0, negative, float, and 14-digit amounts", async () => {
    for (const invalidAmount of [0, -1, 150010.5, 10000000000000]) {
      const { status, text, json } = await postGenerate({
        staticQris: MINIMAL_STATIC_QRIS,
        totalTagihanIdr: invalidAmount,
      });
      expect(status).toBe(400);
      expect(json.code).toBe("RKB_INVALID_AMOUNT");
      assertNoSecretOrStackLeak(text);
    }
  });

  it("returns 400 RKB_MALFORMED_TLV for truncated, duplicate root tags, >1024 chars, or invalid JSON", async () => {
    const truncated = "00020101021153033605802ID5909TOKO";
    const resTruncated = await postGenerate({
      staticQris: truncated,
      totalTagihanIdr: 50000,
    });
    expect(resTruncated.status).toBe(400);
    expect(resTruncated.json.code).toBe("RKB_MALFORMED_TLV");
    assertNoSecretOrStackLeak(resTruncated.text);

    const duplicateRootTagBody = "00020101021153033605802ID5802ID5909TOKO DEMO6007JAKARTA6304";
    const duplicateRootTag = `${duplicateRootTagBody}${computeCrc16CcittFalse(duplicateRootTagBody)}`;
    const resDup = await postGenerate({
      staticQris: duplicateRootTag,
      totalTagihanIdr: 50000,
    });
    expect(resDup.status).toBe(400);
    expect(resDup.json.code).toBe("RKB_MALFORMED_TLV");
    assertNoSecretOrStackLeak(resDup.text);

    const oversizedStatic = `${MINIMAL_STATIC_QRIS}${"0".repeat(1000)}`;
    expect(oversizedStatic.length).toBeGreaterThan(1024);
    const resOversized = await postGenerate({
      staticQris: oversizedStatic,
      totalTagihanIdr: 50000,
    });
    expect(resOversized.status).toBe(400);
    expect(resOversized.json.code).toBe("RKB_MALFORMED_TLV");
    assertNoSecretOrStackLeak(resOversized.text);

    const resInvalidJson = await postGenerate("{not-valid-json");
    expect(resInvalidJson.status).toBe(400);
    expect(resInvalidJson.json.code).toBe("RKB_MALFORMED_TLV");
    assertNoSecretOrStackLeak(resInvalidJson.text);

    const resExtraProp = await postGenerate({
      staticQris: MINIMAL_STATIC_QRIS,
      totalTagihanIdr: 50000,
      unexpectedField: "nope",
    });
    expect(resExtraProp.status).toBe(400);
    expect(resExtraProp.json.code).toBe("RKB_MALFORMED_TLV");
    assertNoSecretOrStackLeak(resExtraProp.text);
  });

  it("returns 400 RKB_MALFORMED_TLV when authenticated POST /qris/generate body exceeds 16 KB cap", async () => {
    const oversizedPayload = JSON.stringify({
      staticQris: MINIMAL_STATIC_QRIS,
      totalTagihanIdr: 50000,
      orderId: "A".repeat(17 * 1024),
    });
    expect(oversizedPayload.length).toBeGreaterThan(16 * 1024);

    const resOversized = await postGenerate(oversizedPayload);
    expect(resOversized.status).toBe(400);
    expect(resOversized.json.code).toBe("RKB_MALFORMED_TLV");
    assertNoSecretOrStackLeak(resOversized.text);

    // Exactly 16 KB valid JSON payload succeeds
    const validCompact = JSON.stringify({
      staticQris: MINIMAL_STATIC_QRIS,
      totalTagihanIdr: 50000,
      orderId: "ORD-EXACT-16KB",
    });
    const exact16Kb = `${validCompact}${" ".repeat(16 * 1024 - validCompact.length)}`;
    expect(exact16Kb.length).toBe(16 * 1024);

    const resExact = await postGenerate(exact16Kb);
    expect(resExact.status).toBe(200);
    expect(resExact.json.payload).toBe(MINIMAL_DYNAMIC_50K);
  });
});

interface WranglerConfigContract {
  name?: string;
  main?: string;
  observability?: { enabled?: boolean };
  vars?: Record<string, unknown>;
  env?: Record<
    string,
    {
      name?: string;
      workers_dev?: boolean;
      observability?: unknown;
      vars?: Record<string, unknown>;
    }
  >;
}

describe("QRIS wrangler.jsonc env.preprod contract (RKB-17)", () => {
  it("defines env.preprod with rkb-qris-worker-preprod, workers_dev true, inherited observability, and no plaintext secrets", async () => {
    const config = (await Bun.file(
      new URL("../src/qris/wrangler.jsonc", import.meta.url),
    ).json()) as WranglerConfigContract;

    expect(config.name).toBe("rkb-qris-worker");
    expect(config.main).toBe("index.ts");
    expect(config.observability?.enabled).toBe(true);

    expect(config.env?.preprod?.name).toBe("rkb-qris-worker-preprod");
    expect(config.env?.preprod?.workers_dev).toBe(true);
    expect(config.env?.preprod?.observability).toBeUndefined();

    expect(config.vars?.SETTLEMENT_SECRET).toBeUndefined();
    expect(config.vars?.QRIS_API_SECRET).toBeUndefined();
    expect(config.env?.preprod?.vars?.SETTLEMENT_SECRET).toBeUndefined();
    expect(config.env?.preprod?.vars?.QRIS_API_SECRET).toBeUndefined();
  });
});
