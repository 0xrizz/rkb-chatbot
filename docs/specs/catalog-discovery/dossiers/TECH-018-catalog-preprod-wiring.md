---
id: TECH-018
title: "WF-03 Catalog Refresh Pre-Production Parameterization and Sheets Wiring"
category: technical-spec
status: accepted
domain: "catalog-discovery"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-18"]
supersedes: []
---

# TECH-018: WF-03 Catalog Refresh Pre-Production Parameterization and Sheets Wiring

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - `workflows/wf03-refresh-catalog.json` (17 nodes, `active: false`, 8-node headroom under the 25-node budget) refreshes the Redis product catalog cache from the `Katalog_Kopi` Google Sheet upon an admin `/refresh_catalog` webhook call.
  - Currently, `wf03-verify-admin` hardcodes `'RKB_ADMIN_CHAT_ID'`, `wf03-read-sheets` (`n8n-nodes-base.googleSheets`) lacks a `credentials` block and hardcodes `documentId: "KATALOG_KOPI_DOC_ID"`, and four Redis lock/cache nodes (`wf03-acquire-lock`, `wf03-set-cache`, `wf03-release-lock-ok`, `wf03-release-lock-schema-err`, `wf03-release-lock-transport-err` — four lock nodes plus cache write) hardcode `net.createConnection({ host: 'rkb-redis', port: 6379 })`.
  - This is a brownfield **One-Way Door** change touching `workflows/**` (`workflows/wf03-refresh-catalog.json`) plus `.env.preprod.example` and `.gitignore`.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `Katalog_Kopi` from Bot Runtime:** Excluded by the Zero-Write Sheets invariant; `Katalog_Kopi` is strictly read-only (`Viewer` IAM).
  - **Modifying `hermes/src/catalog/loader.py`:** Excluded because Hermes already reads the catalog hash/JSON from Redis over `rkb_internal` without touching Google Sheets.
  - **Provisioning Live GCP Service Account Keys in Git:** Excluded by secret hygiene rules; keys are mounted out-of-band via `GOOGLE_SERVICE_ACCOUNT_FILE` in a gitignored path.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        ADMIN["Admin Operator / Webhook Caller"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n :5678)"]
        N8N["WF-03 Refresh Catalog (17 nodes, active: false)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
    end

    subgraph TZ_EXTERNAL["Trust Zone: External SaaS (Allowlisted Egress)"]
        GS["Google Sheets API v4 (Katalog_Kopi, Viewer SA)"]
    end

    ADMIN -->|"POST /webhook/refresh-catalog (admin_chat_id)"| CF --> N8N
    N8N -->|"SET lock:refresh:katalog_kopi NX PX 5000"| REDIS
    N8N -->|"googleApi SA (Read-Only Viewer)"| GS
    N8N -->|"SET catalog:kopi + DEL lock"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Zero-Write Sheets Invariant:** The Google Service Account bound to `WF-03` must hold strictly `Viewer` (read-only) access on `Katalog_Kopi`.
  2. **Zero Secrets in Git:** Service Account JSON files, `RKB_ADMIN_CHAT_ID`, and `KATALOG_KOPI_DOC_ID` must never be committed in plaintext.
  3. **Deterministic Lock Hygiene:** `lock:refresh:katalog_kopi` (`PX 5000`) must be released on success, schema validation failure, and Sheets transport error.
  4. **Environment Parity:** A single workflow JSON must run in both local dev (`rkb-redis:6379`) and `env.preprod` using `$env.*` expressions with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep literal `'RKB_ADMIN_CHAT_ID'`, `'KATALOG_KOPI_DOC_ID'`, `'rkb-redis'`, and missing `credentials` | Zero `workflows/**` edits | 100% failure in `env.preprod` | **Rejected** — fails preprod execution |
| **Option 1: n8n `googleApi` Credential Reference + `$env.*` Parameterization** | Bind `wf03-read-sheets` to deterministic n8n `googleApi` SA credential (`rkb-google-sheets-sa`), parameterize `$env.KATALOG_KOPI_DOC_ID`, `$env.RKB_ADMIN_CHAT_ID` (fallback `$env.ADMIN_CHAT_ID`), and `$env.REDIS_HOST || 'rkb-redis'` / `$env.REDIS_PORT || 6379` | Native `n8n-nodes-base.googleSheets` auth, 0 extra nodes (stays 17/25), shared convention with `WF-04`/`WF-06` | Requires out-of-band n8n credential seeding matching ID `rkb-google-sheets-sa` and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | **Accepted** — minimal blast radius, preserves 17-node topology |
| **Option 2: Custom JWT Signing in n8n Code Node** | Replace `googleSheets` node with Code node reading `GOOGLE_SERVICE_ACCOUNT_FILE` and calling Sheets REST API | Eliminates n8n credential DB entry | Reimplements OAuth2/JWT in JS, diverges from `WF-04`/`WF-06`, adds token-refresh failure modes | **Rejected** — unnecessary complexity and drift |

- **Decision Outcome & Consequences:**
  - *Positive:* Preserves the exact 17-node DAG of `wf03-refresh-catalog.json`, enforces `Viewer` IAM on `Katalog_Kopi`, and unifies `googleApi` credential ID (`rkb-google-sheets-sa`) across `WF-03`, `WF-04`, and `WF-06`.
  - *Negative / Debt:* `docker-compose.preprod.yml` must set `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` and seed the `rkb-google-sheets-sa` credential ID into n8n before activating `WF-03`.
  - *Reversibility / One-Way Door Classification:* **[One-Way Door]** — modifies `workflows/wf03-refresh-catalog.json` (`workflows/**` is in `ONE_WAY_DOOR_GLOBS`). Requires explicit human approval (`approved_one_way_doors: ["workflows/**"]`) on `ExecutionLease` before Stage 4 execution.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Harden `.gitignore` with `secrets/**` and `*-sa-*.json`, and add `RKB_ADMIN_CHAT_ID` and `KATALOG_KOPI_DOC_ID` (plus `REDIS_HOST`, `REDIS_PORT`) to `.env.preprod.example`.
  2. Provision the n8n `googleApi` Service Account credential with fixed ID `rkb-google-sheets-sa` and name `"RKB Google Sheets SA"` from `GOOGLE_SERVICE_ACCOUNT_FILE` (`Viewer` IAM on `Katalog_Kopi`).
  3. Update `workflows/wf03-refresh-catalog.json` nodes to read `$env.RKB_ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, `$env.REDIS_HOST || 'rkb-redis'`, and `$env.REDIS_PORT || 6379`, and attach `credentials.googleApi` to `wf03-read-sheets`.
- **Rollback Path:**
  - Revert `workflows/wf03-refresh-catalog.json`, `.env.preprod.example`, and `.gitignore` via `git restore`. Delete or deactivate the `rkb-google-sheets-sa` credential in n8n if rotating keys.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Lock Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/refresh-catalog` (`wf03-webhook`) | Inbound | HTTPS via `cloudflared`; body `admin_chat_id` checked against `$env.RKB_ADMIN_CHAT_ID` | `< 5 s` total | `lock:refresh:katalog_kopi` (`NX PX 5000`) |
| `wf03-acquire-lock` / `wf03-set-cache` / `wf03-release-lock-*` | Internal | Redis RESP3 TCP (`$env.REDIS_HOST \|\| 'rkb-redis'`, `Number($env.REDIS_PORT \|\| 6379)`) | `1500 ms` socket timeout | `lock:refresh:katalog_kopi` (token-checked Lua `DEL`) |
| `wf03-read-sheets` (`n8n-nodes-base.googleSheets`) | Egress | HTTPS Google Sheets API v4; `googleApi` (`id: "rkb-google-sheets-sa"`) | `10 s` HTTP timeout | Read-only (`GET` range on `Katalog_Kopi`) |

- **Contract Stability:** Breaking changes to the `WF-03` webhook payload or environment variable names must increment the contract version or set `supersedes: [TECH-018]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & Env Var Policy:**
  - `lock:refresh:katalog_kopi` -> `SET ... <uuid> NX PX 5000` acquired in `wf03-acquire-lock`; released via token-checked Lua `DEL` in `wf03-release-lock-ok`, `wf03-release-lock-schema-err`, and `wf03-release-lock-transport-err`.
  - `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is mandatory in n8n container environment so Code nodes and expressions can resolve `$env.RKB_ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, `$env.REDIS_HOST`, and `$env.REDIS_PORT`.
  - Canonical env vars: `RKB_ADMIN_CHAT_ID` (comma-separated allowed Telegram admin chat IDs, trimmed), `KATALOG_KOPI_DOC_ID` (Google Spreadsheet ID), `REDIS_HOST` (default `rkb-redis`), `REDIS_PORT` (default `6379`).
- **Google Service Account Credential Contract:**
  - Node `wf03-read-sheets` binds `credentials: { googleApi: { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" } }`.
  - IAM scope on `KATALOG_KOPI_DOC_ID`: strictly **Viewer** (`roles/viewer` / read-only share).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> AdminCheck: POST /webhook/refresh-catalog
    AdminCheck --> Forbidden: Chat ID not in RKB_ADMIN_CHAT_ID
    AdminCheck --> LockAcquire: Admin Authorized
    LockAcquire --> LockContended: SET NX returns nil
    LockAcquire --> SheetsRead: Lock Acquired (PX 5000)
    SheetsRead --> ReleaseOnTransportErr: Sheets 403/404/429/5xx
    SheetsRead --> ValidateRows: Rows Fetched
    ValidateRows --> ReleaseOnSchemaErr: Schema Invalid
    ValidateRows --> WriteRedisCache: Rows Valid
    WriteRedisCache --> ReleaseOnSuccess: Cache Updated
    ReleaseOnSuccess --> [*]
    ReleaseOnSchemaErr --> [*]
    ReleaseOnTransportErr --> [*]
    LockContended --> [*]
    Forbidden --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> AdminCheck` | `WEBHOOK_RECEIVED` | Valid JSON body | `AdminCheck` | Parse `admin_chat_id` |
| `AdminCheck -> Forbidden` | `ADMIN_DENIED` | `admin_chat_id` not in `$env.RKB_ADMIN_CHAT_ID` | `Forbidden` | Return HTTP `403` (`wf03-respond-forbidden`) |
| `AdminCheck -> LockAcquire` | `ADMIN_VERIFIED` | `admin_chat_id` matches allowlist | `LockAcquire` | `SET lock:refresh:katalog_kopi NX PX 5000` |
| `LockAcquire -> LockContended` | `LOCK_BUSY` | `SET NX` returns `null` | `LockContended` | Return HTTP `409` (`wf03-respond-locked`) |
| `LockAcquire -> SheetsRead` | `LOCK_GRANTED` | `SET NX` returns `OK` | `SheetsRead` | Call `googleSheets` with `rkb-google-sheets-sa` |
| `SheetsRead -> ReleaseOnTransportErr` | `SHEETS_ERROR` | `403`/`404`/`429`/`5xx` or timeout | `ReleaseOnTransportErr` | Token-checked Lua `DEL` lock; return `503` |
| `ValidateRows -> ReleaseOnSchemaErr` | `SCHEMA_INVALID` | Missing SKU/price/stock fields | `ReleaseOnSchemaErr` | Token-checked Lua `DEL` lock; return `422` |
| `WriteRedisCache -> ReleaseOnSuccess` | `CACHE_UPDATED` | Redis `SET` catalog `OK` | `ReleaseOnSuccess` | Token-checked Lua `DEL` lock; return `200` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-018-wf03-preprod-env.json",
  "title": "Wf03PreprodEnvContract",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    },
    "GoogleCredentialRef": {
      "type": "object",
      "properties": {
        "id": { "type": "string", "const": "rkb-google-sheets-sa" },
        "name": { "type": "string", "const": "RKB Google Sheets SA" }
      },
      "required": ["id", "name"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "RKB_ADMIN_CHAT_ID": { "type": "string", "minLength": 1 },
    "KATALOG_KOPI_DOC_ID": { "type": "string", "minLength": 10 },
    "REDIS_HOST": { "type": "string", "minLength": 1, "default": "rkb-redis" },
    "REDIS_PORT": { "type": "integer", "minimum": 1, "maximum": 65535, "default": 6379 },
    "N8N_BLOCK_ENV_ACCESS_IN_NODE": { "type": "string", "const": "false" },
    "googleApi": { "$ref": "#/$defs/GoogleCredentialRef" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["RKB_ADMIN_CHAT_ID", "KATALOG_KOPI_DOC_ID", "N8N_BLOCK_ENV_ACCESS_IN_NODE", "googleApi"],
  "unevaluatedProperties": false
}
```

```typescript
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}

export interface GoogleCredentialRef {
  readonly id: "rkb-google-sheets-sa";
  readonly name: "RKB Google Sheets SA";
}

export interface Wf03PreprodEnvContract {
  readonly RKB_ADMIN_CHAT_ID: string;
  readonly KATALOG_KOPI_DOC_ID: string;
  readonly REDIS_HOST?: string;
  readonly REDIS_PORT?: number;
  readonly N8N_BLOCK_ENV_ACCESS_IN_NODE: "false";
  readonly googleApi: GoogleCredentialRef;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `wf03-read-sheets` | Google SA `403` / `404` (`KATALOG_KOPI_DOC_ID` invalid) | Catalog refresh fails | HTTP `403`/`404` on error output | Route to `wf03-release-lock-transport-err`; release lock and return `503` |
| `wf03-read-sheets` | Google API `429` / `5xx` | Transient upstream failure | HTTP `429`/`5xx` or timeout | Release lock immediately; preserve existing Redis catalog cache; admin retries manually |
| `wf03-verify-admin` | `$env.RKB_ADMIN_CHAT_ID` unset (`N8N_BLOCK_ENV_ACCESS_IN_NODE=true`) | Empty allowlist blocks all admins | `wf03-if-admin` evaluates `false` | Fail closed (`403`); surface `RKB_CATALOG_FORBIDDEN` without touching Redis |
| Redis TCP (`wf03-acquire-lock`) | Redis unreachable (`> 1500 ms`) | Lock acquisition fails | TCP timeout / `ECONNREFUSED` | Fail closed (`503`); do not call Google Sheets |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_CATALOG_FORBIDDEN` | `403` | No (`4xx`) | Safe; no lock or cache mutated | Verify `RKB_ADMIN_CHAT_ID` env config |
| `RKB_CATALOG_LOCKED` | `409` | Yes (after `5 s`) | Safe; another refresh holds `lock:refresh:katalog_kopi` | Wait `> 5 s` and retry `/refresh_catalog` |
| `RKB_CATALOG_SCHEMA_INVALID` | `422` | No (`4xx`) | Lock released; prior Redis catalog preserved | Fix `Katalog_Kopi` sheet columns before retry |
| `RKB_CATALOG_UPSTREAM_UNAVAILABLE` | `503` | Yes (`5xx`) | Lock released via `wf03-release-lock-transport-err` | Check Google SA / Redis health and retry |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Admin caller | `POST /webhook/refresh-catalog` with allowlisted `admin_chat_id` | Unauthenticated catalog reload, arbitrary Redis writes |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-03` | `SET` lock, `SET` catalog keys, token-checked Lua `DEL` over `rkb_internal` | Order state mutation (`order:*`), stock decrements |
| `TZ_EDGE -> TZ_EXTERNAL` | `rkb-google-sheets-sa` | Read-only (`Viewer`) `GET` on `KATALOG_KOPI_DOC_ID` | Any `POST`/`PUT`/`PATCH` write to `Katalog_Kopi` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized user invokes `/refresh_catalog` | Validate `admin_chat_id` against `$env.RKB_ADMIN_CHAT_ID` allowlist | `L2` workflow test + `validate:workflows:deep` |
| **Tampering** | Bot runtime writes back to `Katalog_Kopi` | GCP IAM `Viewer` scope on `Katalog_Kopi` + read-only `googleSheets` operation | IAM audit + `L0` workflow lint |
| **Repudiation** | Unattributed catalog refresh or lock release | Structured JSON log with `traceId`, `admin_chat_id`, and `lockToken` | `L2` workflow execution log check |
| **Info Disclosure** | Service Account JSON key committed to git | `.gitignore` excludes `secrets/**`, `*-sa-*.json`; `.env.preprod.example` uses placeholders | `mise run lint:security` |
| **Denial of Service** | Flood of `/refresh_catalog` calls exhausts Sheets quota | `lock:refresh:katalog_kopi` (`NX PX 5000`) rejects concurrent refreshes with `409` | `L3` Redis `16379` lock test |
| **Elevation of Privilege** | Compromised `WF-03` SA edits `Pesanan_B2B` or other sheets | Separate `Viewer` sharing on `KATALOG_KOPI_DOC_ID` only | GCP sheet-level ACL verification |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `WF-03` must emit single-line JSON logs containing `traceId`, `event`, `lockToken` (prefix only), and `latencyMs` on lock acquire, release, and error paths. Never log Service Account private keys or full `RKB_ADMIN_CHAT_ID` lists.
- **Rollback Triggers:**
  - Halt rollout and revert `workflows/wf03-refresh-catalog.json` if `validate:workflows:deep` fails, if `lint:security` detects any secret literal, or if `lock:refresh:katalog_kopi` leaks after a simulated `403`/`422` error.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON schema, node budget (`<= 25`), `active: false`, secret scan | Static (`lint:workflows`, `lint:security`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Row schema validation & `$env.*` expression resolution | Bun / Node unit check | `tdd/cli.ts verify --layer L1` |
| `L2` | n8n `WF-03` webhook + mock Sheets + `rkb_internal` Redis | Docker / local n8n test | `tdd/cli.ts verify --layer L2` |
| `L3` | Real Redis 7.2 `lock:refresh:katalog_kopi` acquire/release on error | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end catalog refresh evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `workflows/wf03-refresh-catalog.json` MUST contain zero literal `RKB_ADMIN_CHAT_ID`, `KATALOG_KOPI_DOC_ID`, or hardcoded `rkb-redis` values without `$env.*` fallback, and MUST keep `active: false` and `<= 25` nodes. | `L0` (`lint:security`, `validate:workflows:deep`) | `BOT-18` |
| **INV-02** | `wf03-read-sheets` MUST bind `credentials.googleApi.id = "rkb-google-sheets-sa"` with strictly `Viewer` IAM on `Katalog_Kopi` (Zero-Write Sheets). | `L0` + IAM audit | `BOT-18` |
| **INV-03** | `.gitignore` MUST exclude `secrets/**` and `*-sa-*.json`, and `.env.preprod.example` MUST declare `RKB_ADMIN_CHAT_ID` and `KATALOG_KOPI_DOC_ID`. | `L0` (`lint:security`) | `BOT-18` |
| **INV-04** | `lock:refresh:katalog_kopi` (`PX 5000`) MUST be released via token-checked Lua `DEL` on every success, schema error, and Sheets transport error path. | `L3` Redis (`16379`) | `BOT-18` |

## 7. One-Way Door Approval

- **[One-Way Door] `workflows/**` (`workflows/wf03-refresh-catalog.json`):** Modifying `WF-03` node parameters and credential bindings touches a One-Way Door path. Stage 4 `ExecutionLease` MUST carry explicit human approval (`approved_one_way_doors: ["workflows/**"]`) before editing `workflows/wf03-refresh-catalog.json`.
