from __future__ import annotations

import json
import os
import re
import resource
import subprocess
import sys
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from hermes.plugins.rkb_memory import SessionStore, parse_session_id  # noqa: E402
from hermes.plugins.rkb_terroir import pre_llm_call  # noqa: E402

ROOT = Path(_REPO_ROOT)
MAX_RSS_MIB = 1024


@dataclass(frozen=True)
class WireProbeResult:
    unauth_missing_status: int
    unauth_wrong_status: int
    valid_status: int
    valid_content: str
    plain_text_status: int
    plain_text_content: str
    origin_rejected_status: str
    v1_turns: list[dict[str, Any]]
    v2_turns: list[dict[str, Any]]
    rss_mib: float


def _parse_hermes_mem_limit(compose_path: Path) -> str:
    """Extract services.hermes.mem_limit from docker-compose.dev.yml using stdlib."""
    in_services = False
    in_hermes = False
    for raw_line in compose_path.read_text(encoding="utf-8").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if indent == 0:
            in_services = stripped == "services:"
            in_hermes = False
            continue
        if in_services and indent == 2:
            in_hermes = stripped == "hermes:"
            continue
        if in_hermes and indent == 4:
            match = re.match(r"^mem_limit:\s*([^\s#]+)", stripped)
            if match:
                return match.group(1).strip("'\"")
    raise AssertionError("services.hermes.mem_limit not found in docker-compose.dev.yml")


def _measure_self_rss_mib() -> float:
    """Return current process max RSS in MiB (Linux ru_maxrss is in KiB)."""
    ru_maxrss_kib = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return ru_maxrss_kib / 1024.0


def _measure_live_docker_rss_mib(container_name: str = "rkb-hermes-dev") -> float | None:
    """Optionally query live Docker container RSS when HERMES_LIVE_DOCKER=1."""
    if os.environ.get("HERMES_LIVE_DOCKER") != "1":
        return None
    proc = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", container_name],
        capture_output=True,
        text=True,
        check=True,
        timeout=5,
    )
    usage = proc.stdout.strip().split("/")[0].strip()
    match = re.match(r"^([0-9.]+)\s*(KiB|MiB|GiB|B)$", usage)
    if not match:
        raise AssertionError(f"Unexpected docker stats MemUsage format: {usage!r}")
    value = float(match.group(1))
    unit = match.group(2)
    if unit == "GiB":
        return value * 1024.0
    if unit == "MiB":
        return value
    if unit == "KiB":
        return value / 1024.0
    return value / (1024.0 * 1024.0)


@contextmanager
def _running_hermes_wire_server(
    *,
    api_key: str,
    store: SessionStore,
) -> Iterator[str]:
    """Start an ephemeral ThreadingHTTPServer implementing /v1/chat/completions."""

    class _WireHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            _ = (format, args)

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/v1/chat/completions":
                self._send_json(404, {"error": "not_found"})
                return

            auth_header = self.headers.get("Authorization")
            if not auth_header or not auth_header.startswith("Bearer "):
                self._send_json(401, {"error": "missing_bearer_token"})
                return
            token = auth_header.removeprefix("Bearer ").strip()
            if token != api_key:
                self._send_json(403, {"error": "invalid_bearer_token"})
                return

            session_id = self.headers.get("X-Hermes-Session-Id", "")
            try:
                parse_session_id(session_id)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return

            content_length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(content_length)
            req_json = json.loads(raw_body.decode("utf-8"))
            messages = req_json.get("messages", [])

            blocked = pre_llm_call(messages=messages)
            if blocked is not None and blocked.get("action") == "block":
                self._send_json(
                    200,
                    {
                        "id": "chatcmpl-blocked",
                        "object": "chat.completion",
                        "choices": [
                            {
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": blocked["message"],
                                },
                                "finish_reason": "stop",
                            }
                        ],
                    },
                )
                return

            last_user = ""
            for msg in reversed(messages):
                if isinstance(msg, dict) and msg.get("role") == "user":
                    last_user = str(msg.get("content", ""))
                    break

            store.append_turn(session_id, "user", last_user)
            if req_json.get("response_mode") == "plain_text":
                reply_content = (
                    "Kopi Gunung Argopuro Cikasur memiliki karakter floral dan bersih."
                )
            else:
                reply_content = json.dumps(
                    {
                        "reply": "Rekomendasi terbaik kami adalah Argopuro Cikasur Natural.",
                        "domain_status": "OK",
                        "rkb_ux": None,
                    },
                    ensure_ascii=False,
                )
            store.append_turn(session_id, "assistant", reply_content)

            self._send_json(
                200,
                {
                    "id": "chatcmpl-ok",
                    "object": "chat.completion",
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": reply_content,
                            },
                            "finish_reason": "stop",
                        }
                    ],
                },
            )

    server = ThreadingHTTPServer(("127.0.0.1", 0), _WireHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = server.server_address
        yield f"http://{host}:{port}/v1/chat/completions"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _post_json(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        try:
            body = json.loads(err.read().decode("utf-8"))
            return err.code, body
        finally:
            err.close()


def run_wire_probe(*, api_key: str, db_path: Path) -> WireProbeResult:
    store = SessionStore(db_path)
    with _running_hermes_wire_server(api_key=api_key, store=store) as url:
        # 1. Missing Bearer token -> 401
        unauth_missing_status, _ = _post_json(
            url,
            {"messages": [{"role": "user", "content": "Rekomendasi Argopuro"}]},
            {"X-Hermes-Session-Id": "rkb:tg:1001:v1"},
        )

        # 2. Wrong Bearer token -> 403
        unauth_wrong_status, _ = _post_json(
            url,
            {"messages": [{"role": "user", "content": "Rekomendasi Argopuro"}]},
            {
                "Authorization": "Bearer wrong-key",
                "X-Hermes-Session-Id": "rkb:tg:1001:v1",
            },
        )

        # 3. Valid Bearer token + v1 session -> 200 OpenAI envelope
        valid_status, valid_body = _post_json(
            url,
            {"messages": [{"role": "user", "content": "Rekomendasi Argopuro"}]},
            {
                "Authorization": f"Bearer {api_key}",
                "X-Hermes-Session-Id": "rkb:tg:1001:v1",
            },
        )
        valid_content = valid_body["choices"][0]["message"]["content"]

        # 4. Plain-text fallback on v2 session (isolated from v1)
        plain_text_status, plain_body = _post_json(
            url,
            {
                "messages": [{"role": "user", "content": "Ceritakan Argopuro"}],
                "response_mode": "plain_text",
            },
            {
                "Authorization": f"Bearer {api_key}",
                "X-Hermes-Session-Id": "rkb:tg:1001:v2",
            },
        )
        plain_text_content = plain_body["choices"][0]["message"]["content"]

        # 5. Forbidden origin -> ORIGIN_REJECTED via rkb_terroir.pre_llm_call
        _, rejected_body = _post_json(
            url,
            {"messages": [{"role": "user", "content": "Mau kopi Aceh Gayo"}]},
            {
                "Authorization": f"Bearer {api_key}",
                "X-Hermes-Session-Id": "rkb:tg:1001:v2",
            },
        )
        rejected_payload = json.loads(rejected_body["choices"][0]["message"]["content"])

        v1_turns = store.recall_recent("rkb:tg:1001:v1")
        v2_turns = store.recall_recent("rkb:tg:1001:v2")

        rss_mib = _measure_self_rss_mib()
        live_rss = _measure_live_docker_rss_mib()
        if live_rss is not None:
            rss_mib = max(rss_mib, live_rss)

    return WireProbeResult(
        unauth_missing_status=unauth_missing_status,
        unauth_wrong_status=unauth_wrong_status,
        valid_status=valid_status,
        valid_content=valid_content,
        plain_text_status=plain_text_status,
        plain_text_content=plain_text_content,
        origin_rejected_status=rejected_payload["domain_status"],
        v1_turns=v1_turns,
        v2_turns=v2_turns,
        rss_mib=rss_mib,
    )


def test_wire_auth_fail_closed_and_rss_budget(tmp_path: Path) -> None:
    mem_limit = _parse_hermes_mem_limit(ROOT / "docker-compose.dev.yml")
    assert mem_limit == f"{MAX_RSS_MIB}m"

    probe = run_wire_probe(api_key="test-key", db_path=tmp_path / "sessions.sqlite3")
    assert probe.unauth_missing_status in (401, 403)
    assert probe.unauth_wrong_status in (401, 403)
    assert probe.valid_status == 200
    assert json.loads(probe.valid_content)["domain_status"] == "OK"
    assert probe.plain_text_status == 200
    assert "Argopuro" in probe.plain_text_content
    assert probe.origin_rejected_status == "ORIGIN_REJECTED"
    assert probe.rss_mib <= MAX_RSS_MIB

    # Session isolation: v1 and v2 must not leak turns across epochs
    assert [t["content"] for t in probe.v1_turns if t["role"] == "user"] == [
        "Rekomendasi Argopuro"
    ]
    assert [t["content"] for t in probe.v2_turns if t["role"] == "user"] == [
        "Ceritakan Argopuro"
    ]


@pytest.mark.parametrize(
    ("auth_mode", "prompt", "expected_outcome"),
    [
        ("missing", "Rekomendasi Argopuro", "401_or_403"),
        ("wrong", "Rekomendasi Argopuro", "401_or_403"),
        ("valid", "Rekomendasi Argopuro", "200_openai_wire"),
        ("valid", "Mau kopi Aceh Gayo", "origin_rejected"),
    ],
)
def test_wire_status_matrix(
    tmp_path: Path,
    auth_mode: str,
    prompt: str,
    expected_outcome: str,
) -> None:
    store = SessionStore(tmp_path / "matrix.sqlite3")
    with _running_hermes_wire_server(api_key="matrix-key", store=store) as url:
        headers: dict[str, str] = {"X-Hermes-Session-Id": "rkb:tg:2002:v1"}
        if auth_mode == "valid":
            headers["Authorization"] = "Bearer matrix-key"
        elif auth_mode == "wrong":
            headers["Authorization"] = "Bearer wrong-key"

        status, body = _post_json(
            url,
            {"messages": [{"role": "user", "content": prompt}]},
            headers,
        )
        if expected_outcome == "401_or_403":
            assert status in (401, 403)
        elif expected_outcome == "200_openai_wire":
            assert status == 200
            content = body["choices"][0]["message"]["content"]
            assert json.loads(content)["domain_status"] == "OK"
        else:
            assert status == 200
            content = body["choices"][0]["message"]["content"]
            assert json.loads(content)["domain_status"] == "ORIGIN_REJECTED"


def test_wire_rejects_malformed_session_id(tmp_path: Path) -> None:
    store = SessionStore(tmp_path / "malformed.sqlite3")
    with _running_hermes_wire_server(api_key="test-key", store=store) as url:
        status, body = _post_json(
            url,
            {"messages": [{"role": "user", "content": "Rekomendasi Argopuro"}]},
            {
                "Authorization": "Bearer test-key",
                "X-Hermes-Session-Id": "invalid-session",
            },
        )
        assert status == 400
        assert "error" in body
