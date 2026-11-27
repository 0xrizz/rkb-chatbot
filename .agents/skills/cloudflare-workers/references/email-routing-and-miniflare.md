# Email Routing, Constant-Time Auth, and Miniflare Harness

## Inbound Email Parsing with `postal-mime`

Cloudflare Email Workers receive a `ForwardableEmailMessage` whose `raw` property is a single-use `ReadableStream<Uint8Array>`. Follow this exact sequence inside the `< 10 ms` CPU budget:

1. Verify `message.from` (the trustworthy SMTP envelope sender, unlike spoofable `parsed.from`) against `ALLOWED_SENDER_DOMAINS`.
2. Check `message.rawSize` before buffering so oversized payloads cannot exhaust the `128 MB` isolate memory limit.
3. Buffer `message.raw` once via `await new Response(message.raw).arrayBuffer()`.
4. Call static `PostalMime.parse(rawBuffer, options)` with explicit `maxNestingDepth`, `maxHeadersSize`, `maxPartCount`, and `maxForwardedAddresses` caps.
5. Handle `EMAXNESTINGDEPTH`, `EMAXHEADERSIZE`, `EMAXPARTCOUNT`, and `EMAXFORWARDEDADDRESSES` errors cleanly without throwing unhandled exceptions.

```ts
import PostalMime from "postal-mime";

const MAX_EMAIL_BYTES = 512 * 1024;
const POSTAL_LIMIT_CODES = new Set([
  "EMAXNESTINGDEPTH",
  "EMAXHEADERSIZE",
  "EMAXPARTCOUNT",
  "EMAXFORWARDEDADDRESSES",
]);

export async function handleSettlementEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext
): Promise<void> {
  const allowedDomains = env.ALLOWED_SENDER_DOMAINS.split(",").map((d) => d.trim().toLowerCase());
  const senderDomain = message.from.split("@")[1]?.toLowerCase() ?? "";
  if (!senderDomain || !allowedDomains.includes(senderDomain)) {
    return; // Silent Drop: unauthorized or malformed envelope sender
  }

  if (message.rawSize <= 0 || message.rawSize > MAX_EMAIL_BYTES) {
    return; // Silent Drop: empty or oversized payload
  }

  let parsed;
  try {
    const rawBuffer = await new Response(message.raw).arrayBuffer();
    parsed = await PostalMime.parse(rawBuffer, {
      maxNestingDepth: 16,
      maxHeadersSize: 64 * 1024,
      maxPartCount: 32,
      maxForwardedAddresses: 8,
    });
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "";
    if (POSTAL_LIMIT_CODES.has(code)) {
      console.error(JSON.stringify({ event: "email_limit_exceeded", code, from: message.from }));
      return; // Silent Drop on malformed/adversarial MIME
    }
    throw err;
  }

  const bodyText = parsed.text ?? parsed.html ?? "";
  if (!bodyText.trim()) {
    return; // Silent Drop: empty MIME body
  }

  ctx.waitUntil(
    fetch(env.SETTLEMENT_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Settlement-Secret": env.SETTLEMENT_SECRET,
      },
      body: JSON.stringify({
        envelopeFrom: message.from,
        headerFrom: parsed.from?.address ?? null,
        subject: parsed.subject ?? "",
        text: bodyText,
        date: parsed.date ?? null,
      }),
    })
  );
}
```

## Constant-Time `X-Settlement-Secret` Validation (SHA-256)

Never compare secrets with `===` and never short-circuit on length mismatch before `crypto.subtle.timingSafeEqual` (which leaks secret length via timing). Hash both the incoming header and the expected secret with `SHA-256` into fixed 32-byte digests first:

```ts
export async function verifySettlementSecret(
  provided: string | null,
  expected: string
): Promise<boolean> {
  if (!provided) return false;
  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest);
}
```

- **HTTP Endpoints**: Return `Response.json({ error: "Unauthorized" }, { status: 401 })` when `verifySettlementSecret(...)` returns `false`.
- **Email Routing Handlers**: Apply Silent Drop (`return` without `message.setReject(...)`) so spoofed senders never trigger backscatter bounces.

## `postal-mime` Security Limits & `EMAX*` Codes

| Option | Recommended Cap | Error Code on Exceed | Action |
| :--- | :--- | :--- | :--- |
| `maxNestingDepth` | `16` | `EMAXNESTINGDEPTH` | Log structured JSON and Silent Drop |
| `maxHeadersSize` | `64 * 1024` (64 KB) | `EMAXHEADERSIZE` | Log structured JSON and Silent Drop |
| `maxPartCount` | `32` | `EMAXPARTCOUNT` | Log structured JSON and Silent Drop |
| `maxForwardedAddresses` | `8` | `EMAXFORWARDEDADDRESSES` | Log structured JSON and Silent Drop |

## `wrangler.jsonc` Observability & `wrangler types`

Always generate `Env` with `wrangler types` rather than hand-writing `interface Env`, and enable both logs and traces in `wrangler.jsonc`:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "rkb-edge-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-01",
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  }
}
```

## Miniflare + `bun test` Local Harness

RKB excludes `vitest` and Vitest Workers plugins. Test Worker `fetch` and `email` handlers in `Miniflare` using `bun test`:

```ts
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Miniflare } from "miniflare";

let mf: Miniflare;

beforeAll(() => {
  mf = new Miniflare({
    modules: true,
    scriptPath: "./dist/worker.js",
    compatibilityDate: "2026-01-01",
    bindings: {
      SETTLEMENT_SECRET: "test-settlement-secret",
      ALLOWED_SENDER_DOMAINS: "bank.example.id",
    },
  });
});

afterAll(async () => {
  await mf.dispose();
});

describe("settlement bridge auth", () => {
  it("rejects mismatched X-Settlement-Secret with 401", async () => {
    const res = await mf.dispatchFetch("http://localhost/settlement/webhook", {
      method: "POST",
      headers: { "X-Settlement-Secret": "short" },
      body: JSON.stringify({ amount: 50000 }),
    });
    expect(res.status).toBe(401);
  });

  it("streams binary application/pdf Uint8Array on valid invoice request", async () => {
    const res = await mf.dispatchFetch("http://localhost/invoice/generate", {
      method: "POST",
      headers: { "X-Settlement-Secret": "test-settlement-secret" },
      body: JSON.stringify({ orderId: "ORD-1", items: [] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/pdf");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(0);
  });
});
```

Run the static edge check alongside `bun test`:

```bash
bun .agents/scripts/edge/cli.ts check --json
bun test
```
