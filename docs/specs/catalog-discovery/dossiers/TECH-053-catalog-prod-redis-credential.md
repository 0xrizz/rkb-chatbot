---
id: TECH-053
title: "WF-03 Production Redis Credential Alignment (rkb-redis-prod)"
category: technical-spec
status: accepted
domain: "catalog-discovery"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-053: WF-03 Production Redis Credential Alignment (rkb-redis-prod)

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield production-readiness migration for `catalog-discovery` (`ISS-001`). `workflows/wf03-refresh-catalog.json` currently binds node `wf03-set-cache` (`"Set Catalog Cache EX 300"`, `type: "n8n-nodes-base.redis"`) to preprod credential `{ "id": "rkb-redis-preprod", "name": "RKB Redis Preprod" }`. Production Docker Compose (`docker-compose.prod.yml`) names the Redis container `rkb-redis-prod` on the `rkb_internal` (`172.28.10.0/24`) network.
  - Editing `workflows/wf03-refresh-catalog.json` is a **One-Way Door** (`workflows/**` in `ONE_WAY_DOOR_GLOBS`), requiring `approved_one_way_doors: ["workflows/**"]` on the active `ExecutionLease`.
- **Explicit Non-Goals (with Rationale):**
  - **Removing `RKB-ARG-TESTER`:** Retained as the 9th SKU in `WF-03` `ALLOWED_SKUS`, `rkb_catalog`, `rkb_terroir`, and `hermes/SOUL.md` per architectural decision Q2.
  - **Rewriting `wf03-set-cache` from `n8n-nodes-base.redis` to `node:net` RESP2:** Unnecessary blast radius; updating the n8n credential binding preserves existing `retryOnFail`, `continueErrorOutput`, and `EX 300` semantics.
  - **Modifying `wf03-acquire-lock`, `wf03-seed-stock-nx`, or `wf03-release-lock-*`:** Those nodes already resolve `$env.REDIS_HOST || 'rkb-redis'` and `$env.REDIS_PORT || 6379` dynamically.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        ADMIN["Admin / Ops / Cron"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n WF-03 (:5678, active: false in git)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("rkb-redis-prod / rkb-redis:6379 (noeviction + AOF)")]
        HERMES["Hermes rkb_catalog (:8642)"]
    end

    ADMIN --> CF --> N8N
    N8N -->|"n8n Redis Credential: rkb-redis-prod (SET cache:katalog_kopi EX 300)"| REDIS
    N8N -->|"node:net RESP2 ($env.REDIS_HOST:6379) lock & NX seed"| REDIS
    HERMES -->|"GET cache:katalog_kopi + MGET stock:*"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Production n8n instances provision Redis credentials under `rkb-redis-prod` (`"RKB Redis Prod"`), matching `docker-compose.prod.yml`.
  2. Zero behavioral regression on `cache:katalog_kopi` `EX 300` TTL, `lock:refresh:katalog_kopi` mutex, or `stock:{sku}` `NX` seeding.
  3. Preserve `RKB-ARG-TESTER` in `ALLOWED_SKUS` and keep `WF-03` at `23 <= 25` nodes with `active: false` in git.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `rkb-redis-preprod` in `wf03-set-cache` | Zero diff | Production n8n fails credential lookup on `wf03-set-cache` | **Rejected** — breaks production catalog refresh |
| **Option 1: `rkb-redis-prod` / `RKB Redis Prod`** | Update `wf03-set-cache` `credentials.redis` to `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }` and update `workflows/tests/catalog.test.ts` | Aligns directly with `docker-compose.prod.yml` and prod n8n credential store; minimal 2-file diff | Preprod n8n must alias/seed `rkb-redis-prod` if running `WF-03` from main | **Accepted** — explicit production parity |
| **Option 2: Environment-Neutral `rkb-redis`** | Rename credential to `rkb-redis` / `RKB Redis` | Single ID across envs | Requires renaming provisioned prod n8n credentials | **Rejected** — diverges from explicit `rkb-redis-prod` convention |

- **Decision Outcome & Consequences:**
  - *Positive:* `wf03-set-cache` resolves the production Redis credential cleanly; `WF-03` node count (`23`), `executionTimeout` (`30`), and `active: false` remain unchanged.
  - *Negative / Debt:* Preprod n8n deployments tracking `main` must ensure credential ID `rkb-redis-prod` exists in their n8n credential store.
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`workflows/**`). Requires `approved_one_way_doors: ["workflows/**"]` on `ExecutionLease` during Stage 4.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `wf03-set-cache.credentials.redis` in `workflows/wf03-refresh-catalog.json` to `{ "id": "rkb-redis-prod", "name": "RKB Redis Prod" }`, update assertion in `workflows/tests/catalog.test.ts:664-679`, and verify via `bun test workflows/tests/catalog.test.ts` and `mise run lint:workflows`.
- **Rollback Path:** `git restore -- workflows/wf03-refresh-catalog.json workflows/tests/catalog.test.ts` to revert to `rkb-redis-preprod`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/refresh_catalog` | Inbound | HTTPS + `rkb-refresh-auth` header | `executionTimeout: 30` s | `lock:refresh:katalog_kopi` |
| `wf03-set-cache` (`Set Catalog Cache EX 300`) | Internal (`rkb_internal`) | Redis RESP2 via `rkb-redis-prod` | `maxTries: 2`, `waitBetweenTries: 500` ms | `cache:katalog_kopi` (`EX 300`) |
| `wf03-acquire-lock` / `wf03-seed-stock-nx` | Internal (`rkb_internal`) | `node:net` RESP2 (`$env.REDIS_HOST:6379`) | Socket bounded | `lock:refresh:katalog_kopi` / `stock:{sku}` |

- **Contract Stability:** `WF-03` webhook payload, error envelopes (`RKB_REFRESH_LOCKED`, `RKB_CATALOG_UNAVAILABLE`), and `cache:katalog_kopi` JSON schema remain backward-compatible.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `cache:katalog_kopi` -> JSON String written by `wf03-set-cache` with `EX 300` (5-minute TTL).
  - `lock:refresh:katalog_kopi` -> `SET ... NX PX 5000` mutex acquired before Google Sheets fetch and released via token-checked Lua `DEL` on both success and error branches.
  - `stock:{sku}` -> Decimal `kg` seeded via `SET ... NX` only for missing keys; never overwritten by `WF-03` refresh.
- **Credential Contract:**
  - `wf03-set-cache.credentials.redis` MUST equal `{ "id": "rkb-redis-prod", "name": "RKB Redis Prod" }`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> LockAcquired: SET lock:refresh:katalog_kopi NX PX 5000
    state RefreshExecution {
        [*] --> SheetsFetched: Google Sheets Viewer Read OK
        SheetsFetched --> CacheWritten: wf03-set-cache (rkb-redis-prod) EX 300
        CacheWritten --> StockSeeded: SET stock:{sku} NX
    }
    LockAcquired --> RefreshExecution: Valid Auth & Free Lock
    LockAcquired --> RejectedLocked: NX Failed (409 RKB_REFRESH_LOCKED)
    RefreshExecution --> CacheError: Sheets 503 or Redis Write Error
    CacheError --> LockReleased: Lua DEL (prior_cache_retained true)
    StockSeeded --> LockReleased: Lua DEL (200 OK)
    RejectedLocked --> [*]
    LockReleased --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> LockAcquired` | `REFRESH_TRIGGERED` | `rkb-refresh-auth` valid & `NX PX 5000` ok | `LockAcquired` | Hold `lock:refresh:katalog_kopi` |
| `LockAcquired -> RejectedLocked` | `LOCK_CONTENTION` | `SET NX` returns `nil` | `RejectedLocked` | Return `409 RKB_REFRESH_LOCKED` |
| `SheetsFetched -> CacheWritten` | `SHEETS_OK` | `ALLOWED_SKUS` valid (`9` SKUs incl. `RKB-ARG-TESTER`) | `CacheWritten` | `wf03-set-cache` (`rkb-redis-prod`) `SET EX 300` |
| `RefreshExecution -> CacheError` | `UPSTREAM_OR_REDIS_ERR` | Sheets `503` or `rkb-redis-prod` write failure | `CacheError` | Trigger `continueErrorOutput`, retain prior cache |
| `CacheError -> LockReleased` | `RELEASE_ON_ERROR` | Token matches lock value | `LockReleased` | Return `503 RKB_CATALOG_UNAVAILABLE` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/wf03-set-cache-credential.json",
  "title": "Wf03SetCacheNodeContract",
  "$defs": {
    "RedisCredentialRef": {
      "type": "object",
      "properties": {
        "id": { "type": "string", "const": "rkb-redis-prod" },
        "name": { "type": "string", "const": "RKB Redis Prod" }
      },
      "required": ["id", "name"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "id": { "type": "string", "const": "wf03-set-cache" },
    "type": { "type": "string", "const": "n8n-nodes-base.redis" },
    "credentials": {
      "type": "object",
      "properties": {
        "redis": { "$ref": "#/$defs/RedisCredentialRef" }
      },
      "required": ["redis"],
      "unevaluatedProperties": false
    }
  },
  "required": ["id", "type", "credentials"],
  "unevaluatedProperties": false
}
```

```typescript
export interface RedisCredentialRef {
  readonly id: "rkb-redis-prod";
  readonly name: "RKB Redis Prod";
}

export interface Wf03SetCacheNodeContract {
  readonly id: "wf03-set-cache";
  readonly type: "n8n-nodes-base.redis";
  readonly credentials: {
    readonly redis: RedisCredentialRef;
  };
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `wf03-set-cache` | Missing `rkb-redis-prod` credential in n8n | Node errors before Redis write | `continueErrorOutput` | Routes to error lock-release; returns `503 RKB_CATALOG_UNAVAILABLE` with `prior_cache_retained: true` |
| `rkb-redis-prod` | Transient socket blip | `SET` fails | n8n node retry (`maxTries: 2`, `500 ms`) | Retries once; on second failure releases lock and preserves prior cache |
| `wf03-acquire-lock` | Concurrent refresh burst | Duplicate Sheets read risk | `SET NX PX 5000` returns `nil` | Immediate `409 RKB_REFRESH_LOCKED` without touching `cache:katalog_kopi` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_REFRESH_LOCKED` | `409` | Yes (after `5 s`) | Safe; lock held by active refresh | Wait for 5 s mutex expiry or read existing `cache:katalog_kopi` |
| `RKB_CATALOG_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; lock released & prior cache retained | Retry with backoff; Hermes continues serving prior `cache:katalog_kopi` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Admin / Webhook | `POST /webhook/refresh_catalog` with `rkb-refresh-auth` | Unauthenticated refresh or direct Redis access |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-03` | `rkb_internal` (`172.28.10.0/24`) Redis `SET EX 300` & `NX` seed | Public Redis exposure or Google Sheets writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized caller triggers `/refresh_catalog` | `rkb-refresh-auth` header auth + `$env.ADMIN_CHAT_ID` check | `bun test workflows/tests/catalog.test.ts` |
| **Tampering** | Wrong credential ID points to preprod Redis in prod | Pin `rkb-redis-prod` / `RKB Redis Prod` in `wf03-set-cache` | `workflows/tests/catalog.test.ts` |
| **Repudiation** | Unattributed catalog overwrite | Structured webhook response + `executionTimeout: 30` | `workflows/tests/catalog.test.ts` |
| **Info Disclosure** | Redis password committed in workflow JSON | Store only credential reference `{ id, name }`, never secrets | `mise run lint:security` |
| **Denial of Service** | Refresh stampede exhausts Sheets quota | `lock:refresh:katalog_kopi` (`NX PX 5000`) | `workflows/tests/catalog.test.ts` |
| **Elevation of Privilege** | Sheets SA mutates catalog spreadsheet | `rkb-google-sheets-sa` bound with `Viewer` IAM only | `docs/specs/catalog-discovery/spec.md` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `WF-03` never embeds Redis passwords or service-account private keys in `workflows/wf03-refresh-catalog.json`; only credential IDs (`rkb-redis-prod`, `rkb-refresh-auth`, `rkb-google-sheets-sa`) are stored.
- **Rollback Triggers:**
  - Revert `workflows/wf03-refresh-catalog.json` and `workflows/tests/catalog.test.ts` if `bun test workflows/tests/catalog.test.ts` or `mise run lint:workflows` fails.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON schema & lint | `mise run lint:workflows` | `tdd/cli.ts verify --layer L0` |
| `L1` | `WF-03` node & credential unit tests | `bun test workflows/tests/catalog.test.ts` | `tdd/cli.ts verify --layer L1` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `wf03-set-cache` MUST bind `credentials.redis` to `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }`. | `L1` (`workflows/tests/catalog.test.ts`) | `TKT-001` |
| **INV-02** | `WF-03` MUST retain `RKB-ARG-TESTER` in `ALLOWED_SKUS`, `active: false` in git, and `<= 25` nodes. | `L0`/`L1` (`catalog.test.ts`, `lint:workflows`) | `TKT-001` |

```bash
bun run .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json
bun test workflows/tests/catalog.test.ts
mise run lint:workflows
```
