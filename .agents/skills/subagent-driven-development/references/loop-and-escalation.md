# Task Loop, Fix Breaker, Review Packaging, and Escalation

Operational reference for `subagent-driven-development` covering pre-flight checks, report handling, `BASE..HEAD` review packaging, the 5-round fix loop, batching, resumption, and final whole-branch review.

## 1. Pre-Flight Conflict Scan and Resuming

- **Ledger Identity**: Start the ledger with `# SDD ledger — plan: <plan file path>`, `MERGE_BASE: <sha>`, and task status rows. Never delete or overwrite completed rows during compaction recovery; reconstruct missing history from `git log --oneline MERGE_BASE..HEAD`.
- **Pre-Flight Table**: Before dispatching Task 1, record a table in the ledger with:
  1. One row per pair of tasks sharing a file, schema, or interface (verify ordering or merge boundaries).
  2. One row per task checking internal consistency and plan-mandated rubric defects.
- **Wave Isolation**: Confirm `mise x bun -- bun .agents/scripts/roadmap/cli.ts waves --feature <slug>` shows disjoint file scopes before parallel dispatch. Never dispatch parallel implementers on overlapping `scope_paths`.

## 2. Handling Non-DONE Implementer Reports

| Status | Controller Action |
|---|---|
| `DONE` | Verify `BASE..HEAD` commits exist, build review package, dispatch task reviewer. |
| `DONE_WITH_CONCERNS` | Read concerns before review. If correctness/scope risk, resolve or clarify now; if non-blocking observation, proceed to task review and pass concern to reviewer. |
| `NEEDS_CONTEXT` | Supply missing spec/interface facts immediately and resume the same implementer. Never guess when the spec is ambiguous without logging a `Ruling:`. |
| `BLOCKED` | Diagnose root cause: (a) missing context -> supply and resume; (b) capability limit -> re-dispatch fresh on higher-tier model; (c) task too large -> split into smaller slices; (d) plan defect -> log `Ruling:` against dossier or hit Stop Condition 4. |

## 3. Building the `BASE..HEAD` Review Package

Never diff `HEAD~1` (a task may span multiple commits). Guard the range and write one diff file outside the repo or in `.scratch/` so raw diffs do not bloat controller context:

```bash
git merge-base --is-ancestor "$BASE_SHA" HEAD || { echo "BASE_SHA is not an ancestor"; exit 1; }
[ "$(git rev-list --count "${BASE_SHA}..HEAD")" -gt 0 ] || { echo "Empty diff range"; exit 1; }
{
  git log --oneline "${BASE_SHA}..HEAD"
  git diff --stat "${BASE_SHA}..HEAD"
  git diff -U10 "${BASE_SHA}..HEAD"
} > "$DIFF_FILE"
```

- **Cannot Verify From Diff (`⚠️`)**: When a reviewer flags `⚠️ Cannot verify from diff` for cross-task invariants or unchanged code, the controller checks the referenced code directly (or schedules a targeted read) before marking the task complete.

## 4. Fix Loop, Escalation Cap, and Adjudication

1. **Minor Findings**: Record `Task <N>: minor (deferred): <one-liner>` in the ledger. Minor findings never trigger a fix round.
2. **Plan-Mandated Findings**: If the reviewer flags a `plan-mandated` defect, check the accepted `TECH-*` dossier and log a `Ruling:` in the ledger before instructing the fixer.
3. **Rounds 1-3**: Resume the original implementer (`agent_id`) with the verbatim `Critical`/`Important` findings and spec gaps.
4. **Rounds 4-5**: Dispatch a **fresh** implementer on one model tier higher with the framing: `"A prior implementer attempted this task [N] times; you own it now."`
5. **Scoped Re-Review**: Every fix round ends with `re-review-prompt.md` against `FIX_BASE_SHA..HEAD_SHA`.
6. **Breaker at Round 5 Cap**: Never exceed 5 fix rounds (or 3 council loops / 6 total rounds). At the cap, adjudicate every remaining open finding:
   - Park if the reviewer is wrong, the finding is contestable, or it is non-load-bearing (log `Ruling:`).
   - Rule the smallest targeted fix if load-bearing, execute, and re-verify.
   - Never adjudicate early before reaching the cap.

## 5. Batching Small Same-Shape Edits

When multiple small tasks perform the exact same mechanical edit across independent files, dispatch one batched brief listing every target file and verify one combined diff package. The reviewer checks every listed file has a corresponding hunk.

## 6. Final Whole-Branch Review and Lease Cleanup

1. Build a whole-branch diff package for `MERGE_BASE..HEAD`.
2. Dispatch a fresh reviewer on the **most capable available model**, passing the ledger's `minor (deferred)` and parked lines.
3. Execute at most **ONE** fix wave using a **single** fixer subagent with the complete findings list (never one fixer per finding), followed by **ONE** scoped re-review.
4. Revoke active leases (`mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket <ticket-id>`), collect every `Ruling:` line from the ledger into an exhaustive `"Rulings I made"` section with cost-if-wrong, delete temporary workspace artifacts, and hand off to `finishing-a-development-branch`.
