"""Contract tests for Hermes background_review configuration parity (HNR-002 / TECH-082)."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = REPO_ROOT / "hermes" / "config.yaml"
DOT_HERMES_CONFIG_PATH = REPO_ROOT / "hermes" / ".hermes" / "config.yaml"
HOOK_PATH = REPO_ROOT / "hermes" / "cont-init.d" / "03-rkb-sync-data-config"
DOCKERFILE_PATH = REPO_ROOT / "hermes" / "Dockerfile"


def _load_yaml(path: Path) -> dict[str, Any]:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(data, dict), f"{path} must parse to a YAML mapping"
    return data


def test_hermes_configs_are_identical() -> None:
    """hermes/config.yaml and hermes/.hermes/config.yaml must stay byte-for-byte in sync."""
    assert CONFIG_PATH.read_text(encoding="utf-8") == DOT_HERMES_CONFIG_PATH.read_text(
        encoding="utf-8"
    )


def test_background_review_disabled_in_both_configs() -> None:
    """HNR-002 audit on v0.23.6 observed extra unbudgeted LLM calls -> fail closed to false."""
    for path in (CONFIG_PATH, DOT_HERMES_CONFIG_PATH):
        cfg = _load_yaml(path)
        aux = cfg.get("auxiliary")
        assert isinstance(aux, dict), f"{path}: missing auxiliary section"
        bg = aux.get("background_review")
        assert isinstance(bg, dict), f"{path}: missing auxiliary.background_review section"
        assert bg.get("enabled") is False, (
            f"{path}: auxiliary.background_review.enabled must be False per TECH-082 / HNR-002"
        )


def _run_hook(config_path: Path) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["RKB_DATA_CONFIG_PATH"] = str(config_path)
    env["RKB_HERMES_PYTHON"] = sys.executable
    return subprocess.run(
        [str(HOOK_PATH)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_sync_hook_exists_and_is_executable() -> None:
    """HNR-005: cont-init.d hook must exist and have executable bit set."""
    assert HOOK_PATH.is_file(), f"Missing s6-overlay hook: {HOOK_PATH}"
    assert os.access(HOOK_PATH, os.X_OK), f"Hook must be executable: {HOOK_PATH}"


def test_sync_hook_noop_when_config_absent(tmp_path: Path) -> None:
    """HNR-005: Exit 0 silently without creating config.yaml on fresh volumes."""
    missing = tmp_path / "config.yaml"
    res = _run_hook(missing)
    assert res.returncode == 0, res.stderr
    assert res.stdout == ""
    assert not missing.exists()


def test_sync_hook_patches_missing_block_preserving_keys_mode_and_memory(tmp_path: Path) -> None:
    """HNR-005: Enforce auxiliary.background_review.enabled=false without clobbering state."""
    cfg_path = tmp_path / "config.yaml"
    memory_dir = tmp_path / "memory"
    memory_dir.mkdir()
    memory_file = memory_dir / "note.txt"
    memory_file.write_text("keep-me", encoding="utf-8")

    initial: dict[str, Any] = {
        "_config_version": 12,
        "model": {"default": "test-model"},
        "agent": {"max_turns": 2},
        "plugins": {"enabled": True},
        "mcp_servers": {"sheets": {"command": "echo"}},
    }
    cfg_path.write_text(yaml.safe_dump(initial, sort_keys=False), encoding="utf-8")
    os.chmod(cfg_path, 0o640)

    res = _run_hook(cfg_path)
    assert res.returncode == 0, res.stderr

    updated = _load_yaml(cfg_path)
    assert updated["auxiliary"]["background_review"]["enabled"] is False
    for key, expected in initial.items():
        assert updated[key] == expected
    assert stat.S_IMODE(os.stat(cfg_path).st_mode) == 0o640
    assert memory_file.read_text(encoding="utf-8") == "keep-me"


def test_sync_hook_is_idempotent_when_already_disabled(tmp_path: Path) -> None:
    """HNR-005: Skip rewriting config.yaml when auxiliary.background_review.enabled is False."""
    cfg_path = tmp_path / "config.yaml"
    cfg_path.write_text(
        yaml.safe_dump(
            {
                "_config_version": 12,
                "auxiliary": {"background_review": {"enabled": False}},
            },
            sort_keys=False,
        ),
        encoding="utf-8",
    )
    first = _run_hook(cfg_path)
    assert first.returncode == 0, first.stderr

    mtime_before = cfg_path.stat().st_mtime_ns
    time.sleep(0.02)
    second = _run_hook(cfg_path)
    assert second.returncode == 0, second.stderr
    assert cfg_path.stat().st_mtime_ns == mtime_before


def test_dockerfile_installs_sync_hook_with_chmod_0755() -> None:
    """HNR-005: Dockerfile must install hook to /etc/cont-init.d with --chmod=0755."""
    dockerfile = DOCKERFILE_PATH.read_text(encoding="utf-8")
    expected = (
        "COPY --chmod=0755 cont-init.d/03-rkb-sync-data-config "
        "/etc/cont-init.d/03-rkb-sync-data-config"
    )
    assert expected in dockerfile.splitlines()
