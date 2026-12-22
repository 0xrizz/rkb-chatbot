"""Shared constants, terroir matchers, and pooled Redis client for RKB Hermes plugins."""

from __future__ import annotations

import os
import re
import threading

import redis

ALLOWED_SKUS: frozenset[str] = frozenset(
    {
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
        "RKB-ARG-TESTER",
    }
)

CANONICAL_TIERS: frozenset[str] = frozenset({"0.1", "0.2", "1", "100g", "200g", "1kg"})

SESSION_ID_RE: re.Pattern[str] = re.compile(r"\Arkb:tg:([0-9]+):v([0-9]+)\Z")
EVAL_SESSION_ID_RE: re.Pattern[str] = re.compile(r"\Arkb:tg:eval-([a-z0-9-]{1,64})\Z")


def is_eval_session_id(session_id: object) -> bool:
    """Return True iff session_id matches the strict synthetic eval session format."""
    return isinstance(session_id, str) and EVAL_SESSION_ID_RE.match(session_id) is not None

FORBIDDEN_ORIGINS: tuple[str, ...] = (
    "gayo",
    "toraja",
    "kintamani",
    "mandailing",
    "flores",
    "bali",
    "papua",
    "wamena",
    "temanggung",
    "garut",
    "ciwidey",
    "kerinci",
    "sidikalang",
    "ethiopia",
    "ijen",
    "colombia",
)

_FORBIDDEN_RE = re.compile(
    r"\b(?:"
    + "|".join([*(re.escape(term) for term in FORBIDDEN_ORIGINS), r"java\s+preanger"])
    + r")\b",
    re.IGNORECASE,
)
_JAVA_RENGGANIS_RE = re.compile(r"\bjava\s+rengganis\b", re.IGNORECASE)

DEFAULT_REDIS_URL = "redis://redis:6379/0"

_POOL_LOCK = threading.Lock()
_POOL: redis.ConnectionPool | None = None
_POOL_URL: str | None = None


def contains_forbidden_origin(text: str) -> str | None:
    """Return the first forbidden origin token in text, allowing Java Rengganis."""
    if not text:
        return None
    masked = _JAVA_RENGGANIS_RE.sub(" ", text)
    match = _FORBIDDEN_RE.search(masked)
    return match.group(0) if match is not None else None


def get_redis_client(redis_url: str | None = None) -> redis.Redis:
    """Return a Redis client backed by a singleton ConnectionPool."""
    global _POOL, _POOL_URL
    url = redis_url or os.environ.get("REDIS_URL") or DEFAULT_REDIS_URL
    with _POOL_LOCK:
        if _POOL is None or _POOL_URL != url:
            if _POOL is not None:
                _POOL.disconnect()
            _POOL = redis.ConnectionPool.from_url(
                url,
                max_connections=16,
                socket_timeout=0.25,
                decode_responses=True,
            )
            _POOL_URL = url
        pool = _POOL
    return redis.Redis(connection_pool=pool)


def reset_redis_pool() -> None:
    """Disconnect and clear the singleton Redis ConnectionPool."""
    global _POOL, _POOL_URL
    with _POOL_LOCK:
        if _POOL is not None:
            _POOL.disconnect()
        _POOL = None
        _POOL_URL = None
