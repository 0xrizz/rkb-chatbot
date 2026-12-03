from __future__ import annotations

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
    assert cfg["agent"]["max_turns"] == 3
    assert cfg["plugins"]["enabled"] == ["rkb_terroir", "rkb_wiki", "rkb_catalog", "rkb_memory"]
    assert cfg["plugins"]["hook_callback_timeout"] == 1

    exa = cfg["mcp_servers"]["exa"]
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


def test_dockerfile_and_compose_isolation() -> None:
    dockerfile = (ROOT / "hermes" / "Dockerfile").read_text()
    assert "nousresearch/hermes-agent:v0.23.6" in dockerfile
    assert "HERMES_HOME=/opt/data" in dockerfile
    assert "COPY --chown=10000:10000 plugins/ /opt/data/plugins/" in dockerfile
    assert "build_wiki_index" in dockerfile
    assert "/opt/data/knowledge/wiki.db" in dockerfile
    assert 'ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]' in dockerfile

    compose = _load_yaml_subset((ROOT / "docker-compose.dev.yml").read_text())
    hermes_svc = compose["services"]["hermes"]
    assert hermes_svc["mem_limit"] == "1024m"
    assert "ports" not in hermes_svc
    assert hermes_svc["networks"] == ["rkb_internal"]
    assert "API_SERVER_HOST=0.0.0.0" in compose["x-hermes-dev-env"]


def test_env_example_and_fail_closed_validation() -> None:
    env_text = (ROOT / "hermes" / ".env.example").read_text()
    for required_key in (
        "API_SERVER_ENABLED=true",
        "API_SERVER_HOST=0.0.0.0",
        "API_SERVER_KEY=",
        "HERMES_API_TIMEOUT=3",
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
