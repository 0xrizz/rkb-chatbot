---
id: TECH-050
title: "EC2 VPS Hardening, Automated Backups, Admin Alerting, and Smoke Gate"
category: technical-spec
status: accepted
domain: "prod-runtime"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-003"]
supersedes: []
---

# TECH-050: EC2 VPS Hardening, Automated Backups, Admin Alerting, and Smoke Gate

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: AWS EC2 `rkb-chatbot-prod` (`i-024792a0b76ebe9c2`, `ap-southeast-2a`, `c7i-flex.large`, Ubuntu 24.04 LTS, `30 GiB gp3` encrypted `vol-0f7e8405ae5d86f3f`, Elastic IP `15.134.61.50` / `eipalloc-05ab092cc37cdf960`, SG `sg-072e691ff0e19295c` with `TCP 22` -> `182.8.98.83/32`, termination protection ON, IMDSv2 `required`) host hardening, daily compressed local backup + 7-day retention (`scripts/prod-backup.sh`), Telegram `ADMIN_CHAT_ID` alerting, weekly AWS EBS snapshot policy, and non-destructive production smoke gate (`scripts/prod-smoke.sh` + L4 evaluator), originating from `ISS-003`.
  - Constraint classification: **Greenfield + One-Way Door** (`scripts/**`).
- **Explicit Non-Goals (with Rationale):**
  - **Prometheus / Grafana Stack:** Deploying heavy observability containers on the `4 GiB` RAM VPS is excluded — *Rationale:* Preserves memory headroom for `redis`, `hermes`, `n8n`, `bot`, and `cloudflared`.
  - **Destructive Load Testing in Production:** Running `k6` write-heavy checkout bursts against live production Google Sheets is excluded — *Rationale:* Smoke gate must be non-destructive (`0` order mutations).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Operator / External"]
        ADMIN["Admin Operator (SSH IPv4 /32 only)"]
        TG_ADMIN["Telegram ADMIN_CHAT_ID"]
        EBS["AWS EBS Snapshot (Weekly)"]
    end

    subgraph TZ_EDGE["Trust Zone: EC2 Host (Ubuntu 24.04 LTS)"]
        UFW["ufw (SSH 22 only; 80/443 closed) + 4 GB /swapfile"]
        CRON["Daily Backup Cron (02:00 UTC, 7-day retention)"]
        SMOKE["Production Smoke Gate (Non-Destructive)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: Docker Volumes & Runtime"]
        VOLS["Redis AOF + n8n SQLite + Hermes SessionDB"]
        BACKUPS["/opt/rkb/backups/*.tar.gz (0600)"]
    end

    ADMIN -->|"SSH Key + IPv4 /32"| UFW
    CRON -->|"Archive & Prune >7d"| VOLS
    CRON --> BACKUPS
    CRON -->|"On Failure"| TG_ADMIN
    CRON -.->|"Weekly Snapshot"| EBS
    SMOKE -->|"Probe /health + Redis + Workers"| TG_ADMIN
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero unnecessary public attack surface: EC2 Security Group and `ufw` allow SSH (`TCP 22`) from operator IPv4 `/32` only; HTTP `80` and HTTPS `443` remain closed.
  2. Memory & disk resilience on `c7i-flex.large` (`4 GiB` RAM, `30 GiB gp3`): `4 GB` `/swapfile` prevents OOM kills; 7-day local backup rotation prevents disk exhaustion.
  3. Zero-secret alerting: Backup and health failures notify `ADMIN_CHAT_ID` via Telegram Bot API with redacted error summaries.
  4. Non-destructive verification: Smoke gate checks `/health` and read-only invariants without creating test orders or mutating production Google Sheets.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Rely on Docker `restart: unless-stopped` without backups or smoke gate | Zero script effort | Data loss on EBS/SQLite corruption; no failure alerts | **Rejected** — fails durability and observability drivers |
| **Option 1: Host Hardening Runbook + `scripts/prod-backup.sh` + `scripts/prod-smoke.sh`** | Idempotent bash scripts + cron/systemd + Telegram failure alert | Minimal footprint (`0` extra containers); testable on temp dirs | Requires weekly EBS snapshot rule in AWS | **Accepted** — satisfies all 4 drivers |
| **Option 2: Full Monitoring Stack (Prometheus + Alertmanager)** | Add metrics containers to Compose | Rich dashboards | Consumes `> 512 MiB` RAM on `4 GiB` VPS | **Rejected** — excessive memory overhead |

- **Decision Outcome & Consequences:**
  - *Positive:* Predictable recovery posture (daily local 7-day archives + weekly EBS snapshots), immediate admin alerting on backup/health failure, and repeatable post-deploy smoke verification.
  - *Negative / Debt:* Weekly EBS snapshots rely on AWS Data Lifecycle Manager (DLM) or AWS CLI cron configured outside the container stack.
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`scripts/**`). Requires `approved_one_way_doors` on the Stage 4 `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Verify pre-provisioned EC2 state (Elastic IP `15.134.61.50`, SG `sg-072e691ff0e19295c` IPv4 `/32` SSH, `.env.prod` complete except `WF02..WF07_WORKFLOW_ID`), then apply EC2 host OS hardening (`4 GB` `/swapfile`, `ufw`, Docker Engine + Compose, `/opt/rkb/secrets/google-sa-prod.json` `0600` inside `0700` dir).
  2. Implement `scripts/prod-backup.sh` (supporting configurable `BACKUP_DIR` and `RETENTION_DAYS=7` for deterministic unit testing) + cron/systemd unit.
  3. Implement `scripts/prod-smoke.sh` (non-destructive `/health`, Redis `noeviction` + AOF, and Worker `/health` probes).
- **Rollback Path:**
  - Disable cron/systemd timer and `git restore scripts/prod-backup.sh scripts/prod-smoke.sh`.

### 2.2 [One-Way Door] Human Approval & Blast Radius

> [!IMPORTANT]
> **`[One-Way Door]` Approval Required:** This dossier governs `scripts/prod-backup.sh` and `scripts/prod-smoke.sh` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT start until a human reviewer records `approved_one_way_doors` on the active `ExecutionLease`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `scripts/prod-backup.sh` | Host Cron (`sudo` / root crontab) | Local Shell (`0600` archives; requires `sudo`/root because `/var/lib/docker/volumes/rkb-prod_*` is root-owned) | `< 60 s` | `rkb-backup-{YYYYMMDD}` |
| `Telegram sendMessage` | Outbound Alert | HTTPS + `TELEGRAM_BOT_TOKEN` -> `ADMIN_CHAT_ID` | `< 5 s` | `alert-{timestamp}` |
| `scripts/prod-smoke.sh` | Evaluator CLI | HTTP + Redis `PING`/`CONFIG GET` | `< 15 s` | Read-only probes |

### 3.2 Backup & Smoke Contracts

- **Backup Sources:**
  1. Redis AOF (`appendonlydir` / `dump` volume)
  2. n8n SQLite & encryption metadata (`/home/node/.n8n` volume)
  3. Hermes `SessionDB` (`rkb_memory.db` volume)
- **Retention & Permissions:** Compressed `.tar.gz` archives stored with `chmod 0600`; files older than `7` days pruned after successful archive creation.
- **Smoke Gate Probes (Read-Only):**
  - `GET https://bot.rkb-chatbot-hobby.my.id/health` -> HTTP `200`
  - `hermes` container `/health` -> HTTP `200`
  - `rkb-redis` `CONFIG GET maxmemory-policy` -> `noeviction` and `CONFIG GET appendonly` -> `yes`
  - `qris.rkb-chatbot-hobby.my.id` & `pdf.rkb-chatbot-hobby.my.id` reachability (fail-closed `401`/`403` on unauthenticated probe or `200` on `/health`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Archiving: Backup Triggered
    Archiving --> Archived: Tar/Gzip Succeeded
    Archiving --> Alerted: Archive Failed
    Archived --> Pruned: Old (>7d) Archives Removed
    Pruned --> [*]
    Alerted --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Archiving` | `BACKUP_START` | Target volumes readable | `Archiving` | Create `.tar.gz` with `0600` |
| `Archiving -> Archived` | `ARCHIVE_OK` | Non-empty compressed archive verified | `Archived` | Record archive size & path |
| `Archiving -> Alerted` | `ARCHIVE_FAILED` | Non-zero exit code | `Alerted` | Send redacted alert to `ADMIN_CHAT_ID` |
| `Archived -> Pruned` | `PRUNE_OLD` | `mtime > 7 days` | `Pruned` | Delete expired archives |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-050-ops-gate.json",
  "title": "ProdBackupAndSmokeReport",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^OPS_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "status": { "type": "string", "enum": ["passed", "failed"] },
    "backupArchivePath": { "type": "string", "minLength": 1 },
    "prunedCount": { "type": "integer", "minimum": 0 },
    "smokeChecksPassed": { "type": "boolean" },
    "alertDispatched": { "type": "boolean" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["status", "prunedCount", "smokeChecksPassed", "alertDispatched"],
  "unevaluatedProperties": false
}
```

```typescript
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `OPS_${string}`;
  readonly traceId: string;
}

export interface ProdBackupAndSmokeReport {
  readonly status: "passed" | "failed";
  readonly backupArchivePath?: string;
  readonly prunedCount: number;
  readonly smokeChecksPassed: boolean;
  readonly alertDispatched: boolean;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Backup Script | Disk full or missing volume | Backup aborts | Non-zero exit code | Do NOT prune existing 7-day archives on failure; alert `ADMIN_CHAT_ID` |
| Alert Dispatch | Telegram API unreachable | Admin alert missed | `curl` non-200 | Log failure locally to stderr/syslog; return non-zero |
| Smoke Gate | Service unhealthy or Redis `volatile-*` | Cutover unsafe | Probe fails | Exit non-zero; block cutover sign-off |

### 4.2 Deterministic Error-Code Matrix

| Code | Exit / HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `OPS_BACKUP_FAILED` | `1` / `500` | Yes | Existing archives preserved | Inspect disk space and volume permissions |
| `OPS_SMOKE_FAILED` | `1` / `503` | Yes | Read-only; zero state mutated | Inspect failing container healthcheck |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Admin SSH | TCP 22 from IPv4 `/32` with `.pem` key | Inbound HTTP `80` / HTTPS `443` |
| `TZ_EDGE -> TZ_INTERNAL` | Backup Cron | Read volumes, write `0600` archives | Exposing backups over HTTP |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized SSH brute-force | IPv4 `/32` Security Group + `ufw` + key-only auth | Host hardening checklist |
| **Tampering** | Corrupted backup overwrites good retention | Prune only after `tar` exits `0` | `scripts/prod-backup.sh` test |
| **Repudiation** | Silent backup failure | Explicit `ADMIN_CHAT_ID` alert on error | `scripts/prod-backup.sh` test |
| **Info Disclosure** | World-readable backup containing `.n8n` creds | `umask 077` / `chmod 0600` on archives | `scripts/prod-backup.sh` test |
| **Denial of Service** | Unbounded backups fill `30 GiB` EBS | 7-day retention pruning | `scripts/prod-backup.sh` test |
| **Elevation of Privilege** | IMDSv1 SSRF credential theft | `IMDSv2 only` enforced on EC2 | EC2 launch metadata check |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Shellcheck / shfmt lint on `scripts/prod-*.sh` | `lint:code` | `tdd/cli.ts verify --layer L0` |
| `L1` | Backup archive, 7-day pruning & alert payload tests | Bun test with temp dirs | `tdd/cli.ts verify --layer L1` |
| `L4` | Non-destructive production smoke gate | `tests/e2e/**` (`architect` / `planner`) | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-050-01** | `scripts/prod-backup.sh` MUST archive Redis, n8n, and Hermes data with `0600` permissions, prune archives older than 7 days only after success, and alert `ADMIN_CHAT_ID` on failure. | `L0` `shellcheck` + `L1` temp-dir test | `ISS-003` |
| **INV-050-02** | `scripts/prod-smoke.sh` MUST execute read-only health and Redis `noeviction`/AOF probes without mutating production order state. | `L0` `shellcheck` + `L4` smoke gate | `ISS-003` |
| **INV-050-03** | EC2 VPS hardening MUST keep ports `80`/`443` closed, restrict SSH `22` to operator IPv4 `/32`, enable `4 GB` `/swapfile` + `ufw`, and enforce IMDSv2. | Host runbook + pre-cutover verification | `ISS-003` |
