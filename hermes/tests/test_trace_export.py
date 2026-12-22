"""Unit and contract tests for SanitizedOfflineTraceV1 trace-export serializer."""

from __future__ import annotations

import copy
import sys
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins._rkb_trace_export import (  # noqa: E402
    serialize_offline_trace,
    to_deepeval_multi_turn,
    to_deepeval_single_turn,
)


def _valid_record(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "schema_version": "1.0.0",
        "trace_source": "eval_fixture",
        "session_hash": "0123456789abcdef",
        "is_eval_session": True,
        "timestamp_utc": "2026-12-22T10:00:00Z",
        "turn_index": 0,
        "user_text_redacted": "Ada Arabica Cikas?",
        "assistant_reply_redacted": "Ada stok RKB-ARG-CIKAS.",
        "domain_status": "OK",
        "handoff_admin": False,
        "wiki_abstained": False,
        "latency_ms": 142.5,
        "tools_called": ["rkb_catalog_lookup"],
        "pii_scrubber_version": "id-pii-v1",
    }
    base.update(overrides)
    return base


def test_serialize_valid_record_preserves_allowlisted_fields() -> None:
    raw = _valid_record()
    result = serialize_offline_trace(raw)

    assert result == raw
    assert result["schema_version"] == "1.0.0"
    assert result["session_hash"] == "0123456789abcdef"
    assert result["turn_index"] == 0
    assert result["tools_called"] == ["rkb_catalog_lookup"]
    # Defensive copy: mutating returned tools_called does not mutate input.
    result["tools_called"].append("mutated")
    assert raw["tools_called"] == ["rkb_catalog_lookup"]


def test_serialize_valid_record_without_optional_fields() -> None:
    raw = _valid_record()
    del raw["turn_index"]
    del raw["handoff_admin"]
    del raw["wiki_abstained"]

    result = serialize_offline_trace(raw)

    assert "turn_index" not in result
    assert "handoff_admin" not in result
    assert "wiki_abstained" not in result
    assert result["schema_version"] == "1.0.0"


def test_to_deepeval_single_turn_maps_name_only_tools_and_metadata() -> None:
    raw = _valid_record(tools_called=["rkb_catalog_lookup", "rkb_wiki_search"])
    mapped = to_deepeval_single_turn(raw)

    assert mapped["input"] == "Ada Arabica Cikas?"
    assert mapped["actual_output"] == "Ada stok RKB-ARG-CIKAS."
    assert mapped["tools_called"] == [
        {"name": "rkb_catalog_lookup"},
        {"name": "rkb_wiki_search"},
    ]
    for tool_call in mapped["tools_called"]:
        assert set(tool_call.keys()) == {"name"}

    assert mapped["additional_metadata"] == {
        "trace_source": "eval_fixture",
        "session_hash": "0123456789abcdef",
        "is_eval_session": True,
        "timestamp_utc": "2026-12-22T10:00:00Z",
        "turn_index": 0,
        "domain_status": "OK",
        "handoff_admin": False,
        "wiki_abstained": False,
        "latency_ms": 142.5,
        "pii_scrubber_version": "id-pii-v1",
    }


def test_to_deepeval_single_turn_omits_absent_optional_metadata() -> None:
    raw = _valid_record()
    del raw["turn_index"]
    del raw["handoff_admin"]
    del raw["wiki_abstained"]

    mapped = to_deepeval_single_turn(raw)

    assert "turn_index" not in mapped["additional_metadata"]
    assert "handoff_admin" not in mapped["additional_metadata"]
    assert "wiki_abstained" not in mapped["additional_metadata"]


def test_to_deepeval_multi_turn_groups_and_sorts_by_turn_index_and_timestamp() -> None:
    records = [
        _valid_record(
            session_hash="aaaaaaaaaaaaaaaa",
            turn_index=2,
            timestamp_utc="2026-12-22T10:02:00Z",
            user_text_redacted="Second",
            assistant_reply_redacted="Reply 2",
            tools_called=["rkb_wiki_search"],
        ),
        _valid_record(
            session_hash="bbbbbbbbbbbbbbbb",
            turn_index=0,
            timestamp_utc="2026-12-22T10:05:00Z",
            user_text_redacted="Other session",
            assistant_reply_redacted="Other reply",
            tools_called=[],
        ),
        _valid_record(
            session_hash="aaaaaaaaaaaaaaaa",
            turn_index=0,
            timestamp_utc="2026-12-22T10:01:00Z",
            user_text_redacted="First-late",
            assistant_reply_redacted="Reply 1-late",
            tools_called=["rkb_catalog_lookup"],
        ),
        _valid_record(
            session_hash="aaaaaaaaaaaaaaaa",
            timestamp_utc="2026-12-22T10:00:00Z",
            user_text_redacted="First-early-no-index",
            assistant_reply_redacted="Reply 1-early",
            tools_called=[],
        ),
    ]
    del records[3]["turn_index"]

    grouped = to_deepeval_multi_turn(records)

    assert set(grouped.keys()) == {"aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"}
    conv_a = grouped["aaaaaaaaaaaaaaaa"]
    assert conv_a["thread_id"] == "aaaaaaaaaaaaaaaa"
    turns_a = conv_a["turns"]
    assert [t["content"] for t in turns_a] == [
        "First-early-no-index",
        "Reply 1-early",
        "First-late",
        "Reply 1-late",
        "Second",
        "Reply 2",
    ]
    assert [t["role"] for t in turns_a] == [
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
        "assistant",
    ]
    for turn in turns_a:
        if turn["role"] == "user":
            assert "tools_called" not in turn
        else:
            assert "tools_called" in turn
            for tc in turn["tools_called"]:
                assert set(tc.keys()) == {"name"}

    assert turns_a[3]["tools_called"] == [{"name": "rkb_catalog_lookup"}]
    assert turns_a[5]["tools_called"] == [{"name": "rkb_wiki_search"}]
    assert grouped["bbbbbbbbbbbbbbbb"]["thread_id"] == "bbbbbbbbbbbbbbbb"
    assert len(grouped["bbbbbbbbbbbbbbbb"]["turns"]) == 2


@pytest.mark.parametrize(
    ("forbidden_key", "secret_value"),
    [
        ("chat_id", "9988776655"),
        ("phone", "+6281234567890"),
        ("email", "customer@example.com"),
        ("tool_args", '{"address":"Jl. Secret No. 42"}'),
    ],
)
def test_reject_forbidden_keys_fail_closed_without_logging_raw_values(
    forbidden_key: str,
    secret_value: str,
    capsys: pytest.CaptureFixture[str],
) -> None:
    raw = _valid_record(**{forbidden_key: secret_value})

    with pytest.raises(ValueError) as exc_info:
        serialize_offline_trace(raw)

    assert forbidden_key in str(exc_info.value)
    assert secret_value not in str(exc_info.value)
    captured = capsys.readouterr()
    assert captured.out == ""
    assert secret_value not in captured.err


def _make_invalid_case(case: str) -> dict[str, Any]:
    raw = copy.deepcopy(_valid_record())
    if case == "missing_pii_scrubber_ver":
        del raw["pii_scrubber_version"]
    elif case == "invalid_session_hash_len":
        raw["session_hash"] = "01234567"
    elif case == "invalid_domain_status":
        raw["domain_status"] = "UNKNOWN_STATUS"
    elif case == "negative_turn_index":
        raw["turn_index"] = -1
    elif case == "negative_latency_ms":
        raw["latency_ms"] = -0.1
    elif case == "unknown_extra_key":
        raw["unexpected_field"] = "nope"
    elif case == "invalid_schema_version":
        raw["schema_version"] = "2.0.0"
    elif case == "invalid_trace_source":
        raw["trace_source"] = "prod_stdout"
    elif case == "uppercase_session_hash":
        raw["session_hash"] = "0123456789ABCDEF"
    elif case == "session_hash_trailing_newline":
        raw["session_hash"] = "0123456789abcdef\n"
    elif case == "empty_pii_scrubber_ver":
        raw["pii_scrubber_version"] = ""
    elif case == "bool_turn_index":
        raw["turn_index"] = True
    elif case == "bool_latency_ms":
        raw["latency_ms"] = False
    elif case == "nan_latency_ms":
        raw["latency_ms"] = float("nan")
    elif case == "naive_timestamp_utc":
        raw["timestamp_utc"] = "2026-12-22T10:00:00"
    elif case == "non_string_tool_entry":
        raw["tools_called"] = [{"name": "rkb_catalog_lookup"}]
    else:
        raise AssertionError(f"Unhandled case: {case}")
    return raw


@pytest.mark.parametrize(
    "case",
    [
        "missing_pii_scrubber_ver",
        "invalid_session_hash_len",
        "invalid_domain_status",
        "negative_turn_index",
        "negative_latency_ms",
        "unknown_extra_key",
        "invalid_schema_version",
        "invalid_trace_source",
        "uppercase_session_hash",
        "session_hash_trailing_newline",
        "empty_pii_scrubber_ver",
        "bool_turn_index",
        "bool_latency_ms",
        "nan_latency_ms",
        "naive_timestamp_utc",
        "non_string_tool_entry",
    ],
)
def test_serialize_rejects_invalid_cases_fail_closed(case: str) -> None:
    raw = _make_invalid_case(case)
    with pytest.raises(ValueError):
        serialize_offline_trace(raw)
