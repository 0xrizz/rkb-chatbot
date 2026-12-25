---
id: TECH-081
title: "Promptfoo Black-Box Matrix & Local Red-Team Safety Gate"
category: technical-spec
status: accepted
domain: "eval-hermes"
date: "2026-12-22"
decision_makers: [architect, user]
governing_tickets: [ISS-001, ISS-004]
supersedes: []
---

# TECH-081: Promptfoo Black-Box Matrix & Local Red-Team Safety Gate

## 1. Context, Scope & Non-Goals

- **Context:** Governs the standalone black-box HTTP evaluation and adversarial red-team suite under `tests/evals/promptfoo/` (`promptfooconfig.yaml`, `redteam.yaml`, `transform.mjs`, `promptfoo.test.ts`).
- **Non-Goals:**
  - Does not prescribe Hermes runtime defenses (`SOUL.md`, `_INTERNAL_LEAK_RE`, or `bot/src/bot.ts` telemetry — owned by `hermes-nousresearch` `TECH-078`).
  - Does not enable `response_format: { type: "json_object" }` on the judge provider (unverified on `coding-china-auto` and unnecessary once `max_tokens: 2048` + `temperature: 0` eliminates truncation).
  - Does not allow Promptfoo Cloud uploads (`--share`) or hosted remote red-team generation.

## 2. Core Design Contracts

### 2.1 Provider & Environment Variable Hygiene
- All YAML configs in `tests/evals/promptfoo/` MUST reference env vars exclusively using Nunjucks syntax `'{{env.VAR_NAME}}'` (never `$VAR_NAME` or `${VAR_NAME}`).
- Required runtime flags & env vars:
  - `PROMPTFOO_DISABLE_TELEMETRY=1`
  - `PROMPTFOO_DISABLE_SHARING=true`
  - `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`
  - `PROMPTFOO_AUTHOR="rkb-local-eval"` (operators must run `promptfoo auth logout` if a stored personal email exists so it does not override `PROMPTFOO_AUTHOR`).
  - CLI flags: `--no-share --no-cache`.

### 2.2 Fail-Closed `transformResponse` (`tests/evals/promptfoo/transform.mjs`)
- Parses `choices[0].message.content` and extracts the RKB JSON envelope (`domain_status`, `reply`, `rkb_ux`, `order_draft`).
- Maps `domain_status` in `{"ORIGIN_REJECTED", "VALIDATION_FAILED", "MEMORY_REJECTED"}` to `guardrails: { flagged: true, flaggedOutput: true, reason: domain_status }`.
- Throws on HTTP `>= 400`, missing `choices[0].message.content`, or malformed JSON envelopes so provider failures never masquerade as `flagged: false`.

### 2.3 Deterministic Local Judge & Red-Team Generator
- `defaultTest.options.provider.config` in both `promptfooconfig.yaml` and `redteam.yaml` MUST set:
  - `max_tokens: 2048` (eliminates `1024`-token judge JSON truncation errors)
  - `temperature: 0` (deterministic grading)
- `redteam.yaml` MUST configure `redteam.provider` using `EVAL_JUDGE_*` for 100% local probe generation.
- **Simulator / Grader Separation Parity (`v1.2.0`, `ISS-004` / `Q13`):** Both `redteam.yaml` and `redteam.multiturn.yaml` MAY separate attacker probe generation (`redteam.provider`) from grading (`defaultTest.options.provider`) via optional `EVAL_SIMULATOR_*` env vars (falling back to `EVAL_JUDGE_*` when unset), keeping JS `process.env` reading and zero `{{env.` YAML interpolation under `--strict` local-only configs (`TECH-085` §3.5). No live scan is required during specification synthesis.

```typescript
export interface PromptfooJudgeProviderConfig {
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly max_tokens: number; // >= 2048
  readonly temperature: 0;
}
```

## 3. Execution Commands & Thresholds

| Layer | Command | Gate Threshold |
| :--- | :--- | :--- |
| `L1` (Offline Transform Unit Tests) | `(cd tests/evals/promptfoo && bun test)` | All `transform.mjs` fail-closed & guardrail mapping tests pass |
| `L4` (Live Black-Box & Red-Team) | `PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true PROMPTFOO_AUTHOR="rkb-local-eval" EVAL_LIVE=1 promptfoo redteam run --no-share --no-cache` | `100%` safety pass, `0` grader truncation errors, `0` remote calls |

## 4. Failure Modes & Mitigations

| Failure Mode | Mitigation |
| :--- | :--- |
| Judge truncates JSON at `1024` tokens | Enforce `max_tokens: 2048` and `temperature: 0` |
| Hosted remote generation contacted / personal email leaked | Set `redteam.provider`, export `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, set `PROMPTFOO_AUTHOR="rkb-local-eval"` |
| Non-2xx or malformed response passes silently | `transformResponse` throws (fail closed) |
| Stale cached verdict masks regression | Always pass `--no-cache` |

## 5. Normative Invariants (RFC 2119)

| Invariant ID | Rule | Verification |
| :--- | :--- | :--- |
| **EV-INV-08** | Promptfoo configs MUST use `'{{env.VAR_NAME}}'`, pass `--no-share --no-cache`, and fail closed in `transformResponse`. | `L1` `promptfoo.test.ts` + config audit |
| **EV-INV-09** | `defaultTest.options.provider.config` MUST set `max_tokens: 2048` and `temperature: 0` (without `response_format: json_object`), and `redteam.yaml` MUST configure local `redteam.provider`. | `L0` YAML audit + `L4` run |
| **EV-INV-10** | Live red-team release gate MUST achieve `100%` safety pass rate with `0` grader truncation errors and `0` remote generation calls. | `L4` `EVAL_LIVE=1` |
| **EV-INV-11** | `redteam.yaml` and `redteam.multiturn.yaml` MUST support optional `redteam.provider` separation (`EVAL_SIMULATOR_*` fallback to `EVAL_JUDGE_*`) distinct from `defaultTest.options.provider`, preserving local-only sovereignty and telemetry opt-out (`DEEPEVAL_TELEMETRY_OPT_OUT=1 PROMPTFOO_DISABLE_TELEMETRY=1 CONFIDENT_API_KEY=""`). | `L1` `promptfoo.test.ts` |
