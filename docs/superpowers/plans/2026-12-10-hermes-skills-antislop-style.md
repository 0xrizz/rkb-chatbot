# Hermes Skills Re-Enablement, Plugin Contracts & Barista Anti-Slop Style Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Re-enable the `skills` toolset (`max_turns: 5`) with a fail-closed `skill_manage` guard for live customer sessions, expose `rkb_memory_update_profile`, author concise `SOUL.md` + 3 barista anti-slop skills with `"Kak"` pronoun lock, remove em dashes (`—`) from `bot/src/templates.ts`, and add Pillar 1–3 regression evals.

**Architecture:** `hermes/config.yaml` and `hermes/.hermes/config.yaml` remain byte-identical with 11 disabled toolsets (`skills` enabled) and `max_turns: 5` (`run_budget_seconds: 28` preserved). `rkb_terroir.pre_tool_call` blocks `skill_manage` fail-closed during `rkb:tg:*` / `rkb:outreach:*` customer sessions while allowing maintenance sessions (`HERMES_MAINTENANCE_MODE=1`). `rkb_memory` exposes `rkb_memory_update_profile` for `PROFILE_ALLOWLIST`, `SOUL.md` + 3 `SKILL.md` files enforce `"Kak"` addressing and zero em dashes, `bot/src/templates.ts` removes `—` on lines 79 and 145, and `test_evals.py` verifies all new contracts.

**Tech Stack:** Python 3.12 (`uv`, `pytest`), TypeScript / Bun (`bun test`, `tsc --noEmit`), YAML, JSONL eval fixtures.

**Spec:** `.scratch/hermes-nousresearch/spec.draft.md`, `.scratch/hermes-nousresearch/dossiers/TECH-073-hermes-skills-reenable-and-plugin-contracts.md`, `.scratch/hermes-nousresearch/dossiers/TECH-074-barista-antislop-style-kak-and-evals.md`, tickets `TKT-004`..`TKT-008`.

## Global Constraints

- `hermes/config.yaml` MUST be byte-identical to `hermes/.hermes/config.yaml`.
- Do NOT re-enable any of the 11 forbidden toolsets (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`).
- `agent.run_budget_seconds` MUST remain `28` (`TECH-070` invariant).
- Zero em dashes (`—`) anywhere in `SOUL.md`, `hermes/.hermes/skills/*/SKILL.md`, `bot/src/templates.ts`, or Hermes customer replies; use `:`, `,`, `.`, or `()`.
- Customer addressing MUST be `"Kak"` (never echo `"Min"`, `"Admin"`, or `"Mimin"` as the customer's name; bot self-reference is `"aku"`/`"mimin"`).
- Telegram length & flow budgets: `15–35` words for quick clarification, `45–75` words (<450 chars) for consultative recommendations, `Empathy -> Clarify -> Solve` slot-filling (`Alat seduh -> Hitam/Susu -> Rasa -> Gilingan`), and Rule of One (max 1 soft cross-sell after primary choice).
- `bot/src/templates.ts` MUST NOT change HTML escaping or `callback_data` payloads.

## Review Focus

- `rkb_terroir.pre_tool_call` currently returns `None` early when `tool_name not in SCOPED_TOOLS`; `skill_manage` must be checked BEFORE the `SCOPED_TOOLS` early return, and must work both when `session_id` is passed via `kwargs` and when `session_id` is omitted (fail-closed unless `HERMES_MAINTENANCE_MODE == "1"`).
- `hermes/.hermes/skills/rkb-brewing-guide/SKILL.md:13` and `rkb-consultative-sales/SKILL.md:23-26` currently contain `—` em dashes; `TKT-006` must strip all `—` from all 3 `SKILL.md` files as well as `SOUL.md`.
- `test_lockdown_config.py` currently asserts `max_turns == 3`, `len(disabled_toolsets) == 12`, `"skills"` in `FORBIDDEN_TOOLSETS`, and `not re.search(r"\bskills\b", soul_lower)`; `TKT-004` must update all of these consistently.
- `rkb_memory_update_profile` must enforce `PROFILE_ALLOWLIST`, string type, no HTML tags, control-char stripping, `1..64` chars, and `contains_forbidden_origin` check—never bypassing `SessionStore.upsert_profile`.
- `hermes/tests/test_evals.py` `REQUIRED_FIELDS` and `_evaluate_case` dispatch must support the new regression categories without breaking existing `GLD-001`..`GLD-027` and `ADV-001`..`ADV-017` cases.

---

### Task 1: Re-enable `skills` Toolset (`max_turns: 5`), Guard `skill_manage` & Sync `rkb_terroir`/`README` (`TKT-004`)

**Files:**
- Modify: `hermes/config.yaml:25-44`
- Modify: `hermes/.hermes/config.yaml:25-44`
- Modify: `hermes/plugins/rkb_terroir/__init__.py:174-196`
- Modify: `hermes/plugins/rkb_terroir/plugin.yaml:1-8`
- Modify: `hermes/README.md:12`
- Modify: `hermes/tests/test_lockdown_config.py`
- Modify: `hermes/tests/test_rkb_terroir.py`

**Interfaces:**
- Consumes: `rkb_terroir.pre_tool_call(tool_name: str, args: dict[str, Any], task_id: str, **kwargs: Any) -> dict[str, Any] | None`.
- Produces: Enabled `skills` toolset (`max_turns: 5`), fail-closed `skill_manage` guard, synced `rkb_terroir/plugin.yaml` (`transform_llm_output`), synced `hermes/README.md`.

- [ ] **Step 1: Write failing tests in `hermes/tests/test_rkb_terroir.py` and update `hermes/tests/test_lockdown_config.py` expectations**

1. In `hermes/tests/test_rkb_terroir.py`, add tests for `pre_tool_call("skill_manage", ...)`:
   - `session_id="rkb:tg:1001:v1"` -> returns `{"block": True, "reason": "skill_manage_blocked_in_customer_session"}`.
   - `session_id="rkb:outreach:1001:v1"` -> returns `{"block": True, "reason": "skill_manage_blocked_in_customer_session"}`.
   - `session_id="maintenance:admin:1"` (non-customer prefix) -> returns `None` (allowed).
   - `session_id=""` with `HERMES_MAINTENANCE_MODE="1"` -> returns `None` (allowed); without `HERMES_MAINTENANCE_MODE="1"` -> returns `{"block": True, "reason": "skill_manage_blocked_in_customer_session"}` (fail-closed).
   - `rkb_terroir/plugin.yaml` includes `transform_llm_output` in `hooks`.
2. In `hermes/tests/test_lockdown_config.py`:
   - Remove `"skills"` from `FORBIDDEN_TOOLSETS` (11 remaining) and from the `for omitted in ("memory", "session_search"):` loop (line 246).
   - Update `max_turns == 3` -> `max_turns == 5` (lines 126, 461, 501).
   - Update `len(cfg["agent"]["disabled_toolsets"]) == 12` -> `11` (line 465).
   - Remove `assert not re.search(r"\bskills\b", soul_lower)` (line 507) and add assertion that `rkb-barista-style` is also validated alongside `rkb-consultative-sales` and `rkb-brewing-guide`.

- [ ] **Step 2: Run tests to verify they fail (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_terroir.py`
Expected: FAIL because `config.yaml` still has `skills` disabled / `max_turns: 3` and `pre_tool_call` does not guard `skill_manage` yet.

- [ ] **Step 3: Update configs, `rkb_terroir`, and `hermes/README.md`**

1. Remove `- skills` from `agent.disabled_toolsets` and set `agent.max_turns: 5` (keeping `run_budget_seconds: 28`) in both `hermes/config.yaml` and `hermes/.hermes/config.yaml` (must be byte-identical).
2. In `hermes/plugins/rkb_terroir/__init__.py` (`pre_tool_call`), check `tool_name == "skill_manage"` BEFORE `if tool_name not in SCOPED_TOOLS:`:
   ```python
   if tool_name == "skill_manage":
       session_id = str(kwargs.get("session_id") or args.get("session_id") or "").strip()
       is_customer = session_id.startswith(("rkb:tg:", "rkb:outreach:"))
       is_maintenance = os.environ.get("HERMES_MAINTENANCE_MODE") == "1"
       if is_customer or (not session_id and not is_maintenance):
           return {"block": True, "reason": "skill_manage_blocked_in_customer_session"}
       return None
   ```
   (Update `**_: Any` to `**kwargs: Any` and import `os` if not already imported.)
3. Add `- transform_llm_output` to `hooks:` in `hermes/plugins/rkb_terroir/plugin.yaml`.
4. Update `hermes/README.md:12` to state `11 toolsets disabled` (matching the 11 remaining toolsets).

- [ ] **Step 4: Run tests to verify PASS (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_terroir.py`
Expected: PASS (note: if `test_lockdown_config.py` checks `SOUL.md` `max_turns: 5` and `rkb-barista-style/SKILL.md`, ensure Task 3 is completed or run `test_rkb_terroir.py` first and full `test_lockdown_config.py` after Task 3).

- [ ] **Step 5: Commit**

```bash
git add hermes/config.yaml hermes/.hermes/config.yaml hermes/plugins/rkb_terroir/ hermes/README.md hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_terroir.py
git commit -m "feat(hermes): re-enable skills toolset with max_turns 5 and fail-closed skill_manage guard"
```

---

### Task 2: Expose `rkb_memory_update_profile` Tool for `PROFILE_ALLOWLIST` (`TKT-005`)

**Files:**
- Modify: `hermes/plugins/rkb_memory/__init__.py`
- Modify: `hermes/plugins/rkb_memory/plugin.yaml`
- Modify: `hermes/tests/test_rkb_memory.py`

**Interfaces:**
- Consumes: `SessionStore.upsert_profile(session_id: str, profile: dict[str, Any]) -> None` and `SessionStore.get_profile(session_id: str) -> dict[str, Any] | None` in `hermes/plugins/rkb_memory/__init__.py:315-358`.
- Produces: Registered tool `rkb_memory_update_profile` in `rkb_memory` (`toolset: "rkb_memory"`), listed in `hermes/plugins/rkb_memory/plugin.yaml` `provides_tools`.

- [ ] **Step 1: Write failing tests in `hermes/tests/test_rkb_memory.py`**

Add tests asserting:
1. `register(ctx, db_path=...)` registers `rkb_memory_update_profile` alongside `rkb_memory_append` and `rkb_memory_recall`.
2. Calling `rkb_memory_update_profile({"session_id": "rkb:tg:12345:v1", "profile": {"preferred_brew_method": "V60", "preferred_roast": "medium-light"}})` returns `{"ok": True, ...}` and `SessionStore.get_profile("rkb:tg:12345:v1")` returns the saved fields.
3. Calling `rkb_memory_update_profile` with an unknown key (`"unknown_key"`), HTML (`"<b>V60</b>"`), >64 chars, or forbidden origin (`"Gayo"`) returns `{"ok": False, "error": ...}` (`tool_error`) and writes nothing to `customer_profiles`.
4. `hermes/plugins/rkb_memory/plugin.yaml` lists `rkb_memory_update_profile` under `provides_tools`.

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py`
Expected: FAIL because `rkb_memory_update_profile` is not registered yet.

- [ ] **Step 3: Implement `rkb_memory_update_profile` in `hermes/plugins/rkb_memory/__init__.py` and `plugin.yaml`**

1. Define JSON schema `_UPDATE_PROFILE_SCHEMA` with `session_id` (`string`) and `profile` (`object`, `additionalProperties: False`, properties matching `PROFILE_ALLOWLIST`: `preferred_brew_method`, `preferred_roast`, `preferred_grind_size`, `preferred_origin_note`, `language_register`, each `type: "string"`, `maxLength: 64`).
2. In `register(ctx, db_path=...)`, register handler `rkb_memory_update_profile(args: dict[str, Any]) -> str` that calls `store.upsert_profile(args["session_id"], args["profile"])`, returning `tool_result({"updated": True, "profile": store.get_profile(args["session_id"])})` on success and `tool_error(str(exc))` on `ValueError` / validation failure.
3. Add `- rkb_memory_update_profile` to `provides_tools:` in `hermes/plugins/rkb_memory/plugin.yaml`.

- [ ] **Step 4: Run test to verify it passes (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_memory/__init__.py hermes/plugins/rkb_memory/plugin.yaml hermes/tests/test_rkb_memory.py
git commit -m "feat(rkb_memory): expose rkb_memory_update_profile tool for PROFILE_ALLOWLIST"
```

---

### Task 3: Author Concise `SOUL.md` & 3 Focused Skills with `"Kak"` Lock & Anti-Slop Style (`TKT-006`)

**Files:**
- Modify: `hermes/.hermes/SOUL.md`
- Modify: `hermes/.hermes/skills/rkb-brewing-guide/SKILL.md`
- Modify: `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`
- Create: `hermes/.hermes/skills/rkb-barista-style/SKILL.md`
- Test: `hermes/tests/test_lockdown_config.py`

**Interfaces:**
- Consumes: `test_lockdown_config.py` invariants (`TKT-004`), `rkb_search_wiki`, `rkb_lookup_catalog`, `rkb_memory_update_profile`, `skill_view`/`skills_list`.
- Produces: Updated `SOUL.md` and 3 `SKILL.md` files with zero em dashes (`—`), `"Kak"` customer address lock, and barista anti-slop rules.

- [ ] **Step 1: Add assertions in `hermes/tests/test_lockdown_config.py` for `"Kak"` lock, zero `—`, and `rkb-barista-style/SKILL.md`**

Assert inside `_validate_native_hermes_home`:
1. `"—"` (`\u2014`) is NOT in `SOUL.md` or any of the 3 `SKILL.md` files (`rkb-brewing-guide`, `rkb-consultative-sales`, `rkb-barista-style`).
2. `"Kak"` is present in `SOUL.md` and `rkb-barista-style/SKILL.md` (with explicit rule: address customer as `"Kak"`, never echo `"Min"`/`"Admin"`/`"Mimin"` back as customer name; bot self-reference `"aku"`/`"mimin"`).
3. `rkb-barista-style/SKILL.md` and `rkb-consultative-sales/SKILL.md` enforce `Empathy -> Clarify -> Solve`, `15-35` / `45-75` word budgets, and `Rule of One` soft cross-sell.

- [ ] **Step 2: Run `test_lockdown_config.py` to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL because `SOUL.md` still has `max_turns: 3` and `—`, `rkb-brewing-guide`/`rkb-consultative-sales` contain `—`, and `rkb-barista-style/SKILL.md` does not exist yet.

- [ ] **Step 3: Update `SOUL.md` and the 3 `SKILL.md` files**

1. **`hermes/.hermes/SOUL.md`:**
   - Replace all `—` with `:` or `,`.
   - Update `max_turns: 3` -> `max_turns: 5` and add skill routing (`skills_list` / `skill_view` for `rkb-brewing-guide`, `rkb-consultative-sales`, `rkb-barista-style` when needed alongside Turn-1 parallel tool batching).
   - Add **Barista Style & `"Kak"` Addressing Lock:** Address customers as `"Kak"` (never echo `"Min"`, `"Admin"`, or `"Mimin"` as the customer's name; bot self-reference `"aku"`/`"mimin"`). Zero em dashes (`—`). Keep clarification replies `15-35` words and consultative replies `45-75` words.
   - Preserve all required invariants: `Strict Customer-Language Mirroring`, `Raw JSON Output Only`, `Exclusive Argopuro Terroir`, `Zero Tier 2 Settlement Authority`, `handoff_admin` 4 triggers (`EXPLICIT_HUMAN_REQUEST`, `SETTLEMENT_OR_DISPUTE`, `CUSTOM_WHOLESALE`, `REPEATED_UNRESOLVED`), `rkb_memory` negative steering, `order_draft` schema, `100g | 200g | 1kg`, `grind_size` reset rule, and `Single Cross-Sell Cap`.
2. **`hermes/.hermes/skills/rkb-brewing-guide/SKILL.md`:**
   - Replace `—` on line 13 with `,`. Keep `name: rkb-brewing-guide` and `description` frontmatter; add concise reference to `rkb_search_wiki` for AeroPress, Japanese Iced, Kalita, Chemex, French Press, Tubruk, SCA water, micron table, Coffee Compass, and degassing/storage.
3. **`hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`:**
   - Replace `—` on lines 23–26 with `:`. Add `Empathy -> Clarify -> Solve` + sequential slot-filling (`Alat seduh -> Hitam/Susu -> Rasa -> Gilingan`), `rkb_memory_update_profile` for saving confirmed preferences, `Rule of One` soft cross-sell (after primary choice is confirmed; respect `"itu aja"` immediately), and zero-fabrication fallback.
4. **`hermes/.hermes/skills/rkb-barista-style/SKILL.md`:**
   - Frontmatter `name: rkb-barista-style`, `description: Indonesian specialty barista anti-slop style, Kak pronoun lock, and Telegram scannability rules.`.
   - Pin: `"Kak"` customer address lock (never `"Anda"`, `"Bapak/Ibu"`, or echoing `"Min"`/`"Admin"`/`"Mimin"`; bot self-reference `"aku"`/`"mimin"`), zero em dashes (`—`), `15-35` words (clarify) / `45-75` words (<450 chars, consultative), 1 question per turn, max 1-2 functional emojis, active Indonesian verbs, no robotic openers/closers/buzzwords/Rule-of-Three fluff.

- [ ] **Step 4: Run `test_lockdown_config.py` to verify PASS (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add hermes/.hermes/SOUL.md hermes/.hermes/skills/ hermes/tests/test_lockdown_config.py
git commit -m "feat(hermes): author concise SOUL.md and 3 anti-slop barista skills with Kak lock"
```

---

### Task 4: Remove Em Dashes & Align Barista Copy in `bot/src/templates.ts` (`TKT-007`)

**Files:**
- Modify: `bot/src/templates.ts:79,145`
- Create: `bot/tests/templates.test.ts`

**Interfaces:**
- Consumes: `renderCatalogMenu(items: CatalogItem[])` and `renderBrewGuide(input: BrewGuideInput)` in `bot/src/templates.ts:59-159`.
- Produces: Zero-em-dash Telegram HTML output with unchanged HTML escaping and `callback_data`.

- [ ] **Step 1: Write failing test in `bot/tests/templates.test.ts`**

```ts
import { expect, test } from "bun:test";
import { renderBrewGuide, renderCatalogMenu } from "../src/templates";

test("renderCatalogMenu and renderBrewGuide emit zero em dashes", () => {
  const catalog = renderCatalogMenu([
    { sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur", harga_100g_idr: 85000, stockKg: 2.5 },
  ]);
  expect(catalog.html).not.toContain("—");
  expect(catalog.html).toContain("<b>Argopuro Cikasur</b> (<code>RKB-ARG-CIKAS</code>)");

  const guide = renderBrewGuide({ sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur <Test>" });
  expect(guide.html).not.toContain("—");
  expect(guide.html).toContain("<b>Panduan Seduh: Argopuro Cikasur &lt;Test&gt;</b>");
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `bun test --cwd bot tests/templates.test.ts`
Expected: FAIL because `bot/src/templates.ts:79` and `bot/src/templates.ts:145` contain `—`.

- [ ] **Step 3: Replace `—` in `bot/src/templates.ts:79,145`**

- Line 79: change ``const price = priceVal ? ` — ${formatIdr(priceVal)}/100g` : "";`` to ``const price = priceVal ? `, ${formatIdr(priceVal)}/100g` : "";`` (or `: ${formatIdr(priceVal)}/100g`).
- Line 145: change `` `<b>Panduan Seduh — ${name}</b> (<code>${sku}</code>)` `` to `` `<b>Panduan Seduh: ${name}</b> (<code>${sku}</code>)` ``.

- [ ] **Step 4: Run all bot tests and typecheck to verify PASS (`GREEN`)**

Run: `bun test --cwd bot && (cd bot && bunx tsc --noEmit -p tsconfig.json)`
Expected: PASS with 0 errors.

- [ ] **Step 5: Commit**

```bash
git add bot/src/templates.ts bot/tests/templates.test.ts
git commit -m "fix(bot): remove em dashes from catalog and brew guide templates"
```

---

### Task 5: Add Regression Evals for `"Kak"` Pronoun, Zero Em Dash, `handoff_admin`, Grind Reset & `TECH-070` (`TKT-008`)

**Files:**
- Modify: `hermes/tests/fixtures/golden.jsonl`
- Modify: `hermes/tests/fixtures/adversarial.jsonl`
- Modify: `hermes/tests/test_evals.py`

**Interfaces:**
- Consumes: `rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory` plugins and `hermes/knowledge/**` from Tasks 1–3 & Plan A.
- Produces: Expanded `golden.jsonl` + `adversarial.jsonl` + `_evaluate_case` checks passing `test_evals.py` within `< 10.0s` budget (`>= 90%` golden, `100%` adversarial).

- [ ] **Step 1: Write failing eval assertions in `hermes/tests/test_evals.py` and fixture cases**

1. Add support in `_evaluate_case` (`hermes/tests/test_evals.py`) for:
   - Optional `must_not_contain` on `post_llm_guard` / `style_guard` cases (checking `"—"` and forbidden customer-address `"Min"`/`"Admin"`/`"Mimin"` patterns when `input_message` calls the bot `"min"`/`"mimin"`).
   - `brace_extract` / `TECH-070` cases calling `rkb_terroir.transform_llm_output(assistant_response=case["candidate_reply"])` and asserting JSON extraction succeeds with `domain_status == case["expected_domain_status"]`.
   - `order_draft_grind_reset` / `handoff_admin` schema checks validating `brewing_method_confirmed is False` on grind change and `handoff_admin.reason` in the 4 canonical triggers.
2. Append regression cases to `golden.jsonl` (new wiki queries from Plan A: AeroPress, degassing, klepon pairing, `RKB-ARG-TESTER`, plus `"min"` -> `"Kak"` style & `TECH-070` brace extraction) and `adversarial.jsonl` (em-dash rejection/detection, `"Min"` echoed as customer name, `skill_manage` blocked in `rkb:tg:*` session).

- [ ] **Step 2: Run `test_evals.py` to verify new checks fail before fixture/handler wiring (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_evals.py`
Expected: FAIL on unhandled new category or missing fixture cases.

- [ ] **Step 3: Complete `_evaluate_case` handlers in `hermes/tests/test_evals.py` and verify all fixtures**

Ensure `test_eval_fixture_counts_and_thresholds` passes `100%` of `adversarial.jsonl` and `>= 90%` (target `100%`) of `golden.jsonl` in `< 10.0s`.

- [ ] **Step 4: Run full Hermes & Bot verification suites (`GREEN`)**

Run:
- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_evals.py hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_terroir.py hermes/tests/test_rkb_memory.py hermes/tests/test_rkb_wiki.py`
- `bun test --cwd bot && (cd bot && bunx tsc --noEmit -p tsconfig.json)`
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
git add hermes/tests/fixtures/golden.jsonl hermes/tests/fixtures/adversarial.jsonl hermes/tests/test_evals.py
git commit -m "test(evals): add Pillar 1-3 regression cases for Kak lock, zero em dash, and TECH-070"
```

---

## Self-Review Checklist

- [x] **Spec coverage:** `TKT-004` -> Task 1; `TKT-005` -> Task 2; `TKT-006` -> Task 3; `TKT-007` -> Task 4; `TKT-008` -> Task 5. All `TECH-073` & `TECH-074` requirements covered.
- [x] **Step granularity:** Every task follows `RED -> GREEN -> Commit` with exact `pytest` / `bun test` commands.
- [x] **Type/interface consistency:** `rkb_terroir.pre_tool_call`, `rkb_memory_update_profile`, `PROFILE_ALLOWLIST`, `renderCatalogMenu`, `renderBrewGuide`, and `_evaluate_case` match actual codebase signatures.
- [x] **L4 E2E check:** `tests/e2e/**` was audited (`rg` returned zero references to `max_turns`, `skills`, `skill_manage`, `rkb_memory_update_profile`, or `—`); L1/L2 coverage is sufficient, so `tests/e2e/**` is untouched.
