---
id: TECH-001
title: "Catalog Discovery Cache, TerroirProductVO & /refresh_catalog Contract"
category: technical-spec
status: accepted
domain: "catalog-discovery"
date: "2026-11-30"
decision_makers: ["architect", "lead-orchestrator"]
governing_tickets: ["BOT-01"]
supersedes: []
---

# TECH-001: Catalog Discovery Cache, TerroirProductVO & /refresh_catalog Contract

> **[One-Way Door]**: This contract governs `hermes/**` and `workflows/**`, which are `ONE_WAY_DOOR_GLOBS` paths requiring explicit human approval before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-07` (`TerroirAdvisoryCatalog` / `catalog-discovery`) for issue `BOT-01`.
  - Strict greenfield contract constrained by `rkb_internal` (`172.28.10.0/24`), Zero-Read Sheets on chat turns, Zero-Write Sheets globally, Redis `noeviction` + AOF, and Pydantic v2 `Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`.
- **Explicit Non-Goals (with Rationale):**
  - **Stock Mutation / Reservation:** Excluded — atomic `DECRBY`/`INCRBY` on `stock:{sku}` belongs to `OrderLifecycle` Lua CAS scripts.
  - **Direct Hermes Google Sheets Reads:** Excluded — violates Zero-Read Quota Shield and `rkb_internal` isolation.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / External"]
        ADMIN["Ops Admin (/refresh_catalog)"]
        GSHEETS["Google Sheets (Katalog_Kopi)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        N8N["n8n WF-03 Refresh & Ingress (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (cache:katalog_kopi + stock:{sku})")]
        HERMES["Hermes Co-Processor (:8642)"]
    end

    ADMIN -->|"Signed Trigger"| N8N
    N8N -->|"SET lock:refresh:katalog_kopi NX PX 5000"| REDIS
    N8N -->|"Read-Only Fetch"| GSHEETS
    N8N -->|"SET cache:katalog_kopi EX 300"| REDIS
    HERMES -->|"GET cache:katalog_kopi & MGET stock:{sku}"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero Google Sheets API calls during customer chat turns (`< 15 ms` catalog lookup).
  2. Read-only separation between `cache:katalog_kopi` (metadata, 300s TTL) and `stock:{sku}` (live decimal `kg`).
  3. Strict validation of the 8 canonical `RKB-*` SKUs with nullable `200g`/`1kg` tiers for `RKB-DRP-ASSORT`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Query Google Sheets per chat turn | Zero cache infra | Exhausts Sheets quota, breaches latency budget | **Rejected** — fails hard driver 1 |
| **Option 1: n8n-Owned Refresh + Read-Only Redis Overlay** | n8n populates `cache:katalog_kopi` (`EX 300`) under `lock:refresh:katalog_kopi`; Hermes reads Redis + `stock:{sku}` | Isolates Sheets creds to n8n, zero chat-turn quota, atomic stock separation | Requires 5s mutex & schema validation in n8n | **Accepted** — minimal blast radius |
| **Option 2: Hermes Background Poller** | Hermes polls Google Sheets directly | Single service owns cache | Leaks Sheets egress into `hermes` and violates `rkb_internal` | **Rejected** — violates trust boundary |

- **Decision Outcome & Consequences:**
  - *Positive:* Hermes has zero Google Sheets credentials; `cache:katalog_kopi` stays immutable during order flows.
  - *Negative / Debt:* Cold cache after 300s expiry requires n8n scheduled/on-demand refresh before Hermes serves full catalog.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `hermes/**` and `workflows/**`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy Redis keyspace (`cache:katalog_kopi`, `stock:{sku}`), activate n8n `WF-03` `/refresh_catalog`, then enable Hermes catalog loader.
- **Rollback Path:** Revert `hermes/` and `workflows/` via `git restore`, flush `cache:katalog_kopi` and `lock:refresh:katalog_kopi` in Redis.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /refresh_catalog` (n8n `WF-03`) | Inbound (Admin) | Telegram Admin ID / Secret | `5,000 ms` | `lock:refresh:katalog_kopi` |
| `GET cache:katalog_kopi` | Internal | Redis RESP3 (`rkb_internal`) | `< 10 ms` | Read-only |
| `MGET stock:{sku}` | Internal | Redis RESP3 (`rkb_internal`) | `< 10 ms` | Read-only |
| `POST /v1/chat/completions` | Internal | HTTP (`rkb_internal:8642`) | `4,000 ms` hard (`< 2,500 ms` P95) | `X-Trace-Id` |

- **Contract Stability:** Breaking changes to `cache:katalog_kopi` JSON require bumping `version` and setting `supersedes: [TECH-001]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `cache:katalog_kopi` -> Redis `String` (serialized JSON, `EX 300`). Read-only for Hermes; written only by n8n `WF-03`.
  - `lock:refresh:katalog_kopi` -> Redis `String` (`SET ... NX PX 5000` with random UUID token; released via token-checked Lua).
  - `stock:{sku}` -> Redis `String` decimal (`kg`, e.g. `"25.0"`), persisted under `noeviction` + AOF. Authoritative over `stok_tersedia_kg`.
- **Canonical 8 SKUs:**
  - `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`.
  - `harga_200g_idr` and `harga_1kg_idr` are `int | None` (nullable exclusively for `RKB-DRP-ASSORT`).
- **Pydantic v2 Mandatory Style:**
  - All models MUST use `Annotated[T, Field(...)]` and `model_config = ConfigDict(extra="forbid")`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Cold: System Boot / TTL Expired
    Cold --> Refreshing: Acquire lock:refresh:katalog_kopi
    Refreshing --> Warm: All Rows Valid -> SET EX 300
    Refreshing --> Cold: Sheets Error / Validation Fail (No Prior)
    Warm --> Refreshing: /refresh_catalog or Pre-Expiry
    Refreshing --> Warm: Validation Fail (Retain Prior Snapshot)
    Warm --> Cold: 300s TTL Elapsed
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Cold -> Refreshing` | `REFRESH_TRIGGERED` | `SET lock:refresh:katalog_kopi NX PX 5000` OK | `Refreshing` | Fetch `Katalog_Kopi` from Sheets |
| `Refreshing -> Warm` | `ROWS_VALIDATED` | All rows pass `TerroirProductVO` | `Warm` | `SET cache:katalog_kopi EX 300`, release lock |
| `Refreshing -> Warm` | `VALIDATION_FAILED` | Prior valid snapshot exists | `Warm` | Abort overwrite, release lock, emit alert |
| `Refreshing -> Cold` | `VALIDATION_FAILED` | No prior valid snapshot | `Cold` | Release lock, return `503` on catalog read |
| `Warm -> Cold` | `TTL_EXPIRED` | `TTL <= 0` | `Cold` | Next turn triggers refresh or `503` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-001-catalog-cache.json",
  "title": "CatalogCacheEnvelope",
  "$defs": {
    "AllowedSku": {
      "type": "string",
      "enum": [
        "RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY", "RKB-ARG-HONEY",
        "RKB-ARG-FWASH", "RKB-ROB-TAPAI", "RKB-BLD-RENGG", "RKB-DRP-ASSORT"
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
    "items": { "type": "array", "items": { "$ref": "#/$defs/TerroirProductVO" }, "minItems": 1, "maxItems": 8 }
  },
  "required": ["version", "ttl_seconds", "source", "items"],
  "unevaluatedProperties": false
}
```

```typescript
export type AllowedSku =
  | "RKB-ARG-CIKAS" | "RKB-ARG-TAPAI" | "RKB-ARG-WINEY" | "RKB-ARG-HONEY"
  | "RKB-ARG-FWASH" | "RKB-ROB-TAPAI" | "RKB-BLD-RENGG" | "RKB-DRP-ASSORT";

export interface TerroirProductVO {
  readonly sku: AllowedSku;
  readonly nama_produk: string;
  readonly kategori: "Arabika" | "Robusta" | "Blend" | "Assorted";
  readonly proses_pasca_panen: string;
  readonly cupping_score: number | null;
  readonly tasting_notes: readonly string[];
  readonly rekomendasi_seduh: readonly string[];
  readonly harga_100g_idr: number;
  readonly harga_200g_idr: number | null;
  readonly harga_1kg_idr: number | null;
  readonly stok_tersedia_kg: number;
  readonly status_aktif: boolean;
}

export interface CatalogCacheEnvelope {
  readonly version: string;
  readonly ttl_seconds: 300;
  readonly source: "Katalog_Kopi";
  readonly items: readonly TerroirProductVO[];
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `cache:katalog_kopi` | Cache miss / expired | No catalog context | `GET` returns `nil` | Trigger n8n refresh or return `503 RKB_CATALOG_UNAVAILABLE` |
| Google Sheets (`WF-03`) | `429` / `5xx` during refresh | Refresh fails | HTTP status `>= 400` | Retain prior valid cache; release `lock:refresh:katalog_kopi` |
| `TerroirProductVO` | Poisoned SKU or negative price | Validation error | Pydantic `ValidationError` | Abort `SET cache:katalog_kopi`; alert operator |
| Redis (`rkb_internal`) | Socket timeout (`> 250 ms`) | Discovery blocked | Redis client timeout | Fail closed with `503`; never fall back to Sheets |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_CATALOG_SCHEMA_INVALID` | `422` | No (`4xx`) | Safe; cache not overwritten | Fix `Katalog_Kopi` row; do not retry |
| `RKB_REFRESH_LOCKED` | `409` | Yes (`409`) | Safe; another refresh holds mutex | Wait `<= 5 s` before retrying `/refresh_catalog` |
| `RKB_CATALOG_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; read-only operation | Retry with backoff after cache warm-up |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Admin Telegram ID | Trigger `/refresh_catalog` in n8n | Direct Redis `SET` or Hermes access |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-03` | Acquire `lock:refresh:katalog_kopi`, write `cache:katalog_kopi` | Mutating `stock:{sku}` or `order:*` |
| `TZ_INTERNAL` (Hermes) | Hermes Worker | `GET cache:katalog_kopi`, `MGET stock:{sku}` | Google Sheets API access or cache writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized user runs `/refresh_catalog` | Verify admin `chat_id` whitelist in n8n `WF-03` | `L1` workflow auth test |
| **Tampering** | Foreign SKU injected into `Katalog_Kopi` | `AllowedSku` `Literal` + `ConfigDict(extra="forbid")` | `pytest` `L0`/`L1` |
| **Repudiation** | Silent cache overwrite without audit | Log `traceId`, `version`, and `itemCount` on refresh | `L1` structured log test |
| **Info Disclosure** | Sheets credentials exposed to Hermes | Credentials scoped to n8n `WF-03` only | `edge/cli.ts check` |
| **Denial of Service** | `/refresh_catalog` stampede exhausts Sheets | `SET lock:refresh:katalog_kopi NX PX 5000` | `L3` Redis mutex test |
| **Elevation of Privilege** | Extra JSON keys in Redis payload | `ConfigDict(extra="forbid")` rejects `extra_forbidden` | `pytest` `L0` schema test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Emit single-line JSON with `traceId`, `cacheVersion`, `activeSkuCount`, and `latencyMs`. Never log Sheets OAuth tokens.
- **Rollback Triggers:** Revert if `TerroirProductVO` rejects valid canonical SKUs or if chat turns trigger any Google Sheets request.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-CAT-01** | Chat turns MUST read `cache:katalog_kopi` and `stock:{sku}` from Redis and MUST NOT query Google Sheets. | `pytest` `L1` (`hermes/tests/`) | `BOT-01` |
| **INV-CAT-02** | `TerroirProductVO` MUST enforce the 8 `RKB-*` SKUs, `Annotated[...]` constraints, `ConfigDict(extra="forbid")`, and nullable `200g`/`1kg` for `RKB-DRP-ASSORT`. | `pytest` `L0` (`hermes/tests/`) | `BOT-01` |
| **INV-CAT-03** | `/refresh_catalog` MUST acquire `lock:refresh:katalog_kopi` (`NX PX 5000`) and abort `SET cache:katalog_kopi EX 300` on any invalid row. | `L1`/`L3` (`workflows/tests/`) | `BOT-01` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `TerroirProductVO` & `CatalogCacheEnvelope` validation | In-memory `pytest` | `pytest` |
| `L1` | Hermes catalog discovery with fake Redis | FastAPI `TestClient` | `pytest` |
| `L3` | `lock:refresh:katalog_kopi` & `cache:katalog_kopi` TTL | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
