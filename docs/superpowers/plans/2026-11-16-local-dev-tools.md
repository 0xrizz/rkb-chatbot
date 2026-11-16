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

- [x] **Step 1: Write failing test script for `.mise.toml` validation**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.mise.toml` at repository root**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit Task 1 changes**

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

- [x] **Step 1: Write failing test script for `docker-compose.dev.yml` validation**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `docker-compose.dev.yml`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit Task 2 changes**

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

- [x] **Step 1: Write failing test script for `scripts/test-redis-lua.sh`**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `scripts/test-redis-lua.sh`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit Task 3 changes**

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

- [x] **Step 1: Write failing test script for `scripts/dev-tunnel.sh`**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `scripts/dev-tunnel.sh`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit Task 4 changes**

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

- [x] **Step 1: Write failing test script for `scripts/setup-local-dev.sh`**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `scripts/setup-local-dev.sh`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit Task 5 changes**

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

- [x] **Step 1: Implement `docs/superpowers/plans/verify-local-dev.sh`**

Create verification harness that performs:
1. TOML syntax verification of `.mise.toml` and validates all critical tool keys.
2. YAML syntax verification of `docker-compose.dev.yml` and asserts loopback binding (`127.0.0.1`) and cgroup memory limits (`128M`).
3. Shell script audit running `shellcheck -s bash` on `scripts/setup-local-dev.sh`, `scripts/dev-tunnel.sh`, and `scripts/test-redis-lua.sh`.
4. Verification of the RESP boolean bugfix presence in `scripts/test-redis-lua.sh`.
5. Execution permission check on all shell scripts.
6. Validation that `docs/architecture/local-dev-tools-proposal.md` exists and contains zero en/em dashes.
Make executable via `chmod +x docs/superpowers/plans/verify-local-dev.sh`.

- [x] **Step 2: Run verification script**

Run: `./docs/superpowers/plans/verify-local-dev.sh`  
Expected: ALL CHECKS PASSED: Local developer environment deliverables are verified.

- [x] **Step 3: Run existing repository test harnesses**

Run:
```bash
./docs/superpowers/plans/verify-master.sh
./docs/superpowers/plans/verify-rkb-cli.sh
```
Expected: All tests pass with zero regressions.

- [x] **Step 4: Commit Task 6 changes**

```bash
git add docs/superpowers/plans/verify-local-dev.sh
git commit -m "test(infra): add master verification harness for local dev environment"
```
