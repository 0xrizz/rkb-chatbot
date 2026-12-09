from __future__ import annotations

import sys
from pathlib import Path

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins._rkb_shared import (  # noqa: E402
    ALLOWED_SKUS,
    CANONICAL_TIERS,
    FORBIDDEN_ORIGINS,
    SESSION_ID_RE,
    contains_forbidden_origin,
    get_redis_client,
    reset_redis_pool,
)


def test_shared_constants_and_session_regex() -> None:
    expected_skus = frozenset(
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
    assert isinstance(ALLOWED_SKUS, frozenset)
    assert ALLOWED_SKUS == expected_skus
    assert len(ALLOWED_SKUS) == 9
    assert CANONICAL_TIERS == frozenset({"0.1", "0.2", "1", "100g", "200g", "1kg"})
    for non_canonical in ("std", "0.5", "500g"):
        assert non_canonical not in CANONICAL_TIERS

    assert SESSION_ID_RE.match("rkb:tg:1001:v1") is not None
    assert SESSION_ID_RE.match("rkb:outreach:1001:ORD-55") is None
    assert SESSION_ID_RE.match("rkb:tg:abc:v1") is None
    assert SESSION_ID_RE.match("rkb:tg:1001:v1\n") is None
    assert SESSION_ID_RE.match("") is None


def test_contains_forbidden_origin_allows_java_rengganis() -> None:
    assert isinstance(FORBIDDEN_ORIGINS, tuple)
    assert "gayo" in FORBIDDEN_ORIGINS
    assert contains_forbidden_origin("") is None
    assert contains_forbidden_origin("Kopi Argopuro Java Rengganis sangat nikmat") is None

    matched = contains_forbidden_origin("Apakah ada kopi Gayo atau Toraja?")
    assert matched is not None
    assert matched.lower() == "gayo"

    preanger = contains_forbidden_origin("Mau coba Java Preanger")
    assert preanger is not None
    assert preanger.lower() == "java preanger"

    mixed = contains_forbidden_origin("Bandingkan Java Rengganis dan Gayo")
    assert mixed is not None
    assert mixed.lower() == "gayo"


def test_get_redis_client_reuses_singleton_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    reset_redis_pool()
    try:
        monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:16379/0")
        c1 = get_redis_client()
        c2 = get_redis_client()
        assert c1.connection_pool is c2.connection_pool
        assert c1.connection_pool.max_connections == 16
        assert c1.connection_pool.connection_kwargs.get("socket_timeout") == 0.25
        assert c1.connection_pool.connection_kwargs.get("decode_responses") is True

        first_pool = c1.connection_pool
        reset_redis_pool()
        c3 = get_redis_client()
        assert c3.connection_pool is not first_pool

        c4 = get_redis_client("redis://127.0.0.1:16380/0")
        assert c4.connection_pool is not c3.connection_pool
        assert c4.connection_pool.connection_kwargs.get("port") == 16380
    finally:
        reset_redis_pool()
