---
id: TECH-012
title: "Preprod Conversational Intake, Bot UX & Hermes Egress Persistence"
category: technical-spec
status: accepted
domain: "conversational-intake"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-101"]
supersedes: []
---

# TECH-012: Preprod Conversational Intake, Bot UX & Hermes Egress Persistence

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 2 (`OrderLifecycle`), governing issue `RKB-101` extending `TECH-004` for pre-production readiness.
  - `[One-Way Door]` classification: Modifies `workflows/wf02-intake.json`, `hermes/src/api/app.py`, and `docker-compose.preprod.yml`, requiring `ExecutionLease` approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Atomic Stock Reservation & `WF-07` Checkout:** Excluded from `TECH-012` — *Rationale:* Owned by `TECH-014` (`RKB-103`), which consumes the checkout trigger branch in `WF-02`.
  - **Moving `/menu` or `/batal` Off Hermes:** Excluded — *Rationale:* `/menu`, `/batal`, and free-form consultation stay on `Hermes` (`POST /v1/chat/completions`) to preserve catalog-grounded LLM responses and `SessionDB` continuity.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API (@stagingrkbchatbot)"]
        CF["Cloudflare Tunnel (cloudflared)"]
        ROUTER_TUN["9router Tunnel URL (Optional HTTPS Egress)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N_IN["n8n WF-01 Webhook Ingress (:5678)"]
        N8N_ORCH["n8n WF-02 Intake (<= 25 nodes)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal + rkb_preprod_egress"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes (:8642) /health, /ready, /v1/chat/completions"]
        ROUTER_HOST["9router (host.docker.internal:20128)"]
    end

    TG -->|"setMyCommands + Webhook"| CF --> N8N_IN
    N8N_IN -->|"Execute Workflow"| N8N_ORCH
    N8N_ORCH -->|"/start, /status"| REDIS
    N8N_ORCH -->|"/menu, /batal, chat"| HERMES
    HERMES -->|"rkb_preprod_egress"| ROUTER_HOST
    HERMES -.->|"Alternative HTTPS"| ROUTER_TUN
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Preserve `WF-01` Pola A Fast-ACK (`< 50 ms`) and `WF-02` n8n governance node cap (`<= 25` nodes; currently 21 nodes).
  2. Provide deterministic `/start` and `/status` responses without LLM latency, while keeping `/menu`, `/batal`, and natural-language consultation on `Hermes`.
  3. Ensure `rkb-hermes-preprod` retains `9router` connectivity across `docker compose up -d --force-recreate` and exposes `/health` and `/ready` probes.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Runtime `docker network connect`; no `/health` or `/start` branch | Zero file edits | Recreation breaks `9router`; `/health` 404s; empty bot menu | **Rejected** — fails preprod stability |
| **Option 1: Deterministic `/start` + `/status`, Hermes Probes, Compose `rkb_preprod_egress`** | Bot `setMyCommands`, `WF-02` `/start` & `/status` branches, `GET /health` & `GET /ready`, persistent `rkb_preprod_egress` | Deterministic UX, zero-downtime probes, survives recreate | Uses 2–3 of 4 remaining `WF-02` node slots | **Accepted** — minimal, contract-compliant |
| **Option 2: Route All Commands via Hermes** | Keep `WF-02` unchanged; rely on LLM for `/start` & `/status` | Zero `WF-02` node growth | `/status` requires Redis `order:*:status` read; `/start` wastes LLM quota | **Rejected** — slower and non-deterministic |

- **Decision Outcome & Consequences:**
  - *Positive:* Users see 6 registered commands (`/start`, `/menu`, `/order`, `/status`, `/batal`, `/settle`), `/start` and `/status` reply deterministically, Docker/compose healthchecks can probe `/health` and `/ready`, and `rkb_preprod_egress` persists declaratively.
  - *Negative / Debt:* `WF-02` approaches the 25-node limit, requiring checkout delegation to `WF-07` (`TECH-014`).
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf02-intake.json`, `hermes/src/api/app.py`, and `docker-compose.preprod.yml`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Register Telegram `setMyCommands` and `setMyDescription`; deploy `hermes` with `/health`, `/ready`, and `rkb_preprod_egress` in `docker-compose.preprod.yml`; import updated `WF-02` (`<= 25` nodes).
- **Rollback Path:** `git restore workflows/wf02-intake.json hermes/src/api/app.py docker-compose.preprod.yml` and re-apply compose stack.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST setMyCommands` & `setMyDescription` | Outbound (Deploy) | HTTPS Telegram Bot API (`TELEGRAM_BOT_TOKEN`) | `< 5 s` | Command list replace |
| `WF-02` `/start` branch | Internal (`WF-02`) | Redis `HSET session:{chat_id}` + Telegram `sendMessage` | `< 3,000 ms` | `idemp:tg:{update_id}` |
| `WF-02` `/status` branch | Internal (`WF-02`) | Redis `GET order:{id}:status` / `session:{chat_id}` | `< 500 ms` | Read-only |
| `GET /health` (`hermes:8642`) | Internal (`rkb_internal`) | HTTP (`200 OK` process liveness) | `< 100 ms` | Read-only |
| `GET /ready` (`hermes:8642`) | Internal (`rkb_internal`) | HTTP (`200` if Redis ping + `SessionDB` + `cache:katalog_kopi` ok; `503` otherwise) | `< 500 ms` | Read-only |
| `Hermes -> 9router` | Egress (`rkb_preprod_egress`) | HTTP `http://host.docker.internal:20128/v1` (or `9router` tunnel HTTPS URL via `ROUTER_BASE_URL`) | `4,000 ms` | `X-Trace-Id` |

### 3.2 Persistence, Cache & Lock Contracts

- **Telegram Bot Commands (`setMyCommands`):**
  - `start` — Mulai & lihat menu kopi Argopuro
  - `menu` — Lihat katalog & stok kopi aktif
  - `order` — Pesan kopi (contoh: `/order RKB-ARG-CIKAS 1`)
  - `status` — Cek status pesanan aktif
  - `batal` — Batalkan atau reset sesi percakapan
  - `settle` — Konfirmasi pembayaran pesanan (Admin)
- **`docker-compose.preprod.yml` Network Attachment:**
  - `hermes.networks` MUST declare both `rkb_internal` and `rkb_preprod_egress`. If `ROUTER_BASE_URL` is configured to a `9router` built-in tunnel HTTPS URL, egress still traverses `rkb_preprod_egress`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> CommandRouter: WF-02 Invoked
    CommandRouter --> DeterministicStart: text == "/start"
    CommandRouter --> DeterministicStatus: text == "/status"
    CommandRouter --> CheckoutDelegate: order:* or /order (TECH-014)
    CommandRouter --> HermesChat: /menu, /batal, free-form
    DeterministicStart --> [*]: Send Welcome + Inline Menu
    DeterministicStatus --> [*]: Send Order Status Reply
    CheckoutDelegate --> [*]: Execute WF-07
    HermesChat --> [*]: 3-Tier CB Reply
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `CommandRouter` | `/start` | `text.startsWith("/start")` | `DeterministicStart` | Send welcome HTML + `InlineKeyboardMarkup` |
| `CommandRouter` | `/status` | `text.startsWith("/status")` | `DeterministicStatus` | Lookup `order:{id}:status` / `session:{chat_id}` |
| `CommandRouter` | `/menu` / `/batal` / text | Not `/start`, `/status`, `/settle`, `/order` | `HermesChat` | Forward to `http://hermes:8642/v1/chat/completions` |
| `Hermes` | `GET /health` | Process alive | `200 OK` | Return `{"status":"ok"}` |
| `Hermes` | `GET /ready` | Redis + `SessionDB` + `cache:katalog_kopi` | `200` or `503` | Return readiness checks JSON |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-012-hermes-probe.json",
  "title": "HermesProbeResponse",
  "$defs": {
    "ReadinessChecks": {
      "type": "object",
      "properties": {
        "redis": { "type": "boolean" },
        "session_db": { "type": "boolean" },
        "catalog_cache": { "type": "boolean" }
      },
      "required": ["redis", "session_db", "catalog_cache"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "status": { "type": "string", "enum": ["ok", "degraded"] },
    "checks": { "$ref": "#/$defs/ReadinessChecks" }
  },
  "required": ["status"],
  "unevaluatedProperties": false
}
```

```typescript
export interface ReadinessChecks {
  readonly redis: boolean;
  readonly session_db: boolean;
  readonly catalog_cache: boolean;
}

export interface HermesProbeResponse {
  readonly status: "ok" | "degraded";
  readonly checks?: ReadinessChecks;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `hermes` Egress | `rkb_preprod_egress` missing on recreate | `host.docker.internal:20128` unreachable | `GET /v1/chat/completions` returns `502` | Declare `rkb_preprod_egress` in `docker-compose.preprod.yml` |
| `GET /ready` | `cache:katalog_kopi` missing or Redis down | Traffic routed to unready pod | HTTP `503` from `/ready` | Compose/probe holds readiness until `WF-03` warms cache |
| `WF-02` `/status` | No active order in Redis for `chat_id` | Empty lookup | `order_id` null in `session:{chat_id}` | Reply deterministically: no active order + `/menu` hint |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_NOT_READY` | `503` | Yes (`5xx`) | Read-only probe; safe to retry | Wait for `WF-03` cache warm or Redis recovery |
| `RKB_UPSTREAM_ERROR` | `502` | Yes (`5xx`) | Safe via `idemp:tg:{update_id}` | Trip `WF-02` 3-tier CB to Tier 2 / Tier 3 |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no state mutated | Fix command/request format |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Webhook | `POST /webhook/tg` with secret token | Direct access to `hermes:8642` |
| `TZ_INTERNAL -> Egress` | `hermes` container | `rkb_preprod_egress` to `9router` (`20128` or tunnel HTTPS) | Public inbound port exposure (`ports:` omitted) |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthenticated `/status` spoofing another `chat_id` | Derive `chat_id` solely from verified Telegram update | `L1` (`workflows/tests/`) |
| **Tampering** | `/start` or `/status` mutating Tier 2 order state | Read-only Redis lookup on `/status`; no `Pesanan_B2B` writes | `L1` (`workflows/tests/`) |
| **Repudiation** | Silent probe failure | `/ready` returns explicit boolean `checks` JSON | `L1` (`pytest` `hermes/tests/`) |
| **Info Disclosure** | `/ready` leaks `ROUTER_API_KEY` or `REDIS_URL` | Probe returns booleans only; zero secrets/URLs | `L1` (`pytest`) |
| **Denial of Service** | `WF-02` exceeds 25-node cap | Keep `WF-02 <= 25` nodes; delegate checkout to `WF-07` | `mise run validate:workflows:deep` |
| **Elevation of Privilege** | `hermes` exposed on host ports | `rkb_preprod_egress` provides outbound-only bridge; no `ports:` | `mise run lint:containers` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Log `traceId`, `chatId`, `route` (`/start`, `/status`, `hermes`), and `latencyMs`; redact tokens and PII.
- **Rollback Triggers:**
  - Revert if `WF-02` exceeds 25 nodes, `GET /health` fails, or `WF-01` p99 ingress exceeds `50 ms`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-02` MUST remain `<= 25` nodes while handling `/start` and `/status` deterministically. | `L0`/`L1` (`validate:workflows:deep`, `bun test`) | `RKB-101` |
| **INV-02** | `hermes/src/api/app.py` MUST expose `GET /health` (`200`) and `GET /ready` (`200`/`503`) without exposing secrets. | `L1` (`pytest hermes/tests/`) | `RKB-101` |
| **INV-03** | `docker-compose.preprod.yml` MUST attach both `rkb_internal` and `rkb_preprod_egress` to `hermes` with zero published host ports. | `L0` (`lint:containers`) | `RKB-101` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow node budget (`<= 25`) & compose lint | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | Hermes `/health`, `/ready` & `WF-02` `/start`, `/status` | `pytest` + `bun test` | `tdd/cli.ts verify --layer L1` |
| `L2` | Container bridge `rkb_internal` + `rkb_preprod_egress` | Docker preprod stack | `tdd/cli.ts verify --layer L2` |
| `L3` | Redis `session:*` & `order:*:status` read | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end Telegram command flow | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
