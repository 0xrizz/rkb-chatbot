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

# shellcheck source=/dev/null
OS_ID=$(. /etc/os-release && echo "${ID:-}")
if [[ "${OS_ID}" != "debian" && "${OS_ID}" != "ubuntu" ]]; then
    echo "${WARNING} Host distribution is '${OS_ID}'. Expecting 'debian'."
fi

# shellcheck source=/dev/null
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
