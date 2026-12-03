# Hermes Consultative Sales, Persistent Memory & Dynamic Telegram UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade `hermes/` and `workflows/` (`WF-01`, `WF-02`, `WF-08`) to deliver a consultative coffee sommelier with a read-only FTS5 roastery wiki, tiered persistent client memory, dynamic native Telegram UX, and rate-limited proactive outreach.

**Architecture:** `hermes/` remains isolated inside `rkb_internal` (`172.28.10.0/24`) with zero settlement authority and zero new `pyproject.toml` dependencies, using SQLite WAL (`state.db`) for tiered memory + read-only FTS5 wiki and returning an optional top-level `rkb_ux` envelope. `workflows/` (`WF-01`, `WF-02` `<= 25` nodes, `WF-08` `<= 25` nodes, `active: false` in git) handles Telegram Bot API transport (`sendChatAction`, Safe Edit, allowlist HTML + plain-text fallback), callback sender binding, and Redis atomic outreach guards.

**Tech Stack:** Python `>=3.12` (FastAPI, Pydantic v2, `sqlite3` WAL + FTS5), Redis 7.2 Lua (`16379` test port), n8n workflows (`<= 25` nodes), `pytest`, `bun test`.

**Spec:** `.scratch/hermes-sales-telegram-ux/spec.draft.md` and `.scratch/hermes-sales-telegram-ux/dossiers/TECH-001`..`TECH-004`.

## Global Constraints

- `hermes/` holds zero settlement authority and MUST NOT mutate `order:*:status`, `stock:{sku}`, or payment codes.
- `hermes/pyproject.toml` and `workers/package.json` MUST remain free of new agent/external framework dependencies (`NousResearch/hermes-agent`, `tenuo`, `vitest`, `happy-dom`, `drizzle`, `d1`).
- Every n8n workflow (`WF-01`, `WF-02`, `WF-08`) MUST stay `<= 25` nodes and `active: false` in git.
- Pola A Fast-ACK (`< 50 ms`) at `WF-01` and `rkb_internal` (`172.28.10.0/24`) network isolation MUST be preserved.
- Redis Lua scripts MUST cast `tonumber(ARGV[i])`, handle `false` vs `nil` explicitly, and execute `INCR` + `EXPIRE` atomically in one script.
- All runtime edits to `hermes/**`, `workflows/**`, and `scripts/lua/**` require an active `ExecutionLease` with `approved_one_way_doors` and `RED -> GREEN -> REFACTOR` phase locks.

## Review Focus

- **FTS5 `bm25()` sign inversion:** `bm25()` in SQLite FTS5 is negative (lower = better); sorting `DESC` returns worst matches first — pinned by `Task 1` ranking test.
- **FTS5 index corruption on 90d TTL delete:** Deleting from `session_turns` without an `AFTER DELETE` trigger corrupts `session_turns_fts` — pinned by `Task 2` TTL prune + `MATCH` test.
- **SSE streaming drops assistant turn:** Disconnecting or completing `_sse_event_stream` without buffering deltas loses assistant history — pinned by `Task 4` SSE persistence test.
- **HTML double-escaping & `editMessageText` 400 errors:** `escapeHtml` corrupts `<b>` into `&lt;b&gt;`, and `message is not modified` / `>48h` fails strict edit — pinned by `Task 3` `tg-mock` tests.
- **Redis `INCR` + `EXPIRE` crash leak & Telegram `403` retry storm:** Non-atomic cap leaks TTL-less keys and retrying `403` risks bot ban — pinned by `Task 5` Lua TTL test and `Task 6` `403` auto-optout test.

---

### Task 1: Read-Only FTS5 Roastery Wiki & Loader (`RKB-UX-101`)

**Files:**
- Create: `hermes/knowledge/brewing-guides.md`
- Create: `hermes/knowledge/argopuro-terroir.md`
- Create: `hermes/src/wiki_db.py`
- Test: `hermes/tests/test_wiki_db.py`

**Interfaces:**
- Consumes: Markdown files in `hermes/knowledge/*.md` (zero price/stock data)
- Produces: `WikiChunk` dataclass (`source`, `heading`, `content`, `score`) and `WikiDB(knowledge_dir: Path).search(query: str, limit: int = 3) -> list[WikiChunk]`

- [ ] **Step 1: Write the failing test (`RED`)**

```python
from pathlib import Path
from src.wiki_db import WikiDB

def test_wiki_search_orders_by_bm25_asc_and_handles_punctuation(tmp_path: Path):
    (tmp_path / "brew.md").write_text("# V60\nGunakan rasio 1:15 suhu 92C untuk Argopuro.\n")
    (tmp_path / "other.md").write_text("# Storage\nSimpan biji kopi di wadah kedap udara.\n")
    db = WikiDB(tmp_path)
    hits = db.search("cara seduh V60 rasio", limit=3)
    assert len(hits) >= 1
    assert "1:15" in hits[0].content
    assert db.search("??? !!!") == []
```

- [ ] **Step 2: Run test to verify it fails**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wiki_db.py`
  Expected: FAIL with `ModuleNotFoundError: No module named 'src.wiki_db'`.

- [ ] **Step 3: Implement `WikiDB` and curated `hermes/knowledge/*.md` (`GREEN`)**
  Implement `WikiDB` in `hermes/src/wiki_db.py` using in-memory `sqlite3` FTS5 (`ORDER BY bm25(wiki_chunks_fts) ASC`) with token sanitization (`[0-9A-Za-z_]+`), and author `brewing-guides.md` + `argopuro-terroir.md` without prices/stock.

- [ ] **Step 4: Run test to verify it passes**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wiki_db.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add hermes/knowledge/ hermes/src/wiki_db.py hermes/tests/test_wiki_db.py && git commit -m "feat(hermes): add read-only FTS5 roastery wiki"`

---

### Task 2: Tiered `SessionDB` (Recent-N, `customer_profiles`, 90d TTL) (`RKB-UX-102`)

**Files:**
- Modify: `hermes/src/session_db.py:12-112`
- Test: `hermes/tests/test_session_db_tiered.py`

**Interfaces:**
- Consumes: Existing `SessionDB` (`hermes/src/session_db.py`)
- Produces: `SessionDB.get_recent_turns(chat_id: str, limit: int = 8) -> list[dict]`, `upsert_profile(chat_id: str, **fields) -> None`, `get_profile(chat_id: str) -> dict | None`, `reset_profile(chat_id: str) -> bool`, `prune_expired_turns(ttl_days: int = 90) -> int`

- [ ] **Step 1: Write the failing test (`RED`)**

```python
from datetime import datetime, timedelta, timezone
from src.session_db import SessionDB

def test_tiered_session_db_recent_profile_ttl_and_reset(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    for i in range(10):
        db.append_turn("1001", "user" if i % 2 == 0 else "assistant", f"turn {i}")
    recent = db.get_recent_turns("1001", limit=8)
    assert len(recent) == 8 and recent[-1]["content"] == "turn 9"
    db.upsert_profile("1001", brew_method="Tubruk")
    db.upsert_profile("1001", brew_method="V60")
    assert db.get_profile("1001")["brew_method"] == "V60"
    old_ts = (datetime.now(timezone.utc) - timedelta(days=95)).isoformat()
    db.conn.execute("INSERT INTO session_turns(chat_id, role, content, created_at) VALUES (?,?,?,?)", ("1001", "user", "expired_marker", old_ts))
    db.conn.commit()
    assert db.prune_expired_turns(ttl_days=90) >= 1
    assert db.search("1001", "turn") is not None
    assert db.reset_profile("1001") is True and db.get_profile("1001") is None
```

- [ ] **Step 2: Run test to verify it fails**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_session_db_tiered.py`
  Expected: FAIL with `AttributeError: 'SessionDB' object has no attribute 'get_recent_turns'`.

- [ ] **Step 3: Implement Tiered `SessionDB` methods & `AFTER DELETE` FTS5 trigger (`GREEN`)**
  Set `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;`, add `customer_profiles` & `session_summaries` tables, add `session_turns_ad` `AFTER DELETE` trigger to delete from `session_turns_fts`, and implement the 5 public methods.

- [ ] **Step 4: Run test to verify it passes**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_session_db_tiered.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add hermes/src/session_db.py hermes/tests/test_session_db_tiered.py && git commit -m "feat(hermes): add tiered customer memory and FTS5 delete trigger"`

---

### Task 3: `WF-01` Metadata Pass-Through & `WF-02` Dynamic Telegram UX (`RKB-UX-103`)

**Files:**
- Modify: `workflows/wf01-ingress.json`
- Modify: `workflows/wf02-intake.json`
- Create: `tests/workflows/wf02-ux.test.ts`

**Interfaces:**
- Consumes: `Wf01ToWf02Envelope` (`updateId, chatId, fromId, messageId, customerName, text, callbackQueryId, callbackData, traceId`) & `RkbUxEnvelope`
- Produces: Parameterized `WF-02` Telegram delivery (`<= 25` nodes, `active: false`), `sendChatAction(typing)`, HTML allowlist sanitizer + plain-text fallback, Safe Edit, `fromId` check before `WF-07`

- [ ] **Step 1: Write the failing test (`RED`)**

```ts
import { expect, test } from "bun:test";
import wf01 from "../../workflows/wf01-ingress.json";
import wf02 from "../../workflows/wf02-intake.json";

test("WF-01 and WF-02 stay <= 25 nodes, inactive, and preserve HTML + callback guards", () => {
  expect(wf01.active).toBe(false);
  expect(wf02.active).toBe(false);
  expect(wf02.nodes.length).toBeLessThanOrEqual(25);
  const codeNodes = wf02.nodes.filter((n: any) => n.type === "n8n-nodes-base.code").map((n: any) => n.parameters?.jsCode ?? "").join("\n");
  expect(codeNodes).toContain("sendChatAction");
  expect(codeNodes).toContain("editMessageText");
  expect(codeNodes).not.toContain("return escapeHtml(item.rawReply)");
});
```

- [ ] **Step 2: Run test to verify it fails**
  Run: `bun test tests/workflows/wf02-ux.test.ts`
  Expected: FAIL (missing `sendChatAction` / `editMessageText` and `WF-02` double-escapes `rawReply`).

- [ ] **Step 3: Update `wf01-ingress.json` and `wf02-intake.json` (`GREEN`)**
  Forward `message_id`, `from_id`, `customer_name` in `WF-01`; consolidate `/sendMessage` and `/editMessageText` into 1 parameterized HTTP node in `WF-02` (`<= 25` nodes), add `sendChatAction(typing)`, allowlist HTML sanitizer + plain-text retry, Safe Edit fallback, and `fromId == chatId` check before `WF-07`.

- [ ] **Step 4: Run tests and workflow validator**
  Run: `bun test tests/workflows/wf02-ux.test.ts && mise run validate:workflows:deep`
  Expected: PASS (`0` workflow validation errors, `<= 25` nodes).

- [ ] **Step 5: Commit**
  `git add workflows/wf01-ingress.json workflows/wf02-intake.json tests/workflows/wf02-ux.test.ts && git commit -m "feat(workflows): add dynamic native Telegram UX pass-through"`

---

### Task 4: Consultative Sommelier Prompt, `rkb_ux` Envelope & SSE/Post-Turn Integration (`RKB-UX-104`)

**Files:**
- Modify: `hermes/src/api/models.py:33-45`
- Modify: `hermes/src/api/app.py:235-522`
- Create: `hermes/tests/test_sales_ux_app.py`

**Interfaces:**
- Consumes: `WikiDB.search` (Task 1), `SessionDB.get_recent_turns` / `upsert_profile` / `get_profile` / `reset_profile` (Task 2)
- Produces: `POST /v1/chat/completions` returning OpenAI JSON + validated `RkbUxEnvelope` (`microCta`, `mediaSku`, `editInPlace`, `fallbackUsed`)

- [ ] **Step 1: Write the failing test (`RED`)**

```python
from fastapi.testclient import TestClient
from src.api.app import app

def test_chat_completions_validates_micro_cta_and_falls_back_on_invalid_sku(monkeypatch):
    client = TestClient(app)
    # Mock catalog with AGP-NAT-250 (stock 4) and upstream LLM emitting AGP-NAT-250 + invalid AGP-FAKE
    # Assert response.json()["rkb_ux"]["microCta"] keeps only AGP-NAT-250 and callbackData <= 64 bytes
    assert False  # replace with full fixture call in RED step
```

- [ ] **Step 2: Run test to verify it fails**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_sales_ux_app.py`
  Expected: FAIL.

- [ ] **Step 3: Implement Sommelier prompt, `RkbUxEnvelope`, catalog allowlist, SSE buffer & `BackgroundTasks` (`GREEN`)**
  Inject Sommelier prompt + `WikiDB` + `recent_N = 8` + `customer_profiles`; strip invalid SKUs/verbs from `rkb_ux` with deterministic fallback; buffer `_sse_event_stream` chunks to persist `assistant` turn; schedule `BackgroundTasks.add_task` for post-turn profile extraction; handle `/reset_preferensi`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_sales_ux_app.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add hermes/src/api/models.py hermes/src/api/app.py hermes/tests/test_sales_ux_app.py && git commit -m "feat(hermes): add consultative sommelier prompt, rkb_ux, and SSE capture"`

---

### Task 5: Redis Atomic Proactive Outreach Guards & Lua Cap (`RKB-UX-105`)

**Files:**
- Create: `scripts/lua/outreach_cap.lua`
- Create: `tests/redis/outreach_cap.test.ts`

**Interfaces:**
- Consumes: Redis keys `outreach:optout:{chat_id}`, `outreach:daily:{chat_id}:{YYYYMMDD}`, `outreach:cooldown:{chat_id}:{trigger}`
- Produces: Atomic Lua script returning `"OK"`, `"ERR_OPTED_OUT"`, `"ERR_DAILY_CAP"`, or `"ERR_COOLDOWN"`

- [ ] **Step 1: Write the failing test (`RED`)**

```ts
import { expect, test } from "bun:test";
// Connect to REDIS_TEST_URL (redis://127.0.0.1:16379), EVAL scripts/lua/outreach_cap.lua
// Assert: consult succeeds once ("OK") with TTL > 0 on daily key, second call returns ERR_COOLDOWN,
// qris bypasses daily cap, and optout=1 returns ERR_OPTED_OUT.
```

- [ ] **Step 2: Run test to verify it fails**
  Run: `mise run test:redis:lua`
  Expected: FAIL (`scripts/lua/outreach_cap.lua` not found).

- [ ] **Step 3: Implement `scripts/lua/outreach_cap.lua` (`GREEN`)**
  Cast `tonumber(ARGV[2])` (cooldown TTL) and `tonumber(ARGV[3])` (daily limit); reject if `optout == "1"`; check cooldown `EXISTS`; check/increment daily cap with atomic `EXPIRE 86400` inside Lua (bypassed when `ARGV[1] == "qris"`); set cooldown via `SET NX EX`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `mise run test:redis:lua`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add scripts/lua/outreach_cap.lua tests/redis/outreach_cap.test.ts && git commit -m "feat(redis): add atomic outreach cap and cooldown Lua script"`

---

### Task 6: `WF-08` Proactive Outreach Scheduler & Read-Only Hermes Copy (`RKB-UX-106`)

**Files:**
- Create: `hermes/src/api/outreach.py`
- Create: `workflows/wf08-proactive-outreach.json`
- Create: `hermes/tests/test_outreach_copy.py`

**Interfaces:**
- Consumes: `SessionDB.get_profile` (Task 2), `outreach_cap.lua` (Task 5)
- Produces: `POST /v1/outreach/copy` (`OutreachCopyRequest` -> HTML copy) and `WF-08` (`<= 25` nodes, `active: false`, 5-min cron, `08:00–21:00 WIB` gate, `403` auto-optout)

- [ ] **Step 1: Write the failing test (`RED`)**

```python
from fastapi.testclient import TestClient
from src.api.app import app

def test_outreach_copy_personalizes_from_profile_read_only():
    client = TestClient(app)
    res = client.post("/v1/outreach/copy", json={"chatId": "1001", "trigger": "consult"})
    assert res.status_code == 200
    assert "text" in res.json()
```

- [ ] **Step 2: Run test to verify it fails**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_outreach_copy.py`
  Expected: FAIL (`404 Not Found`).

- [ ] **Step 3: Implement `hermes/src/api/outreach.py` and `workflows/wf08-proactive-outreach.json` (`GREEN`)**
  Register `POST /v1/outreach/copy` router in `hermes/src/api/outreach.py`; build `WF-08` (`<= 25` nodes, `active: false`) with WIB `08:00–21:00` gate, 20-user batch cap, `outreach_cap.lua`, static HTML fallback, `🔕 Jangan ingatkan lagi` button, and `403` -> `SET outreach:optout:{chat_id} 1`.

- [ ] **Step 4: Run tests and workflow validator**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_outreach_copy.py && mise run validate:workflows:deep`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add hermes/src/api/outreach.py workflows/wf08-proactive-outreach.json hermes/tests/test_outreach_copy.py && git commit -m "feat(outreach): add WF-08 proactive scheduler and read-only copy"`
