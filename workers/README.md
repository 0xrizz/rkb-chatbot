# Cloudflare Workers (`workers/`)

Stateless edge microservices running in Cloudflare V8 isolates (`128 MB` memory limit) for EMVCo dynamic QRIS generation, A4 PDF invoice compilation, and deferred EOD settlement email parsing.

---

## Workers Inventory

| Worker | Config | Endpoint / Handler | Auth Header | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **`rkb-qris-worker`** | `src/qris/wrangler.jsonc` | `POST /qris/generate` | `X-Settlement-Secret` (`SETTLEMENT_SECRET`) | Mutates static EMVCo QRIS to dynamic (Tag `010212`, Tag `54`, Tag `63` CRC-16/CCITT-FALSE), `ttlSeconds: 1800` |
| **`rkb-pdf-worker`** | `src/pdf/wrangler.jsonc` | `POST /invoice/generate` | `Authorization: Bearer <INVOICE_API_SECRET>` | Compiles stateless A4 `LUNAS` PDF invoice via `pdf-lib` (Standard 14 fonts, WinAnsi sanitization) |
| **`rkb-email-ingest-worker`** | `src/email-ingest/wrangler.jsonc` | `email()` handler | `ALLOWED_SENDER_DOMAINS` + `X-Settlement-Secret` | Deferred EOD audit worker (`ADR-0002`); parses ShopeePay/Airpay MIME emails (`512 KB` cap) via `postal-mime` |

---

## Local Testing & Deployment

```bash
# Run L3 Miniflare tests
mise run test:edge:local

# Check disallowed V8 APIs
mise x bun -- bun run .agents/scripts/edge/cli.ts check

# Deploy to pre-production (from workers/)
bunx wrangler deploy --env preprod --config src/qris/wrangler.jsonc
bunx wrangler deploy --env preprod --config src/pdf/wrangler.jsonc
```

For environment bindings and API schemas, see [`docs/reference/api-and-events.md`](../docs/reference/api-and-events.md) and [`docs/guide/environment-and-deployment-setup.md`](../docs/guide/environment-and-deployment-setup.md).
