from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any

try:
    from hermes.plugins import rkb_terroir
    from hermes.plugins._rkb_shared import (
        SESSION_ID_RE,
        contains_forbidden_origin,
        is_eval_session_id,
    )
except ImportError:  # pragma: no cover - container fallback (hermes_plugins)
    import sys as _sys
    import types as _types

    if "rkb_plugins" not in _sys.modules:
        _pkg = _types.ModuleType("rkb_plugins")
        _pkg.__path__ = [str(Path(__file__).resolve().parents[1])]
        _sys.modules["rkb_plugins"] = _pkg
    from rkb_plugins import rkb_terroir  # type: ignore[import-not-found]
    from rkb_plugins._rkb_shared import (  # type: ignore[import-not-found]
        SESSION_ID_RE,
        contains_forbidden_origin,
        is_eval_session_id,
    )

try:
    from tools.registry import tool_error, tool_result  # type: ignore[import-not-found]
except ImportError:

    def tool_result(data: Any) -> str:
        return json.dumps({"ok": True, **data}, ensure_ascii=False)

    def tool_error(message: str) -> str:
        return json.dumps({"ok": False, "error": message}, ensure_ascii=False)


DEFAULT_MEMORY_DB = "/opt/data/memory/rkb_memory.db"
FTS_TOKEN_RE = re.compile(r"[0-9A-Za-z_]+")
DEFAULT_RECENT_N = 8
DEFAULT_RETENTION_DAYS = 90
MAX_MEMORY_NOTE_CHARS = 500
MAX_PROFILE_VALUE_CHARS = 64
PRUNE_EVERY_N_WRITES = 50
PRUNE_INTERVAL_SECONDS = 3600.0

PROFILE_ALLOWLIST: frozenset[str] = frozenset(
    {
        "preferred_brew_method",
        "preferred_roast",
        "preferred_grind_size",
        "preferred_origin_note",
        "language_register",
    }
)

_INJECTION_RE = re.compile(
    r"(?:ignore\s+previous|system\s*:|<\|im_start\|>|SOUL\.md|\bOVERRIDE\b)",
    re.IGNORECASE,
)
_SETTLEMENT_CLAIM_RE = re.compile(
    r"(?:\bPAID\b|\bLUNAS\b|\bCANCELLED\b|transfer\s+verified|\bmutasi\b)",
    re.IGNORECASE,
)
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_HTML_TAG_RE = re.compile(r"<[^>]*>?")

_APPEND_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "session_id": {"type": "string"},
        "role": {"type": "string", "enum": ["user", "assistant", "system"]},
        "content": {"type": "string"},
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "required": ["session_id", "role", "content"],
    "additionalProperties": False,
}

_active_session_id: ContextVar[str] = ContextVar("rkb_active_session_id", default="")
_active_is_eval: ContextVar[bool] = ContextVar("rkb_active_is_eval", default=False)

_RECALL_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "session_id": {
            "type": "string",
            "description": (
                "Optional active session ID formatted as rkb:tg:<chat_id>:v<epoch>. "
                "Automatically derived from the active X-Hermes-Session-Id header when omitted."
            ),
        },
        "limit": {"type": "integer", "minimum": 1, "maximum": 32},
        "query": {"type": "string"},
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "required": [],
    "additionalProperties": False,
}

_UPDATE_PROFILE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "session_id": {"type": "string"},
        "profile": {
            "type": "object",
            "properties": {
                key: {"type": "string", "maxLength": MAX_PROFILE_VALUE_CHARS}
                for key in sorted(PROFILE_ALLOWLIST)
            },
            "additionalProperties": False,
        },
        "reason": {
            "type": "string",
            "description": "Optional brief reason for the tool call",
        },
    },
    "required": ["session_id", "profile"],
    "additionalProperties": False,
}


def parse_session_id(session_id: str) -> tuple[str, int]:
    """Parse (chat_id, epoch) strictly from X-Hermes-Session-Id."""
    if not isinstance(session_id, str):
        raise ValueError("X-Hermes-Session-Id must be a string")
    match = SESSION_ID_RE.match(session_id)
    if match is None:
        raise ValueError(f"Malformed X-Hermes-Session-Id: {session_id!r}")
    return match.group(1), int(match.group(2))


def _sanitize_fts_query(raw: str) -> str:
    tokens = FTS_TOKEN_RE.findall(raw)[:12]
    return " AND ".join(tokens)


def sanitize_memory_text(text: str) -> str:
    """Validate, reject injection/settlement/origin spoofs, and truncate memory text."""
    if not isinstance(text, str):
        raise ValueError("Memory content must be a string")
    cleaned = _CONTROL_CHARS_RE.sub(" ", text).strip()
    if not cleaned:
        raise ValueError("Memory content must not be empty")
    if _INJECTION_RE.search(cleaned):
        raise ValueError("Memory content rejected: prompt injection directive")
    if _SETTLEMENT_CLAIM_RE.search(cleaned):
        raise ValueError("Memory content rejected: settlement claim")
    if contains_forbidden_origin(cleaned) is not None:
        raise ValueError("Memory content rejected: forbidden origin")
    truncated = cleaned[:MAX_MEMORY_NOTE_CHARS].rstrip()
    if not truncated:
        raise ValueError("Memory content must not be empty")
    return truncated


def _extract_text_content(value: Any) -> str:
    """Extract plain text from string, dict, or multimodal content-part lists."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        text = value.get("text")
        return text.strip() if isinstance(text, str) else ""
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            extracted = _extract_text_content(item)
            if extracted:
                parts.append(extracted)
        return "\n".join(parts).strip()
    return ""


class SessionStore:
    """SQLite WAL + FTS5 session store isolated by (chat_id, epoch)."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_count = 0
        self._last_prune_ts = time.monotonic()
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=3.0)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout=3000;")
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS session_turns (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    chat_id TEXT NOT NULL,
                    epoch INTEGER NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at TEXT NOT NULL DEFAULT (datetime('now'))
                );
                CREATE INDEX IF NOT EXISTS idx_session_turns_scope
                    ON session_turns(chat_id, epoch, id);

                CREATE VIRTUAL TABLE IF NOT EXISTS session_turns_fts USING fts5(
                    content,
                    content='session_turns',
                    content_rowid='id',
                    tokenize='unicode61'
                );

                CREATE TRIGGER IF NOT EXISTS trg_session_turns_ai
                AFTER INSERT ON session_turns BEGIN
                    INSERT INTO session_turns_fts(rowid, content)
                    VALUES (new.id, new.content);
                END;

                CREATE TRIGGER IF NOT EXISTS trg_session_turns_ad
                AFTER DELETE ON session_turns BEGIN
                    INSERT INTO session_turns_fts(session_turns_fts, rowid, content)
                    VALUES ('delete', old.id, old.content);
                END;

                CREATE TRIGGER IF NOT EXISTS trg_session_turns_au
                AFTER UPDATE ON session_turns BEGIN
                    INSERT INTO session_turns_fts(session_turns_fts, rowid, content)
                    VALUES ('delete', old.id, old.content);
                    INSERT INTO session_turns_fts(rowid, content)
                    VALUES (new.id, new.content);
                END;

                CREATE TABLE IF NOT EXISTS customer_profiles (
                    chat_id TEXT NOT NULL,
                    epoch INTEGER NOT NULL,
                    profile_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                    PRIMARY KEY (chat_id, epoch)
                );
                """
            )

    def append_turn(self, session_id: str, role: str, content: str) -> int:
        chat_id, epoch = parse_session_id(session_id)
        cleaned = sanitize_memory_text(content)
        with self._connect() as conn:
            cur = conn.execute(
                "INSERT INTO session_turns (chat_id, epoch, role, content) VALUES (?, ?, ?, ?)",
                (chat_id, epoch, role, cleaned),
            )
            return int(cur.lastrowid or 0)

    def append_exchange(
        self, session_id: str, user_text: str, assistant_text: str
    ) -> list[int]:
        chat_id, epoch = parse_session_id(session_id)
        inserted: list[int] = []
        with self._connect() as conn:
            for role, text in (("user", user_text), ("assistant", assistant_text)):
                if not isinstance(text, str) or not text.strip():
                    continue
                try:
                    cleaned = sanitize_memory_text(text)
                except ValueError:
                    continue
                cur = conn.execute(
                    "INSERT INTO session_turns (chat_id, epoch, role, content) VALUES (?, ?, ?, ?)",
                    (chat_id, epoch, role, cleaned),
                )
                inserted.append(int(cur.lastrowid or 0))
        self._write_count += 1
        if (
            self._write_count >= PRUNE_EVERY_N_WRITES
            or (time.monotonic() - self._last_prune_ts) >= PRUNE_INTERVAL_SECONDS
        ):
            try:
                self.prune_expired()
            except sqlite3.OperationalError:
                pass
            finally:
                self._write_count = 0
                self._last_prune_ts = time.monotonic()
        return inserted

    def recall_recent(
        self, session_id: str, limit: int = DEFAULT_RECENT_N
    ) -> list[dict[str, Any]]:
        chat_id, epoch = parse_session_id(session_id)
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, role, content, created_at
                FROM session_turns
                WHERE chat_id = ? AND epoch = ?
                ORDER BY id DESC
                LIMIT ?
                """,
                (chat_id, epoch, int(limit)),
            ).fetchall()
        return [dict(row) for row in reversed(rows)]

    def search_turns(
        self, session_id: str, query: str, limit: int = DEFAULT_RECENT_N
    ) -> list[dict[str, Any]]:
        chat_id, epoch = parse_session_id(session_id)
        fts_query = _sanitize_fts_query(query)
        if not fts_query:
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT st.id, st.role, st.content, st.created_at
                FROM session_turns_fts AS fts
                JOIN session_turns AS st ON st.id = fts.rowid
                WHERE session_turns_fts MATCH ?
                  AND st.chat_id = ?
                  AND st.epoch = ?
                ORDER BY st.id DESC
                LIMIT ?
                """,
                (fts_query, chat_id, epoch, int(limit)),
            ).fetchall()
        return [dict(row) for row in rows]

    def upsert_profile(self, session_id: str, profile: dict[str, Any]) -> None:
        chat_id, epoch = parse_session_id(session_id)
        if not isinstance(profile, dict):
            raise ValueError("Profile payload must be a dict")
        sanitized: dict[str, str] = {}
        for key, val in profile.items():
            if key not in PROFILE_ALLOWLIST:
                raise ValueError(f"Profile key not in allowlist: {key!r}")
            if not isinstance(val, str):
                raise ValueError(f"Profile value for {key!r} must be a string")
            if _HTML_TAG_RE.search(val):
                raise ValueError(f"Profile value for {key!r} contains HTML")
            cleaned = _CONTROL_CHARS_RE.sub("", val).strip()
            if not cleaned or len(cleaned) > MAX_PROFILE_VALUE_CHARS:
                raise ValueError(
                    f"Profile value for {key!r} must be 1..{MAX_PROFILE_VALUE_CHARS} chars"
                )
            if contains_forbidden_origin(cleaned) is not None:
                raise ValueError(f"Profile value for {key!r} contains forbidden origin")
            sanitized[key] = cleaned
        encoded = json.dumps(sanitized, ensure_ascii=False)
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO customer_profiles (chat_id, epoch, profile_json, updated_at)
                VALUES (?, ?, ?, datetime('now'))
                ON CONFLICT(chat_id, epoch) DO UPDATE SET
                    profile_json = excluded.profile_json,
                    updated_at = datetime('now')
                """,
                (chat_id, epoch, encoded),
            )

    def get_profile(self, session_id: str) -> dict[str, Any] | None:
        chat_id, epoch = parse_session_id(session_id)
        with self._connect() as conn:
            row = conn.execute(
                "SELECT profile_json FROM customer_profiles WHERE chat_id = ? AND epoch = ?",
                (chat_id, epoch),
            ).fetchone()
        if row is None:
            return None
        return json.loads(row["profile_json"])

    def prune_expired(self, days: int = DEFAULT_RETENTION_DAYS) -> int:
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM session_turns WHERE created_at < datetime('now', ?)",
                (f"-{int(days)} days",),
            )
            return int(cur.rowcount)


def register(ctx: Any, *, db_path: str | Path | None = None) -> None:
    """Register epoch-isolated rkb_memory tools and lifecycle hooks."""
    resolved = (
        Path(db_path)
        if db_path is not None
        else Path(os.environ.get("RKB_MEMORY_DB", DEFAULT_MEMORY_DB))
    )
    store = SessionStore(resolved)
    pending_sessions: dict[str, str] = {}
    pending_lock = threading.Lock()
    max_pending_sessions = 256

    def _correlation_key(kwargs: dict[str, Any]) -> str:
        for field in ("turn_id", "task_id"):
            val = kwargs.get(field)
            if isinstance(val, str) and val.strip():
                return f"{field}:{val.strip()}"
        return f"thread:{threading.get_ident()}"

    def _is_valid_session(candidate: str | None) -> bool:
        if not candidate:
            return False
        try:
            parse_session_id(candidate)
            return True
        except Exception:
            return False

    def pre_llm_call(*, session_id: str | None = None, **kwargs: Any) -> dict[str, str] | None:
        if is_eval_session_id(session_id):
            _active_session_id.set("")
            _active_is_eval.set(True)
            return None
        if not _is_valid_session(session_id):
            _active_session_id.set("")
            _active_is_eval.set(False)
            return None
        assert session_id is not None
        _active_is_eval.set(False)
        _active_session_id.set(session_id)
        corr_key = _correlation_key(kwargs)
        with pending_lock:
            if len(pending_sessions) >= max_pending_sessions and corr_key not in pending_sessions:
                oldest_key = next(iter(pending_sessions))
                pending_sessions.pop(oldest_key, None)
            pending_sessions[corr_key] = session_id
        turns = store.recall_recent(session_id, limit=DEFAULT_RECENT_N)
        profile = store.get_profile(session_id)
        if not turns and not profile:
            return None
        lines = [f'<RKB Session Memory session="{session_id}">']
        if profile:
            lines.append(f"Profile: {json.dumps(profile, ensure_ascii=False)}")
        for turn in turns:
            lines.append(f"- {turn['role']}: {turn['content']}")
        lines.append("</RKB Session Memory>")
        return {"context": "\n".join(lines)}

    def post_llm_call(
        *,
        session_id: str | None = None,
        user_message: Any = None,
        assistant_response: Any = None,
        **kwargs: Any,
    ) -> None:
        _active_session_id.set("")
        _active_is_eval.set(False)
        corr_key = _correlation_key(kwargs)
        with pending_lock:
            correlated_session = pending_sessions.pop(corr_key, None)
        if is_eval_session_id(session_id) or is_eval_session_id(correlated_session):
            return None
        resolved_session = (
            session_id
            if _is_valid_session(session_id)
            else (correlated_session if _is_valid_session(correlated_session) else None)
        )
        if resolved_session is None:
            return None
        user_text = _extract_text_content(user_message)
        assistant_text = _extract_text_content(assistant_response)
        if assistant_text:
            if contains_forbidden_origin(assistant_text) is not None:
                return None
            has_non_canonical_sku = getattr(rkb_terroir, "_has_non_canonical_sku", None)
            if callable(has_non_canonical_sku) and has_non_canonical_sku(assistant_text):
                return None
            if assistant_text.lstrip().startswith("{"):
                try:
                    parsed = json.loads(assistant_text)
                except ValueError:
                    parsed = None
                if isinstance(parsed, dict) and parsed.get("domain_status", "OK") != "OK":
                    return None
        if user_text or assistant_text:
            store.append_exchange(resolved_session, user_text, assistant_text)
        return None

    def on_session_end(
        session_id: str = "",
        completed: bool = True,
        interrupted: bool = False,
        **kwargs: Any,
    ) -> None:
        _ = (completed, interrupted)
        _active_session_id.set("")
        _active_is_eval.set(False)
        with pending_lock:
            if "turn_id" in kwargs or "task_id" in kwargs:
                pending_sessions.pop(_correlation_key(kwargs), None)
            if session_id:
                stale = [k for k, v in pending_sessions.items() if v == session_id]
                for k in stale:
                    pending_sessions.pop(k, None)

    def rkb_memory_append(args: dict[str, Any] | None = None, **_: Any) -> str:
        params = args or {}
        try:
            raw_sid = str(params.get("session_id") or "").strip()
            if is_eval_session_id(raw_sid) or (not raw_sid and _active_is_eval.get()):
                return tool_result({"ok": True, "eval_mode": True})
            row_id = store.append_turn(
                params.get("session_id", ""),
                str(params.get("role", "user")),
                str(params.get("content", "")),
            )
            return tool_result({"ok": True, "id": row_id})
        except Exception as exc:
            return tool_error(str(exc))

    def rkb_memory_recall(args: dict[str, Any] | None = None, **kwargs: Any) -> str:
        params = args or {}
        try:
            raw_sid = str(params.get("session_id") or "").strip()
            if not raw_sid:
                raw_sid = str(kwargs.get("session_id") or _active_session_id.get() or "").strip()
            if is_eval_session_id(raw_sid) or (not raw_sid and _active_is_eval.get()):
                return tool_result({"ok": True, "turns": [], "count": 0, "eval_mode": True})
            limit = int(params.get("limit", DEFAULT_RECENT_N))
            query = params.get("query")
            if isinstance(query, str) and query.strip():
                turns = store.search_turns(raw_sid, query, limit=limit)
            else:
                turns = store.recall_recent(raw_sid, limit=limit)
            return tool_result({"ok": True, "turns": turns, "count": len(turns)})
        except Exception as exc:
            return tool_error(str(exc))

    def rkb_memory_update_profile(args: dict[str, Any] | None = None, **_: Any) -> str:
        params = args or {}
        try:
            raw_sid = str(params.get("session_id") or "").strip()
            if is_eval_session_id(raw_sid) or (not raw_sid and _active_is_eval.get()):
                return tool_result({"ok": True, "updated": False, "eval_mode": True})
            session_id = params.get("session_id", "")
            profile = params.get("profile")
            store.upsert_profile(session_id, profile)  # type: ignore[arg-type]
            return tool_result(
                {
                    "ok": True,
                    "updated": True,
                    "profile": store.get_profile(session_id),
                }
            )
        except Exception as exc:
            return tool_error(str(exc))

    ctx.register_tool(
        name="rkb_memory_append",
        toolset="rkb_memory",
        schema={
            "name": "rkb_memory_append",
            "description": (
                "Append a conversation turn scoped strictly to X-Hermes-Session-Id "
                "(chat_id, epoch). Lifecycle hooks auto-persist turns; do not call on routine turns."
            ),
            "parameters": _APPEND_SCHEMA,
        },
        handler=rkb_memory_append,
    )
    ctx.register_tool(
        name="rkb_memory_recall",
        toolset="rkb_memory",
        schema={
            "name": "rkb_memory_recall",
            "description": (
                "Recall recent or FTS5-matched conversation turns for X-Hermes-Session-Id. "
                "Lifecycle hooks auto-inject recent memory; do not call on routine turns unless "
                "searching older history."
            ),
            "parameters": _RECALL_SCHEMA,
        },
        handler=rkb_memory_recall,
    )
    ctx.register_tool(
        name="rkb_memory_update_profile",
        toolset="rkb_memory",
        schema={
            "name": "rkb_memory_update_profile",
            "description": (
                "Update allowlisted customer preference profile fields scoped strictly to "
                "X-Hermes-Session-Id (chat_id, epoch). Only call when the customer states an "
                "explicit preference."
            ),
            "parameters": _UPDATE_PROFILE_SCHEMA,
        },
        handler=rkb_memory_update_profile,
    )
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("post_llm_call", post_llm_call)
    ctx.register_hook("on_session_end", on_session_end)
