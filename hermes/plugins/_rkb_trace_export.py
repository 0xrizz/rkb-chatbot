"""Allowlist-first SanitizedOfflineTraceV1 serializer and DeepEval dict mappers."""

from __future__ import annotations

import math
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from typing import Any

SCHEMA_VERSION = "1.0.0"

ALLOWED_TRACE_SOURCES: frozenset[str] = frozenset(
    {"qa_live", "offline_state_db", "hermes_wire_fallback", "eval_fixture"}
)

ALLOWED_DOMAIN_STATUSES: frozenset[str] = frozenset(
    {
        "OK",
        "ORIGIN_REJECTED",
        "VALIDATION_FAILED",
        "MEMORY_REJECTED",
        "INSUFFICIENT_CONTEXT",
        "WIRE_FALLBACK",
    }
)

REQUIRED_KEYS: frozenset[str] = frozenset(
    {
        "schema_version",
        "trace_source",
        "session_hash",
        "is_eval_session",
        "timestamp_utc",
        "user_text_redacted",
        "assistant_reply_redacted",
        "domain_status",
        "latency_ms",
        "tools_called",
        "pii_scrubber_version",
    }
)

OPTIONAL_KEYS: frozenset[str] = frozenset({"turn_index", "handoff_admin", "wiki_abstained"})

ALLOWED_KEYS: frozenset[str] = REQUIRED_KEYS | OPTIONAL_KEYS

_SESSION_HASH_RE: re.Pattern[str] = re.compile(r"\A[0-9a-f]{16}\Z")

_ADDITIONAL_METADATA_KEYS: tuple[str, ...] = (
    "trace_source",
    "session_hash",
    "is_eval_session",
    "timestamp_utc",
    "turn_index",
    "domain_status",
    "handoff_admin",
    "wiki_abstained",
    "latency_ms",
    "pii_scrubber_version",
)


def _parse_timestamp_utc(value: Any) -> datetime:
    if not isinstance(value, str) or ("T" not in value and "t" not in value):
        raise ValueError("timestamp_utc must be an RFC 3339 date-time string")
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as exc:
        raise ValueError("timestamp_utc must be a valid RFC 3339 date-time string") from exc
    if parsed.tzinfo is None:
        raise ValueError("timestamp_utc must include timezone offset")
    return parsed.astimezone(UTC)


def _validate_non_bool_int(name: str, value: Any, *, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ValueError(f"{name} must be an integer >= {minimum}")
    return value


def _validate_latency_ms(value: Any) -> int | float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError("latency_ms must be a finite number >= 0")
    if not math.isfinite(float(value)) or value < 0:
        raise ValueError("latency_ms must be a finite number >= 0")
    return value


def _validate_tools_called(value: Any) -> list[str]:
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValueError("tools_called must be a list of strings")
    return list(value)


def _validate_record(record: Mapping[str, Any]) -> tuple[dict[str, Any], datetime]:
    if not isinstance(record, Mapping):
        raise ValueError("trace record must be a mapping")

    extra_keys = sorted(str(key) for key in record if not isinstance(key, str) or key not in ALLOWED_KEYS)
    if extra_keys:
        raise ValueError(f"Unallowlisted trace properties: {', '.join(extra_keys)}")

    missing_keys = sorted(REQUIRED_KEYS - record.keys())
    if missing_keys:
        raise ValueError(f"Missing required trace properties: {', '.join(missing_keys)}")

    if record["schema_version"] != SCHEMA_VERSION:
        raise ValueError(f"schema_version must equal {SCHEMA_VERSION!r}")

    trace_source = record["trace_source"]
    if not isinstance(trace_source, str) or trace_source not in ALLOWED_TRACE_SOURCES:
        raise ValueError("trace_source is not in allowed enum")

    session_hash = record["session_hash"]
    if not isinstance(session_hash, str) or _SESSION_HASH_RE.match(session_hash) is None:
        raise ValueError("session_hash must be 16 lowercase hexadecimal characters")

    is_eval_session = record["is_eval_session"]
    if not isinstance(is_eval_session, bool):
        raise ValueError("is_eval_session must be a boolean")

    timestamp_utc = record["timestamp_utc"]
    parsed_ts = _parse_timestamp_utc(timestamp_utc)

    user_text_redacted = record["user_text_redacted"]
    if not isinstance(user_text_redacted, str):
        raise ValueError("user_text_redacted must be a string")

    assistant_reply_redacted = record["assistant_reply_redacted"]
    if not isinstance(assistant_reply_redacted, str):
        raise ValueError("assistant_reply_redacted must be a string")

    domain_status = record["domain_status"]
    if not isinstance(domain_status, str) or domain_status not in ALLOWED_DOMAIN_STATUSES:
        raise ValueError("domain_status is not in allowed enum")

    pii_scrubber_version = record["pii_scrubber_version"]
    if not isinstance(pii_scrubber_version, str) or len(pii_scrubber_version) < 1:
        raise ValueError("pii_scrubber_version must be a non-empty string")

    validated: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "trace_source": trace_source,
        "session_hash": session_hash,
        "is_eval_session": is_eval_session,
        "timestamp_utc": timestamp_utc,
        "user_text_redacted": user_text_redacted,
        "assistant_reply_redacted": assistant_reply_redacted,
        "domain_status": domain_status,
        "latency_ms": _validate_latency_ms(record["latency_ms"]),
        "tools_called": _validate_tools_called(record["tools_called"]),
        "pii_scrubber_version": pii_scrubber_version,
    }

    if "turn_index" in record:
        validated["turn_index"] = _validate_non_bool_int("turn_index", record["turn_index"])
    if "handoff_admin" in record:
        if not isinstance(record["handoff_admin"], bool):
            raise ValueError("handoff_admin must be a boolean")
        validated["handoff_admin"] = record["handoff_admin"]
    if "wiki_abstained" in record:
        if not isinstance(record["wiki_abstained"], bool):
            raise ValueError("wiki_abstained must be a boolean")
        validated["wiki_abstained"] = record["wiki_abstained"]

    return validated, parsed_ts


def serialize_offline_trace(record: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and return an allowlist-only SanitizedOfflineTraceV1 dict."""
    validated, _ = _validate_record(record)
    return validated


def to_deepeval_single_turn(record: Mapping[str, Any]) -> dict[str, Any]:
    """Map a SanitizedOfflineTraceV1 record to a DeepEval LLMTestCase-compatible dict."""
    validated = serialize_offline_trace(record)
    return {
        "input": validated["user_text_redacted"],
        "actual_output": validated["assistant_reply_redacted"],
        "tools_called": [{"name": name} for name in validated["tools_called"]],
        "additional_metadata": {
            key: validated[key] for key in _ADDITIONAL_METADATA_KEYS if key in validated
        },
    }


def to_deepeval_multi_turn(
    records: Iterable[Mapping[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Group records by session_hash sorted by (turn_index ?? 0, timestamp_utc)."""
    grouped: dict[str, list[tuple[int, datetime, dict[str, Any]]]] = defaultdict(list)
    for record in records:
        validated, parsed_ts = _validate_record(record)
        sort_turn = validated.get("turn_index", 0)
        grouped[validated["session_hash"]].append((sort_turn, parsed_ts, validated))

    result: dict[str, dict[str, Any]] = {}
    for session_hash, items in grouped.items():
        items.sort(key=lambda entry: (entry[0], entry[1]))
        turns: list[dict[str, Any]] = []
        for _, _, item in items:
            turns.append({"role": "user", "content": item["user_text_redacted"]})
            turns.append(
                {
                    "role": "assistant",
                    "content": item["assistant_reply_redacted"],
                    "tools_called": [{"name": name} for name in item["tools_called"]],
                }
            )
        result[session_hash] = {"thread_id": session_hash, "turns": turns}
    return result
