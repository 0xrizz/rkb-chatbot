---
id: TECH-022
title: "Cloudflare Worker Dynamic EMVCo QRIS Generator & env.preprod Config"
category: technical-spec
status: accepted
feature_slug: dynamic-qris
domain: "dynamic-qris"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect", "user"]
governing_tickets: ["BOT-08", "BOT-14", "RKB-125"]
supersedes: ["TECH-008", "TECH-014", "TECH-034"]
---

# TECH-022: Cloudflare Worker Dynamic EMVCo QRIS Generator & `env.preprod` Config

> **[One-Way Door]** This dossier governs `workers/**` (`ONE_WAY_DOOR_GLOBS`). Human approval (`approved_one_way_doors: ["workers/**"]`) is required before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-02` dynamic QRIS generation in `SettlementReconciliation` (`workers/src/qris/`).
  - Pure Cloudflare Workers V8 isolate (`128 MB`, `< 10 ms` CPU, P95 `< 100 ms`, deadline `< 1,500 ms`), enforcing `.agents/scripts/edge/cli.ts check` (zero `canvas`, `sharp`, `node:fs`, `puppeteer`, `vitest`).
  - Live `workers/package.json` pins **`"wrangler": "3.114.17"`** and `"miniflare": "3.20250214.0"` (superseding stale `3.111.0` citations in `TECH-008`/`TECH-014`).
  - Dangling root **`workers/wrangler.jsonc` has been deleted** (confirmed absent on disk); per-worker configs live exclusively in `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc`.
  - Resolves cross-slug `TECH-014` ID collision (formerly shared with `inventory-reservation`).
- **Explicit Non-Goals (with Rationale):**
  - **Unique Code Allocation:** Excluded — governed by `TECH-007` (`unique-code-allocation`).
  - **Email Settlement Matching:** Excluded — governed by `TECH-009` (`settlement-matching`).
  - **Native Image Libraries (`canvas` / `sharp`):** Excluded — incompatible with V8 isolates; QR PNG encoding lives in `WF-07` (`TECH-023`).
  - **Custom Cloudflare Domains / DNS Routes for Preprod:** Excluded — `env.preprod` uses `workers_dev: true`.

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        N8N["n8n WF-07 Checkout (QRIS_WORKER_URL)"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Workers Edge (V8 Isolate)"]
        WORKER["rkb-qris-worker / rkb-qris-worker-preprod (POST /qris/generate)"]
        AUTH["X-Settlement-Secret Guard (SHA-256 + timingSafeEqual)"]
        MUTATOR["Sequential TTLLVV Parser/Mutator (Tag 01/53/54/63 CRC-16)"]
    end

    subgraph TZ_SECRET["Trust Zone: Cloudflare Secret Store (Non-Inheritable)"]
        SECRET[("SETTLEMENT_SECRET (wrangler secret put)")]
    end

    N8N -->|"HTTPS POST + X-Settlement-Secret"| WORKER
    WORKER --> AUTH -->|"Read env.SETTLEMENT_SECRET"| SECRET
    AUTH -->|"Authenticated"| MUTATOR
    MUTATOR -->|"200 { payload, ttlSeconds: 1800, issuedAt, expiresAt }"| N8N
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Pure V8 isolate compliance (`< 10 ms` CPU, P95 `< 100 ms`, zero banned Node/native deps).
  2. Strict EMVCo MPM v1.1 compliance: Tag `01="12"`, Tag `53="360"`, integer IDR Tag `54`, Tag `63` CRC-16/CCITT-FALSE (`0x1021`/`0xFFFF`), byte-for-byte preservation of nested sub-TLVs (`26..51`, `62`).
  3. Constant-time SHA-256 + `crypto.subtle.timingSafeEqual` auth on `X-Settlement-Secret` (`SETTLEMENT_SECRET`, never `QRIS_API_SECRET`).
  4. Environment isolation via `env.preprod` (`rkb-qris-worker-preprod`, `workers_dev: true`, inherited `observability`, zero plaintext secrets in `vars`).
  5. Clean per-worker Wrangler config hygiene with no dangling root `workers/wrangler.jsonc`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Static QRIS / regex replacement / keep dangling root `wrangler.jsonc` | Zero code | Breaks nested sub-TLVs, allows arbitrary amounts, broken root config | **Rejected** — fails drivers 2, 4, 5 |
| **Option 1: Pure V8 `TTLLVV` Mutator + Per-Worker `env.preprod` + Delete Root Config** | Sequential top-level `TTLLVV` parser + CRC-16 + SHA-256 `timingSafeEqual`; `src/qris/wrangler.jsonc` `env.preprod`; root `workers/wrangler.jsonc` deleted | `< 10 ms` CPU, zero native deps, exact sub-TLV preservation, clean isolation | Requires `--config src/qris/wrangler.jsonc` CLI flag | **Accepted** — satisfies all hard drivers |
| **Option 2: Containerized QR Service / Unified Root Router** | Docker service or monolithic `workers/src/index.ts` | Single deploy | Breaks edge latency and independent Worker isolation | **Rejected** — high blast radius |

- **Secret Standardization (`SETTLEMENT_SECRET` vs `QRIS_API_SECRET`):** `workers/src/qris/handler.ts` (`QrisEnv`) defines `SETTLEMENT_SECRET: string` and verifies `X-Settlement-Secret`. `QRIS_API_SECRET` does not exist and is forbidden by schema.
- **Migration & Rollback Path:**
  - *Migration:* Use `workers/src/qris/wrangler.jsonc` with `env.preprod` (`rkb-qris-worker-preprod`, `workers_dev: true`), bind `SETTLEMENT_SECRET` via `wrangler secret put SETTLEMENT_SECRET --env preprod --config src/qris/wrangler.jsonc`, keep root `workers/wrangler.jsonc` deleted.
  - *Rollback:* `git restore workers/src/qris/` and revert n8n `QRIS_WORKER_URL`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /qris/generate` | Inbound (`WF-07 -> Worker`) | HTTPS + `X-Settlement-Secret` (SHA-256 `timingSafeEqual`) | `< 10 ms` CPU / `< 100 ms` P95 | Stateless (`(staticQris, totalTagihanIdr, issuedAt)`) |
| `wrangler deploy --dry-run --env preprod -c workers/src/qris/wrangler.jsonc` | Build / Verify | Wrangler `3.114.17` CLI | `< 5 s` | `env.preprod` |
| `wrangler secret put SETTLEMENT_SECRET --env preprod -c src/qris/wrangler.jsonc` | Provisioning | Cloudflare API Token | `< 5 s` | `SETTLEMENT_SECRET` |

### 3.2 EMVCo MPM v1.1 Mutation Algorithm & Worker Rules

1. **Auth:** Hash `request.headers.get("X-Settlement-Secret") ?? ""` and `env.SETTLEMENT_SECRET` with SHA-256 and compare via `crypto.subtle.timingSafeEqual` (no length short-circuit). Return `401` on mismatch or missing header.
2. **Body Guard:** Enforce `MAX_QRIS_BODY_BYTES = 16 KB` and EMVCo payload bounds (`<= 1024` chars).
3. **Pre-Validation:** Walk top-level `TTLLVV` records (`tag = slice(i, i+2)`, `len = parseInt(slice(i+2, i+4), 10)`, `val = slice(i+4, i+4+len)`). Reject non-numeric tags/lengths, `offset + 4 + len > payload.length`, duplicate root tags, missing Tag `00` (`"01"`), or missing/invalid Tag `63` CRC-16/CCITT-FALSE.
4. **Tag Checks & Mutation:**
   - Require Tag `01` in `{"11", "12"}`, force Tag `01` to `"12"` (`010212`).
   - Require Tag `53 === "360"`.
   - Validate `totalTagihanIdr` as positive integer matching `^[1-9][0-9]*$` (`<= 13` digits) and inject Tag `54`.
   - Preserve Tags `26..51`, `52`, `58..62` byte-for-byte (no regex mutation).
   - Remove old Tag `63`, sort root tags ascending (`Number(a.tag) - Number(b.tag)`), append `"6304"`, compute CRC-16/CCITT-FALSE (`poly = 0x1021`, `init = 0xFFFF`, no reflection, `xorOut = 0x0000`), append 4 uppercase hex digits.
5. **Response:** `200` JSON `{ payload, ttlSeconds: 1800, issuedAt, expiresAt }` (`expiresAt = issuedAt + 1800`). Zero KV/R2/D1 writes.
6. **Wrangler Inheritance:** `observability` (`logs.head_sampling_rate: 1`, `traces.head_sampling_rate: 0.1`) is inherited by `env.preprod`. `vars` and secrets are **non-inheritable**; `SETTLEMENT_SECRET` must NEVER appear in `vars`.

### 3.3 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-022-dynamic-qris.json",
  "title": "DynamicQrisContract",
  "$defs": {
    "GenerateQrisRequest": {
      "type": "object",
      "properties": {
        "staticQris": { "type": "string", "minLength": 20, "maxLength": 1024 },
        "totalTagihanIdr": { "type": "integer", "minimum": 1, "maximum": 9999999999999 },
        "orderId": { "type": "string", "minLength": 1 }
      },
      "required": ["staticQris", "totalTagihanIdr"],
      "unevaluatedProperties": false
    },
    "GenerateQrisResponse": {
      "type": "object",
      "properties": {
        "payload": { "type": "string", "minLength": 20 },
        "ttlSeconds": { "type": "integer", "const": 1800 },
        "issuedAt": { "type": "integer", "minimum": 1 },
        "expiresAt": { "type": "integer", "minimum": 1 }
      },
      "required": ["payload", "ttlSeconds", "issuedAt", "expiresAt"],
      "unevaluatedProperties": false
    },
    "PreprodEnvBlock": {
      "type": "object",
      "properties": {
        "name": { "const": "rkb-qris-worker-preprod" },
        "workers_dev": { "type": "boolean" },
        "vars": {
          "type": "object",
          "not": {
            "anyOf": [
              { "required": ["SETTLEMENT_SECRET"] },
              { "required": ["QRIS_API_SECRET"] }
            ]
          }
        }
      },
      "required": ["name", "workers_dev"],
      "unevaluatedProperties": false
    }
  },
  "oneOf": [
    { "$ref": "#/$defs/GenerateQrisRequest" },
    { "$ref": "#/$defs/GenerateQrisResponse" }
  ]
}
```

```typescript
export interface QrisEnv {
  readonly SETTLEMENT_SECRET: string;
}

export interface GenerateQrisRequest {
  readonly staticQris: string;
  readonly totalTagihanIdr: number;
  readonly orderId?: string;
}

export interface GenerateQrisResponse {
  readonly payload: string;
  readonly ttlSeconds: 1800;
  readonly issuedAt: number;
  readonly expiresAt: number;
}
```

## 4. Failure Modes & RFC 9457 Error Matrix

| Code | HTTP | Retryable? | Rule / Caller Action |
| :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Missing/mismatched `X-Settlement-Secret` or unbound `env.SETTLEMENT_SECRET` |
| `RKB_INVALID_QRIS_CRC` | `400` | No (`4xx`) | Incoming Tag `63` CRC-16 mismatch; verify static QRIS merchant template |
| `RKB_INVALID_CURRENCY` | `400` | No (`4xx`) | Tag `53 !== "360"`; must be IDR |
| `RKB_INVALID_AMOUNT` | `400` | No (`4xx`) | `totalTagihanIdr` not matching `^[1-9][0-9]*$` (`<= 13` digits) |
| `RKB_MALFORMED_TLV` | `400` | No (`4xx`) | Truncated/duplicate top-level `TTLLVV` or payload `> 1024` chars |
| `RKB_QRIS_RATE_LIMITED` | `429` | Yes (`429`) | Retry after `Retry-After` |
| `RKB_QRIS_EDGE_TIMEOUT` | `504` | Yes (`5xx`) | Pure stateless transform; safe to retry with backoff |

## 5. Security Threat Model

- **Spoofing / Timing Side-Channel:** SHA-256 + `crypto.subtle.timingSafeEqual` on `X-Settlement-Secret` vs `env.SETTLEMENT_SECRET`.
- **Tampering:** Sequential `TTLLVV` parser + pre/post CRC-16 check protects nested `26..51` & `62` tags.
- **Info Disclosure:** Zero secrets in `vars`; RFC 9457 omits secrets/stack traces; never log `X-Settlement-Secret`.
- **DoS / Privilege:** `16 KB` body limit, `<= 1024` char EMVCo bound, `< 10 ms` CPU, `edge/cli.ts check` bans Node/FS/native imports.

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-QRIS-01** | `POST /qris/generate` MUST authenticate `X-Settlement-Secret` against `env.SETTLEMENT_SECRET` (never `QRIS_API_SECRET`) via SHA-256 `timingSafeEqual` without length short-circuits. | `bun test` Miniflare (`L1`/`L3`) | `BOT-08`, `BOT-14` |
| **INV-QRIS-02** | The Worker MUST parse top-level `TTLLVV` without regexes, verify incoming Tag `63`, enforce `010212` and `5303360`, inject integer `54`, recompute CRC-16/CCITT-FALSE (`"123456789" -> "29B1"`, sample `-> "5E33"`), and return `ttlSeconds: 1800`. | `bun test` Miniflare (`L1`) | `BOT-08` |
| **INV-QRIS-03** | `workers/src/qris/wrangler.jsonc` MUST declare `env.preprod` (`rkb-qris-worker-preprod`, `workers_dev: true`, inherited `observability`, zero secrets in `vars`), pinned to `wrangler@3.114.17` / `miniflare@3.20250214.0`, and root `workers/wrangler.jsonc` MUST NOT exist on disk. | `test ! -f workers/wrangler.jsonc`, `edge/cli.ts check`, `wrangler deploy --dry-run --env preprod` (`L0`/`L2`) | `BOT-14`, `RKB-125` |
