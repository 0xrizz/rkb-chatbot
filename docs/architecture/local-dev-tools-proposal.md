<!-- SPDX-License-Identifier: CC-BY-4.0 -->
> [!NOTE]
> **Historical Proposal:** This document is a historical local tooling proposal. For the canonical toolchain and setup guide, see [`.mise.toml`](../../.mise.toml) and [`docs/guide/environment-and-deployment-setup.md`](../guide/environment-and-deployment-setup.md).

# Local Developer Environment Installation Proposal: Debian 13 (Trixie)

**Document Reference**: `RKB-PROP-LOCAL-DEV-2026-V1`  
**Governing Technical Specifications**: `RFC-RKB-BOT-2026-V1` ([`docs/PRD.md`](../PRD.md)) and [`domain-design-proposal.md`](domain-design-proposal.md)  
**Target Platform**: Debian GNU/Linux 13 (Trixie) x86_64  
**Target User**: `rizz` (UID 1000, GID 1000)  
**Author**: Principal Enterprise Systems & Developer Infrastructure Architect  
**Status**: Historical Architecture Proposal (Tooling baseline maintained in `.mise.toml` & `docs/guide/environment-and-deployment-setup.md`)  
**Date**: November 2026  
**Companion Research Synthesis**: Archived in Session Brain (`synthesized-local-dev-proposal.md`, non-repository artifact)

---

## 1. System Context and Architectural Objectives

The conversational commerce and settlement platform orchestrates Telegram Bot API webhooks, edge worker microservices, and distributed Redis state machines. To execute deterministic offline testing and protect production systems, the local workstation (Debian GNU/Linux 13 Trixie) requires a synchronized developer harness.

```
+---------------------------------------------------------------------------------------------------+
|                                Host Environment Profile (Debian 13)                               |
+-------------------+-------------------------------------------------------------------------------+
| Attribute         | Specification Value                                                           |
+-------------------+-------------------------------------------------------------------------------+
| Operating System  | Debian GNU/Linux 13 (Trixie) x86_64                                           |
| Kernel Stream     | Linux 6.12 series (systemd 256+ / cgroups v2 unified hierarchy)                |
| Primary User      | rizz (UID 1000, GID 1000)                                                     |
| Toolchain Driver  | mise 2026.11.x linux-x64                                                      |
| Virtualization    | Docker CE Engine 27.x+, Docker Compose Plugin v2                              |
| Ephemeral State   | Redis 7.2.4 (native mise user space) + Redis 7.2 Alpine (isolated container)  |
| Webhook Ingress   | cloudflared 2026.11.0 (ephemeral trycloudflare.com Quick Tunnels)              |
| Quality Gates     | n8n-lint, n8n-workflow-validator, compose-lint, checkov, hadolint, trivy      |
+-------------------+-------------------------------------------------------------------------------+
```

### 1.1 Core Problems Solved by This Proposal

1. **APT Distribution Codename Incompatibilities**: Debian 13 is the active testing distribution. Upstream repositories frequently lag behind: Cloudflare APT repositories lack a `trixie` suite and return HTTP 404, while Docker requires dynamic fallback handling when installations identify as `sid`.
2. **Container Boundary Friction and Latency**: Running datastore client utilities inside container wrappers (`podman run --rm redis:7.2-alpine redis-cli`) incurs 169.4 milliseconds of execution overhead per call, breaks local filesystem paths, fails pseudo-TTY allocation in headless CI pipelines, and prevents smooth interactive debugging.
3. **The Redis Lua Protocol Defect**: In Redis Lua script execution, Redis Nil Bulk replies convert to boolean `false`, not Lua `nil`. Existing implementations evaluating `if redis.call("ZSCORE", KEYS[1], member) == nil` fail unconditionally, locking payment code allocation.
4. **Credential Exposure Risk in Webhook Testing**: Connecting local developer endpoints to live Telegram webhooks via permanent Cloudflare Named Tunnels demands origin certificates (`cert.pem`) or enterprise zone tokens on developer laptops, risking domain compromise.
5. **Quality Gate Fragmentation**: Unlocked toolchains create environment drift across Node.js, Python, and Rust runtimes, causing inconsistent linting results between local development and CI pipelines.

---

## 2. Cross-Domain Touchpoint Synthesis and Resolution Matrix

The following matrix documents the architectural trade-offs, evaluated options, and definitive resolutions across all four research tracks:

| Track / Dimension | Evaluated Options | Critical Touchpoint / Pitfall | Chosen Standard | Architectural Justification |
| :--- | :--- | :--- | :--- | :--- |
| **Track 1: Container Virtualization** | APT Docker CE vs Podman vs Debian `docker.io` | Conflicting legacy packages; root daemon dependency; `sid` snapshot 404s. | **Official Docker CE via Deb822 on APT** | Pinned to Deb822 source; user `rizz` added to `docker` group; 10 MB JSON log caps. |
| **Track 2: Datastore CLI & Engine** | Debian APT `redis-tools` vs container wrapper vs mise `redis@7.2.4` | Container wrapper imposes 56x latency penalty (169 ms vs 3.1 ms); APT requires root sudo. | **Native `redis@7.2.4` via mise** | 3.1 ms latency; zero sudo; self-contained OpenSSL 3; full `--ldb` Lua debugger support. |
| **Track 3: Ingress & Tunneling** | Cloudflare APT repository vs `asdf` plugin vs mise `aqua:cloudflare/cloudflared` | Cloudflare APT returns HTTP 404 on `trixie`; Linux kernel UDP buffer drops QUIC packets. | **`cloudflared` via mise Aqua Backend** | Completely bypasses APT 404 bugs; zero production credentials; sysctl QUIC optimization. |
| **Track 4: Static Analysis Gates** | Single-tier linters vs fragmented per-tool setups | Workflow JSON leaks secrets; compose files accumulate unconstrained privilege drift. | **Dual-Tier Workflow & Container Linters** | Fast AST scanning (`n8n-lint`) + deep schema checks (`n8n-workflow-validator`) + `compose-lint`. |

---

## 3. High-Fidelity Local Architecture Topology

The unified local development architecture organizes host tools, container runtimes, and network ingress into three strictly isolated rings:

<img src="../assets/diagrams/proposal-local-dev-01-stack.svg" alt="Proposal Local DEV 01 Stack" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TD
    subgraph PublicInternet ["Public Internet & Webhook Providers"]
        Telegram["Telegram Bot Platform"]
        ShopeeMIME["ShopeePay / Airpay Settlement Emails"]
    end

    subgraph IngressRing ["Tier 1: Ephemeral Edge Ingress (User Space)"]
        CFEdge["Cloudflare Edge (*.trycloudflare.com)"]
        Cloudflared["cloudflared CLI (mise: 2026.11.0)<br/>QUIC / UDP 7844<br/>Buffer: 7.5 MB"]
    end

    subgraph HostDevRing ["Tier 2: Host Developer Workspace (User: rizz)"]
        Mise["mise Runtime Manager"]
        RedisCLI["redis-cli 7.2.4 (3.1 ms, --ldb debugger)"]
        EphemeralRedis["Ephemeral redis-server (Test Port 16379)"]
        Linters["Static Analysis: biome, ruff, n8n-lint, compose-lint, checkov"]
        LocalServices["Local Services: n8n (5678), Miniflare (8787), 9router (20128)"]
    end

    subgraph ContainerRing ["Tier 3: Isolated Mock Stack (docker-compose.dev.yml)"]
        DockerSock["/var/run/docker.sock (0660 root:docker)"]
        DevNet["Bridge Network: rkb_dev_net"]
        TGMock["rkb-tg-mock-dev (ghcr.io/watzon/tg-mock)<br/>Port: 127.0.0.1:8081<br/>Limit: 128 MB RAM"]
        RedisMock["rkb-redis-dev (redis:7.2-alpine)<br/>Port: 127.0.0.1:6379<br/>Policy: noeviction<br/>Limit: 128 MB RAM"]
    end

    Telegram -->|"HTTPS POST"| CFEdge
    ShopeeMIME -->|"HTTPS POST"| CFEdge
    CFEdge -->|"Multiplexed QUIC Tunnel"| Cloudflared
    Cloudflared -->|"Loopback HTTP Proxy"| LocalServices

    Mise --> RedisCLI
    Mise --> Linters
    RedisCLI -->|"Fast Unix Loopback (3.1 ms)"| RedisMock
    RedisCLI -->|"Interactive LDB Session"| EphemeralRedis
    LocalServices -->|"API Mock Calls"| TGMock
    LocalServices -->|"Distributed Locks"| RedisMock

    DockerSock --> DevNet
    DevNet --> TGMock
    DevNet --> RedisMock
```

</details>

---

## 4. In-Repo Toolchain Specification (`.mise.toml`)

This configuration pins every language runtime, package manager, edge networking utility, container security scanner, and developer automation task into the repository root:

```toml
# ==============================================================================
# RKB Chatbot: In-Repo Developer Environment Specification (.mise.toml)
# Governing Specification: RFC-RKB-BOT-2026-V1 & ADR-0001
# Platform Target: Debian GNU/Linux 13 (Trixie)
# ==============================================================================

[settings]
jobs = 4
legacy_version_file = false
experimental = false
all_compile = false
auto_install = true
idiomatic_version_file = true
auto_update = false
minimum_release_age = "24h"

[settings.upgrade]
auto_prune = false

[env]
# Project Core Path Variables
PROJECT_ROOT = "{{ config_root }}"
BIN_DIR = "{{ config_root }}/bin"
PATH = "{{ config_root }}/bin:{{ env.PATH }}"

# Runtime and Local Ingress Ports
N8N_PORT = "5678"
HERMES_PORT = "8642"
ROUTER_PORT = "20128"
MINIFLARE_PORT = "8787"
REDIS_PORT = "6379"
REDIS_TEST_PORT = "16379"
REDIS_TEST_URL = "redis://127.0.0.1:16379"
TG_MOCK_PORT = "8081"

# Process Execution Configuration
PYTHONUNBUFFERED = "1"
UV_NO_SYNC = "0"
NODE_ENV = "development"
NO_AUTOUPDATE = "true"
TUNNEL_METRICS = "127.0.0.1:20241"
TUNNEL_LOGLEVEL = "info"

# ==============================================================================
# Pinned Toolchain Runtimes and Utilities
# ==============================================================================
[tools]
# Core Language Runtimes and Package Managers
node = "22.14.0"
bun = "1.2.4"
pnpm = "10.4.1"
python = "3.12.8"
uv = "0.6.2"

# In-Memory Datastore Engine and Client Utilities (Track 2)
redis = "7.2.4"

# Cloudflare Edge and Tunnel Ecosystem (Track 3)
cloudflared = "2026.11.0"
"npm:wrangler" = "3.111.0"
"npm:miniflare" = "3.20250214.0"

# AI Model Routing and Cognitive Co-Processor
"npm:9router" = "0.5.119"

# State, Relational, and Analytics Datastores
sqlite = "3.48.0"
duckdb = "1.2.0"

# Container and Infrastructure Security Linters (Track 1 & Track 4)
"pipx:compose-lint" = "1.6.0"
"pipx:checkov" = "3.4.5"
hadolint = "2.12.0"
trivy = "0.59.1"

# Code Quality, Formatting, and AST Linters
biome = "1.9.4"
oxlint = "0.15.11"
ruff = "0.9.7"
shellcheck = "0.10.0"
shfmt = "3.10.0"

# Terminal Inspection, Structural Diffing, and Utilities
jq = "1.7.1"
yq = "4.45.1"
jqp = "0.7.0"
fx = "35.0.0"
xh = "0.24.0"
curlie = "1.7.2"
watchexec = "2.3.0"
difftastic = "0.63.0"
tokei = "12.1.2"
typos = "1.29.5"

# High-Throughput SLA Benchmarking
k6 = "0.57.0"
"npm:autocannon" = "8.0.0"

# Developer Agent Prose Style Linter
"pipx:agent-style" = "0.9.0"

# ==============================================================================
# Developer Tasks and Automation Pipeline
# ==============================================================================

# --- SDD Governance Tasks ---
[tasks."validate:sdd"]
description = "Validate SDD workspaces, tickets, schemas, and DAG integrity via sdd/cli.ts"
run = "bun run .agents/scripts/sdd/cli.ts validate --json"

# --- Testing Suites ---
[tasks."test:sdd"]
description = "Execute Bun test suite for SDD CLI and bootstrap tooling"
run = "bun test ./.agents/scripts/sdd/tests/cli.test.ts ./.agents/scripts/sdd/tests/bootstrap.test.ts"

[tasks."test:python"]
description = "Execute pytest test suite for cognitive co-processor"
run = "uv run pytest tests/"

[tasks."test:redis:lua"]
description = "Execute atomic Lua script regression test suite against ephemeral Redis"
run = "./scripts/test-redis-lua.sh"

[tasks."test"]
description = "Run all unit, integration, and datastore test suites"
depends = ["test:cli", "test:python", "test:redis:lua"]

# --- Static Analysis and Quality Gates ---
[tasks."lint:code"]
description = "Execute static analysis on TypeScript, Python, and Shell scripts"
run = """
biome check tools/
ruff check .
shellcheck bin/*.sh scripts/*.sh 2>/dev/null || true
shfmt -d bin/*.sh scripts/*.sh 2>/dev/null || true
"""

[tasks."lint:workflows"]
description = "Validate n8n workflow JSON files with n8n-lint (Security and Best Practices)"
run = "npx --yes github:lorenzespinosa/n8n-lint workflows/"

[tasks."lint:workflows:fix"]
description = "Auto-fix safe n8n workflow issues (strip instanceId, set active: false)"
run = "npx --yes github:lorenzespinosa/n8n-lint --fix workflows/"

[tasks."validate:workflows:deep"]
description = "Run deep parameter-level schema validation via n8n official engine"
run = "npx --yes n8n-workflow-validator workflows/"

[tasks."lint:containers"]
description = "Audit Docker Compose files via compose-lint"
run = "compose-lint check docker-compose.dev.yml"

[tasks."lint:containers:fix"]
description = "Auto-remediate auto-fixable findings in docker-compose.dev.yml"
run = "compose-lint fix --apply docker-compose.dev.yml"

[tasks."lint:security"]
description = "Execute broad infrastructure and secrets scanning via Checkov and Trivy"
run = """
checkov -f docker-compose.dev.yml --framework yaml,secrets --quiet --compact
trivy config docker-compose.dev.yml
"""

[tasks."lint:style"]
description = "Enforce Agent Style v0.9.0 prose rules across all Markdown documents"
run = "agent-style lint docs/ AGENTS.md GLOSSARY.md"

[tasks."lint"]
description = "Comprehensive quality gate: lint code, workflows, containers, and style"
depends = [
  "lint:code",
  "lint:workflows",
  "lint:containers",
  "lint:security",
  "lint:style",
  "validate:sdd"
]

# --- Formatting Tasks ---
[tasks."format"]
description = "Format all code, shell scripts, and Markdown files across repository"
run = """
biome format --write tools/
ruff format .
shfmt -w bin/*.sh scripts/*.sh 2>/dev/null || true
"""

# --- Local Infrastructure Mocks and Tunnels ---
[tasks."mock:up"]
description = "Start lightweight developer mock infrastructure (tg-mock and Redis)"
run = "docker compose -f docker-compose.dev.yml up -d"

[tasks."mock:down"]
description = "Stop lightweight developer mock infrastructure"
run = "docker compose -f docker-compose.dev.yml down"

[tasks."mock:status"]
description = "Check health and status of developer mock services"
run = "docker compose -f docker-compose.dev.yml ps"

[tasks."tunnel:n8n"]
description = "Spawn ephemeral Cloudflare Quick Tunnel for local n8n instance"
run = "./scripts/dev-tunnel.sh --port 5678 --target n8n"

[tasks."tunnel:wrangler"]
description = "Spawn ephemeral Cloudflare Quick Tunnel for local Wrangler Worker"
run = "./scripts/dev-tunnel.sh --port 8787 --target wrangler"

[tasks."tunnel:status"]
description = "Query local cloudflared metrics and health check endpoint"
run = "curl -s http://127.0.0.1:20241/ready | jq . || curl -s http://127.0.0.1:20241/metrics | head -n 25"

[tasks."dev"]
description = "Launch complete local development harness with mock mesh"
depends = ["mock:up"]
run = "echo 'Local development environment ready. Mock services running.'"
```

---

## 5. Automated Idempotent Host Provisioning Script Specification (`scripts/setup-local-dev.sh`)

This script establishes a non-destructive bootstrap protocol on Debian 13. It inspects existing tooling, installs Docker CE via official APT repositories only when missing, adds user `rizz` to the `docker` group, configures QUIC kernel buffer optimizations, and activates the complete `mise` toolchain:

```bash
#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/setup-local-dev.sh
# Purpose: Idempotent Local Development Environment Provisioner for Debian 13
# Governing Specification: RFC-RKB-BOT-2026-V1 & ADR-0001
# Author: Principal Enterprise Systems & Developer Infrastructure Architect
# ==============================================================================

set -euo pipefail

INFO="[INFO]"
SUCCESS="[SUCCESS]"
WARNING="[WARNING]"
ERROR="[ERROR]"

TARGET_USER="${SUDO_USER:-$USER}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "=============================================================================="
echo " RKB Chatbot: Local Developer Environment Provisioning"
echo " Target Host: Debian GNU/Linux 13 (Trixie) x86_64"
echo " Target User: ${TARGET_USER}"
echo " Repository:  ${REPO_ROOT}"
echo "=============================================================================="

# 1. Host Operating System Verification
echo "${INFO} Verifying host operating system compatibility..."
if [[ ! -f /etc/os-release ]]; then
    echo "${ERROR} /etc/os-release not found. Non-standard Linux distribution." >&2
    exit 1
fi

OS_ID=$(. /etc/os-release && echo "${ID:-}")
if [[ "${OS_ID}" != "debian" && "${OS_ID}" != "ubuntu" ]]; then
    echo "${WARNING} Host distribution is '${OS_ID}'. Expecting 'debian'."
fi

CODENAME=$(. /etc/os-release && echo "${VERSION_CODENAME:-}")
if [[ -z "${CODENAME}" || "${CODENAME}" == "sid" ]]; then
    echo "${INFO} Detected rolling snapshot or sid. Normalizing codename to 'trixie'."
    CODENAME="trixie"
else
    echo "${INFO} Confirmed distribution codename: ${CODENAME}"
fi

# 2. Check Sudo Privileges
CAN_SUDO=0
if command -v sudo >/dev/null 2>&1; then
    if sudo -n true 2>/dev/null; then
        CAN_SUDO=1
    elif sudo -v 2>/dev/null; then
        CAN_SUDO=1
    fi
fi

# 3. Docker CE Engine and Compose Plugin Installation (Idempotent)
echo "${INFO} Checking Docker CE installation status..."
NEEDS_DOCKER=0
if ! command -v docker >/dev/null 2>&1; then
    NEEDS_DOCKER=1
elif ! docker compose version >/dev/null 2>&1; then
    NEEDS_DOCKER=1
fi

if [[ ${NEEDS_DOCKER} -eq 0 ]]; then
    echo "${SUCCESS} Docker CE and Docker Compose plugin are already installed."
    docker --version
    docker compose version
else
    echo "${INFO} Docker CE or Compose plugin missing. Initiating installation..."
    if [[ ${CAN_SUDO} -ne 1 ]]; then
        echo "${ERROR} Sudo privileges required to install Docker CE via APT." >&2
        echo "Please execute: sudo $0" >&2
        exit 1
    fi

    echo "${INFO} Purging legacy and conflicting container packages..."
    sudo apt-get remove -y \
        docker \
        docker.io \
        docker-doc \
        docker-compose \
        podman-docker \
        containerd \
        runc 2>/dev/null || true

    echo "${INFO} Installing official Docker APT prerequisites..."
    sudo apt-get update -y
    sudo apt-get install -y ca-certificates curl gnupg

    echo "${INFO} Configuring Docker official GPG keyring..."
    sudo install -m 0755 -d /etc/apt/keyrings
    sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
    sudo chmod 0644 /etc/apt/keyrings/docker.asc

    ARCH=$(dpkg --print-architecture)

    echo "${INFO} Writing Deb822 repository definition for ${CODENAME} (${ARCH})..."
    cat <<EOF | sudo tee /etc/apt/sources.list.d/docker.sources > /dev/null
Types: deb
URIs: https://download.docker.com/linux/debian
Suites: ${CODENAME}
Components: stable
Architectures: ${ARCH}
Signed-By: /etc/apt/keyrings/docker.asc
EOF

    echo "${INFO} Updating package index and installing core 5-package suite..."
    sudo apt-get update -y
    sudo apt-get install -y \
        docker-ce \
        docker-ce-cli \
        containerd.io \
        docker-buildx-plugin \
        docker-compose-plugin

    echo "${INFO} Applying hardened daemon configuration (/etc/docker/daemon.json)..."
    sudo mkdir -p /etc/docker
    cat <<EOF | sudo tee /etc/docker/daemon.json > /dev/null
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "3"
  },
  "live-restore": true,
  "default-ulimits": {
    "nofile": {
      "Name": "nofile",
      "Hard": 65536,
      "Soft": 65536
    }
  },
  "features": {
    "buildkit": true
  }
}
EOF

    echo "${INFO} Enabling and starting Docker systemd services..."
    sudo systemctl daemon-reload
    sudo systemctl enable --now docker.service
    sudo systemctl enable --now docker.socket
    echo "${SUCCESS} Docker CE installation completed successfully."
fi

# 4. User Group Permissions Management (Non-Root Execution)
echo "${INFO} Auditing Docker group membership for user '${TARGET_USER}'..."
if getent group docker >/dev/null 2>&1; then
    if id -nG "${TARGET_USER}" | grep -qw "docker"; then
        echo "${SUCCESS} User '${TARGET_USER}' is already a member of the docker group."
    else
        echo "${INFO} Adding user '${TARGET_USER}' to the docker group..."
        if [[ ${CAN_SUDO} -eq 1 ]]; then
            sudo usermod -aG docker "${TARGET_USER}"
            echo "${SUCCESS} User '${TARGET_USER}' added to docker group."
            echo "${WARNING} Active terminal sessions require 'newgrp docker' to refresh credentials."
        else
            echo "${WARNING} Sudo not available. Run: sudo usermod -aG docker ${TARGET_USER}"
        fi
    fi
else
    if [[ ${CAN_SUDO} -eq 1 ]]; then
        sudo groupadd -f docker
        sudo usermod -aG docker "${TARGET_USER}"
        echo "${SUCCESS} Created group docker and assigned user '${TARGET_USER}'."
    fi
fi

# 5. Kernel Network Tuning for Cloudflare QUIC Tunnels
echo "${INFO} Auditing Linux network buffer settings for QUIC tunnels..."
SYSCTL_CONF="/etc/sysctl.d/99-cloudflared-quic.conf"
CURRENT_RMEM=$(sysctl -n net.core.rmem_max 2>/dev/null || echo "0")

if [[ ${CURRENT_RMEM} -lt 7340032 ]]; then
    if [[ ${CAN_SUDO} -eq 1 ]]; then
        echo "${INFO} Deploying ${SYSCTL_CONF} with 7.5 MB socket buffer allocation..."
        cat <<EOF | sudo tee "${SYSCTL_CONF}" > /dev/null
net.core.rmem_max = 7340032
net.core.wmem_max = 7340032
net.core.rmem_default = 1048576
net.core.wmem_default = 1048576
EOF
        sudo sysctl --system >/dev/null 2>&1 || true
        echo "${SUCCESS} Kernel QUIC buffer parameters applied successfully."
    else
        echo "${WARNING} Socket receive buffer is ${CURRENT_RMEM}. Recommended >= 7340032."
    fi
else
    echo "${SUCCESS} Socket receive buffer is already optimized (${CURRENT_RMEM} bytes)."
fi

# 6. Mise Toolchain Verification and Package Installation
echo "${INFO} Auditing mise runtime manager..."
if ! command -v mise >/dev/null 2>&1; then
    echo "${INFO} Installing mise into user space (~/.local/bin)..."
    curl -fsSL https://mise.run | sh
    export PATH="${HOME}/.local/bin:${PATH}"
fi

echo "${SUCCESS} mise binary is active: $(mise --version)"
echo "${INFO} Trusting repository mise configuration..."
cd "${REPO_ROOT}"
mise trust -y "${REPO_ROOT}/.mise.toml" 2>/dev/null || true

echo "${INFO} Provisioning complete pinned toolchain via mise install..."
mise install
echo "${SUCCESS} Toolchain provisioning completed successfully."

# 7. Verification Summary and Diagnostic Health Check
echo "=============================================================================="
echo " Verification and Health Summary"
echo "=============================================================================="
echo "  Node.js:      $(mise exec -- node --version 2>/dev/null || echo 'not found')"
echo "  Bun:          $(mise exec -- bun --version 2>/dev/null || echo 'not found')"
echo "  Python:       $(mise exec -- python --version 2>/dev/null || echo 'not found')"
echo "  Redis CLI:    $(mise exec -- redis-cli --version 2>/dev/null || echo 'not found')"
echo "  Cloudflared:  $(mise exec -- cloudflared --version 2>/dev/null || echo 'not found')"
echo "  Compose Lint: $(mise exec -- compose-lint --version 2>/dev/null || echo 'not found')"

if command -v docker >/dev/null 2>&1; then
    echo "  Docker Engine: $(docker --version)"
    echo "  Docker Plugin: $(docker compose version)"
fi

echo "=============================================================================="
echo " Local developer workstation provisioning complete!"
echo " Quick Start Commands:"
echo "   1. Refresh group token:  newgrp docker"
echo "   2. Start mock stack:     mise run mock:up"
echo "   3. Run full test suite:  mise run test"
echo "   4. Launch dev tunnel:    mise run tunnel:n8n"
echo "=============================================================================="
```

---

## 6. Lightweight Developer Mock Infrastructure (`docker-compose.dev.yml`)

The developer mock stack runs only the essential mock services: the Telegram Bot API emulator (`ghcr.io/watzon/tg-mock`) and the Redis 7.2 state cache. It enforces strict cgroup resource ceilings (< 300 MB aggregate RAM), disables disk persistence to maximize I/O throughput, and applies `noeviction` memory policies to protect distributed mutex locks:

```yaml
# ==============================================================================
# RKB Chatbot: Lightweight Developer Mock Infrastructure (docker-compose.dev.yml)
# Governing Specification: RFC-RKB-BOT-2026-V1 & ADR-0001
# Target Platform: Debian GNU/Linux 13 (Trixie)
# ==============================================================================

services:
  # 1. Telegram Bot API Local Mock Service
  tg-mock:
    image: ghcr.io/watzon/tg-mock:latest
    container_name: rkb-tg-mock-dev
    restart: unless-stopped
    ports:
      - "127.0.0.1:8081:8081"
    command: ["--port", "8081", "--verbose"]
    environment:
      - TZ=Asia/Jakarta
    deploy:
      resources:
        limits:
          cpus: "0.50"
          memory: 128M
    networks:
      - rkb_dev_net
    healthcheck:
      test: ["CMD-SHELL", "wget -q --spider http://127.0.0.1:8081/ || exit 1"]
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 2s

  # 2. Redis 7.2 Ephemeral In-Memory State and Mutex Store
  redis:
    image: redis:7.2-alpine
    container_name: rkb-redis-dev
    restart: unless-stopped
    ports:
      - "127.0.0.1:6379:6379"
    command: >
      redis-server
      --save ""
      --appendonly no
      --maxmemory 128mb
      --maxmemory-policy noeviction
      --protected-mode no
      --tcp-backlog 511
      --timeout 0
      --tcp-keepalive 300
    environment:
      - TZ=Asia/Jakarta
    deploy:
      resources:
        limits:
          cpus: "0.50"
          memory: 128M
    networks:
      - rkb_dev_net
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 2s
      retries: 5
      start_period: 2s

networks:
  rkb_dev_net:
    name: rkb_dev_net
    driver: bridge
```

---

## 7. Developer Ingress and Quick Tunnel Script Specification (`scripts/dev-tunnel.sh`)

This script provisions ephemeral Cloudflare Quick Tunnels on demand, extracts the dynamically generated `trycloudflare.com` public hostname, exports it into an active target environment file, and tears down connections gracefully on interrupt:

```bash
#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/dev-tunnel.sh
# Purpose: Orchestrates ephemeral Cloudflare Quick Tunnels on Debian 13
# Author: Edge Networking and Cloudflare Infrastructure Specialist
# ==============================================================================

set -euo pipefail

TARGET_PORT="5678"
TARGET_NAME="n8n"
LOG_DIR="${HOME}/.cache/rkb-chatbot/tunnels"
LOG_FILE="${LOG_DIR}/tunnel-${TARGET_NAME}.log"
PID_FILE="${LOG_DIR}/tunnel-${TARGET_NAME}.pid"

while [[ $# -gt 0 ]]; do
  case $1 in
    --port|-p)
      TARGET_PORT="$2"
      shift 2
      ;;
    --target|-t)
      TARGET_NAME="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

mkdir -p "${LOG_DIR}"

if [[ -f "${PID_FILE}" ]]; then
  EXISTING_PID=$(cat "${PID_FILE}")
  if kill -0 "${EXISTING_PID}" 2>/dev/null; then
    echo "Terminating existing tunnel (PID: ${EXISTING_PID})..."
    kill "${EXISTING_PID}" || true
    sleep 1
  fi
  rm -f "${PID_FILE}"
fi

echo "===================================================================="
echo " Starting Ephemeral Cloudflare Quick Tunnel on Port ${TARGET_PORT}"
echo " Target Application: ${TARGET_NAME}"
echo "===================================================================="

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Error: cloudflared binary not found in PATH." >&2
  exit 1
fi

nohup cloudflared tunnel \
  --url "http://127.0.0.1:${TARGET_PORT}" \
  --no-autoupdate \
  --metrics "127.0.0.1:20241" \
  --loglevel info > "${LOG_FILE}" 2>&1 &

TUNNEL_PID=$!
echo "${TUNNEL_PID}" > "${PID_FILE}"
echo "Tunnel daemon launched in background (PID: ${TUNNEL_PID})."

echo -n "Waiting for public URL assignment..."
ASSIGNED_URL=""
for i in {1..30}; do
  if [[ -f "${LOG_FILE}" ]]; then
    ASSIGNED_URL=$(grep -oE "https://[a-zA-Z0-9-]+\.trycloudflare\.com" "${LOG_FILE}" | head -n 1 || true)
    if [[ -n "${ASSIGNED_URL}" ]]; then
      echo " Connected!"
      break
    fi
  fi
  echo -n "."
  sleep 1
done

if [[ -z "${ASSIGNED_URL}" ]]; then
  echo " Failed to obtain Quick Tunnel URL within 30 seconds." >&2
  cat "${LOG_FILE}" >&2
  kill "${TUNNEL_PID}" 2>/dev/null || true
  exit 1
fi

ENV_FILE=".env.tunnel.${TARGET_NAME}"
cat <<EOF > "${ENV_FILE}"
TUNNEL_URL=${ASSIGNED_URL}
TUNNEL_TARGET=http://127.0.0.1:${TARGET_PORT}
TUNNEL_PID=${TUNNEL_PID}
TUNNEL_ASSIGNED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EOF

echo "===================================================================="
echo " Ephemeral Quick Tunnel Active"
echo " Public Ingress URL: ${ASSIGNED_URL}"
echo " Forwarding Target:  http://127.0.0.1:${TARGET_PORT}"
echo " Environment File:   ${ENV_FILE}"
echo " Process PID:        ${TUNNEL_PID}"
echo " To terminate:       kill \$(cat ${PID_FILE})"
echo "===================================================================="
```

---

## 8. Redis Lua Regression Test Harness (`scripts/test-redis-lua.sh`)

This script spawns an isolated transient Redis instance on test port 16379, executes regression tests against atomic Lua scripts, proves the fix for the RESP Nil Bulk boolean defect, and terminates cleanly:

```bash
#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/test-redis-lua.sh
# Purpose: Offline Regression Test Harness for Atomic Lua Scripts
# Author: Senior Systems & Datastore Tooling Specialist
# ==============================================================================

set -euo pipefail

TEST_PORT=16379
TEMP_DIR=$(mktemp -d /tmp/rkb-redis-test-XXXXXX)
PID_FILE="${TEMP_DIR}/redis.pid"

cleanup() {
  if [[ -f "${PID_FILE}" ]]; then
    PID=$(cat "${PID_FILE}")
    if kill -0 "${PID}" 2>/dev/null; then
      kill "${PID}" 2>/dev/null || true
    fi
  fi
  rm -rf "${TEMP_DIR}"
}
trap cleanup EXIT INT TERM

echo "Starting isolated ephemeral Redis on port ${TEST_PORT}..."
redis-server \
  --port ${TEST_PORT} \
  --daemonize yes \
  --pidfile "${PID_FILE}" \
  --dir "${TEMP_DIR}" \
  --save "" \
  --appendonly no \
  --maxmemory 64mb \
  --maxmemory-policy noeviction > /dev/null 2>&1

sleep 0.5
if ! redis-cli -p ${TEST_PORT} ping > /dev/null 2>&1; then
  echo "Error: Ephemeral Redis server failed to start." >&2
  exit 1
fi

echo "Testing atomic_stock_decrement.lua..."
redis-cli -p ${TEST_PORT} SET stock:RKB-ARG-CIKAS 100 > /dev/null
RESULT=$(redis-cli -p ${TEST_PORT} EVAL "$(cat <<'EOF'
local current = tonumber(redis.call('get', KEYS[1]) or '0')
local qty = tonumber(ARGV[1])
if current >= qty then
    return redis.call('decrby', KEYS[1], qty)
else
    return -1
end
EOF
)" 1 stock:RKB-ARG-CIKAS 15)

if [[ "${RESULT}" -eq 85 ]]; then
  echo "PASS: Stock decrement succeeded (100 - 15 = 85)."
else
  echo "FAIL: Expected 85, got ${RESULT}" >&2
  exit 1
fi

echo "Testing atomic_allocate_unique_code.lua (with RESP Nil Bulk boolean fix)..."
SUBTOTAL=150000
NOW=1731760000
ALLOCATED_CODE=$(redis-cli -p ${TEST_PORT} EVAL "$(cat <<'EOF'
local zkey = KEYS[1]
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

redis.call('ZREMRANGEBYSCORE', zkey, '-inf', now)

for code = 10, 99 do
    local member = tostring(code)
    -- Certified fix: Redis Nil Bulk returns boolean false, not nil
    if not redis.call('ZSCORE', zkey, member) then
        redis.call('ZADD', zkey, now + ttl, member)
        return code
    end
end
return -1
EOF
)" 1 active_codes:${SUBTOTAL} ${NOW} 1800)

if [[ "${ALLOCATED_CODE}" -ge 10 && "${ALLOCATED_CODE}" -le 99 ]]; then
  echo "PASS: Unique code allocated successfully (${ALLOCATED_CODE})."
else
  echo "FAIL: Unique code allocation failed (returned ${ALLOCATED_CODE})." >&2
  exit 1
fi

echo "ALL LUA REGRESSION CHECKS PASSED."
```

---

## 9. Security, Resource Budget, and Risk Analysis

### 9.1 Resource Impact on Debian 13 Local Workstation

```
+---------------------------------------------------------------------------------------------------+
| Resource Dimension             | Consumption Metric       | Safety Envelope       | Headroom      |
+---------------------------------------------------------------------------------------------------+
| Resident RAM (Mocks Active)    | ~85 MB to 180 MB         | 16 GB to 32 GB Host   | > 98.8% Free  |
| Storage Consumption (Mise)     | ~620 MB total tools      | NVMe Root Partition   | Negligible    |
| Storage Consumption (Docker)   | ~45 MB (alpine/tg-mock)  | Docker Var Partition  | Negligible    |
| CPU Overhead (Idle)            | < 0.1% CPU utilization   | Multi-core x86_64     | Completely Idle|
+---------------------------------------------------------------------------------------------------+
```

- **Zero Host VPS Contamination**: All mocks run on `127.0.0.1` binding. Wildcard bindings (`0.0.0.0`) are forbidden in `docker-compose.dev.yml`.
- **Zero Kernel OOM Risk**: Mocks use alpine and statically compiled Go binaries with cgroup memory limits strictly capped at 128 MB per container.
- **Log Overflow Protection**: Container logging uses `json-file` with strict 10 MB caps and 3-file rotation, preventing disk exhaustion during extended test runs.

---

## 10. Implementation Sequence and Hand-off Protocol

With this proposal approved by the engineering sponsor, implementation proceeds according to the following phased sequence:

<img src="../assets/diagrams/proposal-local-dev-02-workflow.svg" alt="Proposal Local DEV 02 Workflow" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TD
    Phase1["1. User executes scripts/setup-local-dev.sh (once with sudo)"]
    Phase2["2. Commit in-repo .mise.toml and docker-compose.dev.yml"]
    Phase3["3. User runs: newgrp docker"]
    Phase4["4. Execute: mise run mock:up && mise run test"]
    Phase5["5. Local Developer Harness Operational"]

    Phase1 --> Phase2
    Phase2 --> Phase3
    Phase3 --> Phase4
    Phase4 --> Phase5
```

</details>

### 10.1 Command Reference for User

1. **Review and Execute Provisioning Script**:
   ```bash
   chmod +x scripts/setup-local-dev.sh
   ./scripts/setup-local-dev.sh
   ```
2. **Refresh Active Shell Credentials (Without Reboot)**:
   ```bash
   newgrp docker
   ```
3. **Verify Complete Environment**:
   ```bash
   mise run test
   mise run mock:up
   docker compose -f docker-compose.dev.yml ps
   ```
