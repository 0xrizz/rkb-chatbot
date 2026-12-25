---
id: TECH-021
title: "Catalog Discovery Cache, TerroirProductVO & WF-03 Refresh Contract"
category: technical-spec
status: accepted
feature_slug: catalog-discovery
domain: "catalog-discovery"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect", "lead-orchestrator"]
governing_tickets: ["BOT-01", "RKB-102", "BOT-18", "RKB-111", "ISS-001", "TKT-001"]
supersedes: ["TECH-001", "TECH-013", "TECH-018", "TECH-023", "TECH-053"]
---

# TECH-021: Catalog Discovery Cache, TerroirProductVO & WF-03 Refresh Contract

> **[One-Way Door]**: This contract governs `hermes/**` and `workflows/**` (`workflows/wf03-refresh-catalog.json`), which are `ONE_WAY_DOOR_GLOBS` paths requiring explicit human approval (`approved_one_way_doors`) before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-07` (`TerroirAdvisoryCatalog` / `catalog-discovery`).
  - Constrained by `rkb_internal` (`172.28.10.0/24`), Zero-Read Sheets on chat turns, Zero-Write Sheets globally (`Viewer` IAM), Redis 7.2 `noeviction` + AOF, Pydantic v2 `Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`, and n8n's 25-node budget (`WF-03` live: **`23 <= 25` nodes**, `active: false` in git).
  - Resolves all prior drift from superseded dossiers:
    - **SKU count:** Retains **`9` SKUs** (`8` canonical + `RKB-ARG-TESTER` as the 9th QA SKU, superseding `TECH-001`'s `maxItems: 8`).
    - **Mutex key & TTL:** Canonical lock is `lock:refresh:katalog_kopi` (`SET ... NX PX 5000`), superseding `TECH-013`'s `lock:refresh_catalog` (`NX EX 30`).
    - **Webhook path:** Live path is `refresh_catalog` (`POST /webhook/refresh_catalog`), superseding `/refresh_catalog` and `/webhook/refresh-catalog`.
    - **Node count:** Live `workflows/wf03-refresh-catalog.json` has **`23` nodes** (superseding `17` in `TECH-013`/`TECH-018`).
    - **Hermes loader path:** Live catalog plugin is `hermes/plugins/rkb_catalog/__init__.py` (`rkb_lookup_catalog()`), superseding stale `hermes/src/catalog/loader.py`.
    - **Redis cache key:** Live key is `cache:katalog_kopi` (`EX 300`), superseding diagram typo `catalog:kopi`.
    - **Decimal formatting:** `stock:{sku}` values formatted with `Number(item.stok_kg).toFixed(2)`.
- **Explicit Non-Goals (with Rationale):**
  - **Stock Mutation / Reservation:** Excluded — atomic `DECRBY`/`INCRBY` on `stock:{sku}` belongs to `OrderLifecycle` Lua CAS scripts (`TECH-026`).
  - **Direct Hermes Google Sheets Reads:** Excluded — violates Zero-Read Quota Shield and `rkb_internal` isolation.
  - **Mutating `Katalog_Kopi` from Bot Runtime:** Excluded by the Zero-Write Sheets invariant (`Viewer` IAM only).
  - **Removing `RKB-ARG-TESTER`:** Retained as the 9th SKU across `WF-03` `ALLOWED_SKUS`, `rkb_catalog`, `rkb_terroir`, and `hermes/SOUL.md`.
  - **Rewriting `wf03-set-cache` from `n8n-nodes-base.redis` to `node:net` RESP2:** Unnecessary blast radius; binding `rkb-redis-prod` preserves `retryOnFail`, `continueErrorOutput`, and `EX 300` semantics.
  - **Provisioning Live GCP Service Account Keys in Git:** Keys are mounted out-of-band via `GOOGLE_SERVICE_ACCOUNT_FILE` in a gitignored path (`secrets/**`, `*-sa-*.json`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Scheduled"]
        ADMIN["Ops Admin (POST /webhook/refresh_catalog)"]
        CRON["n8n Schedule Trigger (*/4 * * * *)"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n :5678, WF-03 23 nodes, active: false)"]
        AUTH["Verify Admin Allowlist + rkb-refresh-auth (Webhook only)"]
        LOCK["Acquire Refresh Lock (lock:refresh:katalog_kopi NX PX 5000)"]
        VALID["Validate Canonical 9 SKUs + Comma-Decimal Normalization"]
        SEED["Seed Missing stock:{sku} NX (toFixed(2))"]
        RESP["Respond to Webhook (trigger_source == webhook only)"]
    end

    subgraph TZ_EXTERNAL["Trust Zone: External SaaS (Allowlisted Egress)"]
        GSHEETS["Google Sheets API v4 (Katalog_Kopi, rkb-google-sheets-sa Viewer)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("rkb-redis-prod / Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes rkb_catalog (:8642)"]
    end

    ADMIN --> CF --> AUTH --> LOCK
    CRON --> LOCK
    LOCK --> GSHEETS --> VALID -->|"rkb-redis-prod: SET cache:katalog_kopi EX 300"| REDIS
    VALID --> SEED -->|"node:net RESP2: SET stock:{sku} NX"| REDIS
    VALID --> RESP
    HERMES -->|"GET cache:katalog_kopi & MGET stock:{sku}"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero Google Sheets API calls during customer chat turns (`< 15 ms` catalog lookup).
  2. Read-only separation between `cache:katalog_kopi` (metadata, `EX 300`) and `stock:{sku}` (live decimal `kg`).
  3. Keep `cache:katalog_kopi` continuously warm via 4-minute `Schedule Trigger` (`*/4 * * * *`) while honoring the 25-node budget (`23 <= 25`).
  4. Zero-Write Sheets invariant (`rkb-google-sheets-sa` `Viewer` IAM) and zero secrets in git (`$env.*` parameterization with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`).
  5. Production Redis credential parity (`{ id: "rkb-redis-prod", name: "RKB Redis Prod" }` on `wf03-set-cache`).
  6. Never clobber live `stock:{sku}` balances during periodic refreshes (`SET ... NX`).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Query Sheets per turn / webhook-only / hardcoded preprod creds | Zero infra | Exhausts quota, `TTL = -2` gaps, breaks prod credential lookup | **Rejected** — fails drivers 1, 3, 5 |
| **Option 1: `WF-03` n8n-Owned Refresh + `Schedule Trigger` + `$env.*` + `rkb-redis-prod` + `NX` Seed** | `WF-03` (`23` nodes) fetches Sheets under `lock:refresh:katalog_kopi` (`NX PX 5000`), writes `cache:katalog_kopi` (`EX 300`) via `rkb-redis-prod`, seeds missing `stock:{sku}` via `NX`; Hermes reads Redis only | Isolates Sheets creds to n8n, zero chat-turn quota, continuous warm cache, prod parity, atomic stock separation | Requires out-of-band `rkb-google-sheets-sa` & `rkb-redis-prod` credential seeding and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | **Accepted** — minimal blast radius, full parity |
| **Option 2: Hermes Background Poller / Separate `WF-08`** | Hermes polls Sheets or duplicate cron workflow | Single service or untouched `WF-03` | Leaks Sheets egress into `hermes`, violates `rkb_internal`, duplicates validation/lock logic | **Rejected** — violates trust boundary & DRY |
| **Option 3: Custom JWT Signing in n8n Code Node** | Reimplement Google OAuth2/JWT in JS | No n8n credential entry | Diverges from `WF-04`/`WF-06`, adds token-refresh bugs | **Rejected** — unnecessary complexity |

- **Migration & Rollback Path:**
  - *Migration:* Ensure `.gitignore` excludes `secrets/**` and `*-sa-*.json`; declare `RKB_ADMIN_CHAT_ID`/`ADMIN_CHAT_ID`, `KATALOG_KOPI_DOC_ID`, `REDIS_HOST`, `REDIS_PORT`, and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`; seed `rkb-google-sheets-sa` (`Viewer`) and `rkb-redis-prod` in n8n; keep `workflows/wf03-refresh-catalog.json` at `23` nodes (`active: false` in git).
  - *Rollback:* Revert `hermes/` and `workflows/wf03-refresh-catalog.json` via `git restore`, flush `cache:katalog_kopi` and `lock:refresh:katalog_kopi` in Redis, and rotate/deactivate `rkb-google-sheets-sa` if needed.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Lock Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/refresh_catalog` (`wf03-webhook`) | Inbound (Admin) | HTTPS via `cloudflared`; `rkb-refresh-auth` header + `$env.RKB_ADMIN_CHAT_ID` / `$env.ADMIN_CHAT_ID` | `executionTimeout: 30` s | `lock:refresh:katalog_kopi` (`NX PX 5000`) |
| `Schedule Trigger` (`*/4 * * * *`) | Internal (`WF-03`) | n8n cron scheduler (`trigger_source = "schedule"`) | `< 10 s` | `lock:refresh:katalog_kopi` (`NX PX 5000`) |
| `wf03-read-sheets` (`n8n-nodes-base.googleSheets`) | Egress (RO) | Google Sheets API v4; `googleApi: { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }` (`Viewer`) | `10 s` HTTP timeout | Read-only (`$env.KATALOG_KOPI_DOC_ID`) |
| `wf03-set-cache` (`Set Catalog Cache EX 300`) | Internal | Redis credential `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }` | `maxTries: 2`, `waitBetweenTries: 500` ms | `cache:katalog_kopi` (`EX 300`) |
| `wf03-acquire-lock` / `wf03-seed-stock-nx` / `wf03-release-lock-*` | Internal | `node:net` RESP2 TCP (`$env.REDIS_HOST \|\| 'rkb-redis'`, `Number($env.REDIS_PORT \|\| 6379)`) | `1500 ms` socket timeout | `lock:refresh:katalog_kopi` (token Lua `DEL`) / `stock:{sku}` (`NX`) |
| `GET cache:katalog_kopi` & `MGET stock:{sku}` | Internal | Redis RESP (`rkb_internal`) from `hermes/plugins/rkb_catalog/__init__.py` | `< 10 ms` | Read-only |
| `POST /v1/chat/completions` | Internal | HTTP (`rkb_internal:8642`) | `4,000 ms` hard (`< 2,500 ms` P95) | `X-Trace-Id` |

### 3.2 Persistence, Cache, Credential & Env Var Contracts

- **Keyspace & TTL Policy:**
  - `cache:katalog_kopi` -> Redis `String` (serialized JSON, `EX 300`). Written only by `wf03-set-cache` (`rkb-redis-prod`); read-only for Hermes.
  - `lock:refresh:katalog_kopi` -> Redis `String` (`SET ... <uuid> NX PX 5000`); released via token-checked Lua `DEL` on success (`wf03-release-lock-ok`), schema error (`wf03-release-lock-schema-err`), and Sheets/Redis transport error (`wf03-release-lock-transport-err`).
  - `stock:{sku}` -> Redis `String` decimal `kg` formatted as `Number(item.stok_kg).toFixed(2)`, persisted under `noeviction` + AOF. Seeded by `WF-03` strictly via `SET stock:{sku} <val> NX` (never clobbers live balances). Authoritative over `stok_tersedia_kg`; Hermes `MGET stock:<SKU>` fails closed to `0.0` for missing/invalid keys.
- **Canonical 9 SKUs:**
  - `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`, `RKB-ARG-TESTER` (9th QA SKU).
  - `harga_200g_idr` and `harga_1kg_idr` are `int | None` (nullable exclusively for `RKB-DRP-ASSORT`).
  - Indonesian comma decimals (`"85,5"` -> `85.5`) are normalized for `cupping_score` and `stok_tersedia_kg` before validation.
- **Environment & Credentials:**
  - `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` required for `$env.*` resolution.
  - `RKB_ADMIN_CHAT_ID` (fallback `ADMIN_CHAT_ID`), `KATALOG_KOPI_DOC_ID`, `REDIS_HOST` (default `rkb-redis`), `REDIS_PORT` (default `6379`).
  - `wf03-read-sheets`: `credentials.googleApi = { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }` (`Viewer` IAM).
  - `wf03-set-cache`: `credentials.redis = { id: "rkb-redis-prod", name: "RKB Redis Prod" }`.
  - Webhook auth header credential: `rkb-refresh-auth`.
- **Pydantic v2 Mandatory Style:**
  - All Hermes catalog models MUST use `Annotated[T, Field(...)]` and `model_config = ConfigDict(extra="forbid")`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Triggered: Webhook (/webhook/refresh_catalog) or Cron (*/4 * * * *)
    Triggered --> Forbidden: Webhook & Admin Denied (403)
    Triggered --> LockAcquire: Admin Authorized or Cron Tick
    LockAcquire --> LockContended: SET NX PX 5000 nil (409 if Webhook)
    LockAcquire --> SheetsRead: Lock Acquired
    SheetsRead --> ReleaseOnTransportErr: Sheets 403/404/429/5xx
    SheetsRead --> ValidateRows: Rows Fetched
    ValidateRows --> ReleaseOnSchemaErr: Invalid SKU / Schema (422)
    ValidateRows --> WriteRedisCache: 9-SKU Validation OK
    WriteRedisCache --> SeedStockNX: SET cache:katalog_kopi EX 300 OK
    WriteRedisCache --> ReleaseOnTransportErr: Redis Write Error (503)
    SeedStockNX --> ReleaseOnSuccess: SET stock:{sku} NX
    ReleaseOnSuccess --> [*]: Lua DEL (+ 200 OK if Webhook)
    ReleaseOnSchemaErr --> [*]: Lua DEL (retain prior cache)
    ReleaseOnTransportErr --> [*]: Lua DEL (retain prior cache)
    LockContended --> [*]
    Forbidden --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Triggered` | `CRON_TICK` | `*/4 * * * *` | `Triggered` | `trigger_source = "schedule"` |
| `[*] -> Triggered` | `WEBHOOK_POST` | `rkb-refresh-auth` valid | `Triggered` | `trigger_source = "webhook"` |
| `Triggered -> Forbidden` | `ADMIN_DENIED` | `admin_chat_id` not in `$env.RKB_ADMIN_CHAT_ID` / `$env.ADMIN_CHAT_ID` | `Forbidden` | Return HTTP `403` (`wf03-respond-forbidden`) |
| `LockAcquire -> LockContended` | `LOCK_BUSY` | `SET lock:refresh:katalog_kopi NX PX 5000` returns `nil` | `LockContended` | Return `409 RKB_REFRESH_LOCKED` (if webhook); skip on cron |
| `SheetsRead -> ReleaseOnTransportErr` | `SHEETS_ERROR` | `403`/`404`/`429`/`5xx` or timeout | `ReleaseOnTransportErr` | Lua `DEL` lock; retain prior cache; return `503 RKB_CATALOG_UNAVAILABLE` |
| `ValidateRows -> ReleaseOnSchemaErr` | `SCHEMA_INVALID` | Unknown SKU or invalid price/score | `ReleaseOnSchemaErr` | Abort cache write; Lua `DEL` lock; return `422 RKB_CATALOG_SCHEMA_INVALID` |
| `WriteRedisCache -> SeedStockNX` | `CACHE_UPDATED` | `wf03-set-cache` (`rkb-redis-prod`) `EX 300` OK | `SeedStockNX` | `SET stock:{sku} <fixed2> NX` for active SKUs |
| `SeedStockNX -> ReleaseOnSuccess` | `COMPLETE` | Seed complete | `ReleaseOnSuccess` | Lua `DEL` lock; emit `200 OK` if `trigger_source == "webhook"` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-021-catalog-cache.json",
  "title": "CatalogCacheEnvelope",
  "$defs": {
    "AllowedSku": {
      "type": "string",
      "enum": [
        "RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY", "RKB-ARG-HONEY",
        "RKB-ARG-FWASH", "RKB-ROB-TAPAI", "RKB-BLD-RENGG", "RKB-DRP-ASSORT",
        "RKB-ARG-TESTER"
      ]
    },
    "TerroirProductVO": {
      "type": "object",
      "properties": {
        "sku": { "$ref": "#/$defs/AllowedSku" },
        "nama_produk": { "type": "string", "minLength": 1, "maxLength": 120 },
        "kategori": { "type": "string", "enum": ["Arabika", "Robusta", "Blend", "Assorted"] },
        "proses_pasca_panen": { "type": "string", "minLength": 1 },
        "cupping_score": { "type": ["number", "null"], "minimum": 0, "maximum": 100 },
        "tasting_notes": { "type": "array", "items": { "type": "string" } },
        "rekomendasi_seduh": { "type": "array", "items": { "type": "string" } },
        "harga_100g_idr": { "type": "integer", "exclusiveMinimum": 0 },
        "harga_200g_idr": { "type": ["integer", "null"], "exclusiveMinimum": 0 },
        "harga_1kg_idr": { "type": ["integer", "null"], "exclusiveMinimum": 0 },
        "stok_tersedia_kg": { "type": "number", "minimum": 0 },
        "status_aktif": { "type": "boolean" }
      },
      "required": [
        "sku", "nama_produk", "kategori", "proses_pasca_panen",
        "harga_100g_idr", "harga_200g_idr", "harga_1kg_idr",
        "stok_tersedia_kg", "status_aktif"
      ],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "version": { "type": "string", "minLength": 1 },
    "ttl_seconds": { "type": "integer", "const": 300 },
    "source": { "type": "string", "const": "Katalog_Kopi" },
    "items": { "type": "array", "items": { "$ref": "#/$defs/TerroirProductVO" }, "minItems": 1, "maxItems": 9 }
  },
  "required": ["version", "ttl_seconds", "source", "items"],
  "unevaluatedProperties": false
}
```

```typescript
export type AllowedSku =
  | "RKB-ARG-CIKAS" | "RKB-ARG-TAPAI" | "RKB-ARG-WINEY" | "RKB-ARG-HONEY"
  | "RKB-ARG-FWASH" | "RKB-ROB-TAPAI" | "RKB-BLD-RENGG" | "RKB-DRP-ASSORT"
  | "RKB-ARG-TESTER";

export interface CatalogRefreshTriggerContext {
  readonly trigger_source: "webhook" | "schedule";
  readonly lock_token: string;
  readonly cache_ttl_seconds: 300;
}

export interface Wf03CredentialBindings {
  readonly googleApi: { readonly id: "rkb-google-sheets-sa"; readonly name: "RKB Google Sheets SA" };
  readonly redis: { readonly id: "rkb-redis-prod"; readonly name: "RKB Redis Prod" };
  readonly refreshAuth: "rkb-refresh-auth";
}
```

## 4. Failure Modes, Error Matrix & Resilience

| Component / Seam | Failure Mode | Effect | Detection | Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| `cache:katalog_kopi` | Cache miss / expired | No catalog context | `GET` returns `nil` | Trigger `WF-03` refresh or return `503 RKB_CATALOG_UNAVAILABLE` |
| `wf03-read-sheets` | Google Sheets `403`/`404`/`429`/`5xx` | Refresh fails | `onError` branch | Token-checked Lua `DEL`, retain prior cache, return `503 RKB_CATALOG_UNAVAILABLE` |
| `wf03-set-cache` | Missing `rkb-redis-prod` / socket blip | Cache write fails | `maxTries: 2` (`500 ms`) -> `continueErrorOutput` | Release lock, retain prior cache (`prior_cache_retained: true`), return `503` |
| `TerroirProductVO` | Poisoned SKU / negative price / extra key | Validation error | Pydantic `ValidationError` | Abort `SET cache:katalog_kopi`, release lock, return `422` |
| `wf03-verify-admin` | Unset `$env.RKB_ADMIN_CHAT_ID` / `$env.ADMIN_CHAT_ID` | Empty allowlist | `wf03-if-admin` `false` | Fail closed (`403 RKB_CATALOG_FORBIDDEN`) without touching Redis |
| `Respond to Webhook` | Run during `schedule` tick | n8n HTTP context error | `trigger_source == "schedule"` | Guard webhook response nodes with `trigger_source == "webhook"` |
| `stock:{sku}` | Missing or invalid key | Unknown stock | `MGET` returns `null` / NaN | Fail closed to `0.0` kg in `rkb_lookup_catalog` |

| Code | HTTP | Retryable? | Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_CATALOG_FORBIDDEN` | `403` | No (`4xx`) | Safe; no lock or cache mutated | Check `RKB_ADMIN_CHAT_ID` / `ADMIN_CHAT_ID` & `rkb-refresh-auth` |
| `RKB_REFRESH_LOCKED` | `409` | Yes (after `5 s`) | Safe; another refresh holds mutex | Wait `<= 5 s` before retrying `/webhook/refresh_catalog` |
| `RKB_CATALOG_SCHEMA_INVALID` | `422` | No (`4xx`) | Lock released; prior cache preserved | Fix `Katalog_Kopi` row |
| `RKB_CATALOG_UNAVAILABLE` | `503` | Yes (`5xx`) | Lock released; prior cache preserved | Retry with backoff; Hermes serves prior snapshot if warm |

## 5. Security Threat Model & Trust Boundaries

- **Spoofing:** `rkb-refresh-auth` header auth + `$env.RKB_ADMIN_CHAT_ID`/`$env.ADMIN_CHAT_ID` allowlist check rejects unauthorized callers (`403`).
- **Tampering:** `AllowedSku` 9-SKU `Literal` + `ConfigDict(extra="forbid")`; `rkb-google-sheets-sa` restricted to `Viewer` IAM (Zero-Write Sheets); `wf03-set-cache` pinned to `rkb-redis-prod`.
- **Repudiation:** Single-line JSON logs with `traceId`, `trigger_source`, `cacheVersion`, `activeSkuCount`, `lockToken` (prefix only), and `latencyMs`.
- **Info Disclosure:** `.gitignore` excludes `secrets/**`, `*-sa-*.json`; workflow JSON stores only credential IDs; Hermes holds zero Sheets credentials.
- **Denial of Service:** `lock:refresh:katalog_kopi` (`NX PX 5000`) stops concurrent webhook/cron stampedes.
- **Elevation of Privilege:** Separate `Viewer` share on `KATALOG_KOPI_DOC_ID` only; `WF-03` cannot mutate `order:*` or decrement `stock:{sku}` (uses `NX` only).

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-CAT-01** | Chat turns MUST read `cache:katalog_kopi` and `stock:{sku}` via `hermes/plugins/rkb_catalog/__init__.py` (`MGET` failing closed to `0.0`) and MUST NOT query Google Sheets. | `pytest hermes/tests/test_rkb_catalog.py` (`L1`) | `BOT-01` |
| **INV-CAT-02** | `TerroirProductVO` MUST enforce the 9 `RKB-*` SKUs (incl. `RKB-ARG-TESTER`), `Annotated[...]`, `ConfigDict(extra="forbid")`, comma-decimal normalization, and nullable `200g`/`1kg` for `RKB-DRP-ASSORT`. | `pytest hermes/tests/` (`L0`/`L1`) | `BOT-01`, `TKT-001` |
| **INV-CAT-03** | `WF-03` (`23 <= 25` nodes, `active: false`) MUST include `*/4 * * * *` `Schedule Trigger`, skip `Respond to Webhook` on cron ticks, acquire `lock:refresh:katalog_kopi` (`NX PX 5000`), and Lua-`DEL` it on success, schema error, and transport error. | `bun test workflows/tests/catalog.test.ts` (`L1`/`L3`) | `BOT-01`, `RKB-102` |
| **INV-CAT-04** | `WF-03` MUST resolve `$env.*` (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`), bind `wf03-read-sheets` to `rkb-google-sheets-sa` (`Viewer`), bind `wf03-set-cache` to `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }`, and keep `secrets/**` + `*-sa-*.json` gitignored. | `mise run lint:workflows`, `mise run lint:security` (`L0`) | `BOT-18`, `TKT-001` |
| **INV-CAT-05** | `WF-03` MUST seed `stock:{sku}` strictly via `SET stock:{sku} <stok_kg_fixed_2> NX` so active order balances are never clobbered. | `bun test workflows/tests/catalog.test.ts` (`L1`/`L3`) | `RKB-111` |
