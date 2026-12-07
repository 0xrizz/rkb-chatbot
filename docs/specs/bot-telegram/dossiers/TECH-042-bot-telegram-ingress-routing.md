---
id: TECH-042
title: "Bot Telegram Dual-Mode Ingress Routing & n8n Webhook Decoupling"
category: technical-spec
status: accepted
domain: "bot-telegram"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-007"]
supersedes: []
---

# TECH-042: Bot Telegram Dual-Mode Ingress Routing & `n8n` Webhook Decoupling

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield ingress routing fix for `bot-telegram` (`RKB-007`) across `bot/src/server.ts`, `bot/src/index.ts`, and `.env.preprod.example`.
  - `rkb-bot-preprod` is healthy on port `3000`, but `rkb-cloudflared-preprod` (`staging.rkb-chatbot-hobby.my.id`) routes all incoming tunnel traffic to `http://n8n:5678`, leaving `rkb-bot-preprod` with zero live Telegram updates.
- **Explicit Non-Goals (with Rationale):**
  - **Breaking `n8n` Transactional Webhooks:** `n8n:5678` MUST continue serving `/webhook/checkout`, `/webhook/settlement-matching`, and `/webhook/cancel-order`. — *Rationale:* `WF-04`, `WF-06`, and `WF-07` remain owned by `n8n`.
  - **Modifying `hermes/` or `workers/`:** Cognitive `:8642` and Cloudflare Workers are out of scope.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress"]
        TG["Telegram Bot API"]
        CF["Cloudflare Tunnel (staging.rkb-chatbot-hobby.my.id)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        BOT["rkb-bot-preprod (:3000, BOT_MODE=polling|webhook)"]
        N8N["n8n (:5678, /webhook/checkout, /settlement-matching, /cancel-order)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (:6379)")]
        HERMES["Hermes (:8642)"]
    end

    TG -->|"BOT_MODE=polling (deleteWebhook + getUpdates)"| BOT
    TG -->|"BOT_MODE=webhook (/webhook/tg)"| CF --> BOT
    CF -->|"/webhook/checkout, /settlement-matching, /cancel-order"| N8N
    BOT --> REDIS
    BOT --> HERMES
    BOT --> N8N
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Live Telegram updates MUST reach `rkb-bot-preprod:3000` cleanly without being intercepted by `n8n` (`WF-01`/`WF-02`).
  2. `n8n:5678` MUST remain reachable on `/webhook/checkout`, `/webhook/settlement-matching`, and `/webhook/cancel-order` via `cloudflared`.
  3. Configuration in `.env.preprod.example`, `bot/src/index.ts`, and `bot/src/server.ts` MUST work whether Cloudflare Tunnel routes `/webhook/tg` to `bot:3000` (`BOT_MODE=webhook`) or routes the hostname to `n8n:5678` (`BOT_MODE=polling`).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Always call `registerWebhook` on startup; no `BOT_MODE` | Zero diff | `cloudflared` sends `/webhook/tg` to `n8n:5678`; `rkb-bot-preprod` stays idle | **Rejected** — fails Driver 1 |
| **Option 1: Explicit `BOT_MODE=polling \| webhook` + Decoupled `/health` & `/webhook/tg`** | Support `BOT_MODE` (`polling` default in preprod when tunnel targets `n8n:5678`, or `webhook` when tunnel routes `/webhook/tg` -> `bot:3000`); in `polling` mode delete stale webhook and start `bot.start()` while keeping HTTP `/health` active on `:3000` | Works immediately regardless of remote Cloudflare Zero Trust tunnel rules; keeps `n8n` `/webhook/*` intact | Polling has minor getUpdates overhead vs webhook | **Accepted** — decouples bot from remote tunnel dashboard state |
| **Option 2: Proxy `/webhook/tg` through `n8n`** | Add an n8n relay workflow to `bot:3000` | No tunnel change | Adds extra hop, latency, and `n8n` single point of failure | **Rejected** — violates Pola A `< 50 ms` |

- **Decision Outcome & Consequences:**
  - *Positive:* `rkb-bot-preprod` receives live Telegram updates in both `BOT_MODE=polling` (calling `deleteWebhook` + `bot.start()` with `acquireUpdateIdempotency` deduplication) and `BOT_MODE=webhook` (`POST /webhook/tg` + `X-Telegram-Bot-Api-Secret-Token`).
  - *Negative / Debt:* Operators switching to `webhook` mode in production must configure Cloudflare Tunnel path `/webhook/tg -> http://bot:3000` and set `BOT_MODE=webhook`.
  - *Reversibility / One-Way Door Classification:* Not a One-Way Door (`bot/**` and `.env.preprod.example`); reversible via env var `BOT_MODE`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` (`webhook` mode) | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` | `< 50 ms` Fast-ACK | `idemp:tg:{update_id}` |
| `getUpdates` (`polling` mode) | Outbound (`bot -> Telegram`) | HTTPS + `TELEGRAM_BOT_TOKEN` | Long-poll (`bot.start()`) | `idemp:tg:{update_id}` |
| `GET /health` | Internal (Docker healthcheck) | HTTP `:3000` | `< 100 ms` | N/A |

### 3.2 Ingress Mode & Env Contract

- **`.env.preprod.example`:**
  - Document `BOT_MODE=polling` (with comment explaining `BOT_MODE=webhook` requires Cloudflare Tunnel path rule `/webhook/tg -> http://bot:3000`, keeping `/webhook/checkout`, `/webhook/settlement-matching`, `/webhook/cancel-order` on `http://n8n:5678`).
- **`bot/src/index.ts` & `bot/src/server.ts`:**
  - Read `BOT_MODE` (`"webhook" | "polling"`, defaulting to `"webhook"` when `TELEGRAM_WEBHOOK_URL` is non-empty and `BOT_MODE` is unset, or `"polling"` when `BOT_MODE=polling`).
  - In `polling` mode: call `await bot.api.deleteWebhook({ drop_pending_updates: false })`, keep `Bun.serve` listening on `config.port` for `/health`, and start `bot.start({ onStart: ... })` with `idemp:tg:{update_id}` deduplication.
  - In `webhook` mode: register `TELEGRAM_WEBHOOK_URL` with `secret_token` and serve `POST /webhook/tg` via `createWebhookHandler`.
  - Expose `mode` (`"polling" | "webhook"`) in `GET /health` JSON response (`{ ok: true, service: "rkb-bot", mode }`) for observability.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Boot: loadBotConfig + BOT_MODE
    Boot --> PollingMode: BOT_MODE == "polling"
    Boot --> WebhookMode: BOT_MODE == "webhook"
    PollingMode --> ActiveServing: deleteWebhook + Bun.serve(/health) + bot.start()
    WebhookMode --> ActiveServing: registerWebhook + Bun.serve(/webhook/tg, /health)
    ActiveServing --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Boot -> PollingMode` | `START_POLLING` | `BOT_MODE === "polling"` | `ActiveServing` | `deleteWebhook()`, `/health` up, `bot.start()` |
| `Boot -> WebhookMode` | `START_WEBHOOK` | `BOT_MODE === "webhook"` & URL set | `ActiveServing` | `setWebhook()`, `POST /webhook/tg` active |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-042-bot-ingress-mode.json",
  "title": "BotHealthResponse",
  "type": "object",
  "properties": {
    "ok": { "type": "boolean", "const": true },
    "service": { "type": "string", "const": "rkb-bot" },
    "mode": { "type": "string", "enum": ["polling", "webhook"] }
  },
  "required": ["ok", "service", "mode"],
  "unevaluatedProperties": false
}
```

```typescript
export type BotIngressMode = "polling" | "webhook";

export interface BotHealthResponse {
  readonly ok: true;
  readonly service: "rkb-bot";
  readonly mode: BotIngressMode;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `bot.start()` (`polling`) | Stale Telegram webhook active | `409 Conflict` / zero updates | Telegram API error | Call `deleteWebhook({ drop_pending_updates: false })` before `bot.start()` |
| `POST /webhook/tg` (`webhook`) | Tunnel points `/webhook/tg` to `n8n` | `bot` receives 0 traffic | `GET /health` + `rkb-bot-preprod` logs | Default preprod to `BOT_MODE=polling` unless tunnel path `/webhook/tg -> bot:3000` is configured |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_BOT_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no update dispatched | Verify `X-Telegram-Bot-Api-Secret-Token` |
| `RKB_BOT_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; fails closed before `handleUpdate` | Retry webhook delivery |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Bot API | Signed `POST /webhook/tg` or authenticated `getUpdates` | Unauthenticated webhook spoofing |
| `TZ_EDGE -> n8n` | `rkb-bot-preprod` | `POST /webhook/checkout`, `/cancel-order` with `X-Internal-Secret` | Direct Redis stock/paycode mutation |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `/webhook/tg` request | `timingSafeEqual` on `X-Telegram-Bot-Api-Secret-Token` | `L1` `webhook.test.ts` |
| **Tampering** | Duplicate update replay | `acquireUpdateIdempotency` (`NX EX 900`) | `L1` / `L3` `webhook.test.ts` |
| **Repudiation** | Silent mode mismatch | `GET /health` reports active `mode` | `L3` `server.ts` test |
| **Info Disclosure** | Secret token in startup logs | Never log `telegramBotToken` or `telegramWebhookSecret` | `L0` lint/security |
| **Denial of Service** | `409 Conflict` polling vs webhook race | `deleteWebhook` before `bot.start()` | `L3` `index.ts` / `tg-mock` |
| **Elevation of Privilege** | Bot mutating `n8n` settlement state | Delegates `/webhook/checkout` & `/cancel-order` via `X-Internal-Secret` | `L2` `routing.test.ts` |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L1` | `createWebhookHandler` `/health` `mode` & `/webhook/tg` auth | `bun test bot/tests/` | `tdd/cli.ts verify --layer L1` |
| `L3` | `tg-mock` (`127.0.0.1:8081`) dual-mode `webhook` / `polling` parity | `bun test bot/tests/` | `tdd/cli.ts verify --layer L3` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `bot` MUST support `BOT_MODE=polling` (calling `deleteWebhook` + `bot.start()` while serving `/health`) and `BOT_MODE=webhook` (serving `POST /webhook/tg`). | `L3` `bot/tests/` | `RKB-007` |
| **INV-02** | `.env.preprod.example` MUST configure `BOT_MODE` and document decoupling from `n8n` `/webhook/*` routes. | `L0` config review | `RKB-007` |
