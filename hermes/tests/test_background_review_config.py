"""Contract tests for Hermes background_review configuration parity (HNR-002 / TECH-082)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = REPO_ROOT / "hermes" / "config.yaml"
DOT_HERMES_CONFIG_PATH = REPO_ROOT / "hermes" / ".hermes" / "config.yaml"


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
