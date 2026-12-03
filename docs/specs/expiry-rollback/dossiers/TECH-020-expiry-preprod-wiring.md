---
id: TECH-020
title: "WF-06 Expiry Rollback Pre-Production Parameterization and Sheets Wiring"
category: technical-spec
status: accepted
domain: "expiry-rollback"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-20"]
supersedes: []
---

# TECH-020: WF-06 Expiry Rollback Pre-Production Parameterization and Sheets Wiring

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - `workflows/wf06-expiry-rollback.json` (20 nodes, `active: false`, 5-node headroom under the 25-node budget) scans `orders:pending_expiry` after the 30-minute (`1800 s`) QRIS payment TTL or manual cancellation, executes atomic Redis Lua rollback (`rollback_order.lua` semantics), updates `Pesanan_B2B` in Google Sheets, and notifies the customer via Telegram.
  - Currently, `wf06-answer-cb` and `wf06-send-tg` hardcode `http://tg-mock:8081/botRKB_TELEGRAM_BOT_TOKEN/{answerCallbackQuery,sendMessage}`; `wf06-update-sheets` (`n8n-nodes-base.googleSheets`) lacks a `credentials` block and hardcodes `documentId: "PESANAN_B2B_DOC_ID"`; and `wf06-scan-zset` and `wf06-atomic-rollback` hardcode `net.createConnection({ host: 'rkb-redis', port: 6379 })`.
  - This is a brownfield **One-Way Door** change touching `workflows/**` (`workflows/wf06-expiry-rollback.json`) and coordinating with `.env.preprod.example`.
- **Explicit Non-Goals (with Rationale):**
  - **Changing the `1800 s` (30-min) Expiry TTL or `rollback_order.lua` CAS Logic:** Excluded because stock restoration, `active_codes:{subtotal_idr}` ZSET release, and `PENDING_PAYMENT` CAS guards are already locked and verified at L3.
  - **Editing `workflows/wf04-settlement.json` in This Slice:** Excluded to keep scope disjoint; however, `WF-06` and `WF-04` share the same `googleApi` credential ID (`rkb-google-sheets-sa`) and `PESANAN_B2B_DOC_ID` env var.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Telegram"]
        TG["Telegram Bot API ($env.TELEGRAM_API_BASE)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n :5678)"]
        N8N["WF-06 Expiry Rollback (20 nodes, active: false)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
    end

    subgraph TZ_EXTERNAL["Trust Zone: External SaaS (Allowlisted Egress)"]
        GS["Google Sheets API v4 (Pesanan_B2B, Editor SA)"]
    end

    N8N -->|"ZRANGEBYSCORE orders:pending_expiry"| REDIS
    N8N -->|"Atomic Lua CAS (rollback_order)"| REDIS
    N8N -->|"googleApi SA (Editor on Pesanan_B2B only)"| GS
    N8N -->|"POST sendMessage / answerCallbackQuery"| TG
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Atomic Rollback Precedence:** Redis Lua CAS (`wf06-atomic-rollback`) must commit stock/ZSET/status rollback before any Google Sheets or Telegram side effect.
  2. **Per-Spreadsheet Least-Privilege IAM:** `Katalog_Kopi` must remain strictly `Viewer` (Zero-Write Sheets), while `Pesanan_B2B` (`$env.PESANAN_B2B_DOC_ID`) grants `Editor` to `rkb-google-sheets-sa`.
  3. **30-Min (`1800 s`) TTL & Node Budget:** Preserve the 20-node DAG (`<= 25`) and `1800 s` expiry semantics with zero extra nodes.
  4. **Cross-Workflow Parity:** Reuse `rkb-google-sheets-sa` (from `TECH-018`), `TELEGRAM_API_BASE` + `TELEGRAM_BOT_TOKEN` (from `TECH-019`), and `REDIS_HOST` / `REDIS_PORT`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `http://tg-mock:8081/...`, literal `"PESANAN_B2B_DOC_ID"` without `credentials`, and `'rkb-redis'` | Zero edits to `workflows/**` | 100% Sheets & TG rollback failure in `env.preprod` | **Rejected** — fails preprod rollback |
| **Option 1: Shared `googleApi` SA Credential (Per-Sheet IAM) + `$env.*` Parameterization** | Bind `wf06-update-sheets` to `rkb-google-sheets-sa` (`Editor` on `PESANAN_B2B_DOC_ID` only, `Viewer` on `KATALOG_KOPI_DOC_ID`), parameterize `$env.PESANAN_B2B_DOC_ID`, `$env.TELEGRAM_API_BASE`, `$env.TELEGRAM_BOT_TOKEN`, and `$env.REDIS_HOST` / `$env.REDIS_PORT` | 0 new nodes (stays 20/25), 1:1 parity with `WF-03`/`WF-04`, keeps `Katalog_Kopi` read-only via GCP sheet ACL | Requires out-of-band n8n credential seeding (`rkb-google-sheets-sa`) and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` | **Accepted** — minimal blast radius, preserves CAS atomicity |
| **Option 2: External Sheets Relay Sub-Workflow** | Offload `Pesanan_B2B` update to a separate sub-workflow | Isolates Sheets node | Adds network hop and new workflow file; diverges from `WF-04` | **Rejected** — unnecessary indirection |

- **Decision Outcome & Consequences:**
  - *Positive:* Preserves the exact 20-node DAG, `1800 s` TTL, and `rollback_order` Lua CAS atomicity while enabling live `Pesanan_B2B` updates and Telegram rollback notices in `env.preprod`.
  - *Negative / Debt:* Operators must share `PESANAN_B2B_DOC_ID` with the Service Account as `Editor` while keeping `KATALOG_KOPI_DOC_ID` shared strictly as `Viewer`.
  - *Reversibility / One-Way Door Classification:* **[One-Way Door]** — modifies `workflows/wf06-expiry-rollback.json` (`workflows/**` is in `ONE_WAY_DOOR_GLOBS`). Requires explicit human approval (`approved_one_way_doors: ["workflows/**"]`) on `ExecutionLease` before Stage 4 execution.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Add `PESANAN_B2B_DOC_ID` (alongside `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `REDIS_HOST`, `REDIS_PORT`) to `.env.preprod.example`.
  2. Confirm `rkb-google-sheets-sa` has `Editor` permission on `PESANAN_B2B_DOC_ID` and `Viewer` permission on `KATALOG_KOPI_DOC_ID`.
  3. Update `workflows/wf06-expiry-rollback.json` (`wf06-answer-cb`, `wf06-scan-zset`, `wf06-atomic-rollback`, `wf06-update-sheets`, `wf06-send-tg`) to use `$env.*` expressions and `credentials.googleApi`.
- **Rollback Path:**
  - Revert `workflows/wf06-expiry-rollback.json` and `.env.preprod.example` via `git restore`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Lock Key |
| :--- | :--- | :--- | :--- | :--- |
| `wf06-schedule-trigger` / `wf06-exec-trigger` | Inbound | n8n cron (`<= 60 s`) or callback cancel | `< 5 s` per batch | `orders:pending_expiry` ZSET (`1800 s` TTL) |
| `wf06-scan-zset` / `wf06-atomic-rollback` | Internal | Redis RESP3 TCP (`$env.REDIS_HOST \|\| 'rkb-redis'`, `Number($env.REDIS_PORT \|\| 6379)`) | `1500 ms` socket timeout | `lock:order:{id}`, `lock:inventory:{sku}` (`PX 5000`) |
| `wf06-update-sheets` (`n8n-nodes-base.googleSheets`) | Egress | HTTPS Google Sheets API v4; `googleApi` (`id: "rkb-google-sheets-sa"`) | `10 s` HTTP timeout | Idempotent status update (`EXPIRED` / `CANCELLED`) |
| `wf06-answer-cb` / `wf06-send-tg` | Egress | HTTPS `POST` `$env.TELEGRAM_API_BASE/bot$env.TELEGRAM_BOT_TOKEN/{answerCallbackQuery,sendMessage}` | `8000 ms` | Best-effort after Redis CAS commit |

- **Contract Stability:** Breaking changes to `WF-06` env vars or `rollback_order.lua` keyspace must increment contract version or set `supersedes: [TECH-020]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `orders:pending_expiry` -> ZSET scored by `expires_at` (`created_at + 1800`).
  - `order:{order_id}:status` -> Mutated atomically via Lua CAS (`PENDING_PAYMENT -> EXPIRED | CANCELLED`); `PAID` orders abort with `ABORTED_ALREADY_PAID` and are pruned from `orders:pending_expiry`.
  - `stock:{sku}` -> Restored via integer-gram arithmetic (`"%.2f"`) inside `rollback_order` Lua CAS before any Sheets or Telegram call.
  - `active_codes:{subtotal_idr}` & `pending_nominal:{total_tagihan_idr}` -> Score-guarded `ZREM` and owner-safe `DEL` inside the same Lua CAS.
- **Google Service Account Credential Contract:**
  - Node `wf06-update-sheets` binds `credentials: { googleApi: { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" } }` with `documentId: "={{ $env.PESANAN_B2B_DOC_ID }}"`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> ScanPending: Schedule or Callback Trigger
    ScanPending --> NoExpired: ZRANGEBYSCORE empty
    ScanPending --> AtomicRollback: Expired or Cancelled Order
    AtomicRollback --> SkipNonPending: ABORTED_ALREADY_PAID / TERMINAL
    AtomicRollback --> UpdateSheets: CAS Committed (Stock & Code Restored)
    UpdateSheets --> SheetsAuditErr: Sheets 4xx/5xx (Do NOT re-run CAS)
    UpdateSheets --> ValidChatCheck: Sheets Updated
    ValidChatCheck --> SendTelegram: Valid chat_id
    ValidChatCheck --> Complete: No chat_id
    SendTelegram --> Complete: Notice Sent or TG Error Logged
    NoExpired --> [*]
    SkipNonPending --> [*]
    Complete --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> ScanPending` | `EXPIRY_SCAN_TICK` | Cron or cancel callback | `ScanPending` | `ZRANGEBYSCORE orders:pending_expiry -inf now` |
| `ScanPending -> NoExpired` | `NONE_DUE` | Empty result | `NoExpired` | Exit cleanly (`wf06-no-expired`) |
| `ScanPending -> AtomicRollback` | `CANDIDATE_FOUND` | `now > expires_at` (`1800 s` TTL) or `CANCEL` | `AtomicRollback` | Acquire `lock:order:{id}` + `lock:inventory:{sku}`; run Lua CAS |
| `AtomicRollback -> SkipNonPending` | `CAS_ABORTED` | `ABORTED_ALREADY_PAID` or `ABORTED_ALREADY_TERMINAL` | `SkipNonPending` | `ZREM orders:pending_expiry`; zero stock mutation |
| `AtomicRollback -> UpdateSheets` | `CAS_COMMITTED` | `committed === true` | `UpdateSheets` | `googleSheets` updates `Pesanan_B2B` via `rkb-google-sheets-sa` |
| `UpdateSheets -> SheetsAuditErr` | `SHEETS_FAILED` | `403`/`404`/`429`/`5xx` | `SheetsAuditErr` | Log error (`wf06-sheets-error`); never re-run CAS |
| `ValidChatCheck -> SendTelegram` | `CHAT_ID_VALID` | `chat_id > 0` | `SendTelegram` | `POST $env.TELEGRAM_API_BASE/bot$env.TELEGRAM_BOT_TOKEN/sendMessage` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-020-wf06-preprod-env.json",
  "title": "Wf06PreprodEnvContract",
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
    "PESANAN_B2B_DOC_ID": { "type": "string", "minLength": 10 },
    "TELEGRAM_API_BASE": { "type": "string", "format": "uri" },
    "TELEGRAM_BOT_TOKEN": { "type": "string", "minLength": 10 },
    "REDIS_HOST": { "type": "string", "minLength": 1, "default": "rkb-redis" },
    "REDIS_PORT": { "type": "integer", "minimum": 1, "maximum": 65535, "default": 6379 },
    "N8N_BLOCK_ENV_ACCESS_IN_NODE": { "type": "string", "const": "false" },
    "googleApi": { "$ref": "#/$defs/GoogleCredentialRef" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": [
    "PESANAN_B2B_DOC_ID",
    "TELEGRAM_API_BASE",
    "TELEGRAM_BOT_TOKEN",
    "N8N_BLOCK_ENV_ACCESS_IN_NODE",
    "googleApi"
  ],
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

export interface Wf06PreprodEnvContract {
  readonly PESANAN_B2B_DOC_ID: string;
  readonly TELEGRAM_API_BASE: string;
  readonly TELEGRAM_BOT_TOKEN: string;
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
| `wf06-update-sheets` | Google Sheets `429` / `5xx` or `403` | `Pesanan_B2B` row stays `PENDING_PAYMENT` | Sheets error output (`wf06-sheets-error`) | Log structured audit; do NOT re-run `wf06-atomic-rollback` and do NOT block Telegram notice |
| `wf06-send-tg` | Telegram `429` / `5xx` | Customer misses expiry notice | HTTP error output (`wf06-tg-error`) | Log `traceId` + `order_id`; Redis stock/code rollback remains committed |
| `wf06-atomic-rollback` | `NoScriptError` or lock contention | Item rollback fails | `-NOSCRIPT` or `RKB_INVENTORY_LOCK_CONTENTION` | Reload script via `EVAL` once; release locks in `finally` block; retry on next tick |
| `wf06-scan-zset` | Redis unreachable (`> 1500 ms`) | Scan aborts | TCP timeout (`wf06-scan-error`) | Fail closed; `orders:pending_expiry` ZSET remains intact for next scan |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ROLLBACK_ALREADY_PAID` | `409` | No (`4xx`) | CAS aborted cleanly; order is `PAID` | Prune from `orders:pending_expiry`; no stock change |
| `RKB_ROLLBACK_SHEETS_ERROR` | `502` | Yes (`5xx`) | Redis CAS already committed; only Sheets update is retried | Reconcile `Pesanan_B2B` row without re-running Lua CAS |
| `RKB_ROLLBACK_LOCK_CONTENTION` | `409` | Yes (next tick) | Safe; no stock or status mutated | Allow next cron tick (`<= 60 s`) to retry |
| `RKB_ROLLBACK_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; `orders:pending_expiry` preserved | Check Redis health on `rkb_internal` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-06` | `ZRANGEBYSCORE`, `lock:*`, `rollback_order` Lua CAS over `rkb_internal` | Marking orders `PAID` or mutating `Katalog_Kopi` cache |
| `TZ_EDGE -> TZ_EXTERNAL` (`Sheets`) | `rkb-google-sheets-sa` | `Editor` update on `PESANAN_B2B_DOC_ID` (`Pesanan_B2B` tab) | Write access to `KATALOG_KOPI_DOC_ID` (`Viewer` only) |
| `TZ_EDGE -> TZ_PUBLIC` (`TG`) | n8n `WF-06` | `answerCallbackQuery` and `sendMessage` to order `chat_id` | Logging `TELEGRAM_BOT_TOKEN` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Stale or forged cancel callback triggers rollback | `wf06-atomic-rollback` checks `order:{id}:status == "PENDING_PAYMENT"` in Lua CAS | `L3` Redis Lua (`16379`) |
| **Tampering** | Double stock restoration on Sheets retry | `rollback_order.lua` transitions `PENDING_PAYMENT` atomically; second call aborts | `L3` `rollback_order.lua` test |
| **Repudiation** | Unattributed expiry or Sheets sync failure | Structured JSON logs with `traceId`, `orderId`, `outcome`, and `latencyMs` | `L2` workflow execution audit |
| **Info Disclosure** | Literal `RKB_TELEGRAM_BOT_TOKEN` or SA key in git | Parameterize via `$env.TELEGRAM_BOT_TOKEN` and n8n `rkb-google-sheets-sa` | `mise run lint:security` |
| **Denial of Service** | Concurrent cron + callback triggers race on SKU stock | `lock:order:{id}` + sorted `lock:inventory:{sku}` (`PX 5000`) prevent deadlock/race | `L3` Redis (`16379`) |
| **Elevation of Privilege** | `WF-06` SA mutates `Katalog_Kopi` catalog prices/stock | Per-spreadsheet IAM (`Editor` on `Pesanan_B2B`, `Viewer` on `Katalog_Kopi`) | GCP sheet-level ACL audit |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `WF-06` must emit single-line JSON logs containing `traceId`, `orderId`, `outcome`, `restoredItems`, and `latencyMs`. Never log `TELEGRAM_BOT_TOKEN` or Google Service Account keys.
- **Rollback Triggers:**
  - Halt rollout and revert `workflows/wf06-expiry-rollback.json` if `rollback_order` Lua CAS fails L3 tests, node count exceeds 25, or `lint:security` detects any hardcoded token/host.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON schema, node count (`20 <= 25`), `active: false`, secret scan | Static (`lint:workflows`, `lint:security`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Env contract validation (`PESANAN_B2B_DOC_ID`, `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`) | Bun unit test | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-06` -> mock Sheets + `tg-mock` + `rkb_internal` Redis | Local containers | `tdd/cli.ts verify --layer L2` |
| `L3` | Real Redis 7.2 `1800 s` TTL expiry & `rollback_order.lua` CAS atomicity | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end expiry rollback evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `workflows/wf06-expiry-rollback.json` MUST preserve `<= 25` nodes (currently `20`), `active: false`, and `$env.*` parameterization for `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, and `REDIS_PORT`. | `L0` (`lint:security`, `validate:workflows:deep`) | `BOT-20` |
| **INV-02** | `wf06-update-sheets` MUST bind `credentials.googleApi.id = "rkb-google-sheets-sa"` (`Editor` on `PESANAN_B2B_DOC_ID` only) while `Katalog_Kopi` remains strictly `Viewer`. | `L0` + IAM audit | `BOT-20` |
| **INV-03** | `wf06-atomic-rollback` MUST preserve `1800 s` TTL semantics and atomic `rollback_order.lua` CAS stock/code restoration prior to any Sheets or Telegram side effect. | `L3` Redis (`16379`) | `BOT-20` |
| **INV-04** | `.env.preprod.example` MUST declare `PESANAN_B2B_DOC_ID` alongside `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, and `GOOGLE_SERVICE_ACCOUNT_FILE`. | `L0` env diff check | `BOT-20` |

## 7. One-Way Door Approval

- **[One-Way Door] `workflows/**` (`workflows/wf06-expiry-rollback.json`):** Modifying `WF-06` Telegram, Redis, and Google Sheets nodes touches a One-Way Door path. Stage 4 `ExecutionLease` MUST carry explicit human approval (`approved_one_way_doors: ["workflows/**"]`) before editing `workflows/wf06-expiry-rollback.json`.
