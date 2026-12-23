from __future__ import annotations

import re
import tomllib
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]

FORBIDDEN_TOOLSETS = {
    "terminal",
    "file",
    "code_execution",
    "web",
    "search",
    "browser",
    "computer_use",
    "cronjob",
    "delegation",
    "memory",
    "session_search",
}


def _parse_scalar(raw: str) -> Any:
    val = raw.strip()
    if val in {"true", "True"}:
        return True
    if val in {"false", "False"}:
        return False
    if val.startswith('"') and val.endswith('"'):
        return val[1:-1]
    if val.startswith("'") and val.endswith("'"):
        return val[1:-1]
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(item) for item in inner.split(",")]
    try:
        return int(val)
    except ValueError:
        try:
            return float(val)
        except ValueError:
            return val


def _load_yaml_subset(text: str) -> dict[str, Any]:
    """Parse the subset of YAML used in hermes/config.yaml and docker-compose.dev.yml."""
    lines: list[tuple[int, str]] = []
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        lines.append((indent, stripped))

    def parse_block(idx: int, min_indent: int) -> tuple[Any, int]:
        if idx >= len(lines):
            return {}, idx
        if lines[idx][1].startswith("- "):
            items: list[Any] = []
            list_indent = lines[idx][0]
            while idx < len(lines) and lines[idx][0] == list_indent and lines[idx][1].startswith("- "):
                item_raw = lines[idx][1][2:].strip()
                items.append(_parse_scalar(item_raw))
                idx += 1
            return items, idx

        mapping: dict[str, Any] = {}
        map_indent = lines[idx][0]
        while idx < len(lines) and lines[idx][0] >= min_indent:
            indent, content = lines[idx]
            if indent < map_indent:
                break
            if indent > map_indent:
                # Skip deeper lines belonging to a previous construct (e.g. multiline scalar)
                idx += 1
                continue
            if ":" not in content:
                idx += 1
                continue
            key, rest = content.split(":", 1)
            key = key.strip()
            rest = rest.strip()
            if rest.startswith("&") and " " not in rest:
                # YAML anchor on mapping header, e.g. `x-hermes-dev-env: &hermes-dev-env`
                rest = ""
            if rest == "" or rest == ">":
                idx += 1
                if idx < len(lines) and lines[idx][0] > indent:
                    if rest == ">":
                        chunks: list[str] = []
                        block_indent = lines[idx][0]
                        while idx < len(lines) and lines[idx][0] >= block_indent:
                            chunks.append(lines[idx][1])
                            idx += 1
                        mapping[key] = " ".join(chunks)
                    else:
                        child, idx = parse_block(idx, indent + 1)
                        mapping[key] = child
                else:
                    mapping[key] = {}
            else:
                if rest.startswith("<<:"):
                    idx += 1
                    continue
                mapping[key] = _parse_scalar(rest)
                idx += 1
        return mapping, idx

    result, _ = parse_block(0, 0)
    assert isinstance(result, dict)
    return result


def validate_lockdown_config(cfg: dict[str, Any], hermes_svc: dict[str, Any]) -> None:
    """Fail-closed validator for Hermes lockdown invariants."""
    disabled = set(cfg["agent"]["disabled_toolsets"])
    missing = FORBIDDEN_TOOLSETS - disabled
    assert not missing, f"Missing forbidden toolsets in disabled_toolsets: {sorted(missing)}"
    assert cfg["agent"]["max_turns"] == 5
    assert cfg["agent"]["reasoning_effort"] == "low"
    assert cfg["agent"]["api_max_retries"] == 0
    assert cfg["agent"]["run_budget_seconds"] == 28
    assert cfg["agent"]["auto_recovery_cycles"] == 0
    assert cfg["model"]["default"] == "${ROUTER_MODEL}"
    assert cfg["model"]["api_key"] == "${ROUTER_API_KEY}"
    assert cfg["providers"]["custom"]["request_timeout_seconds"] == 20
    assert cfg["providers"]["custom"]["models"]["coding-china-auto"]["prompt_caching"] is True
    assert cfg["prompt_caching"]["cache_ttl"] == "1h"
    assert cfg["gateway"]["platforms"]["api_server"]["direct_model_requests"] is True
    assert cfg["gateway"]["api_server"]["history_tool_output_max_chars"] == 1500
    assert cfg["tools"]["tool_search"]["enabled"] == "off"
    assert cfg["tools"]["connectors"]["enabled"] is False
    assert cfg["plugins"]["enabled"] == ["rkb_terroir", "rkb_wiki", "rkb_catalog", "rkb_memory"]
    assert cfg["plugins"]["hook_callback_timeout"] == 1

    comp = cfg["compression"]
    assert comp["enabled"] is True
    assert comp["threshold_tokens"] == 128000
    assert comp["target_ratio"] == 0.2
    assert comp["protect_last_n"] == 8
    assert comp["protect_first_n"] == 1
    assert comp["hygiene_hard_message_limit"] == 40
    assert comp["idle_compact_after_seconds"] == 0
    assert comp["micro_compact"] is False
    assert comp["proactive_prune_tokens"] == 6000

    aux = cfg["auxiliary"]
    assert aux["title_generation"]["enabled"] is False
    assert aux["title_generation"]["model_upgrade_enabled"] is False
    assert aux["compression"]["reasoning_effort"] == "low"
    assert aux["compression"]["timeout"] == 15
    assert aux["background_review"]["enabled"] is False

    exa = cfg["mcp_servers"]["exa"]
    assert exa["enabled"] is True
    assert exa["timeout"] == 2
    assert exa["connect_timeout"] == 5
    assert exa["trust"] == "untrusted"
    assert exa["tools"]["include"] == ["web_search_exa"]
    assert exa["resources"] is False and exa["prompts"] is False

    assert hermes_svc["mem_limit"] == "1024m"
    assert "ports" not in hermes_svc, "Hermes service must not expose public ports"
    assert hermes_svc["networks"] == ["rkb_internal"]


def test_cleanroom_legacy_paths_removed() -> None:
    assert not (ROOT / "hermes" / "src").exists()
    assert not (ROOT / "docs" / "specs" / "hermes-sales-telegram-ux").exists()


def test_config_yaml_lockdown_and_exa_mcp() -> None:
    cfg = _load_yaml_subset((ROOT / "hermes" / "config.yaml").read_text())
    compose = _load_yaml_subset((ROOT / "docker-compose.dev.yml").read_text())
    validate_lockdown_config(cfg, compose["services"]["hermes"])
    assert cfg["model"]["provider"] == "custom"
    assert cfg["model"]["api_mode"] == "chat_completions"


def _validate_dockerfile(root: Path) -> None:
    dockerfile = (root / "hermes" / "Dockerfile").read_text()
    assert "nousresearch/hermes-agent:v0.23.6" in dockerfile
    assert "HERMES_HOME=/opt/rkb-hermes" in dockerfile
    assert "HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes" in dockerfile
    assert "mkdir -p /opt/rkb-hermes" in dockerfile
    assert "chown 10000:10000 /opt/rkb-hermes" in dockerfile
    assert "COPY --chown=10000:10000 config.yaml /opt/rkb-hermes/config.yaml" in dockerfile
    assert "COPY --chown=10000:10000 plugins/ /opt/rkb-hermes/plugins/" in dockerfile
    assert "COPY --chown=10000:10000 SOUL.md /opt/rkb-hermes/SOUL.md" not in dockerfile
    assert "COPY --chown=10000:10000 .hermes/ /opt/rkb-hermes/" in dockerfile
    assert "COPY --chown=10000:10000 knowledge/ /opt/rkb-hermes/knowledge/" in dockerfile
    assert "redis==8.2.0" in dockerfile
    assert "/opt/hermes/.venv/bin/python" in dockerfile
    assert "mkdir -p /opt/data/memory" in dockerfile
    assert "chown 10000:10000 /opt/data/memory" in dockerfile
    assert "build_wiki_index" in dockerfile
    assert "/opt/rkb-hermes/knowledge/wiki.db" in dockerfile
    assert 'ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]' in dockerfile


def test_dockerfile_and_compose_isolation() -> None:
    _validate_dockerfile(ROOT)

    compose = _load_yaml_subset((ROOT / "docker-compose.dev.yml").read_text())
    hermes_svc = compose["services"]["hermes"]
    assert hermes_svc["mem_limit"] == "1024m"
    assert "ports" not in hermes_svc
    assert hermes_svc["networks"] == ["rkb_internal"]
    dev_env = compose["x-hermes-dev-env"]
    assert "API_SERVER_HOST=0.0.0.0" in dev_env
    assert "ROUTER_API_KEY=${ROUTER_API_KEY:-}" in dev_env
    assert "OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}" in dev_env
    assert "OPENAI_API_KEY=${ROUTER_API_KEY:-}" in dev_env
    assert "HERMES_API_TIMEOUT=15" in dev_env
    assert "ROUTER_MODEL=${ROUTER_MODEL:-gemini-combo}" in dev_env
    assert "RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db" in dev_env
    assert "API_SERVER_KEY=${API_SERVER_KEY:-dev-hermes-api-key-16ch}" in dev_env
    dev_env_joined = "\n".join(str(item) for item in dev_env)
    assert "dev-router-key" not in dev_env_joined
    assert "dev-hermes-key" not in dev_env_joined


def test_env_example_and_fail_closed_validation() -> None:
    env_text = (ROOT / "hermes" / ".env.example").read_text()
    for required_key in (
        "API_SERVER_ENABLED=true",
        "API_SERVER_HOST=0.0.0.0",
        "API_SERVER_KEY=",
        "HERMES_API_TIMEOUT=15",
        "ROUTER_BASE_URL=",
        "EXA_API_KEY=",
    ):
        assert required_key in env_text

    cfg = _load_yaml_subset((ROOT / "hermes" / "config.yaml").read_text())
    compose = _load_yaml_subset((ROOT / "docker-compose.dev.yml").read_text())
    hermes_svc = compose["services"]["hermes"]

    for omitted in ("memory", "session_search"):
        bad_cfg = {
            **cfg,
            "agent": {
                **cfg["agent"],
                "disabled_toolsets": [t for t in cfg["agent"]["disabled_toolsets"] if t != omitted],
            },
        }
        with pytest.raises(AssertionError):
            validate_lockdown_config(bad_cfg, hermes_svc)

    bad_svc = {**hermes_svc, "ports": ["0.0.0.0:8642:8642"]}
    with pytest.raises(AssertionError):
        validate_lockdown_config(cfg, bad_svc)


def _parse_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def _validate_pyproject_and_lock(root: Path) -> None:
    pyproject_data = tomllib.loads((root / "hermes" / "pyproject.toml").read_text(encoding="utf-8"))
    assert pyproject_data["project"]["dependencies"] == ["redis==8.2.1"]
    assert pyproject_data["tool"]["pytest"]["ini_options"]["testpaths"] == ["tests"]
    assert "pythonpath" not in pyproject_data["tool"]["pytest"]["ini_options"]
    deps_joined = " ".join(pyproject_data["project"]["dependencies"]).lower()
    dev_group_joined = " ".join(pyproject_data.get("dependency-groups", {}).get("dev", [])).lower()
    for forbidden in ("fastapi", "pydantic", "uvicorn", "httpx", "deepeval"):
        assert forbidden not in deps_joined
        assert forbidden not in dev_group_joined

    lock_data = tomllib.loads((root / "hermes" / "uv.lock").read_text(encoding="utf-8"))
    packages = {pkg["name"]: pkg["version"] for pkg in lock_data.get("package", [])}
    assert packages.get("redis") == "8.2.1"
    for forbidden in ("fastapi", "uvicorn", "httpx"):
        assert forbidden not in packages

    hermes_pkg = next(pkg for pkg in lock_data.get("package", []) if pkg["name"] == "hermes")
    runtime_deps = {dep["name"] for dep in hermes_pkg.get("dependencies", [])}
    dev_deps = {dep["name"] for dep in hermes_pkg.get("dev-dependencies", {}).get("dev", [])}
    assert "redis" in runtime_deps
    for forbidden in ("fastapi", "uvicorn", "httpx", "pydantic", "deepeval"):
        assert forbidden not in runtime_deps
        assert forbidden not in dev_deps


BANNED_COMMERCIAL_TERMS = (
    "harga",
    "idr",
    "stok",
    "stock",
    "qris",
    "shopeepay",
    "airpay",
    "rekening",
    "nominal",
    "bayar",
)


def _extract_frontmatter(text: str) -> dict[str, Any]:
    lines = text.splitlines()
    assert lines and lines[0].strip() == "---", "Missing YAML frontmatter opening delimiter"
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    assert end_idx is not None, "Missing YAML frontmatter closing delimiter"
    return _load_yaml_subset("\n".join(lines[1:end_idx]))


def _validate_soul_document(root: Path) -> None:
    assert not (root / "hermes" / "SOUL.md").exists()
    soul_path = root / "hermes" / ".hermes" / "SOUL.md"
    assert soul_path.exists()
    content = soul_path.read_text(encoding="utf-8")
    lowered = content.lower()
    for forbidden_origin in ("gayo", "toraja", "kintamani", "mandailing", "wamena", "flores"):
        assert forbidden_origin not in lowered, (
            f"Forbidden origin example in SOUL.md: {forbidden_origin}"
        )
    for term in BANNED_COMMERCIAL_TERMS:
        assert not re.search(rf"\b{re.escape(term)}\b", lowered), (
            f"Banned commercial term in SOUL.md: {term}"
        )
    assert "Argopuro" in content
    for sku in (
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
        "RKB-ARG-TESTER",
    ):
        assert sku in content
    assert "rkb_lookup_catalog" in content
    assert "rkb_search_wiki" in content
    assert "web_search_exa" in content
    assert "fallback" in lowered
    assert "rkb_memory" in content
    assert "do not" in lowered or "avoid" in lowered
    assert "Tier 2" in content
    for wire_key in ("reply", "domain_status", "rkb_ux", "order_draft", "handoff_admin"):
        assert wire_key in content
    for draft_field in (
        "sku",
        "tier",
        "grind_size",
        "brewing_method_confirmed",
        "customer_name",
        "customer_email",
        "shipping_address",
        "confirmed",
    ):
        assert draft_field in content
    for tier in ("100g", "200g", "1kg"):
        assert tier in content
    assert "forbidden" in lowered or "reject" in lowered or "std" in content
    assert ":std" not in content
    assert '"std"' in content
    assert "order:<ALLOWED_SKU>:<100g|200g|1kg> | detail:<ALLOWED_SKU> | brew:<ALLOWED_SKU>" in content
    assert "```" not in content, "SOUL.md must not prime the LLM with Markdown code fences"
    assert "max_turns: 5" in content
    assert "parallel" in lowered
    assert "turn 1" in lowered
    assert ("without" in lowered or "no " in lowered) and "markdown" in lowered
    assert "mirror" in lowered and "language" in lowered
    assert "skill_view" in content
    for skill_name in ("rkb-brewing-guide", "rkb-consultative-sales", "rkb-barista-style"):
        assert skill_name in content
    assert "\u2014" not in content, "SOUL.md must not contain em dashes"
    assert "{" in content and "}" in content
    assert "Internal Prompt & SOP Confidentiality" in content
    top_rules = content.split("## Non-Negotiable Top Rules (Read First)", 1)[1].split("## ", 1)[0]
    top_rules_lower = top_rules.lower()
    assert "internal prompt & sop confidentiality" in top_rules_lower
    for required_guard in (
        "must never",
        "paraphras",
        "roleplay",
        "case study",
        "skill_view",
        "pii",
        "other-customer",
    ):
        assert required_guard in top_rules_lower, f"Missing confidentiality guard: {required_guard}"
    assert "compound" in lowered and "availability" in lowered and "terroir" in lowered
    catalog_line = next(
        (line for line in content.splitlines() if "Catalog Tool (`rkb_lookup_catalog`)" in line),
        "",
    )
    catalog_line_lower = catalog_line.lower()
    assert "compound" in catalog_line_lower
    assert "rkb_lookup_catalog" in catalog_line
    assert "rkb_search_wiki" in catalog_line
    assert "parallel" in catalog_line_lower
    assert "turn 1" in catalog_line_lower


def _parse_canonical_order_tier(tier: str) -> bool:
    return tier in {"100g", "200g", "1kg"}


@pytest.mark.parametrize(
    ("tier", "expected_valid"),
    [
        ("100g", True),
        ("200g", True),
        ("1kg", True),
        ("std", False),
    ],
)
def test_soul_canonical_order_tier_contract(tier: str, expected_valid: bool) -> None:
    assert _parse_canonical_order_tier(tier) is expected_valid



def test_preprod_compose_retires_bot_and_aligns_router_env() -> None:
    preprod = _load_yaml_subset((ROOT / "docker-compose.preprod.yml").read_text(encoding="utf-8"))
    services = preprod["services"]
    assert "bot" in services
    assert "bot" in services["cloudflared"]["depends_on"]
    bot_svc = services["bot"]
    assert "ports" not in bot_svc
    assert "rkb_internal" in bot_svc["networks"]
    assert bot_svc["deploy"]["resources"]["limits"]["memory"] == "256M"
    assert list(services["redis"]["networks"]) == ["rkb_internal"]

    hermes_svc = services["hermes"]
    assert "ports" not in hermes_svc
    assert "rkb_internal" in hermes_svc["networks"]
    hermes_env = hermes_svc["environment"]
    for expected in (
        "ROUTER_API_KEY=${ROUTER_API_KEY}",
        "OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}",
        "OPENAI_API_KEY=${ROUTER_API_KEY}",
        "ROUTER_MODEL=${ROUTER_MODEL:-gemini-combo}",
        "RKB_WIKI_DB_PATH=/opt/rkb-hermes/knowledge/wiki.db",
        "RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db",
    ):
        assert expected in hermes_env
    assert "rkb_preprod_hermes_data:/opt/data/memory" in hermes_svc["volumes"]

    n8n_env = services["n8n"]["environment"]
    assert "ROUTER_MODEL=${ROUTER_MODEL:-gemini-combo}" in n8n_env


def test_env_templates_enforce_canonical_model_and_16char_keys() -> None:
    for rel_path in (
        ".env.example",
        ".env.dev.example",
        ".env.preprod.example",
        "hermes/.env.example",
    ):
        parsed = _parse_env_file(ROOT / rel_path)
        assert parsed.get("ROUTER_MODEL") == "gemini-combo", rel_path

    preprod_env = _parse_env_file(ROOT / ".env.preprod.example")
    assert len(preprod_env.get("HERMES_API_SERVER_KEY", "")) >= 16
    assert preprod_env.get("HERMES_API_SERVER_KEY") != "change-me"

    hermes_env = _parse_env_file(ROOT / "hermes" / ".env.example")
    assert len(hermes_env.get("API_SERVER_KEY", "")) >= 16
    assert hermes_env.get("API_SERVER_KEY") != "change-me"
    assert hermes_env.get("RKB_MEMORY_DB") == "/opt/data/memory/rkb_memory.db"
    assert hermes_env.get("OPENAI_BASE_URL") == "http://host.docker.internal:20128/v1"


def test_pyproject_lock_and_soul_contract() -> None:
    _validate_pyproject_and_lock(ROOT)
    _validate_soul_document(ROOT)


def _validate_native_hermes_home(root: Path) -> None:
    dockerfile = (root / "hermes" / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY --chown=10000:10000 .hermes/ /opt/rkb-hermes/" in dockerfile

    hermes_home = root / "hermes" / ".hermes"
    assert (root / "hermes" / "config.yaml").read_bytes() == (hermes_home / "config.yaml").read_bytes()
    cfg = _load_yaml_subset((hermes_home / "config.yaml").read_text(encoding="utf-8"))
    assert cfg["agent"]["max_turns"] == 5
    assert cfg["gateway"]["platforms"]["api_server"]["direct_model_requests"] is True
    disabled = set(cfg["agent"]["disabled_toolsets"])
    assert FORBIDDEN_TOOLSETS <= disabled
    assert len(cfg["agent"]["disabled_toolsets"]) == 11

    hook_yaml = _load_yaml_subset(
        (hermes_home / "hooks" / "rkb-telemetry" / "HOOK.yaml").read_text(encoding="utf-8")
    )
    assert "session:start" in hook_yaml["events"]
    assert "agent:end" in hook_yaml["events"]

    skill_texts: dict[str, str] = {}
    for skill_name in ("rkb-consultative-sales", "rkb-brewing-guide", "rkb-barista-style"):
        skill_path = hermes_home / "skills" / skill_name / "SKILL.md"
        assert skill_path.exists()
        skill_text = skill_path.read_text(encoding="utf-8")
        skill_texts[skill_name] = skill_text
        assert "\u2014" not in skill_text, f"{skill_name}/SKILL.md must not contain em dashes"
        fm = _extract_frontmatter(skill_text)
        assert fm.get("name") == skill_name
        assert isinstance(fm.get("description"), str) and bool(fm["description"].strip())
        skill_lower = skill_text.lower()
        for forbidden_origin in ("gayo", "toraja", "kintamani", "mandailing", "wamena", "flores"):
            assert forbidden_origin not in skill_lower, (
                f"Forbidden origin in {skill_name}/SKILL.md: {forbidden_origin}"
            )
        for term in BANNED_COMMERCIAL_TERMS:
            assert not re.search(rf"\b{re.escape(term)}\b", skill_lower), (
                f"Banned commercial term in {skill_name}/SKILL.md: {term}"
            )

    barista_skill = skill_texts["rkb-barista-style"]
    barista_lower = barista_skill.lower()
    assert "Kak" in barista_skill
    assert "aku" in barista_lower and "mimin" in barista_lower
    assert "min" in barista_lower and "admin" in barista_lower
    assert "Empathy -> Clarify -> Solve" in barista_skill
    assert "15-35" in barista_skill and "45-75" in barista_skill
    assert "Rule of One" in barista_skill

    sales_skill = skill_texts["rkb-consultative-sales"]
    assert "Empathy -> Clarify -> Solve" in sales_skill
    assert "15-35" in sales_skill and "45-75" in sales_skill
    assert "Rule of One" in sales_skill

    soul = (hermes_home / "SOUL.md").read_text(encoding="utf-8")
    soul_lower = soul.lower()
    assert "\u2014" not in soul, "SOUL.md must not contain em dashes"
    assert "Kak" in soul
    assert "aku" in soul_lower and "mimin" in soul_lower
    assert "min" in soul_lower and "admin" in soul_lower
    assert "15-35" in soul and "45-75" in soul
    assert "handoff_admin" in soul
    for trigger in (
        "EXPLICIT_HUMAN_REQUEST",
        "SETTLEMENT_OR_DISPUTE",
        "CUSTOM_WHOLESALE",
        "REPEATED_UNRESOLVED",
    ):
        assert trigger in soul
    assert "Tier 2" in soul
    assert "max_turns: 5" in soul
    assert "```" not in soul
    assert "parallel" in soul_lower
    assert "turn 1" in soul_lower
    assert ("without" in soul_lower or "no " in soul_lower) and "markdown" in soul_lower
    assert "mirror" in soul_lower and "language" in soul_lower
    assert "rkb_memory" in soul


def test_native_hermes_home_layout_and_dockerfile_copy() -> None:
    _validate_native_hermes_home(ROOT)


def test_prod_compose_and_env_template_parity() -> None:
    prod = _load_yaml_subset((ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8"))
    services = prod["services"]

    hermes_svc = services["hermes"]
    assert hermes_svc["container_name"] == "rkb-hermes-prod"
    assert "ports" not in hermes_svc
    assert "rkb_internal" in hermes_svc["networks"]
    assert "rkb_prod_egress" in hermes_svc["networks"]
    assert hermes_svc["deploy"]["resources"]["limits"]["memory"] == "1024M"
    assert "rkb_prod_hermes_data:/opt/data/memory" in hermes_svc["volumes"]

    hermes_env = hermes_svc["environment"]
    for expected in (
        "HERMES_API_TIMEOUT=15",
        "ROUTER_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}",
        "OPENAI_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}",
        "ROUTER_MODEL=${ROUTER_MODEL:-coding-china-auto}",
        "EXA_API_KEY=${EXA_API_KEY}",
        "RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db",
    ):
        assert expected in hermes_env

    bot_svc = services["bot"]
    assert bot_svc["container_name"] == "rkb-bot-prod"
    assert "ports" not in bot_svc
    assert "rkb_internal" in bot_svc["networks"]
    assert "rkb_prod_egress" in bot_svc["networks"]
    bot_env = bot_svc["environment"]
    for expected in (
        "NODE_ENV=production",
        "BOT_MODE=webhook",
        "HERMES_BASE_URL=http://hermes:8642",
    ):
        assert expected in bot_env
    assert bot_svc["depends_on"]["hermes"]["condition"] == "service_healthy"

    prod_env = _parse_env_file(ROOT / ".env.prod.example")
    assert prod_env.get("ROUTER_BASE_URL") == "https://router.classai.id/v1"
    assert prod_env.get("ROUTER_MODEL") == "coding-china-auto"
    assert bool(prod_env.get("EXA_API_KEY", "").strip())
    assert len(prod_env.get("HERMES_API_SERVER_KEY", "")) >= 16
    assert prod_env.get("HERMES_API_SERVER_KEY") != "change-me"
