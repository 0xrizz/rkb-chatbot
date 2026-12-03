"""Tests for read-only Redis catalog discovery and WF-03 refresh contract."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from catalog import (
    ALLOWED_SKUS,
    CatalogCacheEnvelope,
    CatalogUnavailableError,
    TerroirProductVO,
    load_active_catalog,
)


class FakeRedis:
    """In-memory Redis stub supporting get/mget while tracking any write attempts."""

    def __init__(
        self,
        initial: dict[str, str | bytes] | None = None,
        *,
        fail_get: bool = False,
        fail_mget: bool = False,
    ) -> None:
        self._store: dict[str, str | bytes] = dict(initial or {})
        self.set_calls: list[tuple[Any, ...]] = []
        self.get_calls: list[str] = []
        self.mget_calls: list[list[str]] = []
        self._fail_get = fail_get
        self._fail_mget = fail_mget

    def get(self, key: str) -> str | bytes | None:
        self.get_calls.append(key)
        if self._fail_get:
            raise ConnectionError("redis connection timed out")
        return self._store.get(key)

    def mget(self, keys: list[str]) -> list[str | bytes | None]:
        self.mget_calls.append(list(keys))
        if self._fail_mget:
            raise ConnectionError("redis mget timed out")
        return [self._store.get(key) for key in keys]

    def set(self, *args: Any, **kwargs: Any) -> bool:
        self.set_calls.append((args, kwargs))
        return True


def _make_product_payload(
    sku: str = "RKB-ARG-CIKAS",
    *,
    kategori: str = "Arabika",
    harga_100g_idr: int = 40000,
    harga_200g_idr: int | None = 75000,
    harga_1kg_idr: int | None = 320000,
    stok_tersedia_kg: float = 25.0,
    status_aktif: bool = True,
) -> dict[str, Any]:
    return {
        "sku": sku,
        "nama_produk": f"Kopi {sku}",
        "kategori": kategori,
        "proses_pasca_panen": "Natural",
        "cupping_score": 86.5,
        "tasting_notes": ["Blackberry", "Cocoa"],
        "rekomendasi_seduh": ["V60", "Kalita"],
        "harga_100g_idr": harga_100g_idr,
        "harga_200g_idr": harga_200g_idr,
        "harga_1kg_idr": harga_1kg_idr,
        "stok_tersedia_kg": stok_tersedia_kg,
        "status_aktif": status_aktif,
    }


def _make_envelope(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "version": "2026-11-30T00:00:00Z",
        "ttl_seconds": 300,
        "source": "Katalog_Kopi",
        "items": items,
    }


@pytest.fixture
def fake_redis() -> FakeRedis:
    cikas = _make_product_payload("RKB-ARG-CIKAS", stok_tersedia_kg=25.0, status_aktif=True)
    honey = _make_product_payload("RKB-ARG-HONEY", stok_tersedia_kg=10.0, status_aktif=False)
    assort = _make_product_payload(
        "RKB-DRP-ASSORT",
        kategori="Assorted",
        harga_200g_idr=None,
        harga_1kg_idr=None,
        stok_tersedia_kg=5.0,
        status_aktif=True,
    )
    envelope = json.dumps(_make_envelope([cikas, honey, assort]))
    return FakeRedis(
        {
            "cache:katalog_kopi": envelope,
            "stock:RKB-ARG-CIKAS": "12.5",
            "stock:RKB-DRP-ASSORT": "0",
        }
    )


def test_canonical_eight_skus_and_zero_write_discovery(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert ALLOWED_SKUS == (
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
    )

    def _forbid_http(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Google Sheets / external HTTP call is forbidden during catalog reads")

    monkeypatch.setattr("urllib.request.urlopen", _forbid_http)
    monkeypatch.setattr("httpx.Client.request", _forbid_http)
    monkeypatch.setattr("httpx.AsyncClient.request", _forbid_http)

    before_cache = fake_redis.get("cache:katalog_kopi")
    active_products = load_active_catalog(fake_redis)

    assert [p.sku for p in active_products] == ["RKB-ARG-CIKAS", "RKB-DRP-ASSORT"]
    assert active_products[0].stok_tersedia_kg == 12.5
    # Zero stock for a canonical SKU MUST NOT raise OriginRejectedException.
    assert active_products[1].stok_tersedia_kg == 0.0
    assert fake_redis.set_calls == []
    assert fake_redis.get("cache:katalog_kopi") == before_cache
    assert fake_redis.mget_calls == [["stock:RKB-ARG-CIKAS", "stock:RKB-DRP-ASSORT"]]


def test_nullable_tiers_exclusive_to_drip_assort() -> None:
    drip = TerroirProductVO.model_validate(
        _make_product_payload(
            "RKB-DRP-ASSORT",
            kategori="Assorted",
            harga_200g_idr=None,
            harga_1kg_idr=None,
        )
    )
    assert drip.harga_200g_idr is None
    assert drip.harga_1kg_idr is None

    non_drip_skus = [sku for sku in ALLOWED_SKUS if sku != "RKB-DRP-ASSORT"]
    for sku in non_drip_skus:
        with pytest.raises(ValidationError):
            TerroirProductVO.model_validate(_make_product_payload(sku, harga_200g_idr=None))
        with pytest.raises(ValidationError):
            TerroirProductVO.model_validate(_make_product_payload(sku, harga_1kg_idr=None))


@pytest.mark.parametrize("bad_sku", ["EXT-GAYO-100", "ARG-NAT-250", "RKB-UNKNOWN-1"])
def test_fail_closed_on_unknown_sku_or_extra_key(bad_sku: str) -> None:
    payload = _make_product_payload(bad_sku)
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(payload)

    extra_payload = _make_product_payload("RKB-ARG-CIKAS")
    extra_payload["unexpected_prompt_field"] = "override"
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(extra_payload)

    envelope_with_bad_sku = _make_envelope([_make_product_payload(bad_sku)])
    redis_stub = FakeRedis({"cache:katalog_kopi": json.dumps(envelope_with_bad_sku)})
    with pytest.raises(ValidationError):
        load_active_catalog(redis_stub)
    assert redis_stub.set_calls == []

    envelope_with_extra = _make_envelope([_make_product_payload("RKB-ARG-CIKAS")])
    envelope_with_extra["extra"] = True
    with pytest.raises(ValidationError):
        CatalogCacheEnvelope.model_validate(envelope_with_extra)


def test_fail_closed_on_cold_cache_or_redis_error() -> None:
    cold_redis = FakeRedis({})
    with pytest.raises(CatalogUnavailableError) as exc_info:
        load_active_catalog(cold_redis)
    assert exc_info.value.code == "RKB_CATALOG_UNAVAILABLE"
    assert exc_info.value.status == 503
    assert cold_redis.set_calls == []

    broken_redis = FakeRedis({}, fail_get=True)
    with pytest.raises(CatalogUnavailableError) as err_info:
        load_active_catalog(broken_redis)
    assert err_info.value.code == "RKB_CATALOG_UNAVAILABLE"
    assert err_info.value.status == 503


def test_wf03_refresh_catalog_workflow_contract() -> None:
    wf_path = Path(__file__).resolve().parents[2] / "workflows" / "wf03-refresh-catalog.json"
    assert wf_path.is_file(), f"Missing workflow file: {wf_path}"

    raw_text = wf_path.read_text(encoding="utf-8")
    workflow = json.loads(raw_text)

    assert workflow["active"] is False
    assert "instanceId" not in workflow
    assert "instanceId" not in raw_text
    assert len(workflow["nodes"]) <= 25

    for token in (
        "lock:refresh:katalog_kopi",
        "NX",
        "5000",
        "cache:katalog_kopi",
        "300",
        "redis.call",
    ):
        assert token in raw_text

    connections = workflow["connections"]
    nodes_by_name = {node["name"]: node for node in workflow["nodes"]}

    for node in workflow["nodes"]:
        if node.get("onError") == "continueErrorOutput":
            node_conn = connections.get(node["name"], {}).get("main", [])
            assert len(node_conn) >= 2 and node_conn[1], (
                f"Node {node['name']} sets continueErrorOutput without wiring main[1]"
            )

        if node.get("retryOnFail"):
            max_tries = int(node.get("maxTries", 1))
            wait_ms = int(node.get("waitBetweenTries", 0))
            assert (max_tries - 1) * wait_ms < 5000, (
                f"Node {node['name']} retry budget exceeds 5000ms lock TTL"
            )

    # Combined retry wait inside the 5,000 ms lock critical section must stay < 5,000 ms.
    critical_nodes = [
        nodes_by_name["Read Google Sheets Katalog_Kopi"],
        nodes_by_name["Set Catalog Cache EX 300"],
    ]
    critical_retry_ms = sum(
        (int(n.get("maxTries", 1)) - 1) * int(n.get("waitBetweenTries", 0))
        for n in critical_nodes
        if n.get("retryOnFail")
    )
    assert critical_retry_ms < 5000

    # Align n8n v2 If nodes with v2 conditions schema.
    for if_name in ("Check Lock Acquired", "All Rows Valid?"):
        if_node = nodes_by_name[if_name]
        assert if_node["typeVersion"] == 2
        cond_block = if_node["parameters"]["conditions"]
        assert cond_block["combinator"] == "and"
        assert {"version", "leftValue", "typeValidation", "caseSensitive"} <= set(
            cond_block["options"]
        )
        assert isinstance(cond_block["conditions"], list) and len(cond_block["conditions"]) == 1
        operator = cond_block["conditions"][0]["operator"]
        assert "type" in operator and "operation" in operator

    # Check Lock Acquired must handle nullable Redis SET NX result without strict type error.
    lock_cond_block = nodes_by_name["Check Lock Acquired"]["parameters"]["conditions"]
    lock_left_value = lock_cond_block["conditions"][0]["leftValue"]
    assert "?? ''" in lock_left_value
    assert lock_cond_block["options"]["typeValidation"] == "loose"

    # Parameterized $env.* access (no $vars) under N8N_BLOCK_ENV_ACCESS_IN_NODE=false.
    assert "$vars" not in raw_text
    for env_token in (
        "$env.KATALOG_KOPI_DOC_ID",
        "$env.REDIS_HOST",
        "$env.REDIS_PORT",
        "$env.ADMIN_CHAT_ID",
    ):
        assert env_token in raw_text

    # Google Sheets read node must use resourceLocator id mode with $env.KATALOG_KOPI_DOC_ID and read Katalog_Kopi.
    sheets_node = nodes_by_name["Read Google Sheets Katalog_Kopi"]
    assert sheets_node["credentials"]["googleApi"]["id"] == "rkb-google-sheets-sa"
    sheets_params = sheets_node["parameters"]
    assert sheets_params["documentId"]["__rl"] is True
    assert sheets_params["documentId"]["mode"] == "id"
    assert sheets_params["documentId"]["value"] == "={{ $env.KATALOG_KOPI_DOC_ID }}"
    assert "Katalog_Kopi" in json.dumps(sheets_params["sheetName"])

    # Error & webhook routing: 409 on lock held; 422 on schema failure; 503 on I/O failures;
    # all 4 webhook responses guarded by Is Webhook? nodes.
    assert connections["Release Refresh Lock"]["main"][0][0]["node"] == "Is Webhook? (200)"
    assert connections["Acquire Refresh Lock"]["main"][1][0]["node"] == "Is Webhook? (503)"
    assert connections["Check Lock Acquired"]["main"][1][0]["node"] == "Is Webhook? (409)"
    assert (
        connections["All Rows Valid?"]["main"][1][0]["node"]
        == "Release Refresh Lock On Schema Error"
    )
    assert (
        connections["Release Refresh Lock On Schema Error"]["main"][0][0]["node"]
        == "Is Webhook? (422)"
    )
    assert (
        connections["Read Google Sheets Katalog_Kopi"]["main"][1][0]["node"]
        == "Release Refresh Lock On Transport Error"
    )
    assert (
        connections["Set Catalog Cache EX 300"]["main"][1][0]["node"]
        == "Release Refresh Lock On Transport Error"
    )
    assert (
        connections["Release Refresh Lock On Transport Error"]["main"][0][0]["node"]
        == "Is Webhook? (503)"
    )
    for guard_node, respond_node in (
        ("Is Webhook? (200)", "Respond 200 OK"),
        ("Is Webhook? (409)", "Respond 409 Locked"),
        ("Is Webhook? (422)", "Respond 422 Schema Invalid"),
        ("Is Webhook? (503)", "Respond 503 Unavailable"),
    ):
        assert connections[guard_node]["main"][0][0]["node"] == respond_node

    assert nodes_by_name["Respond 409 Locked"]["parameters"]["options"]["responseCode"] == 409
    assert "RKB_REFRESH_LOCKED" in json.dumps(
        nodes_by_name["Respond 409 Locked"]["parameters"]["responseBody"]
    )
    assert (
        nodes_by_name["Respond 422 Schema Invalid"]["parameters"]["options"]["responseCode"] == 422
    )
    assert "RKB_CATALOG_SCHEMA_INVALID" in json.dumps(
        nodes_by_name["Respond 422 Schema Invalid"]["parameters"]["responseBody"]
    )
    assert (
        nodes_by_name["Respond 503 Unavailable"]["parameters"]["options"]["responseCode"] == 503
    )
    assert "RKB_CATALOG_UNAVAILABLE" in json.dumps(
        nodes_by_name["Respond 503 Unavailable"]["parameters"]["responseBody"]
    )

    # Static checks for strict JS row validation inside Validate Canonical 8 SKUs.
    js_code = nodes_by_name["Validate Canonical 8 SKUs"]["parameters"]["jsCode"]
    for snippet in (
        "seenSkus",
        "Number.isInteger",
        "Number.isFinite",
        "namaProduk.length < 1 || namaProduk.length > 120",
        "prosesPascaPanen.length < 1",
        "score < 0 || score > 100",
        "stokKg < 0",
        "'TRUE'",
        "'FALSE'",
        "items.length >= 1 && items.length <= 8",
    ):
        assert snippet in js_code, f"Missing strict validator guard {snippet!r} in WF-03 jsCode"

    # Webhook auth, admin whitelist, code-based RESP Redis lock nodes, and Set keyType.
    webhook_node = nodes_by_name["Webhook Refresh Catalog"]
    assert webhook_node["parameters"].get("authentication") == "headerAuth"
    assert webhook_node["parameters"].get("responseMode") == "responseNode"

    admin_if = nodes_by_name["Verify Admin Whitelist"]
    assert admin_if["type"] == "n8n-nodes-base.if"
    assert connections["Webhook Refresh Catalog"]["main"][0][0]["node"] == "Verify Admin Whitelist"
    assert connections["Verify Admin Whitelist"]["main"][0][0]["node"] == "Prepare Lock Token"
    assert connections["Verify Admin Whitelist"]["main"][1][0]["node"] == "Respond 403 Forbidden"
    assert nodes_by_name["Respond 403 Forbidden"]["parameters"]["options"]["responseCode"] == 403

    for lock_node_name in (
        "Acquire Refresh Lock",
        "Release Refresh Lock",
        "Release Refresh Lock On Schema Error",
        "Release Refresh Lock On Transport Error",
    ):
        lock_node = nodes_by_name[lock_node_name]
        assert lock_node["type"] == "n8n-nodes-base.code"
        assert lock_node.get("onError") == "continueErrorOutput"
        lock_code = lock_node["parameters"]["jsCode"]
        assert "node:net" in lock_code
        assert "rkb-redis" in lock_code
        assert "6379" in lock_code

    assert connections["Release Refresh Lock"]["main"][0][0]["node"] == "Is Webhook? (200)"
    assert connections["Release Refresh Lock"]["main"][1][0]["node"] == "Is Webhook? (200)"
    assert nodes_by_name["Set Catalog Cache EX 300"]["parameters"].get("keyType") == "string"


def test_catalog_models_reject_non_finite_floats_and_duplicate_skus() -> None:
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(
            _make_product_payload("RKB-ARG-CIKAS", stok_tersedia_kg=float("inf"))
        )
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(
            _make_product_payload("RKB-ARG-CIKAS", stok_tersedia_kg=float("nan"))
        )

    inf_score = _make_product_payload("RKB-ARG-CIKAS")
    inf_score["cupping_score"] = float("inf")
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate(inf_score)

    dup_env = _make_envelope(
        [_make_product_payload("RKB-ARG-CIKAS"), _make_product_payload("RKB-ARG-CIKAS")]
    )
    with pytest.raises(ValidationError):
        CatalogCacheEnvelope.model_validate(dup_env)


def test_loader_handles_utf8_malformed_json_mget_error_bad_stock_and_all_inactive() -> None:
    bad_utf8_cache = FakeRedis({"cache:katalog_kopi": b"\xff\xfe"})
    with pytest.raises(CatalogUnavailableError):
        load_active_catalog(bad_utf8_cache)

    malformed_json = FakeRedis({"cache:katalog_kopi": "{not-valid-json"})
    with pytest.raises(ValidationError):
        load_active_catalog(malformed_json)

    valid_env = json.dumps(_make_envelope([_make_product_payload("RKB-ARG-CIKAS")]))
    bad_utf8_stock = FakeRedis(
        {"cache:katalog_kopi": valid_env, "stock:RKB-ARG-CIKAS": b"\xff\xfe"}
    )
    with pytest.raises(CatalogUnavailableError):
        load_active_catalog(bad_utf8_stock)

    for bad_stock_val in ("abc", "-1", "inf", "nan"):
        bad_stock_redis = FakeRedis(
            {"cache:katalog_kopi": valid_env, "stock:RKB-ARG-CIKAS": bad_stock_val}
        )
        with pytest.raises(CatalogUnavailableError):
            load_active_catalog(bad_stock_redis)

    mget_fail_redis = FakeRedis({"cache:katalog_kopi": valid_env}, fail_mget=True)
    with pytest.raises(CatalogUnavailableError):
        load_active_catalog(mget_fail_redis)

    inactive_env = json.dumps(
        _make_envelope([_make_product_payload("RKB-ARG-CIKAS", status_aktif=False)])
    )
    inactive_redis = FakeRedis({"cache:katalog_kopi": inactive_env})
    assert load_active_catalog(inactive_redis) == []
    assert inactive_redis.mget_calls == []


def test_wf03_passes_n8n_workflow_validator_and_js_edge_cases() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    wf_path = repo_root / "workflows" / "wf03-refresh-catalog.json"
    workflow = json.loads(wf_path.read_text(encoding="utf-8"))

    # Run real n8n-mcp WorkflowValidator against nodes.db
    validator_script = """
const fs = require('fs');
const path = require('path');
const { createDatabaseAdapter } = require('./.agents/node_modules/n8n-mcp/dist/database/database-adapter');
const { NodeRepository } = require('./.agents/node_modules/n8n-mcp/dist/database/node-repository');
const { WorkflowValidator } = require('./.agents/node_modules/n8n-mcp/dist/services/workflow-validator');
const { EnhancedConfigValidator } = require('./.agents/node_modules/n8n-mcp/dist/services/enhanced-config-validator');
(async () => {
  const db = await createDatabaseAdapter(path.resolve('.agents/node_modules/n8n-mcp/data/nodes.db'));
  const repo = new NodeRepository(db);
  const validator = new WorkflowValidator(repo, EnhancedConfigValidator);
  const wf = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  const runtimeRes = await validator.validateWorkflow(wf, { profile: 'runtime' });
  const strictRes = await validator.validateWorkflow(wf, { profile: 'strict' });
  db.close();
  console.log(JSON.stringify({ runtime: runtimeRes, strict: strictRes }));
})();
"""
    proc = subprocess.run(
        ["node", "-e", validator_script, str(wf_path)],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    # Last stdout line holds the JSON payload after n8n-mcp info logs
    val_out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert val_out["runtime"]["valid"] is True, val_out["runtime"]["errors"]
    assert val_out["runtime"]["errors"] == []
    assert val_out["strict"]["valid"] is True, val_out["strict"]["errors"]
    assert val_out["strict"]["errors"] == []

    # Execute Validate Canonical 8 SKUs jsCode via Node on edge-case payloads
    validate_node = next(
        n for n in workflow["nodes"] if n["name"] == "Validate Canonical 8 SKUs"
    )
    js_code = validate_node["parameters"]["jsCode"]
    runner_js = """
const jsCode = process.argv[1];
const rows = JSON.parse(process.argv[2]);
const $input = { all: () => rows.map((r) => ({ json: r })) };
const $ = (name) => ({
  first: () => ({ json: { lockToken: 'test-lock-token' } }),
});
const fn = new Function('$input', '$', jsCode);
const out = fn($input, $);
console.log(JSON.stringify(out[0].json));
"""

    def _run_js(rows: list[dict[str, Any]]) -> dict[str, Any]:
        res = subprocess.run(
            ["node", "-e", runner_js, js_code, json.dumps(rows)],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(res.stdout.strip().splitlines()[-1])

    good_row = _make_product_payload("RKB-ARG-CIKAS")
    good_row["tasting_notes"] = "Blackberry, Cocoa"
    good_row["rekomendasi_seduh"] = ["V60", "Kalita"]
    good_out = _run_js([good_row])
    assert good_out["valid"] is True
    parsed_env = json.loads(good_out["envelopeJson"])
    assert parsed_env["items"][0]["tasting_notes"] == ["Blackberry", "Cocoa"]
    assert parsed_env["items"][0]["rekomendasi_seduh"] == ["V60", "Kalita"]

    for field, bad_val in (
        ("cupping_score", []),
        ("cupping_score", [85]),
        ("cupping_score", "abc"),
        ("stok_tersedia_kg", []),
        ("stok_tersedia_kg", [10]),
        ("stok_tersedia_kg", "abc"),
        ("tasting_notes", [123]),
        ("tasting_notes", [""]),
        ("tasting_notes", 42),
        ("rekomendasi_seduh", [123]),
        ("rekomendasi_seduh", {}),
    ):
        bad_row = _make_product_payload("RKB-ARG-CIKAS")
        bad_row[field] = bad_val
        res_bad = _run_js([bad_row])
        assert res_bad["valid"] is False, f"Expected failure for {field}={bad_val!r}"

    dup_res = _run_js(
        [_make_product_payload("RKB-ARG-CIKAS"), _make_product_payload("RKB-ARG-CIKAS")]
    )
    assert dup_res["valid"] is False


def test_wf03_resp_lock_nodes_execute_against_tcp_redis_server() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    wf_path = repo_root / "workflows" / "wf03-refresh-catalog.json"
    workflow = json.loads(wf_path.read_text(encoding="utf-8"))
    nodes_by_name = {node["name"]: node for node in workflow["nodes"]}

    acquire_node = nodes_by_name["Acquire Refresh Lock"]
    release_node = nodes_by_name["Release Refresh Lock"]
    assert acquire_node["type"] == "n8n-nodes-base.code"
    assert release_node["type"] == "n8n-nodes-base.code"

    acquire_js = acquire_node["parameters"]["jsCode"]
    release_js = release_node["parameters"]["jsCode"]

    harness_js = """
const net = require('node:net');
const acquireJs = process.argv[1];
const releaseJs = process.argv[2];

function parseRespArgs(buf) {
  const parts = buf.toString('utf8').split('\\r\\n');
  const count = Number(parts[0].slice(1));
  const args = [];
  for (let i = 0; i < count; i++) {
    args.push(parts[2 + i * 2]);
  }
  return args;
}

(async () => {
  const commands = [];
  let lockReply = '+OK\\r\\n';
  const server = net.createServer((socket) => {
    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const args = parseRespArgs(acc);
      commands.push(args);
      if (args[0] === 'SET') {
        socket.write(lockReply);
      } else if (args[0] === 'EVAL') {
        socket.write(':1\\r\\n');
      } else {
        socket.write('-ERR unknown\\r\\n');
      }
      acc = Buffer.alloc(0);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origCreateConnection = net.createConnection;
  net.createConnection = (opts, cb) => {
    if (opts && opts.host === 'rkb-redis' && opts.port === 6379) {
      return origCreateConnection.call(net, { ...opts, host: '127.0.0.1', port }, cb);
    }
    throw new Error(`Unexpected host/port: ${JSON.stringify(opts)}`);
  };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const $input = { first: () => ({ json: { lockToken: 'tok-123' } }) };
  const $ = (name) => ({ first: () => ({ json: { lockToken: 'tok-123' } }) });
  const $env = { REDIS_HOST: 'rkb-redis', REDIS_PORT: '6379' };

  const runAcquire = new AsyncFunction('$input', '$', '$env', acquireJs);
  const resOk = await runAcquire($input, $, $env);
  lockReply = '$-1\\r\\n';
  const resBusy = await runAcquire($input, $, $env);

  const runRelease = new AsyncFunction('$input', '$', '$env', releaseJs);
  const resRel = await runRelease($input, $, $env);

  server.close();
  console.log(JSON.stringify({ commands, resOk, resBusy, resRel }));
})();
"""
    proc = subprocess.run(
        ["node", "-e", harness_js, acquire_js, release_js],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert out["resOk"][0]["json"]["result"] == "OK"
    assert out["resBusy"][0]["json"]["result"] is None
    assert out["resRel"][0]["json"]["result"] == 1
    assert out["commands"][0] == ["SET", "lock:refresh:katalog_kopi", "tok-123", "NX", "PX", "5000"]
    assert out["commands"][2][0] == "EVAL"
    assert out["commands"][2][2:] == ["1", "lock:refresh:katalog_kopi", "tok-123"]
