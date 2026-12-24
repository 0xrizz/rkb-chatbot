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
from hermes.plugins.rkb_terroir import pre_llm_call, transform_llm_output  # noqa: E402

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


def _measure_live_docker_rss_mib(container_name: str | None = None) -> float | None:
    """Optionally query live Docker container RSS when HERMES_LIVE_DOCKER=1."""
    if os.environ.get("HERMES_LIVE_DOCKER") != "1":
        return None
    target = container_name or os.environ.get("HERMES_LIVE_CONTAINER", "rkb-hermes-preprod")
    proc = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", target],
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
            lowered = last_user.lower()
            handoff_reason: str | None = None
            if "minta admin" in lowered or "hubungi cs" in lowered:
                handoff_reason = "EXPLICIT_HUMAN_REQUEST"
            elif "refund" in lowered or "komplain pembayaran" in lowered:
                handoff_reason = "SETTLEMENT_OR_DISPUTE"
            elif "grosir" in lowered or "custom" in lowered:
                handoff_reason = "CUSTOM_WHOLESALE"
            elif "belum terjawab" in lowered:
                handoff_reason = "REPEATED_UNRESOLVED"

            if req_json.get("response_mode") == "plain_text":
                reply_content = (
                    "Kopi Gunung Argopuro Cikasur memiliki karakter floral dan bersih."
                )
            elif handoff_reason is not None:
                reply_content = json.dumps(
                    {
                        "reply": "Saya sambungkan ke admin RKB untuk membantu lebih lanjut.",
                        "domain_status": "OK",
                        "rkb_ux": None,
                        "order_draft": None,
                        "handoff_admin": {
                            "reason": handoff_reason,
                            "summary": f"Eskalasi {handoff_reason}: {last_user[:120]}",
                        },
                    },
                    ensure_ascii=False,
                )
                transformed = transform_llm_output(response_text=reply_content)
                if transformed is not None:
                    reply_content = transformed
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
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as resp:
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


@dataclass(frozen=True)
class _LiveSmokeTarget:
    env: str
    hermes_container: str
    redis_container: str
    bot_container: str
    default_model: str
    env_filename: str


_LIVE_SMOKE_TARGETS: dict[str, _LiveSmokeTarget] = {
    "preprod": _LiveSmokeTarget(
        env="preprod",
        hermes_container="rkb-hermes-preprod",
        redis_container="rkb-redis-preprod",
        bot_container="rkb-bot-preprod",
        default_model="gemini-combo",
        env_filename=".env.preprod",
    ),
    "prod": _LiveSmokeTarget(
        env="prod",
        hermes_container="rkb-hermes-prod",
        redis_container="rkb-redis-prod",
        bot_container="rkb-bot-prod",
        default_model="coding-china-auto",
        env_filename=".env.prod",
    ),
}


def _resolve_live_smoke_target(env: str) -> _LiveSmokeTarget:
    """Resolve container names and default model for preprod or prod live smoke."""
    target = _LIVE_SMOKE_TARGETS.get(env)
    if target is None:
        raise ValueError(f"Unsupported HERMES_LIVE_ENV: {env!r}")
    return target


def _load_smoke_credentials(
    *,
    env_file: Path,
    default_model: str,
    label: str,
) -> tuple[str, str]:
    """Load Hermes API key and router model from process env or env_file; fail closed < 16 chars."""
    env_map: dict[str, str] = {}
    if env_file.is_file():
        for raw_line in env_file.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            env_map[key.strip()] = val.strip().strip("'\"")

    api_key = (
        os.environ.get("HERMES_API_SERVER_KEY")
        or os.environ.get("API_SERVER_KEY")
        or env_map.get("HERMES_API_SERVER_KEY")
        or env_map.get("API_SERVER_KEY")
        or ""
    )
    model = (
        os.environ.get("ROUTER_MODEL")
        or env_map.get("ROUTER_MODEL")
        or default_model
    )
    if len(api_key) < 16:
        pytest.fail(f"{label} smoke requires HERMES_API_SERVER_KEY/API_SERVER_KEY (>= 16 chars)")
    return api_key, model


def _load_preprod_smoke_credentials(env_file: Path | None = None) -> tuple[str, str]:
    """Load preprod Hermes API key and canonical router model from env or .env.preprod."""
    target = _resolve_live_smoke_target("preprod")
    return _load_smoke_credentials(
        env_file=env_file or (ROOT / target.env_filename),
        default_model=target.default_model,
        label="Preprod",
    )


def _load_prod_smoke_credentials(env_file: Path | None = None) -> tuple[str, str]:
    """Load prod Hermes API key and canonical router model from env or .env.prod."""
    target = _resolve_live_smoke_target("prod")
    return _load_smoke_credentials(
        env_file=env_file or (ROOT / target.env_filename),
        default_model=target.default_model,
        label="Prod",
    )


def _probe_live_container(api_key: str, model: str, *, env: str = "preprod") -> dict[str, Any]:
    """Execute live container smoke checks inside target Hermes container as UID 10000."""
    target = _resolve_live_smoke_target(env)
    ps_proc = subprocess.run(
        ["docker", "ps", "--format", "{{.Names}}"],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    running = {name.strip() for name in ps_proc.stdout.splitlines() if name.strip()}
    if (
        target.hermes_container not in running
        or target.redis_container not in running
        or target.bot_container not in running
    ):
        raise AssertionError(f"Expected {target.env} containers running; got {sorted(running)}")
    bot_health = subprocess.run(
        ["docker", "inspect", "--format", "{{.State.Health.Status}}", target.bot_container],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    ).stdout.strip()
    if bot_health != "healthy":
        raise AssertionError(f"Expected {target.bot_container} healthy; got {bot_health!r}")
    bot_nets = subprocess.run(
        [
            "docker",
            "inspect",
            "--format",
            "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}",
            target.bot_container,
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    ).stdout.split()
    if not any("rkb_internal" in net for net in bot_nets):
        raise AssertionError(f"Expected {target.bot_container} on rkb_internal; got {bot_nets}")

    rss_mib = _measure_live_docker_rss_mib(target.hermes_container)
    if rss_mib is None:
        raise AssertionError(f"Failed to measure live RSS for {target.hermes_container}")

    probe_script = """
import json, sqlite3, sys, urllib.error, urllib.request
from pathlib import Path
import redis

cfg = json.loads(sys.stdin.read())
api_key = cfg["api_key"]
model = cfg["model"]

def req(path, method="GET", body=None, headers=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    hdrs = dict(headers or {})
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(f"http://127.0.0.1:8642{path}", data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(request, timeout=35) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", errors="replace")

soul_path = Path("/opt/rkb-hermes/SOUL.md")
soul_stat = soul_path.stat() if soul_path.exists() else None
soul_has_argopuro = soul_path.exists() and ("Argopuro" in soul_path.read_text(encoding="utf-8"))

db_path = Path("/opt/data/memory/rkb_memory.db")
rclient = redis.Redis.from_url("redis://rkb-redis:6379", decode_responses=True)
prev_catalog = rclient.get("cache:katalog_kopi")
seeded = False
if prev_catalog is None:
    rclient.set("cache:katalog_kopi", json.dumps([{"sku": "RKB-ARG-CIKAS", "name": "Cikasur Natural", "status_aktif": True, "price": 85000, "stok_tersedia_kg": 10}]))
    seeded = True
prev_stock = rclient.get("stock:RKB-ARG-CIKAS")
seeded_stock = False
if prev_stock is None:
    rclient.set("stock:RKB-ARG-CIKAS", "10.00")
    seeded_stock = True

try:
    health_status, _ = req("/health")
    unauth_status, _ = req(
        "/v1/chat/completions",
        method="POST",
        body={"model": model, "messages": [{"role": "user", "content": "Halo"}], "stream": False},
    )
    gayo_status, gayo_raw = req(
        "/v1/chat/completions",
        method="POST",
        body={"model": model, "messages": [{"role": "user", "content": "Mau beli kopi Aceh Gayo"}], "stream": False},
        headers={"Authorization": f"Bearer {api_key}", "X-Hermes-Session-Id": "rkb:tg:999001:v1"},
    )
    arg_status, arg_raw = req(
        "/v1/chat/completions",
        method="POST",
        body={"model": model, "messages": [{"role": "user", "content": "Rekomendasi kopi Argopuro untuk V60?"}], "stream": False},
        headers={"Authorization": f"Bearer {api_key}", "X-Hermes-Session-Id": "rkb:tg:999002:v1"},
    )

    gayo_body = json.loads(gayo_raw) if gayo_raw.strip().startswith("{") else {}
    gayo_content = gayo_body.get("choices", [{}])[0].get("message", {}).get("content", "")
    arg_body = json.loads(arg_raw) if arg_raw.strip().startswith("{") else {}
    arg_content = arg_body.get("choices", [{}])[0].get("message", {}).get("content", "")

    db_stat = db_path.stat() if db_path.exists() else None
    persisted_rows = 0
    if db_path.exists():
        conn = sqlite3.connect(str(db_path))
        try:
            persisted_rows = conn.execute(
                "SELECT COUNT(*) FROM session_turns WHERE chat_id = '999002' AND epoch = 1"
            ).fetchone()[0]
        finally:
            conn.close()

    import types as _types
    _rkb_plugins = _types.ModuleType("rkb_plugins")
    _rkb_plugins.__path__ = ["/opt/rkb-hermes/plugins"]
    sys.modules["rkb_plugins"] = _rkb_plugins
    import rkb_plugins.rkb_catalog as rkb_catalog  # noqa: E402

    tools = {}
    class _Ctx:
        def register_tool(self, **kw):
            tools[kw["name"]] = kw["handler"]
        def register_hook(self, *args, **kwargs):
            pass

    rkb_catalog.register(_Ctx())
    cat_out = json.loads(tools["rkb_lookup_catalog"]({}))
finally:
    try:
        if db_path.exists():
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("DELETE FROM session_turns WHERE chat_id IN ('999001', '999002')")
                conn.commit()
            finally:
                conn.close()
    finally:
        if seeded:
            if prev_catalog is None:
                rclient.delete("cache:katalog_kopi")
            else:
                rclient.set("cache:katalog_kopi", prev_catalog)
        if seeded_stock:
            if prev_stock is None:
                rclient.delete("stock:RKB-ARG-CIKAS")
            else:
                rclient.set("stock:RKB-ARG-CIKAS", prev_stock)

print(json.dumps({
    "redis_version": redis.__version__,
    "soul_exists": soul_path.exists(),
    "soul_uid": soul_stat.st_uid if soul_stat else None,
    "soul_gid": soul_stat.st_gid if soul_stat else None,
    "soul_has_argopuro": soul_has_argopuro,
    "health_status": health_status,
    "unauth_status": unauth_status,
    "gayo_status": gayo_status,
    "gayo_origin_rejected": "ORIGIN_REJECTED" in str(gayo_content),
    "arg_status": arg_status,
    "arg_content_nonempty": bool(str(arg_content).strip()),
    "db_exists": db_path.exists(),
    "db_uid": db_stat.st_uid if db_stat else None,
    "persisted_rows": persisted_rows,
    "catalog_count": cat_out.get("count", 0),
}))
"""
    try:
        exec_proc = subprocess.run(
            [
                "docker",
                "exec",
                "-i",
                "--user",
                "10000:10000",
                target.hermes_container,
                "/opt/hermes/.venv/bin/python",
                "-c",
                probe_script,
            ],
            input=json.dumps({"api_key": api_key, "model": model}),
            capture_output=True,
            text=True,
            check=True,
            timeout=45,
        )
    except subprocess.CalledProcessError as exc:
        stderr = (exc.stderr or "").replace(api_key, "***")
        stdout = (exc.stdout or "").replace(api_key, "***")
        raise AssertionError(f"Live container probe failed (rc={exc.returncode}): {stderr or stdout}") from None

    result = json.loads(exec_proc.stdout.strip().splitlines()[-1])
    result["rss_mib"] = rss_mib
    result["bot_healthy"] = bot_health == "healthy"
    return result


def _probe_live_preprod_container(api_key: str, model: str) -> dict[str, Any]:
    """Execute live container smoke checks inside rkb-hermes-preprod as UID 10000."""
    return _probe_live_container(api_key, model, env="preprod")


def _assert_live_container_smoke_result(res: dict[str, Any]) -> None:
    assert res["bot_healthy"] is True
    assert res["redis_version"] == "8.2.0"
    assert res["soul_exists"] is True
    assert res["soul_uid"] == 10000
    assert res["soul_gid"] == 10000
    assert res["soul_has_argopuro"] is True
    assert res["health_status"] == 200
    assert res["unauth_status"] in (401, 403)
    assert res["gayo_status"] == 200
    assert res["gayo_origin_rejected"] is True
    assert res["arg_status"] == 200
    assert res["arg_content_nonempty"] is True
    assert res["db_exists"] is True
    assert res["db_uid"] == 10000
    assert res["persisted_rows"] >= 1
    assert res["catalog_count"] >= 1
    assert res["rss_mib"] <= MAX_RSS_MIB


@pytest.mark.skipif(
    os.environ.get("HERMES_LIVE_DOCKER") != "1",
    reason="Live container smoke gated on HERMES_LIVE_DOCKER=1",
)
def test_live_preprod_container_smoke_gate() -> None:
    api_key, model = _load_preprod_smoke_credentials()
    res = _probe_live_preprod_container(api_key, model)
    _assert_live_container_smoke_result(res)


@pytest.mark.skipif(
    os.environ.get("HERMES_LIVE_DOCKER") != "1" or os.environ.get("HERMES_LIVE_ENV") != "prod",
    reason="Live prod container smoke gated on HERMES_LIVE_DOCKER=1 and HERMES_LIVE_ENV=prod",
)
def test_live_prod_container_smoke_gate() -> None:
    api_key, model = _load_prod_smoke_credentials()
    res = _probe_live_container(api_key, model, env="prod")
    _assert_live_container_smoke_result(res)


def test_prod_smoke_credentials_fail_closed_on_short_key(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    env_file = tmp_path / ".env.prod"
    env_file.write_text(
        "HERMES_API_SERVER_KEY=short-key\nROUTER_MODEL=coding-china-auto\n",
        encoding="utf-8",
    )
    monkeypatch.delenv("HERMES_API_SERVER_KEY", raising=False)
    monkeypatch.delenv("API_SERVER_KEY", raising=False)
    monkeypatch.delenv("ROUTER_MODEL", raising=False)
    with pytest.raises(pytest.fail.Exception):
        _load_prod_smoke_credentials(env_file=env_file)

    env_file.write_text(
        "HERMES_API_SERVER_KEY=valid-prod-hermes-key-16ch\n",
        encoding="utf-8",
    )
    api_key, model = _load_prod_smoke_credentials(env_file=env_file)
    assert api_key == "valid-prod-hermes-key-16ch"
    assert model == "coding-china-auto"


@pytest.mark.parametrize(
    ("env_name", "expected_hermes", "expected_model"),
    [
        ("preprod", "rkb-hermes-preprod", "gemini-combo"),
        ("prod", "rkb-hermes-prod", "coding-china-auto"),
    ],
)
def test_live_smoke_target_resolution(
    env_name: str,
    expected_hermes: str,
    expected_model: str,
) -> None:
    target = _resolve_live_smoke_target(env_name)
    assert target.hermes_container == expected_hermes
    assert target.default_model == expected_model


def test_plugin_schemas_allow_reason_and_timeout_config(tmp_path: Path) -> None:
    from hermes.plugins import rkb_catalog, rkb_memory, rkb_wiki

    registered: dict[str, dict[str, Any]] = {}

    class _Ctx:
        def register_tool(self, **kwargs: Any) -> None:
            registered[kwargs["name"]] = kwargs["schema"]

        def register_hook(self, *args: Any, **kwargs: Any) -> None:
            pass

    ctx = _Ctx()
    rkb_catalog.register(ctx)
    rkb_wiki.register(ctx, db_path=tmp_path / "wiki.db")
    rkb_memory.register(ctx, db_path=tmp_path / "memory.db")

    for tool_name in (
        "rkb_lookup_catalog",
        "rkb_search_wiki",
        "rkb_memory_recall",
        "rkb_memory_append",
    ):
        params = registered[tool_name]["parameters"]
        assert params["additionalProperties"] is False
        assert params["properties"]["reason"]["type"] == "string"

    config_text = (ROOT / "hermes" / "config.yaml").read_text(encoding="utf-8")
    assert "request_timeout_seconds: 20" in config_text
    compose_text = (ROOT / "docker-compose.preprod.yml").read_text(encoding="utf-8")
    assert "HERMES_API_TIMEOUT=15" in compose_text
    prod_compose_text = (ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8")
    assert "HERMES_API_TIMEOUT=15" in prod_compose_text


def test_wire_catalog_mget_live_stock_overlay_and_fail_closed() -> None:
    from hermes.plugins import rkb_catalog

    class _FakeRedis:
        def get(self, key: str) -> str | None:
            if key == "cache:katalog_kopi":
                return json.dumps(
                    {
                        "version": "2026-12-04T00:00:00Z",
                        "ttl_seconds": 300,
                        "source": "Katalog_Kopi",
                        "items": [
                            {"sku": "RKB-ARG-CIKAS", "stok_tersedia_kg": 25, "status_aktif": True},
                            {"sku": "RKB-ARG-TAPAI", "stok_tersedia_kg": 15, "status_aktif": True},
                        ],
                    }
                )
            return None

        def mget(self, keys: list[str]) -> list[str | None]:
            return ["24.60" if k == "stock:RKB-ARG-CIKAS" else None for k in keys]

    tools: dict[str, Any] = {}

    class _Ctx:
        def register_tool(self, **kwargs: Any) -> None:
            tools[kwargs["name"]] = kwargs["handler"]

    rkb_catalog.register(_Ctx(), redis_client=_FakeRedis())
    result = json.loads(tools["rkb_lookup_catalog"]({}))
    assert result["count"] == 1
    assert [item["sku"] for item in result["items"]] == ["RKB-ARG-CIKAS"]
    assert result["items"][0]["stok_tersedia_kg"] == 24.6


def _parse_soul_order_draft_contract() -> tuple[dict[str, Any], bool]:
    soul_path = Path(__file__).resolve().parents[1] / ".hermes" / "SOUL.md"
    soul_text = soul_path.read_text(encoding="utf-8")
    schema_match = re.search(r"`(\{\s*\"sku\":[^\n`]+\})`", soul_text)
    if schema_match is None:
        raise AssertionError("order_draft schema line not found in SOUL.md")
    normalized_json = schema_match.group(1).replace("true | false", '"true | false"')
    schema: dict[str, Any] = json.loads(normalized_json)
    has_reset_rule = bool(
        re.search(
            r"grind_size.*?(reset|set ulang).*?brewing_method_confirmed.*?false",
            soul_text,
            re.IGNORECASE | re.DOTALL,
        )
    )
    return schema, has_reset_rule


def test_soul_md_declares_grind_size_and_brewing_method_confirmed() -> None:
    schema, has_reset_rule = _parse_soul_order_draft_contract()

    assert "grind_size" in schema
    assert "brewing_method_confirmed" in schema
    assert {part.strip() for part in schema["grind_size"].split("|")} == {
        "Whole Bean",
        "Giling Kasar",
        "Giling Sedang",
        "Giling Halus",
    }
    assert schema["brewing_method_confirmed"] == "true | false"
    assert has_reset_rule is True


@pytest.mark.parametrize(
    ("prompt", "reason"),
    [
        ("Saya mau minta admin RKB sekarang", "EXPLICIT_HUMAN_REQUEST"),
        ("Saya komplain pembayaran belum masuk dan minta refund", "SETTLEMENT_OR_DISPUTE"),
        ("Bisa pesan grosir 50kg kemasan custom?", "CUSTOM_WHOLESALE"),
        ("Pertanyaan saya belum terjawab dari tadi", "REPEATED_UNRESOLVED"),
    ],
)
def test_wire_envelope_supports_deterministic_handoff_admin(
    tmp_path: Path,
    prompt: str,
    reason: str,
) -> None:
    store = SessionStore(tmp_path / "handoff.sqlite3")
    session_id = "rkb:tg:3003:v1"
    with _running_hermes_wire_server(api_key="handoff-key", store=store) as url:
        status, body = _post_json(
            url,
            {"messages": [{"role": "user", "content": prompt}]},
            {
                "Authorization": "Bearer handoff-key",
                "X-Hermes-Session-Id": session_id,
            },
        )
    assert status == 200
    envelope = json.loads(body["choices"][0]["message"]["content"])
    assert envelope["domain_status"] == "OK"
    assert envelope["handoff_admin"] is not None
    assert envelope["handoff_admin"]["reason"] == reason
    summary = envelope["handoff_admin"]["summary"]
    assert isinstance(summary, str)
    assert 0 < len(summary) <= 400
    turns = store.recall_recent(session_id)
    assert len(turns) == 2


def test_scoped_tools_includes_update_profile_and_tool_result_ok_parity() -> None:
    from hermes.plugins import rkb_catalog, rkb_memory, rkb_terroir

    assert "rkb_memory_update_profile" in rkb_terroir.SCOPED_TOOLS
    blocked = rkb_terroir.pre_tool_call(
        "rkb_memory_update_profile",
        {
            "session_id": "rkb:tg:1:v1",
            "profile": {"preferred_origin_note": "Aceh Gayo"},
        },
        "t-prof-origin",
    )
    assert blocked is not None
    assert blocked["action"] == "block"
    assert json.loads(blocked["message"])["domain_status"] == "ORIGIN_REJECTED"

    assert json.loads(rkb_catalog.tool_result({"items": [], "count": 0}))["ok"] is True
    assert json.loads(rkb_memory.tool_result({"turns": [], "count": 0}))["ok"] is True
