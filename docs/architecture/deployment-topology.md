# Deployment Topology

`rkb-chatbot` supports three active Docker Compose topologies (**Local Dev**, **Pre-Production / VPS**, and **Production**), paired with **Cloudflare Workers** at the edge.

---

## 1. Local Development (`docker-compose.dev.yml`)

Used for fast `L3`/`L4` local testing with `tg-mock` instead of real Telegram servers. `rkb-bot-dev` (`:3000`) runs alongside `rkb-hermes-dev` (`:8642`), `rkb-redis-dev` (`:6379`), and `rkb-tg-mock-dev` (`:8081`).

<img src="../assets/diagrams/deploy-local-dev.svg" alt="Deploy Local DEV" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/deploy-local-dev.json`_

```mermaid
flowchart LR
    subgraph Host["Developer Workstation (127.0.0.1)"]
        Tests["bun test / pytest<br/>& Lua"]
        Router["9router (:20128)"]
        Miniflare["Miniflare V8 (:8787)"]
        RedisTest["Ephemeral Redis (:16379)"]
    end

    subgraph DevCompose["docker-compose.dev.yml"]
        TGMock["rkb-tg-mock-dev (:8081)"]
        BotDev["rkb-bot-dev (:3000)"]:::focal
        RedisDev["rkb-redis-dev (:6379)"]
        HermesDev["rkb-hermes-dev (:8642)"]:::focal
    end

    Tests --> TGMock
    Tests --> RedisTest
    Tests --> Miniflare
    BotDev --> TGMock
    BotDev --> RedisDev
    BotDev --> HermesDev
    HermesDev --> RedisDev
    HermesDev -->|"host:20128"| Router

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Local Dev Services

| Service / Process | Location / Port | Memory Limit | Purpose |
| :--- | :--- | :---: | :--- |
| `bun test` / `pytest` / Lua | Host (`127.0.0.1`) | — | Unit, contract, and `L3`/`L4` test runners |
| `9router` | Host (`127.0.0.1:20128`) | — | Local OpenAI-compatible LLM router (`ROUTER_MODEL`) |
| `Miniflare` | Host (`127.0.0.1:8787`) | — | Local Cloudflare Workers V8 isolate runtime |
| `Ephemeral Redis` | Host (`127.0.0.1:16379`) | — | Transient Redis instance for `L3` Lua tests |
| `rkb-tg-mock-dev` | Container (`127.0.0.1:8081`) | `128M` | Telegram Bot API local mock server |
| `rkb-redis-dev` | Container (`127.0.0.1:6379`) | `128M` | Dev Redis 7.2 (`noeviction`, AOF enabled) |
| `rkb-hermes-dev` | Container (`rkb_internal:8642`) | `1024M` | Locked-down cognitive co-processor (`ADR-0003`) |
| `rkb-bot-dev` | Container (`rkb_dev_net` + `rkb_internal:3000`) | `256M` | Telegram bot gateway (`grammY` + `Bun`) |

---

## 2. Pre-Production (`docker-compose.preprod.yml` + Staging Workers)

Managed via `./scripts/preprod.sh` (`mise run preprod:*`), with live `UF1`–`UF6` verification driven by `scripts/qa-live/` (`QA_LIVE_RUN=1`). Zero inbound ports are exposed on the host (`ufw` drops `80`, `443`, `5678`, `6379`, `8642`). Public traffic enters via `cloudflared` outbound QUIC (`UDP/7844`) over `rkb_internal` (`172.28.10.0/24`, `internal: true`).

### 2.1 Network & Ingress Topology

<img src="../assets/diagrams/deploy-preprod-network.svg" alt="Deploy Preprod Network" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/deploy-preprod-network.json`_

```mermaid
flowchart LR
    subgraph Public["Public Internet"]
        TG["Telegram Bot API"]
        MD["MacroDroid POS"]
        QALive["scripts/qa-live/<br/>QA_LIVE_RUN=1"]
        Router["9router (:20128)"]
        GSheets["Google Sheets API"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        TunnelEdge["Zero Trust Edge"]
        Workers["Workers (preprod)<br/>qris, pdf & email-ingest"]
    end

    subgraph Internal["rkb_internal"]
        CF["rkb-cloudflared-preprod"]
        Bot["rkb-bot-preprod (:3000)"]:::focal
        N8N["rkb-n8n-preprod (:5678)"]:::focal
        Hermes["rkb-hermes-preprod (:8642)"]
    end

    TG -->|"HTTPS / Polling"| TunnelEdge
    QALive -.->|"MTProto + Settle"| TG
    MD -->|"HTTPS"| TunnelEdge
    TunnelEdge <-->|"QUIC 7844"| CF
    CF -->|"http://bot:3000"| Bot
    CF -->|"http://n8n:5678"| N8N
    Bot <-->|"Bot API"| TG
    Bot -->|"Chat API 90s"| Hermes
    Bot -->|"Checkout/Cancel"| N8N
    N8N -->|"HTTPS"| Workers
    Workers -.->|"EOD Settle"| N8N
    N8N <-->|"HTTPS"| GSheets
    Hermes -->|"host:20128"| Router

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### 2.2 Container & Volume Layout

<img src="../assets/diagrams/deploy-preprod-containers.svg" alt="Deploy Preprod Containers" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/deploy-preprod-containers.json`_

```mermaid
flowchart LR
    subgraph Containers["Pre-Prod Containers"]
        CF["rkb-cloudflared-preprod"]
        Bot["rkb-bot-preprod (:3000)"]:::focal
        N8N["rkb-n8n-preprod (:5678)<br/>3.6.8 external runners"]:::focal
        N8NRunners["rkb-n8n-runners-preprod (:5680)"]
        Hermes["rkb-hermes-preprod (:8642)"]
        Redis["rkb-redis-preprod (:6379, AOF)"]
    end

    subgraph Volumes["Named Volumes & RO Secrets"]
        VRedis[("rkb_preprod_redis_data")]
        VHermes[("rkb_preprod_hermes_data<br/>(rkb_memory.db)")]
        VN8N[("rkb_preprod_n8n_data")]
        GSA["google-sa-staging.json (:ro)"]
    end

    CF -->|"rkb_internal"| Bot
    CF -->|"rkb_internal"| N8N
    Bot -->|"rkb_internal"| Hermes
    Bot -->|"rkb_internal"| N8N
    Bot <-->|"rkb_internal"| Redis
    N8N <-->|"rkb_internal"| N8NRunners
    N8N -->|"rkb_internal"| Hermes
    N8N <-->|"rkb_internal"| Redis
    Hermes <-->|"rkb_internal"| Redis

    Redis ---|"/data"| VRedis
    Hermes ---|"/opt/data/memory"| VHermes
    N8N ---|"/home/node/.n8n"| VN8N
    N8N -.->|":ro secret"| GSA

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Pre-Prod Resource & Volume Matrix

| Resource | Image / Mount | Limits | Networks | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `rkb-cloudflared-preprod` | `cloudflare/cloudflared:2026.11.0` | `0.50 CPU / 128M` | `rkb_internal`, `rkb_preprod_egress` | Outbound QUIC tunnel (`0` inbound ports) |
| `rkb-bot-preprod` | `./bot/Dockerfile` | `0.50 CPU / 256M` | `rkb_internal`, `rkb_preprod_egress` | Telegram ingress gateway (`:3000`, `BOT_MODE=polling\|webhook`) |
| `rkb-n8n-preprod` | `n8nio/n8n:3.6.8` | `1.00 CPU / 1024M` | `rkb_internal`, `rkb_preprod_egress` | Orchestrator (`WF-01`..`WF-08`, `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_RUNNERS_AUTH_TOKEN`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, `N8N_RUNNERS_MAX_CONCURRENCY=5`) |
| `rkb-n8n-runners-preprod` | `n8nio/runners:3.6.8` | `0.50 CPU / 512M` | `rkb_internal` only | External JS + Python Task Runner sidecar (`:5680/healthz`, `n8n/n8n-task-runners.json`) |
| `rkb-hermes-preprod` | `./hermes/Dockerfile` | `1.00 CPU / 1024M` | `rkb_internal`, `rkb_preprod_egress` | Cognitive co-processor (`:8642`) |
| `rkb-redis-preprod` | `redis:7.2-alpine` | `0.50 CPU / 128M` | `rkb_internal` only | AOF + `noeviction` state, `cb:state:hermes` & locks |
| `rkb_preprod_redis_data` | `/data` | — | — | Persistent Redis AOF volume |
| `rkb_preprod_hermes_data` | `/opt/data/memory` | — | — | `rkb_memory.db` (SQLite FTS5) |
| `rkb_preprod_n8n_data` | `/home/node/.n8n` | — | — | n8n workflows & credentials |
| `google-sa-staging.json` | `/run/secrets/google-sa.json:ro` | — | — | Read-only Google Sheets SA key |

---

## 3. Production (`docker-compose.prod.yml`)

Production mirrors the 6-service pre-production topology (`bot`, `n8n`, `n8n-runners`, `hermes`, `redis`, `cloudflared`; `n8nio/n8n:3.6.8` with `--max-old-space-size=1024` and `EXECUTIONS_DATA_SAVE_ON_ERROR=all`, plus `rkb-n8n-runners-prod` on `n8nio/runners:3.6.8`, `0.50 CPU / 512M`, `:5680/healthz`) on the hardened production VPS behind Cloudflare Zero Trust (`cloudflared` outbound QUIC `UDP/7844`) with `ClassAI` LLM routing, committed [`docker-compose.prod.yml`](../../docker-compose.prod.yml), [`scripts/prod.sh`](../../scripts/prod.sh), [`scripts/prod-backup.sh`](../../scripts/prod-backup.sh), and [`scripts/prod-smoke.sh`](../../scripts/prod-smoke.sh) (governed by [`prod-runtime`](../specs/prod-runtime/spec.md)), and production Cloudflare Workers (`workers_dev: false`, custom domains `qris.rkb-chatbot-hobby.my.id` and `pdf.rkb-chatbot-hobby.my.id`).

<img src="../assets/diagrams/deploy-prod-topology.svg" alt="Deploy Prod Topology" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/deploy-prod-topology.json`_

```mermaid
flowchart LR
    subgraph Public["Public & External"]
        Clients["Telegram &<br/>MacroDroid POS"]
        ClassAI["ClassAI Router"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        Tunnel["cloudflared<br/>(QUIC 7844)"]
        WQRIS["rkb-qris-worker"]
        WPDF["rkb-pdf-worker"]
        WEmail["rkb-email-ingest-worker<br/>(EOD Audit)"]
    end

    subgraph VPS["Production VPS"]
        Bot["rkb-bot (:3000)"]:::focal
        N8N["rkb-n8n (:5678)<br/>3.6.8"]:::focal
        N8NRunners["rkb-n8n-runners (:5680)"]
        Hermes["rkb-hermes (:8642)"]
        Redis["rkb-redis (:6379)"]
    end

    Clients -->|"HTTPS"| Tunnel
    Tunnel -->|"http://bot:3000"| Bot
    Tunnel -->|"http://n8n:5678"| N8N
    Bot <-->|"Redlock/CB"| Redis
    Bot -->|"Chat API 90s"| Hermes
    Bot -->|"Checkout/Cancel"| N8N
    N8N <-->|"External Runners"| N8NRunners
    N8N <-->|"Redlock/Lua"| Redis
    N8N -->|"Outreach API"| Hermes
    Hermes -->|"OpenAI Wire"| ClassAI
    N8N -->|"Tag 01/54/63"| WQRIS
    N8N -->|"pdf-lib A4"| WPDF
    WEmail -->|"EOD POST"| N8N

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

| Dimension | Pre-Production | Production |
| :--- | :--- | :--- |
| **LLM Router** | `9router` (`host.docker.internal:20128/v1`, `ROUTER_MODEL`) | `ClassAI Router` (`router.classai.id/v1`) |
| **Workers** | `rkb-qris-worker-preprod`, `rkb-pdf-worker-preprod`, `rkb-email-ingest-worker-preprod` (`workers_dev: true`) | `rkb-qris-worker` (`qris.rkb-chatbot-hobby.my.id`), `rkb-pdf-worker` (`pdf.rkb-chatbot-hobby.my.id`), `rkb-email-ingest-worker` (`workers_dev: false`) |
| **Operations & QA** | `./scripts/preprod.sh` (`mise run preprod:*`), `scripts/qa-live/` (`QA_LIVE_RUN=1`) | `docker-compose.prod.yml`, `./scripts/prod.sh`, `./scripts/prod-backup.sh`, `./scripts/prod-smoke.sh` |
| **Egress** | Google Sheets (staging) + Resend API (`SMTP_API_URL`) | Google Sheets (prod SSOT) + Resend API (DKIM/SPF) |
