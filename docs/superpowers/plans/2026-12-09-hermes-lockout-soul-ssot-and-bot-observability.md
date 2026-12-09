# Hermes Self-Poisoning Lockout, SOUL.md SSOT & Bot Turn Observability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate the `rkb_terroir` self-poisoning lockout loop, enforce pre-persistence output rewriting via `transform_llm_output(hold_stream=True)`, skip `rkb_memory` persistence for non-`OK` turns, consolidate `hermes/.hermes/SOUL.md` as the single positive-framed SSOT, and emit PII-free `hermes_turn` observability logs in `bot/src/bot.ts`.

**Architecture:** Two parallel tracks across disjoint bounded contexts (`hermes/**` and `bot/**`): (1) `hermes-nousresearch` (`v1.1.5`) updates `rkb_terroir` (`pre_llm_call` current-turn isolation + `transform_llm_output` pre-`state.db` rewrite), `rkb_memory` (`domain_status != "OK"` skip), and `hermes/.hermes/SOUL.md` SSOT; (2) `bot-telegram` (`v1.0.6`) adds structured `hermes_turn` `console.info` (`OK`) / `console.warn` (`!== "OK"`) logging in `bot.on("message:text")` without altering circuit-breaker semantics.

**Tech Stack:** Python 3.12 (`uv`, `pytest`), `nousresearch/hermes-agent:v0.23.6` plugin hooks, TypeScript / Bun (`grammY`, `bun:test`, `tsc`), SDD CLI (`.agents/scripts/sdd/cli.ts`), TDD CLI (`.agents/scripts/tdd/cli.ts`).

**Specs & Dossiers:**
- `.scratch/hermes-nousresearch/spec.draft.md` (`v1.1.5`) & `.scratch/hermes-nousresearch/dossiers/TECH-067-hermes-self-poisoning-lockout-and-soul-ssot.md`
- `.scratch/bot-telegram/spec.draft.md` (`v1.0.6`) & `.scratch/bot-telegram/dossiers/TECH-067-hermes-turn-observability.md`

## Global Constraints

- **No upstream `hermes-agent` source edits:** Use only documented `v0.23.6` plugin hooks (`pre_llm_call`, `transform_llm_output(hold_stream=True)`, `post_llm_call`) and `HERMES_HOME=/opt/rkb-hermes`.
- **Fail-closed terroir & zero Tier 2 authority:** `rkb_terroir` must fail closed (`ORIGIN_REJECTED`, `"order_draft": null`, `"rkb_ux": null`) on forbidden origins, non-canonical `RKB-*` SKUs, malformed JSON, or invalid `rkb_ux`.
- **Zero PII / secrets in logs:** `hermes_turn` logs in `bot/src/bot.ts` must never include user message text, `rawReply`, `reply`, buyer PII, `BOT_TOKEN`, or `API_SERVER_KEY`.
- **Circuit-breaker isolation:** `HTTP 200` `ORIGIN_REJECTED` / `VALIDATION_FAILED` responses are valid domain outcomes and must NOT increment `cb:failures:hermes`.
- **One-Way Door lease:** All `hermes-nousresearch` tickets touch `hermes/**` and require `--one-way-door hermes/**` on `sdd/cli.ts lease grant`. `bot-telegram/TKT-001` has `one_way_doors: []`.
- **No `tests/e2e/**` edits by implementers:** `tests/e2e/**` is locked to `planner` / `architect`.

## Review Focus

1. **`messages`-only `pre_llm_call` invocation with trailing `assistant` or `tool` turn:** If `user_message is None` and `messages` ends with an `assistant` turn mentioning `"Gayo"`, `pre_llm_call` must inspect only the latest `role == "user"` item and ignore earlier `assistant`/`tool` items.
2. **String vs. `dict` vs. `None` payloads in `transform_llm_output`:** Upstream `turn_finalizer.py:549` passes `response_text=<str>`, whereas unit tests may pass `assistant_response=<dict|str>`; `transform_llm_output` must return `str` (`_origin_rejected_json()`) on violation and `None` on valid/empty pass.
3. **Malformed JSON in `rkb_memory.post_llm_call`:** Non-JSON plain text (`"Siap Kak"`) has no `domain_status` key and must still persist; JSON starting with `{` whose `domain_status` is `"ORIGIN_REJECTED"` or `"VALIDATION_FAILED"` must be skipped.
4. **Deleted `hermes/SOUL.md` & `Dockerfile` references:** `test_lockdown_config.py` and `test_wire_integration.py` previously pointed at `hermes/SOUL.md` and `COPY ... SOUL.md`; both must be updated to `hermes/.hermes/SOUL.md` in Wave 2 (`TKT-003`).
5. **Unparsed plain-text Hermes replies in `bot/src/bot.ts`:** `parseHermesWireEnvelope` defaults plain text to `domain_status: "OK"`, so `hermes_turn` must log `console.info` with `domain_status: "OK"` without logging `rawReply`.

---

## Wave & Scope Collision Verification

> **Preflight Note:** `mise x bun -- bun .agents/scripts/roadmap/cli.ts waves --feature <slug>` only resolves graduated `docs/specs/<slug>/` manifests and returns `EMPTY_SPRINT_MANIFEST` for re-opened `.scratch/<slug>/` drafts. Collision verification below was performed directly against all 4 ticket `scope_paths` frontmatters (`sdd/cli.ts lease list --json` confirmed `active_leases: []`).

| Wave | Ticket | `blocked_by` | `one_way_doors` | `scope_paths` (Disjoint) |
| :--- | :--- | :--- | :--- | :--- |
| **Wave 1** (Parallel) | `hermes-nousresearch/TKT-001` | `[]` | `["hermes/**"]` | `hermes/plugins/rkb_terroir/__init__.py`, `hermes/tests/test_rkb_terroir.py`, `hermes/tests/test_evals.py` |
| **Wave 1** (Parallel) | `hermes-nousresearch/TKT-002` | `[]` | `["hermes/**"]` | `hermes/plugins/rkb_memory/__init__.py`, `hermes/tests/test_rkb_memory.py` |
| **Wave 1** (Parallel) | `bot-telegram/TKT-001` | `[]` | `[]` | `bot/src/bot.ts`, `bot/tests/bot.test.ts` |
| **Wave 2** (After Wave 1) | `hermes-nousresearch/TKT-003` | `["TKT-001"]` | `["hermes/**"]` | `hermes/.hermes/SOUL.md`, `hermes/SOUL.md`, `hermes/Dockerfile`, `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_wire_integration.py` |

**Collision Result:** `0` overlapping paths across all 12 `scope_paths` in Wave 1 and Wave 2.

---

### Task 1 (Wave 1): `hermes-nousresearch/TKT-001` — Current-Turn `pre_llm_call` & `transform_llm_output`

**Files:**
- Modify: `hermes/plugins/rkb_terroir/__init__.py:42-196`
- Modify: `hermes/tests/test_rkb_terroir.py:13-234`
- Modify: `hermes/tests/test_evals.py:77-115`

**Interfaces:**
- Produces:
  - `pre_llm_call(*, user_message: Any = None, conversation_history: Any = None, messages: Any = None, **kwargs: Any) -> dict[str, str] | None`
  - `transform_llm_output(response_text: Any = None, *, session_id: str = "", model: str = "", platform: str = "", assistant_response: Any = None, **kwargs: Any) -> str | None`
  - `register(ctx: Any) -> None` (wires `ctx.register_hook("transform_llm_output", transform_llm_output, hold_stream=True)`)

- [ ] **Step 1: Grant ExecutionLease & enter `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket hermes-nousresearch/TKT-001 --scope "hermes/plugins/rkb_terroir/__init__.py,hermes/tests/test_rkb_terroir.py,hermes/tests/test_evals.py" --one-way-door "hermes/**" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease hermes-nousresearch/TKT-001 --phase RED --json
```

- [ ] **Step 2: Write failing tests in `hermes/tests/test_rkb_terroir.py` and `hermes/tests/test_evals.py` (`RED`)**

In `hermes/tests/test_rkb_terroir.py`:
1. Update line 47-52 (`res_history`) so `pre_llm_call(user_message="Halo", conversation_history=[{"role": "user", "content": "Ada kopi Toraja?"}])` asserts `res_history is None` (history no longer poisons clean `user_message`).
2. Add `test_pre_llm_call_ignores_poisoned_assistant_history_and_checks_latest_user_message`:
   - `user_message="halo"` with `conversation_history=[{"role": "assistant", "content": "Gayo dan Toraja"}]` -> `None`.
   - `user_message="Ada kopi Toraja?"` -> `{"action": "block", ...}` with `domain_status == "ORIGIN_REJECTED"`.
   - `messages=[{"role": "assistant", "content": "Gayo"}, {"role": "user", "content": "Halo"}]` (`user_message=None`) -> `None`.
   - `messages=[{"role": "user", "content": "Kintamani"}, {"role": "assistant", "content": "OK"}]` (`user_message=None`) -> checks latest `role == "user"` (`"Kintamani"`) and blocks.
3. Update `post_llm_call` tests (lines 136-234) and imports (line 13) to test `transform_llm_output`:
   - `register(ctx)` registers `"transform_llm_output"` with `hold_stream=True` and does NOT register `"post_llm_call"`.
   - On violation (`"Gayo"`, non-canonical SKU, malformed JSON, invalid `rkb_ux`), `transform_llm_output` returns a `str` (`json.loads(res)["domain_status"] == "ORIGIN_REJECTED"`, `"order_draft": None`, `"rkb_ux": None`).
   - On valid Argopuro JSON or plain text, `transform_llm_output` returns `None`.
4. In `hermes/tests/test_evals.py:77-115`: replace `rkb_terroir.post_llm_call(...)` calls with `rkb_terroir.transform_llm_output(...)`, parsing `json.loads(res)["domain_status"]` when `res is not None`.

- [ ] **Step 3: Run tests to verify `RED` failure**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py hermes/tests/test_evals.py`
Expected: FAIL (`ImportError: cannot import name 'transform_llm_output'` and `res_history is None` failure).

- [ ] **Step 4: Transition to `GREEN` and implement `pre_llm_call` + `transform_llm_output` in `hermes/plugins/rkb_terroir/__init__.py`**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease hermes-nousresearch/TKT-001 --phase GREEN --json`

In `hermes/plugins/rkb_terroir/__init__.py`:
1. Add `_origin_rejected_json(reply: str = _DEFAULT_REJECT_REPLY) -> str` returning `json.dumps({"reply": reply, "domain_status": "ORIGIN_REJECTED", "rkb_ux": None, "order_draft": None}, ensure_ascii=False)`, and have `_block_response` reuse `_origin_rejected_json(reply)`.
2. Update `pre_llm_call`:
   - Ignore `conversation_history` completely (`_ = (conversation_history, kwargs)`).
   - If `user_message is not None`: inspect `_payload_has_forbidden_origin(user_message)` only.
   - Else if `messages is not None`: validate `isinstance(messages, (list, tuple))` (raise `TypeError` if not, caught by `except Exception` -> `_block_response()`), find the last item where `isinstance(item, dict) and item.get("role") == "user"`, and inspect `_check_payload_item(latest_user)`.
3. Implement `transform_llm_output(response_text=None, *, session_id="", model="", platform="", assistant_response=None, **kwargs) -> str | None`:
   - Reuse the validation logic (forbidden origin, non-canonical SKU, strict JSON object parsing when stripped starts with `{` or `[`, `validate_rkb_ux(rkb_ux)`).
   - Return `_origin_rejected_json()` on any violation or exception; return `None` when valid or empty.
4. Update `register(ctx)`:
   - Replace `ctx.register_hook("post_llm_call", post_llm_call)` with `ctx.register_hook("transform_llm_output", transform_llm_output, hold_stream=True)`.

- [ ] **Step 5: Verify `GREEN`, commit, and revoke lease**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py hermes/tests/test_evals.py`
Expected: PASS

```bash
git add hermes/plugins/rkb_terroir/__init__.py hermes/tests/test_rkb_terroir.py hermes/tests/test_evals.py
git commit -m "fix(hermes): scope pre_llm_call to current user input and enforce transform_llm_output"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket hermes-nousresearch/TKT-001 --json
```

---

### Task 2 (Wave 1): `hermes-nousresearch/TKT-002` — Skip `rkb_memory` Persistence on Non-`OK` `domain_status`

**Files:**
- Modify: `hermes/plugins/rkb_memory/__init__.py:418-446`
- Modify: `hermes/tests/test_rkb_memory.py:267-353`

**Interfaces:**
- Produces: `post_llm_call(*, session_id: str | None = None, user_message: Any = None, assistant_response: Any = None, **kwargs: Any) -> None` (skips `store.append_exchange` when JSON `domain_status != "OK"`)

- [ ] **Step 1: Grant ExecutionLease & enter `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket hermes-nousresearch/TKT-002 --scope "hermes/plugins/rkb_memory/__init__.py,hermes/tests/test_rkb_memory.py" --one-way-door "hermes/**" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease hermes-nousresearch/TKT-002 --phase RED --json
```

- [ ] **Step 2: Write failing tests in `hermes/tests/test_rkb_memory.py` (`RED`)**

Add tests verifying:
1. `test_post_llm_call_skips_origin_rejected_domain_status`: `assistant_response=json.dumps({"reply": "Maaf, RKB hanya Argopuro.", "domain_status": "ORIGIN_REJECTED", "rkb_ux": None, "order_draft": None})` -> `store.recall_recent("rkb:tg:7227123826:v1", limit=8) == []`.
2. `test_post_llm_call_skips_validation_failed_domain_status`: `assistant_response=json.dumps({"reply": "Validasi gagal.", "domain_status": "VALIDATION_FAILED", "rkb_ux": None, "order_draft": None})` -> `store.recall_recent(...) == []`.
3. `test_post_llm_call_persists_ok_domain_status_and_plain_text`: `domain_status: "OK"` JSON and plain text `"Siap Kak, ada Cikasur."` both persist normally.

- [ ] **Step 3: Run tests to verify `RED` failure**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py`
Expected: FAIL (`ORIGIN_REJECTED` and `VALIDATION_FAILED` rows were persisted).

- [ ] **Step 4: Transition to `GREEN` and update `post_llm_call` in `hermes/plugins/rkb_memory/__init__.py:437-445`**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease hermes-nousresearch/TKT-002 --phase GREEN --json`

Inside `if assistant_text:` in `post_llm_call` (`hermes/plugins/rkb_memory/__init__.py:437-443`), after existing `contains_forbidden_origin` and `has_non_canonical_sku` checks:
- If `assistant_text.lstrip().startswith("{")`: parse `parsed = json.loads(assistant_text)` inside `try/except ValueError`; if `isinstance(parsed, dict)` and `parsed.get("domain_status", "OK") != "OK"`, `return None`.

- [ ] **Step 5: Verify `GREEN`, commit, and revoke lease**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py`
Expected: PASS

```bash
git add hermes/plugins/rkb_memory/__init__.py hermes/tests/test_rkb_memory.py
git commit -m "fix(hermes): skip rkb_memory persistence when domain_status is not OK"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket hermes-nousresearch/TKT-002 --json
```

---

### Task 3 (Wave 1): `bot-telegram/TKT-001` — Structured PII-Free `hermes_turn` Logs in `bot/src/bot.ts`

**Files:**
- Modify: `bot/src/bot.ts:874-895`
- Modify: `bot/tests/bot.test.ts:1035-1066`

**Interfaces:**
- Produces: `console.info({ event: "hermes_turn", chatId, sessionId, domain_status: "OK", latencyMs })` and `console.warn({ event: "hermes_turn", chatId, sessionId, domain_status, latencyMs })` inside `bot.on("message:text")`

- [ ] **Step 1: Grant ExecutionLease & enter `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket bot-telegram/TKT-001 --scope "bot/src/bot.ts,bot/tests/bot.test.ts" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease bot-telegram/TKT-001 --phase RED --json
```

- [ ] **Step 2: Write failing tests in `bot/tests/bot.test.ts` (`RED`)**

Add tests in `bot/tests/bot.test.ts` using `makeConfig`, `makeInMemoryRedis`, `createRkbBot`, and `console.info`/`console.warn` spies:
1. `OK` turn (`domain_status: "OK"`, `reply: "REPLY_MARKER"`, `userText: "USER_PRIVATE_TEXT"`): asserts `infoLogs` has 1 `event: "hermes_turn"` entry with `{ event: "hermes_turn", chatId: 7227123826, sessionId: "rkb:tg:7227123826:v0", domain_status: "OK", latencyMs: expect.any(Number) }`, `warnLogs` has 0 `hermes_turn` entries, and `JSON.stringify(infoLogs)` excludes `USER_PRIVATE_TEXT`, `REPLY_MARKER`, `BOT_TOKEN`, and `API_SERVER_KEY`.
2. `ORIGIN_REJECTED` and `VALIDATION_FAILED` turns: asserts `warnLogs` has 1 `event: "hermes_turn"` entry with `domain_status`, `infoLogs` has 0 `hermes_turn` entries, `kv.get("cb:failures:hermes")` remains `"0"`, and zero PII/secrets appear in `warnLogs`.

- [ ] **Step 3: Run tests to verify `RED` failure**

Run: `(cd bot && bun test tests/bot.test.ts)`
Expected: FAIL (`hermes_turn` log count 0).

- [ ] **Step 4: Transition to `GREEN` and emit `hermes_turn` in `bot/src/bot.ts:876-892`**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease bot-telegram/TKT-001 --phase GREEN --json`

Immediately after `const envelope = parseHermesWireEnvelope(rawReply);` in `bot/src/bot.ts:876`, add:
```typescript
    const turnLog = {
      event: "hermes_turn" as const,
      chatId,
      sessionId,
      domain_status: envelope.domain_status,
      latencyMs: Date.now() - startedAt,
    };
    if (envelope.domain_status === "OK") {
      console.info(turnLog);
    } else {
      console.warn(turnLog);
    }
```

- [ ] **Step 5: Verify `GREEN` + TypeScript, commit, and revoke lease**

Run: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS with 0 `tsc` errors.

```bash
git add bot/src/bot.ts bot/tests/bot.test.ts
git commit -m "feat(bot): emit structured PII-free hermes_turn logs"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket bot-telegram/TKT-001 --json
```

---

### Task 4 (Wave 2, after `TKT-001`): `hermes-nousresearch/TKT-003` — Single `SOUL.md` SSOT & Positive Prompt Framing

**Files:**
- Modify: `hermes/.hermes/SOUL.md:1-40`
- Delete: `hermes/SOUL.md`
- Modify: `hermes/Dockerfile:6-10`
- Modify: `hermes/tests/test_lockdown_config.py:195-435`
- Modify: `hermes/tests/test_wire_integration.py:26,200-215,879-895`

**Interfaces:**
- Consumes: `transform_llm_output` from `Task 1 (TKT-001)`
- Produces: Single `hermes/.hermes/SOUL.md` (`<= 80` lines, zero ```` ``` ```` fences, zero forbidden origin examples, merged `handoff_admin`, `grind_size`, canonical `tier` `100g | 200g | 1kg`, `max_turns: 3` parallel batching)

- [ ] **Step 1: Verify Wave 1 leases are revoked, grant `TKT-003` lease, and enter `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket hermes-nousresearch/TKT-003 --scope "hermes/.hermes/SOUL.md,hermes/SOUL.md,hermes/Dockerfile,hermes/tests/test_lockdown_config.py,hermes/tests/test_wire_integration.py" --one-way-door "hermes/**" --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease hermes-nousresearch/TKT-003 --phase RED --json
```

- [ ] **Step 2: Update `hermes/tests/test_lockdown_config.py` and `hermes/tests/test_wire_integration.py` (`RED`)**

1. In `hermes/tests/test_lockdown_config.py`:
   - Line 195: assert `"COPY --chown=10000:10000 SOUL.md /opt/rkb-hermes/SOUL.md" not in dockerfile` and `"COPY --chown=10000:10000 .hermes/ /opt/rkb-hermes/" in dockerfile`.
   - Line 288: assert `not (root / "hermes" / "SOUL.md").exists()` and point `soul_path` to `root / "hermes" / ".hermes" / "SOUL.md"`.
   - Assert zero forbidden origin examples (`gayo`, `toraja`, `kintamani`, `mandailing`, `wamena`, `flores`) appear in `hermes/.hermes/SOUL.md` (case-insensitive), `<= 80` lines, zero ```` ``` ```` fences, and presence of `handoff_admin`, `grind_size`, `100g`, `200g`, `1kg`, `max_turns: 3`.
2. In `hermes/tests/test_wire_integration.py`:
   - Line 26 & 205: import and call `transform_llm_output` instead of `post_llm_call`.
   - Line 880: point `soul_path` to `Path(__file__).resolve().parents[1] / ".hermes" / "SOUL.md"`.

- [ ] **Step 3: Run tests to verify `RED` failure**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py`
Expected: FAIL (`hermes/SOUL.md` still exists, `Dockerfile` still copies `SOUL.md`, `Gayo`/`Toraja`/`Kintamani` present in `.hermes/SOUL.md`).

- [ ] **Step 4: Transition to `GREEN`, consolidate `hermes/.hermes/SOUL.md`, delete `hermes/SOUL.md`, and update `hermes/Dockerfile`**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease hermes-nousresearch/TKT-003 --phase GREEN --json`

1. Delete `hermes/SOUL.md` (`git rm hermes/SOUL.md`).
2. Remove line 7 (`COPY --chown=10000:10000 SOUL.md /opt/rkb-hermes/SOUL.md`) from `hermes/Dockerfile`.
3. Update `hermes/.hermes/SOUL.md` (`<= 80` lines, zero ```` ``` ```` fences):
   - Replace line 7 forbidden-origin list with positive terroir framing: `"Fokus RKB adalah kopi single-origin Pegunungan Argopuro (Java Rengganis); jika pelanggan mencari profil rasa lain, rekomendasikan varian Argopuro yang paling mendekati dengan sopan."`
   - Merge `grind_size` + `brewing_method_confirmed` reset rule, canonical `tier` (`100g`, `200g`, `1kg`, forbid `std`/`500g`), `handoff_admin` (4 triggers), `max_turns: 3` Turn-1 parallel tool batching, and `WF-08` outreach HTML format.

- [ ] **Step 5: Verify `GREEN`, commit, and revoke lease**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py`
Expected: PASS

```bash
git rm hermes/SOUL.md
git add hermes/.hermes/SOUL.md hermes/Dockerfile hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py
git commit -m "refactor(hermes): consolidate SOUL.md SSOT with positive terroir framing"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket hermes-nousresearch/TKT-003 --json
```

---

## Final Verification & SDD Graduation

After Wave 1 and Wave 2 complete and all leases are revoked:

- [ ] **Step 1: Run full L0/L1/L2 verification suites**

```bash
mise run lint:code
mise run test:python
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2
```

- [ ] **Step 2: Mark tickets `resolved` and graduate both specs**

After marking `.scratch/hermes-nousresearch/tickets/TKT-001..003` and `.scratch/bot-telegram/tickets/TKT-001` as `status: resolved` (and closing parent `ISS-001` in `issues/`):

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature bot-telegram --json
```
