# Deployment Topology

`rkb-chatbot` supports three Docker Compose topologies (**Local Dev**, **Pre-Production / VPS**, and **Production Target**) paired with **Cloudflare Workers** at the edge.

---

## 1. Local Development (`docker-compose.dev.yml`)

Used for fast `L3`/`L4` local testing with `tg-mock` instead of real Telegram servers.

<img src="../assets/diagrams/deploy-local-dev.svg" alt="Deploy Local DEV" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Host["Developer Workstation (127.0.0.1)"]
        Tests["bun test / pytest<br/>& Lua"]
        Router["9router (:20128)"]
        Miniflare["Miniflare V8 (:8787)"]
        RedisTest["Ephemeral Redis (:16379)"]
    end

    subgraph DevCompose["docker-compose.dev.yml"]
        TGMock["tg-mock (:8081)"]
        RedisDev["redis (:6379, noeviction)"]
        HermesDev["hermes (rkb_internal:8642)"]:::focal
    end

    Tests --> TGMock
    Tests --> RedisTest
    Tests --> Miniflare
    HermesDev --> RedisDev
    HermesDev -->|"host:20128"| Router

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Local Dev Services

| Service / Process | Location / Port | Memory Limit | Purpose |
| :--- | :--- | :--- | :--- |
| `bun test` / `pytest` / Lua | Host (`127.0.0.1`) | — | Unit, contract, and `L3`/`L4` test runners |
| `9router` | Host (`127.0.0.1:20128`) | — | Local OpenAI-compatible LLM router |
| `Miniflare` | Host (`127.0.0.1:8787`) | — | Local Cloudflare Workers V8 isolate runtime |
| `Ephemeral Redis` | Host (`127.0.0.1:16379`) | — | Transient Redis instance for `L3` Lua tests |
| `rkb-tg-mock-dev` | Container (`127.0.0.1:8081`) | `128M` | Telegram Bot API local mock server |
| `rkb-redis-dev` | Container (`127.0.0.1:6379`) | `128M` | Dev Redis 7.2 (`noeviction`, AOF enabled) |
| `rkb-hermes-dev` | Container (`rkb_internal:8642`) | `1024M` | Locked-down cognitive co-processor (`ADR-0003`) |

---

## 2. Pre-Production (`docker-compose.preprod.yml` + Staging Workers)

Zero inbound ports are exposed on the host (`ufw` drops `80`, `443`, `5678`, `6379`, `8642`). All public traffic enters via `cloudflared` outbound QUIC (`UDP/7844`) and traverses `rkb_internal` (`172.28.10.0/24`, `internal: true`).

### 2.1 Network & Ingress Topology

<img src="../assets/diagrams/deploy-preprod-network.svg" alt="Deploy Preprod Network" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Public["Public Internet"]
        TG["Telegram Bot API"]
        MD["MacroDroid POS"]
        Router["9router (:20128)"]
        GSheets["Google Sheets API"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        TunnelEdge["Zero Trust Edge"]
        Workers["Workers (preprod)<br/>qris & pdf"]
    end

    subgraph Internal["rkb_internal"]
        CF["rkb-cloudflared"]
        N8N["rkb-n8n (:5678)"]:::focal
        Hermes["rkb-hermes (:8642)"]:::focal
    end

    TG -->|"HTTPS"| TunnelEdge
    MD -->|"HTTPS"| TunnelEdge
    TunnelEdge <-->|"QUIC 7844"| CF
    CF -->|"http://n8n"| N8N
    N8N -->|"Chat API"| Hermes
    N8N -->|"HTTPS"| Workers
    N8N <-->|"HTTPS"| GSheets
    Hermes -->|"host:20128"| Router

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### 2.2 Container & Volume Layout

<img src="../assets/diagrams/deploy-preprod-containers.svg" alt="Deploy Preprod Containers" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Containers["Pre-Prod Containers"]
        CF["rkb-cloudflared"]
        N8N["rkb-n8n (:5678)"]:::focal
        Hermes["rkb-hermes (:8642)"]:::focal
        Redis["rkb-redis (:6379, AOF)"]
    end

    subgraph Volumes["Named Volumes & RO Secrets"]
        VRedis[("rkb_preprod_redis_data")]
        VHermes[("rkb_preprod_hermes_data<br/>(rkb_memory.db)")]
        VN8N[("rkb_preprod_n8n_data")]
        GSA["google-sa.json (:ro)"]
    end

    CF -->|"rkb_internal"| N8N
    N8N -->|"rkb_internal"| Hermes
    N8N <-->|"rkb_internal"| Redis
    Hermes <-->|"rkb_internal"| Redis

    Redis ---|"/data"| VRedis
    Hermes ---|"/opt/data"| VHermes
    N8N ---|"/home/.n8n"| VN8N
    N8N -.->|":ro secret"| GSA

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

### Pre-Prod Resource & Volume Matrix

| Resource | Image / Mount | Limits | Networks | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `rkb-cloudflared-preprod` | `cloudflare/cloudflared:2026.11.0` | `0.50 CPU / 128M` | `rkb_internal`, `rkb_preprod_egress` | Outbound QUIC tunnel (`0` inbound ports) |
| `rkb-n8n-preprod` | `n8nio/n8n:latest` | `1.00 CPU / 1024M` | `rkb_internal`, `rkb_preprod_egress` | Gateway-Master & `WF-01`..`WF-08` |
| `rkb-hermes-preprod` | `./hermes/Dockerfile` | `1.00 CPU / 1024M` | `rkb_internal`, `rkb_preprod_egress` | Cognitive co-processor (`:8642`) |
| `rkb-redis-preprod` | `redis:7.2-alpine` | `0.50 CPU / 128M` | `rkb_internal` only | AOF + `noeviction` state & locks |
| `rkb_preprod_redis_data` | `/data` | — | — | Persistent Redis AOF volume |
| `rkb_preprod_hermes_data` | `/opt/data/memory` | — | — | `rkb_memory.db` (SQLite FTS5) |
| `rkb_preprod_n8n_data` | `/home/node/.n8n` | — | — | n8n workflows & credentials |
| `google-sa-staging.json` | `/run/secrets/google-sa.json:ro` | — | — | Read-only Google Sheets SA key |

---

## 3. Production Target (`docker-compose.prod.yml`)

Production Target runs `docker-compose.prod.yml` on the VPS behind Cloudflare Zero Trust (`cloudflared` outbound QUIC `UDP/7844`) with `ClassAI` LLM routing and production Cloudflare Workers (`rkb-qris-worker`, `rkb-pdf-worker`, and `rkb-email-ingest-worker` for EOD audit).

<img src="../assets/diagrams/deploy-prod-topology.svg" alt="Deploy Prod Topology" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Public["Public & External"]
        Clients["Telegram &<br/>MacroDroid POS"]
        ClassAI["ClassAI Router"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        Tunnel["cloudflared<br/>(QUIC 7844)"]
        WQRIS["rkb-qris-worker"]
        WPDF["rkb-pdf-worker"]
        WEmail["email-ingest<br/>(EOD Audit)"]
    end

    subgraph VPS["Production VPS"]
        N8N["rkb-n8n (:5678)"]:::focal
        Hermes["rkb-hermes (:8642)"]:::focal
        Redis["rkb-redis (:6379)"]
    end

    Clients -->|"HTTPS"| Tunnel
    Tunnel -->|"http://n8n"| N8N
    N8N <-->|"Redlock/Lua"| Redis
    N8N -->|"Chat API"| Hermes
    Hermes -->|"OpenAI Wire"| ClassAI
    N8N -->|"Tag 01/54/63"| WQRIS
    N8N -->|"pdf-lib A4"| WPDF
    WEmail -->|"EOD POST"| N8N

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

| Dimension | Pre-Production | Production Target |
| :--- | :--- | :--- |
| **LLM Router** | `9router` (`host.docker.internal:20128/v1`) | `ClassAI Router` (`router.classai.id/v1`) |
| **Workers** | Staging `rkb-qris-worker`, `rkb-pdf-worker` | Prod `rkb-qris-worker`, `rkb-pdf-worker`, `rkb-email-ingest-worker` (EOD audit) |
| **Egress** | Google Sheets (staging) + Resend SMTP | Google Sheets (prod SSOT) + Resend SMTP (DKIM/SPF) |
