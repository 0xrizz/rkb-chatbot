# Contributing to `rkb-chatbot`

Thank you for contributing to **Rumah Kopi Banjarsengon (`rkb-chatbot`)**. This repository follows strict Spec-Driven Development (SDD), layered TDD verification (`L0`–`L4`), and deterministic runtime isolation boundaries.

---

## 1. Prerequisites & Toolchain

All language runtimes, package managers, and linters are pinned in [`.mise.toml`](.mise.toml):

```bash
mise install
mise doctor
```

Key pinned tools: `bun 1.4.4`, `python 3.12.8`, `uv 0.6.2`, `redis 7.2.4`, `biome 1.9.4`, `ruff 0.9.7`, `shellcheck 0.10.0`, `shfmt 3.10.0`, `k6 0.57.0`.

See [Getting Started](docs/guide/getting-started.md) for local Docker and `tg-mock` setup.

---

## 2. Verification Workflow (L0–L4)

> [!IMPORTANT]
> Run granular `mise run` tasks or `tdd/cli.ts verify` rather than aggregate `mise run lint` or `mise run test`.

```bash
# L0: Static analysis & SDD validation
mise run lint:code
mise run validate:sdd

# L1–L3: Service-level unit, contract, Lua, and Miniflare tests
mise run test:python
mise run test:contracts
mise run test:redis:lua
mise run test:edge:local

# L4: Local end-to-end flow
mise run test:e2e

# Unified L0–L4 verification runner
mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json
```

For full details on each layer, coverage thresholds (`>= 85%`), and `PREPROD_E2E=1` gates, see [Testing & Verification Reference](docs/reference/testing-and-verification.md).

---

## 3. Architectural & Code Boundaries

1. **Zero Harness Tooling in Runtime Manifests:** Keep `hermes/pyproject.toml` and `workers/package.json` free of `.agents/` coding-agent tooling.
2. **Zero Tier 2 Authority in `hermes/`:** `hermes/` must never mutate `Pesanan_B2B`, `stock:{sku}`, or `active_codes:*`. `bot/` bridges checkout and cancel requests to `WF-07` (`/webhook/checkout`) and `WF-06`; all financial state transitions belong to `workflows/` (`n8n`) and `scripts/lua/`.
3. **n8n Workflow Hygiene:** Every workflow JSON under `workflows/` must have `active: false` and `id: null` in Git, `<= 25` nodes, and pass `mise run lint:workflows`.
4. **No Disallowed V8 APIs in `workers/`:** Workers run in a `128 MB` V8 isolate; verify with `mise x bun -- bun run .agents/scripts/edge/cli.ts check`.
5. **Ubiquitous Language:** Use exact domain terms and SKU identifiers from [`GLOSSARY.md`](GLOSSARY.md).

---

## 4. Architecture Decision Records & SDD

- Significant architectural changes require an ADR under [`docs/adr/`](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) following the existing `0001`–`0003` format.
- Feature specifications and implementation tickets follow the two-phase SDD lifecycle (`.scratch/<slug>/` → `docs/specs/<slug>/`) documented in [`docs/agents/spec-driven-development.md`](docs/agents/spec-driven-development.md).
- Never commit `RSH-*.md` or `GRILL-*.md` files anywhere in the repository (`validate:sdd` enforces this).

---

## 5. Pull Request Checklist

- [ ] All relevant `L0`–`L4` checks pass (`lint:code`, `validate:sdd`, affected unit/contract/Lua/Miniflare/E2E tests).
- [ ] No secrets, `.env.*` (non-example), or Google Service Account JSON files are staged.
- [ ] Documentation under `docs/` or service `README.md` is updated alongside behaviour or contract changes.
- [ ] [`CHANGELOG.md`](CHANGELOG.md) is updated under `[Unreleased]` for user-visible or architectural changes.
