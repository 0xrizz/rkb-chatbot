# Deployment Topology

`rkb-chatbot` supports two Docker Compose topologies (**Local Dev** and **Pre-Production / VPS**) paired with **Cloudflare Workers** at the edge.

---

## 1. Local Development (`docker-compose.dev.yml`)

Used for fast `L3`/`L4` local testing with `tg-mock` instead of real Telegram servers.

<img src="../assets/diagrams/deploy-local-dev.svg" alt="Deploy Local DEV" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart LR
    subgraph Host["Developer Workstation (127.0.0.1)"]
        Tests["bun test / pytest / test-redis-lua.sh"]
        Router["9router (:20128)"]
        Miniflare["Miniflare V8 (:8787)"]
        RedisTest["Ephemeral Redis (:16379)"]
    end

    subgraph DevCompose["docker-compose.dev.yml"]
        TGMock["tg-mock (127.0.0.1:8081)"]
        RedisDev["redis (127.0.0.1:6379, noeviction)"]
        HermesDev["hermes (1024M, rkb_internal:8642)"]
    end

    Tests --> TGMock
    Tests --> RedisTest
    Tests --> Miniflare
    HermesDev --> RedisDev
    HermesDev -->|"host.docker.internal:20128"| Router
```

</details>

---

## 2. Pre-Production & Production VPS (`docker-compose.preprod.yml` + Cloudflare)

Zero inbound ports are exposed on the host (`ufw` drops `80`, `443`, `5678`, `6379`, `8642`). All public traffic enters via `cloudflared` outbound QUIC (`UDP/7844`) and traverses `rkb_internal` (`172.28.10.0/24`, `internal: true`).

<img src="../assets/diagrams/deploy-preprod-edge.svg" alt="Deploy Preprod Edge" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph Public["Public Internet"]
        TG["Telegram Bot API"]
        MD["MacroDroid POS"]
        GSheets["Google Sheets API"]
        SMTP["Resend SMTP"]
        Router["9router (Pre-Prod) / ClassAI (Prod)"]
    end

    subgraph CF["Cloudflare Edge"]
        TunnelEdge["Cloudflare Zero Trust Edge"]
        WQRIS["rkb-qris-worker(-preprod)"]
        WPDF["rkb-pdf-worker(-preprod)"]
    end

    subgraph Host["Linux Host / VPS (ufw: 0 Inbound Ports)"]
        subgraph RKBInternal["rkb_internal (172.28.10.0/24, internal: true)"]
            CF["rkb-cloudflared-preprod (128M)"]
            N8N["rkb-n8n-preprod (1024M, :5678)"]
            Hermes["rkb-hermes-preprod (1024M, :8642)"]
            Redis["rkb-redis-preprod (128M, :6379)<br/>--appendonly yes --maxmemory-policy noeviction"]
        end

        subgraph Volumes["Named Docker Volumes & RO Secrets"]
            VRedis[("rkb_preprod_redis_data")]
            VHermes[("rkb_preprod_hermes_data<br/>(rkb_memory.db)")]
            VN8N[("rkb_preprod_n8n_data")]
            GSA["google-sa.json (:ro)"]
        end
    end

    TG -->|"HTTPS"| TunnelEdge
    MD -->|"HTTPS"| TunnelEdge
    TunnelEdge <-->|"QUIC UDP/7844"| CF
    CF -->|"http://n8n:5678"| N8N
    N8N <--> Redis
    N8N --> Hermes
    Hermes <--> Redis

    N8N -->|"rkb_preprod_egress"| WQRIS
    N8N -->|"rkb_preprod_egress"| WPDF
    N8N -->|"rkb_preprod_egress"| GSheets
    N8N -->|"rkb_preprod_egress"| SMTP
    Hermes -->|"host.docker.internal / egress"| Router

    Redis --- VRedis
    Hermes --- VHermes
    N8N --- VN8N
    N8N -.-> GSA
```

</details>
