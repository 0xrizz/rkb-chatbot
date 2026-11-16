#!/usr/bin/env bash
# ==============================================================================
# Script: docs/superpowers/plans/verify-local-dev.sh
# Purpose: Master verification harness for local developer environment
# Adheres to: agent-style v0.9.0
# ==============================================================================

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "${ROOT_DIR}"

echo "================================================================="
echo "Running Master Verification Harness for Local Dev Environment"
echo "================================================================="

# Locate Python 3 interpreter with standard libraries
run_py() {
  if [[ -x "/usr/bin/python3" ]]; then
    /usr/bin/python3 "$@"
  elif command -v python3 >/dev/null 2>&1; then
    PYTHONPATH="/usr/lib/python3/dist-packages:${PYTHONPATH:-}" python3 "$@"
  else
    echo "FAIL: Python 3 interpreter not found" >&2
    exit 1
  fi
}

# 1. Validate TOML syntax of .mise.toml and confirm critical tools
echo "1. Validating .mise.toml TOML syntax and critical tools..."
test -f ".mise.toml" || (echo "FAIL: .mise.toml not found" >&2 && exit 1)

run_py - <<'PY_EOF'
import sys
import tomllib

try:
    with open(".mise.toml", "rb") as f:
        cfg = tomllib.load(f)
except Exception as err:
    sys.exit(f"FAIL: .mise.toml TOML parse error: {err}")

tools = cfg.get("tools", {})
required_tools = [
    "node",
    "bun",
    "python",
    "uv",
    "redis",
    "cloudflared",
]

for tool in required_tools:
    if tool not in tools:
        sys.exit(f"FAIL: Missing required tool '{tool}' in .mise.toml")

if "pipx:compose-lint" not in tools and "compose-lint" not in tools:
    sys.exit("FAIL: Missing compose-lint tool in .mise.toml")

if "pipx:checkov" not in tools and "checkov" not in tools:
    sys.exit("FAIL: Missing checkov tool in .mise.toml")

print("PASS: .mise.toml syntax and critical tools verified.")
PY_EOF

# 2. Validate YAML syntax of docker-compose.dev.yml, ports, memory limits, and policies
echo "2. Validating docker-compose.dev.yml syntax and configuration..."
test -f "docker-compose.dev.yml" || (echo "FAIL: docker-compose.dev.yml not found" >&2 && exit 1)

run_py - <<'PY_EOF'
import sys
import yaml

try:
    with open("docker-compose.dev.yml", "r", encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
except Exception as err:
    sys.exit(f"FAIL: docker-compose.dev.yml YAML parse error: {err}")

services = cfg.get("services", {})
for svc in ["tg-mock", "redis"]:
    if svc not in services:
        sys.exit(f"FAIL: Missing service '{svc}' in docker-compose.dev.yml")

# Loopback binding assertions
tg_ports = services["tg-mock"].get("ports", [])
if not any("127.0.0.1:8081" in str(p) for p in tg_ports):
    sys.exit("FAIL: tg-mock missing loopback binding 127.0.0.1:8081")

redis_ports = services["redis"].get("ports", [])
if not any("127.0.0.1:6379" in str(p) for p in redis_ports):
    sys.exit("FAIL: redis missing loopback binding 127.0.0.1:6379")

# Memory limits assertion (128M cap)
for svc in ["tg-mock", "redis"]:
    limit = (
        services[svc]
        .get("deploy", {})
        .get("resources", {})
        .get("limits", {})
        .get("memory", "")
    )
    if limit != "128M":
        sys.exit(f"FAIL: Service '{svc}' memory limit '{limit}' != '128M'")

# Redis noeviction policy assertion
cmd = services["redis"].get("command", "")
if isinstance(cmd, list):
    cmd = " ".join(cmd)
if "--maxmemory-policy noeviction" not in cmd:
    sys.exit("FAIL: redis service command missing '--maxmemory-policy noeviction'")

print("PASS: docker-compose.dev.yml bindings, memory caps, and eviction policy verified.")
PY_EOF

# 3. Locate shellcheck and audit shell scripts with zero errors
echo "3. Auditing shell scripts with shellcheck..."
if ! command -v shellcheck >/dev/null 2>&1; then
  for cand in "$HOME/.local/share/mise/installs/shellcheck"/*/shellcheck*/shellcheck "$HOME/.local/share/mise/shims/shellcheck" /usr/bin/shellcheck; do
    if [[ -x "$cand" ]]; then
      cand_dir="$(dirname "$cand")"
      PATH="${cand_dir}:${PATH}"
      export PATH
      break
    fi
  done
fi

if ! command -v shellcheck >/dev/null 2>&1; then
  echo "FAIL: shellcheck executable not found" >&2
  exit 1
fi

shellcheck -s bash scripts/setup-local-dev.sh scripts/dev-tunnel.sh scripts/test-redis-lua.sh docs/superpowers/plans/verify-local-dev.sh
echo "PASS: All shell scripts passed shellcheck with zero errors."

# 4. Verify RESP Nil Bulk boolean fix presence in scripts/test-redis-lua.sh
echo "4. Verifying Redis Lua RESP Nil Bulk boolean fix..."
RESP_FIX="if not redis.call('ZSCORE', zkey, member) then"
if ! grep -Fq "${RESP_FIX}" scripts/test-redis-lua.sh; then
  echo "FAIL: Missing RESP Nil Bulk fix in scripts/test-redis-lua.sh" >&2
  exit 1
fi
echo "PASS: Redis Lua RESP Nil Bulk boolean fix confirmed."

# 5. Verify executable permissions on all shell scripts
echo "5. Verifying executable permissions on shell scripts..."
TARGET_SCRIPTS=(
  "scripts/setup-local-dev.sh"
  "scripts/dev-tunnel.sh"
  "scripts/test-redis-lua.sh"
  "docs/superpowers/plans/verify-local-dev.sh"
)

for script in "${TARGET_SCRIPTS[@]}"; do
  if [[ ! -x "${script}" ]]; then
    echo "FAIL: Script '${script}' is not executable" >&2
    exit 1
  fi
done
echo "PASS: All shell scripts have executable permissions."

# 6. Verify docs/architecture/local-dev-tools-proposal.md exists and contains zero en/em dashes
echo "6. Verifying local-dev-tools-proposal.md prose quality..."
PROPOSAL_DOC="docs/architecture/local-dev-tools-proposal.md"
test -f "${PROPOSAL_DOC}" || (echo "FAIL: ${PROPOSAL_DOC} not found" >&2 && exit 1)

run_py - <<'PY_EOF'
import sys

with open("docs/architecture/local-dev-tools-proposal.md", "r", encoding="utf-8") as f:
    text = f.read()

em_count = text.count("\u2014")
en_count = text.count("\u2013")

if em_count > 0 or en_count > 0:
    sys.exit(f"FAIL: Proposal contains forbidden dashes (em: {em_count}, en: {en_count})")

print("PASS: Proposal document verified with zero en/em dashes.")
PY_EOF

echo "================================================================="
echo "ALL CHECKS PASSED: Local developer environment deliverables are verified."
echo "================================================================="
exit 0
