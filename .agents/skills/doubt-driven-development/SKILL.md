---
name: doubt-driven-development
description: Use when the main-session orchestrator is about to commit, finalize, or lock in a non-trivial decision, design, or implementation artifact.
origin: inspired
inspired_by: "upstream/community/addyosmani-agent-skills/skills/doubt-driven-development/ (addyosmani/agent-skills#doubt-driven-development)"
---

# Doubt-Driven Development

Subject non-trivial orchestrator decisions and artifacts to a bounded, fresh-context adversarial review (`CLAIM -> EXTRACT -> DOUBT -> RECONCILE -> STOP`) before committing or finalizing.

**Violating the letter of the extraction, fresh-context review, or reconciliation rules violates the spirit of doubt-driven verification.**

## Posture and Frontmatter Prohibition

- **Primary Role**: `lead-orchestrator` in the main session, invoking a fresh-context adversarial reviewer via `invoke_subagent` with a unique `Role` string (never a self-referential type name).
- **Frontmatter Prohibition**: Do NOT add `doubt-driven-development` to any subagent persona's `skills:` frontmatter (including `AgentExecutionHarness` personas). Subagent personas must not spawn nested reviewers.
- **Degraded Fallback**: When a subagent (`implementer` or `patch-subagent`) runs without dispatch capability, [references/self-doubt-checklist.md](references/self-doubt-checklist.md) serves strictly as a degraded self-questioning fallback and MUST be flagged as degraded in `ImplementerResponse`.

## When to Use and When NOT to Use

**Use for non-trivial decisions** matching any criterion:
1. Branching logic with multiple failure or edge modes
2. Crosses a module, service, or Redis/Worker boundary
3. Property the type system cannot verify (thread safety, idempotence, ordering, invariants)
4. Hidden context or implicit assumptions
5. Irreversible blast radius (migrations, leases, destructive cleanup)

**Do NOT use for:** mechanical renames/formatting; clear unambiguous instructions; reading/summarizing; one-line obvious changes; pure tooling operations; or when the user explicitly asked for speed.

## The 5-Step Process (`CLAIM -> EXTRACT -> DOUBT -> RECONCILE -> STOP`)

```text
[ ] 1. CLAIM      — Write 2-3 line claim and why it matters
[ ] 2. EXTRACT    — Isolate ARTIFACT + CONTRACT; strip reasoning, keep contradicting evidence
[ ] 3. DOUBT      — Spawn fresh-context reviewer with ARTIFACT + CONTRACT only (NEVER pass the CLAIM)
[ ] 4. RECONCILE  — Re-read artifact; classify findings in precedence order
[ ] 5. STOP       — Exit on trivial/already-considered findings or 3 cycles max
```

### Step 1: CLAIM
Write a 2-3 line `CLAIM:` (what you believe holds) and `WHY THIS MATTERS:` (blast radius if wrong).

### Step 2: EXTRACT
Extract the smallest reviewable unit: `ARTIFACT` (code, diff, or spec hunk) and `CONTRACT` (acceptance criteria, invariants, RKB gates). **Strip your own reasoning** so the reviewer is not anchored by it; **keep contradicting evidence** (failing logs, warnings, edge risks).

### Step 3: DOUBT (Fresh-Context Adversarial Review)
Spawn a fresh-context reviewer (`invoke_subagent` with unique `Role`, see [references/orchestration-patterns.md](references/orchestration-patterns.md)). **Pass `ARTIFACT + CONTRACT` only — NEVER pass the `CLAIM`.** Use this verbatim prompt (overriding any balanced-review persona default):

```text
Adversarial review. Find what is wrong with this artifact.
Assume the author is overconfident. Look for:
- Unstated assumptions
- Edge cases not handled
- Hidden coupling or shared state
- Ways the contract could be violated
- Existing conventions this might break
- Failure modes under unexpected input

Do NOT validate. Do NOT summarize. Find issues, or state
explicitly that you cannot find any after thorough examination.

ARTIFACT: <paste artifact>
CONTRACT: <paste contract>
```

Before accepting completion on code slices, also verify RKB deterministic seams: `mise x bun -- bun .agents/scripts/tdd/cli.ts audit` and `mise x bun -- bun .agents/scripts/edge/cli.ts check` (and keep `tests/e2e/**` untouched by implementers).

**Cross-Model Escalation Protocol:**
- **Interactive sessions**: Mandatory explicit offer after single-model review:
  `"Single-model review complete. Want a cross-model second opinion? Options: Gemini CLI, Codex CLI, manual external review, or skip."`
- **CLI safety** (only when user confirms): Check `PATH` and `--version`, confirm exact flags before every run, pipe via stdin/file only (never shell-quote the artifact), and run in read-only sandbox:
  - `codex exec --sandbox read-only`
  - `gemini --approval-mode plan -p ""`
- **Non-interactive contexts**: Skip and announce `"Cross-model skipped: non-interactive context."`

### Step 4: RECONCILE
Re-read the artifact text directly; never rubber-stamp reviewer claims. Classify every finding in precedence order:
1. **Contract misread**: Reviewer misread `CONTRACT` or `ARTIFACT` (verify against source).
2. **Valid + actionable**: Real defect or missing edge case; fix the artifact.
3. **Valid trade-off**: Real tension accepted intentionally; document the trade-off.
4. **Noise**: Stylistic or out-of-scope; discard with reason.

### Step 5: STOP
Exit when all findings are trivial/already-considered or at **3 cycles max** (never lift the 3-cycle bound). If the artifact is still unresolved, decompose it into smaller units or honor an explicit user `"ship it"` override.

## Interaction with TDD, SDD, and Review

Run `test-driven-development` during implementation, `doubt-driven-development` on non-trivial design/implementation decisions before committing, `subagent-driven-development` for wave execution, and `/review` as the final merge gate.

## Verification Checklist

- [ ] Decision met at least one non-trivial criterion
- [ ] `CLAIM` and `WHY THIS MATTERS` recorded before extraction
- [ ] `EXTRACT` stripped author reasoning and kept contradicting evidence
- [ ] `DOUBT` passed `ARTIFACT + CONTRACT` only (never `CLAIM`)
- [ ] Fresh-context reviewer used unique `Role` (no nested persona calls)
- [ ] Interactive cross-model offer presented (or non-interactive skip announced)
- [ ] `RECONCILE` re-read the artifact and classified all findings (1-4)
- [ ] Bounded at 3 cycles max (no doubt theater)
- [ ] `tdd/cli.ts audit` and `edge/cli.ts check` verified on code artifacts

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "I'm confident, skip the doubt step" | Confidence correlates poorly with correctness on novel problems. Moments of certainty are when blind spots hide. |
| "Spawning a reviewer is expensive" | Debugging a wrong commit in production is more expensive. The check is bounded; the bug is not. |
| "The reviewer will just nitpick" | Only if unscoped. Constrain the prompt to issues that make the artifact fail under `CONTRACT`. |
| "I'll do doubt at the end with `/review`" | `/review` is a final gate. Doubt-driven catches wrong directions early when course-correction is cheap. |
| "If I doubt every step I'll never ship" | The skill applies to non-trivial decisions, not every keystroke. Re-read "When NOT to Use." |
| "Two opinions are always better than one" | Not when the second has less context and produces noise. Reconcile; do not defer. |
| "The reviewer disagreed so I was wrong" | The reviewer lacks your context — disagreement is information, not verdict. Re-read, classify, decide. |
| "Cross-model is always better" | Cross-model catches shared blind spots but adds cost and tool fragility. Offer it every interactive cycle; the user decides. |
| "User said yes once, so I can keep invoking the CLI" | Each invocation is its own authorization. Re-confirm the exact command and flags before every run. |

## Red Flags

- Spawning a reviewer for a 1-line rename or formatting change
- Treating reviewer output as authoritative without re-reading the artifact
- Looping >3 cycles without escalating or decomposing
- Prompting `"is this good?"` instead of `"Find what is wrong"`
- Skipping doubt under time pressure; re-spawning on an unchanged artifact
- **Doubt theater** (`>= 2` cycles with substantive findings and 0 classified actionable)
- Doubting only after commit; hardcoding external CLI flags without confirming
- Silently skipping cross-model in an interactive cycle; silent fallback on CLI error
- Stripping `CONTRACT` or passing `CLAIM` to the reviewer
