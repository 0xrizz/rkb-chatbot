---
name: cloudflare-workers
description: "Use when building or auditing Cloudflare Workers in workers/**, Email Routing settlement ingest with postal-mime, X-Settlement-Secret auth, wrangler.jsonc, or Miniflare bun tests."
origin: inspired
inspired_by: "cloudflare/skills#{workers-best-practices,workers-development,cloudflare-email-service,wrangler}, postalsys/postal-mime, cloudflare/mcp-server-cloudflare"
---

# Cloudflare Workers Edge Runtime

## Overview

This skill governs pure V8 Cloudflare Workers endpoints under `workers/**` for EMVCo QRIS mutation, stateless A4 PDF streaming, and inbound Email Routing settlement ingestion. Workers execute without Node.js OS APIs, headless browsers, or native binary bindings, and are verified locally using `miniflare` with `bun test`.

## Pure V8 Runtime Budgets & Stack Exclusions

- **QRIS & Email Ingest Endpoints**: Complete within `< 10 ms` CPU time per request or email event.
- **PDF Streaming Endpoints**: Complete within `< 50 ms` CPU time and `< 200 ms` total wall-clock latency.
- **Isolate Memory**: Stay well below the `128 MB` Worker isolate ceiling (`< 15 MB` peak heap for PDF generation).
- **Banned APIs**: Never import `puppeteer`, `playwright`, `canvas`, `node-canvas`, `sharp`, `pdfkit`, `html-pdf`, `wkhtmltopdf`, `node:fs`, or `node:child_process`.
- **Prohibited Stack**: Zero `OpenNext`, `D1`, `Drizzle`, `R2`, `happy-dom`, or `vitest` (including Vitest Workers pool plugins). Use `miniflare` + `bun test` instead.

## Email Routing Settlement Ingest Contract

Inbound settlement notifications arrive via Cloudflare Email Routing `email(message, env, ctx)` handlers (`ForwardableEmailMessage`):

1. **Envelope Allowlist & Silent Drop**: Inspect SMTP envelope `message.from` (never trust MIME header `parsed.from`, which can be spoofed) before reading the body. If the sender is unauthorized or malformed, return immediately without forwarding, throwing, or calling `message.setReject(...)` (Silent Drop avoids backscatter bounces).
2. **Size Guard & Single-Use Stream Buffering**: `message.raw` is a single-use `ReadableStream<Uint8Array>`. Check `message.rawSize` against the maximum payload limit first, buffer once with `await new Response(message.raw).arrayBuffer()`, and call static `PostalMime.parse(rawBuffer, options)`.
3. **Bounded `postal-mime` Limits**: Always configure `maxNestingDepth`, `maxHeadersSize`, `maxPartCount`, and `maxForwardedAddresses`, and handle `EMAXNESTINGDEPTH`, `EMAXHEADERSIZE`, `EMAXPARTCOUNT`, and `EMAXFORWARDEDADDRESSES` cleanly with Silent Drop or structured error logging.
4. **Outbound Bridge & Constant-Time Auth**: Forward parsed payloads over HTTPS with `X-Settlement-Secret` from Wrangler secrets (`env.SETTLEMENT_SECRET`). Verify inbound `X-Settlement-Secret` headers by hashing **both** provided and expected values with `SHA-256` (`crypto.subtle.digest("SHA-256", ...)`) before calling `crypto.subtle.timingSafeEqual` — never short-circuit on length mismatch.

```ts
import PostalMime from "postal-mime";

const MAX_EMAIL_BYTES = 512 * 1024; // 512 KB cap

export async function parseBoundedEmail(message: ForwardableEmailMessage) {
  if (message.rawSize > MAX_EMAIL_BYTES) {
    return null; // Silent Drop oversized payload before buffering
  }
  const rawBuffer = await new Response(message.raw).arrayBuffer();
  return PostalMime.parse(rawBuffer, {
    maxNestingDepth: 16,
    maxHeadersSize: 64 * 1024,
    maxPartCount: 32,
    maxForwardedAddresses: 8,
  });
}
```

## Workers Runtime Anti-Patterns

| Anti-Pattern | Failure Mode | Required Pattern |
| :--- | :--- | :--- |
| Destructuring `ctx` (`const { waitUntil } = ctx`) | Loses `this` receiver; throws `"Illegal invocation"` | Always call `ctx.waitUntil(promise)` directly |
| `Math.random()` for tokens/IDs | Predictable PRNG output | Use `crypto.randomUUID()` or `crypto.getRandomValues()` |
| Module-level mutable request state | Cross-request data leaks and I/O ownership errors | Pass request state explicitly; keep module scope immutable |
| `ctx.passThroughOnException()` | Fails open to origin and hides Worker bugs | Use explicit `try/catch` with structured JSON errors |
| Hand-written `interface Env` | Drifts from `wrangler.jsonc` bindings | Run `wrangler types` and `satisfies ExportedHandler<Env>` |
| Pre-`timingSafeEqual` length check | Leaks secret length via timing side-channel | Hash both inputs with `SHA-256` first, then `timingSafeEqual` |
| Unbounded `await response.text()` | Exhausts `128 MB` isolate memory | Stream `response.body` or check `rawSize` first |
| Floating promises | Work dropped when isolate terminates | `await`, `return`, or attach to `ctx.waitUntil(...)` |

## Configuration, Observability & Types

Use `wrangler.jsonc` with a current `compatibility_date`, generate `Env` via `wrangler types` (never hand-write `interface Env` that duplicates Wrangler bindings), store secrets with `wrangler secret put`, and enable both `observability.enabled` and `observability.traces.enabled` (`observability.enabled` alone does NOT enable traces):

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

## Complete `ExportedHandler<Env>` Pattern

Combine `fetch` (constant-time `X-Settlement-Secret` verification + structured `try/catch`) and `email` (envelope `message.from` allowlist, `message.rawSize` check, single-use `arrayBuffer()`, static `PostalMime.parse(rawBuffer, options)`, and `ctx.waitUntil`) in one pure V8 entrypoint:

```ts
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const provided = request.headers.get("X-Settlement-Secret");
      if (!(await verifySettlementSecret(provided, env.SETTLEMENT_SECRET))) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      ctx.waitUntil(Promise.resolve()); // Attach background telemetry without destructuring ctx
      return Response.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      console.error(JSON.stringify({ event: "worker_error", error: msg }));
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    const parsed = await parseBoundedEmail(message);
    if (!parsed) return; // Silent Drop
    ctx.waitUntil(
      fetch(env.SETTLEMENT_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Settlement-Secret": env.SETTLEMENT_SECRET,
        },
        body: JSON.stringify({
          from: message.from,
          headerFrom: parsed.from?.address ?? null,
          subject: parsed.subject ?? "",
          text: parsed.text ?? parsed.html ?? "",
        }),
      })
    );
  },
} satisfies ExportedHandler<Env>;
```

## Edge CLI & Miniflare Verification

1. **Static Banned-API Scan**: Run `bun .agents/scripts/edge/cli.ts check --json` to verify `workers/**` contains zero banned browser, native PDF/image, or Node OS imports.
2. **Type Generation**: Run `wrangler types` after any binding or variable change in `wrangler.jsonc`.
3. **Local Runtime Tests**: Test `fetch` and `email` handlers with `Miniflare` (`mf.dispatchFetch(...)` and `await mf.dispose()`) under `bun test`. Never import `vitest` or Vitest Workers plugins.

## Pre-Deployment Checklist

1. **Bindings Over REST**: Use Worker bindings (Service Bindings, Queues) when available instead of calling Cloudflare REST APIs (`api.cloudflare.com/client/v4/...`) from inside a Worker.
2. **Stream Large Payloads**: Pass `response.body` or `TransformStream` through directly instead of `await response.text()` on unbounded data; return `Uint8Array` directly for PDFs (`< 50 ms` CPU, `< 200 ms` latency).
3. **Structured JSON Logs**: Emit `console.log(JSON.stringify({...}))` and `console.error(JSON.stringify({...}))` instead of plain string concatenation so Workers Logs and Traces stay queryable.
4. **Secrets Hygiene**: Keep `SETTLEMENT_SECRET` and webhook tokens in `wrangler secret put` (never in `wrangler.jsonc` `vars` or source literals).
5. **Runtime Validation Memory**: If using Zod in Workers, require Zod `4.5.0` or later to avoid elevated per-schema heap retention.
6. **Compatibility Date**: Keep `compatibility_date` current in `wrangler.jsonc` and verify `bun .agents/scripts/edge/cli.ts check --json` passes with zero errors.

## Serialization & Binding Discipline

- **Exact Binding Names**: Every `env.X` reference in `workers/**` must match `wrangler.jsonc` case-sensitively, verified by `wrangler types`.
- **Per-API Serialization**: Never assume one serialization rule fits all bindings (Queues, Workflows, WebSockets, HTTP JSON); validate boundary payloads explicitly at `fetch` and `email` entrypoints.
- **No Unhandled Floating Promises**: Every async call in `fetch` or `email` must be `await`ed, `return`ed, or attached to `ctx.waitUntil(...)`.
- **Constant-Time Auth on HTTP Bridges**: Apply `verifySettlementSecret` (SHA-256 + `crypto.subtle.timingSafeEqual`) to every inbound HTTP bridge endpoint and return `401` on mismatch, while Email Routing handlers apply Silent Drop (`return` without `message.setReject(...)`).

## Handler Response Matrix

| Entrypoint | Unauthorized / Invalid Input | Valid Request |
| :--- | :--- | :--- |
| `email(message, env, ctx)` | Silent Drop (`return` cleanly; no `setReject`) | Buffer `message.raw` once, `PostalMime.parse(rawBuffer, options)`, `ctx.waitUntil(fetch(...))` |
| `fetch(request, env, ctx)` (`/qris/generate`) | `400` / `401` structured JSON (`Response.json`) | Dynamic QRIS payload (`< 10 ms` CPU, `1800s` TTL) |
| `fetch(request, env, ctx)` (`/invoice/generate`) | `400` / `401` structured JSON (`Response.json`) | Raw `Uint8Array` `application/pdf` (`< 50 ms` CPU, `< 200 ms` latency) |
| Any unhandled exception | `try/catch` + `console.error(JSON.stringify(...))` | Never call `ctx.passThroughOnException()` |

## Troubleshooting & Red Flags

| Symptom / Mistake | Cause | Fix |
| :--- | :--- | :--- |
| Empty parsed email body | Reading `message.raw` twice or calling `new PostalMime().parse(...)` | Buffer once via `await new Response(message.raw).arrayBuffer()` and call `PostalMime.parse(rawBuffer, options)` |
| `"Illegal invocation"` on `waitUntil` | Destructured `const { waitUntil } = ctx` | Always call `ctx.waitUntil(...)` with `ctx` receiver intact |
| Missing traces in Cloudflare dashboard | Only `observability.enabled: true` set | Explicitly set `observability.traces.enabled: true` in `wrangler.jsonc` |
| Timing side-channel in auth | Length short-circuit before `timingSafeEqual` | Hash both secrets with `SHA-256` before `crypto.subtle.timingSafeEqual` |
| Backscatter bounces to spoofed senders | Calling `message.setReject(...)` on untrusted email | Return early (Silent Drop) without throwing or rejecting |
| `EMAXNESTINGDEPTH` / `EMAXPARTCOUNT` crash | Uncaught `postal-mime` limit error | Catch `EMAX*` codes, log structured JSON, and Silent Drop |
| Stale `Env` TypeScript errors | Hand-written `interface Env` out of sync | Delete manual `Env` and regenerate with `wrangler types` |

## Deep Reference

Load `references/email-routing-and-miniflare.md` for the complete `PostalMime.parse(rawBuffer, options)` + `EMAX*` handler, SHA-256 `crypto.subtle.timingSafeEqual` helper, Silent Drop vs HTTP `401` rules, `wrangler.jsonc` observability config, and Miniflare + `bun test` harness.
