"""Non-blocking gateway telemetry hook for RKB Hermes sessions."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

_HERMES_HOME = Path(__file__).resolve().parents[2]
_PLUGINS_DIR = str(_HERMES_HOME / "plugins")
_REPO_ROOT = _HERMES_HOME.parents[1]
for _path in (str(_HERMES_HOME), str(_REPO_ROOT)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

try:
    from hermes.plugins._rkb_telemetry import emit_otel_event
except ImportError:  # pragma: no cover - container fallback (/opt/rkb-hermes/plugins)
    import types as _types

    if "rkb_plugins" not in sys.modules:
        _pkg = _types.ModuleType("rkb_plugins")
        _pkg.__path__ = [_PLUGINS_DIR]
        sys.modules["rkb_plugins"] = _pkg
    from rkb_plugins._rkb_telemetry import emit_otel_event


def handle(event: str, context: dict[str, Any] | None = None) -> None:
    """Emit redacted OTel GenAI telemetry without ever blocking or raising."""
    try:
        ctx = context if isinstance(context, dict) else {}
        operation = "invoke_agent" if event == "session:start" else "chat"
        raw_duration = ctx.get("duration_ms", 0.0)
        duration_ms = (
            float(raw_duration)
            if isinstance(raw_duration, int | float) and not isinstance(raw_duration, bool)
            else 0.0
        )
        emit_otel_event(
            operation=operation,
            session_id=ctx.get("session_id") if isinstance(ctx.get("session_id"), str) else None,
            duration_ms=duration_ms,
            model=ctx.get("model") if isinstance(ctx.get("model"), str) else None,
            input_tokens=ctx.get("input_tokens") if isinstance(ctx.get("input_tokens"), int) else None,
            output_tokens=ctx.get("output_tokens") if isinstance(ctx.get("output_tokens"), int) else None,
            hook_name=str(event) if event else "rkb-telemetry",
            wiki_abstained=ctx.get("wiki_abstained")
            if isinstance(ctx.get("wiki_abstained"), bool)
            else None,
            handoff_admin=ctx.get("handoff_admin")
            if isinstance(ctx.get("handoff_admin"), bool)
            else None,
        )
    except Exception:
        return None
