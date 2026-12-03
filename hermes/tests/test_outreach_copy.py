"""Contract and unit tests for RKB-UX-106: read-only Hermes outreach copy & WF-08 structure."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from pydantic import ValidationError

from api.outreach import OutreachCopyRequest, create_outreach_router
from session_db import SessionDB


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _make_readonly_app(db_path: Path) -> FastAPI:
    app = FastAPI()
    ro_db = SessionDB(db_path, read_only=True)
    app.include_router(create_outreach_router(session_db=ro_db))
    return app


def test_outreach_copy_request_schema_validation() -> None:
    """OutreachCopyRequest enforces literal triggers, bounds, and extra='forbid'."""
    valid = OutreachCopyRequest(
        chatId="1001",
        trigger="qris",
        orderId="RKB-20261203-001",
        minutesRemaining=12,
    )
    assert valid.chatId == "1001"
    assert valid.trigger == "qris"
    assert valid.orderId == "RKB-20261203-001"
    assert valid.minutesRemaining == 12

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="consult", unexpected="nope")  # type: ignore[call-arg]

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="promo")  # type: ignore[arg-type]

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="", trigger="consult")

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="qris", minutesRemaining=0)

    with pytest.raises(ValidationError):
        OutreachCopyRequest(chatId="1001", trigger="qris", minutesRemaining=31)


@pytest.mark.anyio
async def test_outreach_copy_personalizes_from_profile_without_mutations(tmp_path: Path) -> None:
    """POST /v1/outreach/copy reads SessionDB profile read-only and returns HTML copy."""
    db_path = tmp_path / "sessions.db"
    rw_db = SessionDB(db_path)
    rw_db.upsert_profile(
        "1001",
        customer_name="Budi <Admin>",
        brew_method="V60",
        flavor_profile="fruity & floral",
    )
    rw_db.close()

    app = _make_readonly_app(db_path)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for trigger, extra in [
            ("consult", {}),
            ("qris", {"orderId": "RKB-001", "minutesRemaining": 12}),
            ("dormant", {}),
        ]:
            resp = await client.post(
                "/v1/outreach/copy",
                json={"chatId": "1001", "trigger": trigger, **extra},
            )
            assert resp.status_code == 200
            body = resp.json()
            assert body["personalized"] is True
            text = body["text"]
            assert "V60" in text or "fruity" in text or "Budi" in text
            # Telegram HTML escaping and no raw Markdown
            assert "<script>" not in text
            assert "&lt;Admin&gt;" in text
            assert "**" not in text
            assert "`" not in text
            assert "<b>" in text or "<i>" in text


@pytest.mark.anyio
async def test_outreach_copy_returns_non_personalized_fallback_when_profile_missing(
    tmp_path: Path,
) -> None:
    """Missing profile yields personalized=False with clean Telegram HTML copy."""
    db_path = tmp_path / "empty.db"
    rw_db = SessionDB(db_path)
    rw_db.close()

    app = _make_readonly_app(db_path)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post(
            "/v1/outreach/copy",
            json={
                "chatId": "9999",
                "trigger": "qris",
                "orderId": "RKB-999",
                "minutesRemaining": 10,
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["personalized"] is False
        assert "RKB-999" in body["text"]
        assert "10" in body["text"]
        assert "**" not in body["text"]


@pytest.mark.anyio
async def test_outreach_copy_never_mutates_session_db(tmp_path: Path) -> None:
    """Calling /v1/outreach/copy on a read-only SessionDB performs zero write queries."""
    db_path = tmp_path / "readonly.db"
    rw_db = SessionDB(db_path)
    rw_db.upsert_profile("1001", brew_method="Aeropress")
    rw_db.close()

    ro_db = SessionDB(db_path, read_only=True)
    called_methods: list[str] = []
    orig_get_profile = ro_db.get_profile

    def spy_get_profile(chat_id: str) -> dict[str, Any] | None:
        called_methods.append("get_profile")
        return orig_get_profile(chat_id)

    ro_db.get_profile = spy_get_profile  # type: ignore[method-assign]
    app = FastAPI()
    app.include_router(create_outreach_router(session_db=ro_db))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post(
            "/v1/outreach/copy",
            json={"chatId": "1001", "trigger": "consult"},
        )
        assert resp.status_code == 200
        assert called_methods == ["get_profile"]


def test_wf08_proactive_outreach_workflow_contract() -> None:
    """WF-08 workflow enforces active=false, <=25 nodes, WIB gate, Lua cap, fallback, and 403 optout."""
    wf_path = _repo_root() / "workflows" / "wf08-proactive-outreach.json"
    assert wf_path.exists(), "workflows/wf08-proactive-outreach.json must exist"
    wf = json.loads(wf_path.read_text(encoding="utf-8"))

    assert wf.get("active") is False
    nodes = wf.get("nodes", [])
    assert 5 <= len(nodes) <= 25

    serialized = json.dumps(wf)
    assert "n8n-nodes-base.scheduleTrigger" in serialized
    assert "*/5 * * * *" in serialized
    assert "Asia/Jakarta" in serialized
    assert "/v1/outreach/copy" in serialized
    assert "3000" in serialized
    assert "outreach:optout:" in serialized
    assert "outreach:daily:" in serialized
    assert "outreach:cooldown:" in serialized
    assert "ERR_OPTED_OUT" in serialized
    assert "ERR_DAILY_CAP" in serialized
    assert "ERR_COOLDOWN" in serialized
    assert "Jangan ingatkan lagi" in serialized
    assert "optout:1" in serialized
    assert "403" in serialized
    assert "continueErrorOutput" in serialized


def _run_wf08_node_js(node_id: str, harness_js: str) -> Any:
    """Execute a WF-08 Code node's jsCode under Node.js with mocked n8n globals."""
    node_bin = shutil.which("node")
    assert node_bin is not None, "node runtime is required to verify WF-08 JS nodes"
    wf_path = _repo_root() / "workflows" / "wf08-proactive-outreach.json"
    wf = json.loads(wf_path.read_text(encoding="utf-8"))
    node_def = next(n for n in wf["nodes"] if n["id"] == node_id)
    js_code = node_def["parameters"]["jsCode"]

    script = (
        f"{harness_js}\n"
        "(async () => {\n"
        f"  const fn = new AsyncFunction('$input', '$', '$env', 'require', {json.dumps(js_code)});\n"
        "  const res = await fn($input, $, $env, requireMock);\n"
        "  process.stdout.write(JSON.stringify({ res, redisCalls }));\n"
        "})().catch((err) => { console.error(err); process.exit(1); });\n"
    )
    proc = subprocess.run(
        [node_bin, "-e", script],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    return json.loads(proc.stdout)


def test_wf08_js_nodes_wib_escaping_and_multi_item_403() -> None:
    """Verify WIB quiet-hours boundaries, static fallback HTML escaping, and multi-item 403 optout."""
    base_harness = """
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const redisCalls = [];
const requireMock = (mod) => {
  if (mod === 'node:net') {
    return {
      createConnection: () => {
        const handlers = {};
        const sock = {
          once: (ev, cb) => { handlers[ev] = cb; if (ev === 'connect') setImmediate(cb); },
          on: (ev, cb) => { handlers[ev] = cb; },
          write: (buf) => {
            redisCalls.push(buf.toString('utf8'));
            setImmediate(() => handlers.data && handlers.data(Buffer.from('+OK\\r\\n')));
          },
          destroy: () => {},
        };
        return sock;
      },
    };
  }
  return require(mod);
};
const $env = { REDIS_HOST: '127.0.0.1', REDIS_PORT: '6379' };
"""

    # 1. WIB quiet-hours boundary checks (07:59, 08:00, 20:59, 21:00 Asia/Jakarta)
    for iso_utc, expected_in_window, expected_hour in [
        ("2026-12-03T00:59:00Z", False, 7),
        ("2026-12-03T01:00:00Z", True, 8),
        ("2026-12-03T13:59:00Z", True, 20),
        ("2026-12-03T14:00:00Z", False, 21),
    ]:
        wib_harness = (
            base_harness
            + f"""
const RealDate = Date;
global.Date = class extends RealDate {{
  constructor(...args) {{ super(args.length ? args[0] : '{iso_utc}'); }}
}};
const $input = {{ all: () => [], first: () => ({{ json: {{}} }}) }};
const $ = () => ({{ all: () => [], itemMatching: () => null }});
"""
        )
        out = _run_wf08_node_js("wf08-wib-gate-check", wib_harness)
        assert out["res"][0]["json"]["inQuietWindow"] is expected_in_window
        assert out["res"][0]["json"]["hour"] == expected_hour

    # 2. Static HTML fallback escapes orderId and preserves entry.pairedItem
    fallback_harness = (
        base_harness
        + """
const eligible = [
  { json: { chatId: '1001', trigger: 'consult' } },
  { json: { chatId: '2002', trigger: 'qris', orderId: 'RKB-<script>&1', minutesRemaining: 11 } },
];
const $input = {
  all: () => [{ json: { error: { message: 'timeout' } }, pairedItem: { item: 1 } }],
};
const $ = (name) => ({
  all: () => eligible,
  itemMatching: (idx) => eligible[1],
});
"""
    )
    fb_out = _run_wf08_node_js("wf08-static-html-fallback", fallback_harness)
    fb_item = fb_out["res"][0]
    assert fb_item["pairedItem"] == {"item": 1}
    assert "<code>RKB-&lt;script&gt;&amp;1</code>" in fb_item["json"]["text"]
    assert "<script>" not in fb_item["json"]["text"]

    # 3. Multi-item 403: item 0 succeeded, item 1 (chatId 2002) failed -> opts out 2002, not 1001
    optout_harness = (
        base_harness
        + """
const eligible = [
  { json: { chatId: '1001', trigger: 'consult' } },
  { json: { chatId: '2002', trigger: 'qris' } },
];
const $input = {
  all: () => [{
    json: { statusCode: 403, body: { description: 'Forbidden: bot was blocked by the user' } },
    pairedItem: { item: 1 },
  }],
};
const $ = (name) => ({
  all: () => eligible,
  itemMatching: (idx) => eligible[$input.all()[idx].pairedItem.item],
});
"""
    )
    opt_out = _run_wf08_node_js("wf08-handle-tg-error", optout_harness)
    assert opt_out["res"][0]["json"]["chatId"] == "2002"
    assert opt_out["res"][0]["json"]["autoOptedOut"] is True
    assert opt_out["res"][0]["pairedItem"] == {"item": 1}
    assert any("outreach:optout:2002" in call for call in opt_out["redisCalls"])
    assert not any("outreach:optout:1001" in call for call in opt_out["redisCalls"])
