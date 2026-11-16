# Local Developer Environment Installation Plan (Debian 13 Trixie)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the complete local developer environment for Debian GNU/Linux 13 (Trixie) defined in `docs/architecture/local-dev-tools-proposal.md`, including the in-repo `.mise.toml`, lightweight mock infrastructure `docker-compose.dev.yml`, idempotent host provisioner `scripts/setup-local-dev.sh`, ephemeral tunnel launcher `scripts/dev-tunnel.sh`, and Redis Lua regression test harness `scripts/test-redis-lua.sh`.

**Architecture:** Establish a clean, non-destructive, three-tier local architecture: (1) In-repo locked toolchain via `.mise.toml` managing user-space tools (Node 22, Bun, Python, uv, native Redis 7.2.4 with 3.1 ms latency, cloudflared, compose-lint, and checkov); (2) Isolated local mock stack (`docker-compose.dev.yml`) providing `tg-mock` and ephemeral `redis:7.2-alpine` with strict 128 MB RAM limits and loopback bindings; (3) Idempotent provisioning scripts (`scripts/setup-local-dev.sh`) handling official Deb822 Docker CE setup and non-root group privileges.

**Tech Stack:** Debian 13 (Trixie), `mise`, Docker CE (Deb822, Compose v2), Redis 7.2.4, Cloudflared Quick Tunnels, Bash / POSIX Shell, YAML / TOML, Biome, ShellCheck.

**Spec:** [docs/architecture/local-dev-tools-proposal.md](file:///home/rizz/dev/rkb-chatbot/docs/architecture/local-dev-tools-proposal.md)

---

## Global Constraints

- **Platform Target**: Debian GNU/Linux 13 (Trixie) x86_64, Target User `rizz` (UID 1000, GID 1000).
- **Zero Host Sudo in Daily Dev**: Daily development commands (`mise run dev`, `mise run test`, `docker compose`) must run unprivileged without sudo password prompts.
- **Strict Loopback Binding**: All mock ports (`127.0.0.1:8081`, `127.0.0.1:6379`, `127.0.0.1:16379`) must bind strictly to `127.0.0.1`. Wildcard `0.0.0.0` bindings are forbidden.
- **Resource Limits**: Total mock container memory must remain under 300 MB aggregate RAM with strict cgroup limits (128 MB per container).
- **Idempotency**: All setup and orchestration scripts must be re-runnable without duplicating lines, creating orphan processes, or corrupting existing system configurations.
- **Agent Style Discipline**: Prose and documentation must strictly follow `agent-style v0.9.0` (active voice, concrete figures, zero en/em dashes, Title Case headings, no summary closers).

---

## Review Focus

1. **Non-Debian / Unassigned Codename Host**: `scripts/setup-local-dev.sh` must verify `/etc/os-release` and safely normalize empty or `sid` codenames to `trixie` without crashing.
2. **Docker Pre-existence Guard**: `scripts/setup-local-dev.sh` must skip APT installation if Docker CE and Compose plugin are already installed and functioning.
3. **Redis Lua RESP Nil Bulk Bugfix**: `scripts/test-redis-lua.sh` must test that `atomic_allocate_unique_code.lua` uses `if not redis.call('ZSCORE', ...)` rather than `== nil` to properly handle Redis RESP boolean `false` return values.
4. **Clean Process Termination on Tunnel Failures**: `scripts/dev-tunnel.sh` must trap `EXIT`, `INT`, and `TERM` signals and kill background `cloudflared` daemons if URL extraction times out.
5. **Master Verification Integrity**: The plan must produce an automated verification script `docs/superpowers/plans/verify-local-dev.sh` that validates all deliverables without requiring root privileges.

---

### Task 1: Create In-Repo Toolchain Specification (`.mise.toml`)

**Files:**
- Create: `.mise.toml`
- Test: Verification via `mise trust` and syntax validation

**Interfaces:**
- Consumes: Tool version pins and task requirements from `docs/architecture/local-dev-tools-proposal.md:113-343`.
- Produces: `.mise.toml` at repository root defining locked runtimes and automation tasks.

- [ ] **Step 1: Write failing test script for `.mise.toml` validation**

Create `tests/lint-mise-config.sh` asserting `.mise.toml` exists, parses as valid TOML, and defines required tools (`redis`, `cloudflared`, `compose-lint`, `checkov`).

```bash
#!/usr/bin/env bash
set -euo pipefail
test -f .mise.toml || (echo "FAIL: .mise.toml missing" && exit 1)
grep -q 'redis = "7.2.4"' .mise.toml || (echo "FAIL: redis 7.2.4 missing" && exit 1)
grep -q 'cloudflared = "2026.11.0"' .mise.toml || (echo "FAIL: cloudflared missing" && exit 1)
grep -q 'pipx:compose-lint' .mise.toml || (echo "FAIL: compose-lint missing" && exit 1)
grep -q 'tasks."mock:up"' .mise.toml || (echo "FAIL: mock:up task missing" && exit 1)
echo "PASS: .mise.toml specification verified."
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/lint-mise-config.sh`  
Expected: FAIL with ".mise.toml missing"

- [ ] **Step 3: Implement `.mise.toml` at repository root**

Write the complete `.mise.toml` as defined in Section 4 of `local-dev-tools-proposal.md`, locking language runtimes (`node 22.14.0`, `bun 1.2.4`, `python 3.12.8`, `uv 0.6.2`), datastore utilities (`redis 7.2.4`, `sqlite 3.48.0`), edge tools (`cloudflared 2026.11.0`, `wrangler 3.111.0`), linters (`compose-lint 1.6.0`, `checkov 3.4.5`, `hadolint 2.12.0`, `biome 1.9.4`, `oxlint 0.15.11`, `ruff 0.9.7`), and task pipelines (`build:rkb`, `validate:sdd`, `test`, `lint`, `mock:up`, `mock:down`, `tunnel:n8n`).

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/lint-mise-config.sh && rm -f tests/lint-mise-config.sh`  
Expected: PASS: .mise.toml specification verified.

- [ ] **Step 5: Commit Task 1 changes**

```bash
git add .mise.toml
git commit -m "feat(infra): add in-repo .mise.toml developer toolchain specification"
```

---

### Task 2: Create Lightweight Developer Mock Stack (`docker-compose.dev.yml`)

**Files:**
- Create: `docker-compose.dev.yml`
- Test: Verification via `compose-lint` or compose syntax check

**Interfaces:**
- Consumes: Mock infrastructure requirements from `docs/architecture/local-dev-tools-proposal.md:612-691`.
- Produces: `docker-compose.dev.yml` specifying `tg-mock` and `redis:7.2-alpine`.

- [ ] **Step 1: Write failing test script for `docker-compose.dev.yml` validation**

Create `tests/lint-compose-dev.sh` checking file existence, loopback binding, cgroup memory limits, and noeviction policy.

```bash
#!/usr/bin/env bash
set -euo pipefail
test -f docker-compose.dev.yml || (echo "FAIL: docker-compose.dev.yml missing" && exit 1)
grep -q "127.0.0.1:8081:8081" docker-compose.dev.yml || (echo "FAIL: tg-mock not bound to 127.0.0.1" && exit 1)
grep -q "127.0.0.1:6379:6379" docker-compose.dev.yml || (echo "FAIL: redis not bound to 127.0.0.1" && exit 1)
grep -q -- "--maxmemory-policy noeviction" docker-compose.dev.yml || (echo "FAIL: redis noeviction missing" && exit 1)
grep -q "memory: 128M" docker-compose.dev.yml || (echo "FAIL: 128M memory cap missing" && exit 1)
echo "PASS: docker-compose.dev.yml verified."
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/lint-compose-dev.sh`  
Expected: FAIL with "docker-compose.dev.yml missing"

- [ ] **Step 3: Implement `docker-compose.dev.yml`**

Write the complete `docker-compose.dev.yml` according to Section 6 of `local-dev-tools-proposal.md`. Configure `ghcr.io/watzon/tg-mock:latest` on port `127.0.0.1:8081:8081` with healthcheck, and `redis:7.2-alpine` on port `127.0.0.1:6379:6379` with `--save "" --appendonly no --maxmemory 128mb --maxmemory-policy noeviction` and healthcheck, both joined to bridge network `rkb_dev_net`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/lint-compose-dev.sh && rm -f tests/lint-compose-dev.sh`  
Expected: PASS: docker-compose.dev.yml verified.

- [ ] **Step 5: Commit Task 2 changes**

```bash
git add docker-compose.dev.yml
git commit -m "feat(infra): add lightweight developer mock stack docker-compose.dev.yml"
```

---

### Task 3: Create Ephemeral Redis Lua Regression Test Harness (`scripts/test-redis-lua.sh`)

**Files:**
- Create: `scripts/test-redis-lua.sh`
- Test: Shellcheck syntax validation and execution check

**Interfaces:**
- Consumes: Redis Lua protocol bugfix requirements from `docs/architecture/local-dev-tools-proposal.md:800-880`.
- Produces: Executable `scripts/test-redis-lua.sh` test harness.

- [ ] **Step 1: Write failing test script for `scripts/test-redis-lua.sh`**

Create `tests/test-lua-harness-contract.sh` checking file existence, executable bit, and verified RESP boolean condition.

```bash
#!/usr/bin/env bash
set -euo pipefail
test -x scripts/test-redis-lua.sh || (echo "FAIL: scripts/test-redis-lua.sh missing or not executable" && exit 1)
grep -q "if not redis.call('ZSCORE', zkey, member) then" scripts/test-redis-lua.sh || (echo "FAIL: RESP boolean bugfix missing" && exit 1)
grep -q "TEST_PORT=16379" scripts/test-redis-lua.sh || (echo "FAIL: Test port 16379 missing" && exit 1)
echo "PASS: scripts/test-redis-lua.sh contract verified."
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/test-lua-harness-contract.sh`  
Expected: FAIL with "scripts/test-redis-lua.sh missing or not executable"

- [ ] **Step 3: Implement `scripts/test-redis-lua.sh`**

Write the complete script as defined in Section 8 of `local-dev-tools-proposal.md`. Configure automatic cleanup trap on exit, start transient `redis-server` on port 16379, execute `atomic_stock_decrement.lua` assertions, execute `atomic_allocate_unique_code.lua` assertions using `if not redis.call('ZSCORE', zkey, member) then`, and verify return values. Make executable via `chmod +x scripts/test-redis-lua.sh`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/test-lua-harness-contract.sh && rm -f tests/test-lua-harness-contract.sh`  
Expected: PASS: scripts/test-redis-lua.sh contract verified.

- [ ] **Step 5: Commit Task 3 changes**

```bash
git add scripts/test-redis-lua.sh
git commit -m "feat(scripts): add offline redis lua regression test harness"
```

---

### Task 4: Create Ephemeral Cloudflare Quick Tunnel Script (`scripts/dev-tunnel.sh`)

**Files:**
- Create: `scripts/dev-tunnel.sh`
- Test: ShellCheck validation and parameter parsing verification

**Interfaces:**
- Consumes: Quick Tunnel specifications from `docs/architecture/local-dev-tools-proposal.md:694-798`.
- Produces: Executable `scripts/dev-tunnel.sh` CLI utility.

- [ ] **Step 1: Write failing test script for `scripts/dev-tunnel.sh`**

Create `tests/test-tunnel-script-contract.sh` verifying existence, executable bit, and argument parsing.

```bash
#!/usr/bin/env bash
set -euo pipefail
test -x scripts/dev-tunnel.sh || (echo "FAIL: scripts/dev-tunnel.sh missing or not executable" && exit 1)
grep -q -- "--url" scripts/dev-tunnel.sh || (echo "FAIL: cloudflared --url missing" && exit 1)
grep -q -- "--no-autoupdate" scripts/dev-tunnel.sh || (echo "FAIL: --no-autoupdate missing" && exit 1)
grep -q "trycloudflare\.com" scripts/dev-tunnel.sh || (echo "FAIL: trycloudflare regex missing" && exit 1)
echo "PASS: scripts/dev-tunnel.sh contract verified."
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/test-tunnel-script-contract.sh`  
Expected: FAIL with "scripts/dev-tunnel.sh missing or not executable"

- [ ] **Step 3: Implement `scripts/dev-tunnel.sh`**

Write the complete script as defined in Section 7 of `local-dev-tools-proposal.md`. Parse `--port` and `--target`, manage PID and log files under `~/.cache/rkb-chatbot/tunnels/`, launch `cloudflared tunnel --url http://127.0.0.1:${TARGET_PORT} --no-autoupdate --metrics 127.0.0.1:20241`, poll log for `https://*.trycloudflare.com`, write `.env.tunnel.${TARGET_NAME}`, and handle process termination. Make executable via `chmod +x scripts/dev-tunnel.sh`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/test-tunnel-script-contract.sh && rm -f tests/test-tunnel-script-contract.sh`  
Expected: PASS: scripts/dev-tunnel.sh contract verified.

- [ ] **Step 5: Commit Task 4 changes**

```bash
git add scripts/dev-tunnel.sh
git commit -m "feat(scripts): add ephemeral cloudflare quick tunnel launcher"
```

---

### Task 5: Create Idempotent Host Provisioning Script (`scripts/setup-local-dev.sh`)

**Files:**
- Create: `scripts/setup-local-dev.sh`
- Test: ShellCheck validation and non-root execution check

**Interfaces:**
- Consumes: Host provisioning specifications from `docs/architecture/local-dev-tools-proposal.md:346-609`.
- Produces: Executable `scripts/setup-local-dev.sh` bootstrap script.

- [ ] **Step 1: Write failing test script for `scripts/setup-local-dev.sh`**

Create `tests/test-setup-script-contract.sh` checking file existence, executable bit, Deb822 source definitions, and sysctl buffer rules.

```bash
#!/usr/bin/env bash
set -euo pipefail
test -x scripts/setup-local-dev.sh || (echo "FAIL: scripts/setup-local-dev.sh missing or not executable" && exit 1)
grep -q "/etc/apt/sources.list.d/docker.sources" scripts/setup-local-dev.sh || (echo "FAIL: Deb822 sources missing" && exit 1)
grep -q "usermod -aG docker" scripts/setup-local-dev.sh || (echo "FAIL: docker group addition missing" && exit 1)
grep -q "net.core.rmem_max = 7340032" scripts/setup-local-dev.sh || (echo "FAIL: QUIC socket buffer tuning missing" && exit 1)
grep -q "mise install" scripts/setup-local-dev.sh || (echo "FAIL: mise install missing" && exit 1)
echo "PASS: scripts/setup-local-dev.sh contract verified."
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/test-setup-script-contract.sh`  
Expected: FAIL with "scripts/setup-local-dev.sh missing or not executable"

- [ ] **Step 3: Implement `scripts/setup-local-dev.sh`**

Write the complete provisioning script as defined in Section 5 of `local-dev-tools-proposal.md`. Include:
1. OS verification normalizing unassigned/sid codenames to `trixie`.
2. Sudo privilege detection.
3. Idempotent Docker CE check (skips if `docker` and `docker compose` are already present; otherwise purges legacy conflicting packages, writes `/etc/apt/keyrings/docker.asc` and `/etc/apt/sources.list.d/docker.sources`, installs the 5 core packages, and hardens `/etc/docker/daemon.json`).
4. Non-root user group management (`groupadd -f docker && usermod -aG docker ${TARGET_USER}`).
5. Linux network buffer optimization (`/etc/sysctl.d/99-cloudflared-quic.conf`).
6. Mise bootstrap and `mise install`.
7. Diagnostic health summary.
Make executable via `chmod +x scripts/setup-local-dev.sh`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/test-setup-script-contract.sh && rm -f tests/test-setup-script-contract.sh`  
Expected: PASS: scripts/setup-local-dev.sh contract verified.

- [ ] **Step 5: Commit Task 5 changes**

```bash
git add scripts/setup-local-dev.sh
git commit -m "feat(scripts): add idempotent local developer environment provisioner"
```

---

### Task 6: Create Master Verification Harness for Local Dev Environment (`docs/superpowers/plans/verify-local-dev.sh`)

**Files:**
- Create: `docs/superpowers/plans/verify-local-dev.sh`
- Test: Self-execution of `docs/superpowers/plans/verify-local-dev.sh`

**Interfaces:**
- Consumes: Deliverables from Tasks 1 through 5.
- Produces: Deterministic exit-code 0 test harness for CI and agent verification.

- [ ] **Step 1: Implement `docs/superpowers/plans/verify-local-dev.sh`**

Create verification harness that performs:
1. TOML syntax verification of `.mise.toml` and validates all critical tool keys.
2. YAML syntax verification of `docker-compose.dev.yml` and asserts loopback binding (`127.0.0.1`) and cgroup memory limits (`128M`).
3. Shell script audit running `shellcheck -s bash` on `scripts/setup-local-dev.sh`, `scripts/dev-tunnel.sh`, and `scripts/test-redis-lua.sh`.
4. Verification of the RESP boolean bugfix presence in `scripts/test-redis-lua.sh`.
5. Execution permission check on all shell scripts.
6. Validation that `docs/architecture/local-dev-tools-proposal.md` exists and contains zero en/em dashes.
Make executable via `chmod +x docs/superpowers/plans/verify-local-dev.sh`.

- [ ] **Step 2: Run verification script**

Run: `./docs/superpowers/plans/verify-local-dev.sh`  
Expected: ALL CHECKS PASSED: Local developer environment deliverables are verified.

- [ ] **Step 3: Run existing repository test harnesses**

Run:
```bash
./docs/superpowers/plans/verify-master.sh
./docs/superpowers/plans/verify-rkb-cli.sh
```
Expected: All tests pass with zero regressions.

- [ ] **Step 4: Commit Task 6 changes**

```bash
git add docs/superpowers/plans/verify-local-dev.sh
git commit -m "test(infra): add master verification harness for local dev environment"
```
