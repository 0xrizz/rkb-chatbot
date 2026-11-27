---
name: finishing-a-development-branch
description: Use when implementation is complete, all tests pass, and you need to decide how to integrate the work.
origin: inspired
inspired_by: "upstream/global/skills/finishing-a-development-branch/ + upstream/community/mattpocock-skills/skills/engineering/retro/ (obra/superpowers#finishing-a-development-branch + mattpocock/skills#retro)"
---

# Finishing a Development Branch

Guide completion of development work by verifying all RKB gates on the current tree, detecting worktree state, confirming the base branch, presenting structured integration choices, executing the selected path, and cleaning up safely.

**Announce at start:** "I'm using the finishing-a-development-branch skill to complete this work."

**Core principle:** Verify tests -> Detect environment -> Present options -> Execute choice -> Clean up.

**Violating the letter of the test, menu, confirmation, or cleanup rules violates the spirit of safe branch completion.**

## Step 1: Verify Tests and Lease Integrity

Before presenting any integration option, verify the full RKB gate suite on the current tree:

```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer all
mise x bun -- bun .agents/scripts/edge/cli.ts check
mise x bun -- bun .agents/scripts/roadmap/cli.ts waves --feature <slug>
```

For changes touching `scripts/lua/**`, run `mise run test:redis:lua`. Confirm TDD telemetry (`RED` production lock, `GREEN` existing-test lock, `sdd/cli.ts lease set-phase --phase RED`, `transcript.jsonl` / `--skip-red-check` only if authorized) and revoke active `ExecutionLease` grants via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket <ticket-id>`.

**If any test or gate fails, stop immediately:**
```text
Tests failing (<N> failures). Must fix before completing:
[Show failures]
```
Never present the integration menu while tests fail.

## Step 2: Detect Environment

Capture git paths **before** Step 5 changes directory to `MAIN_ROOT`:

```bash
GIT_DIR="$(git rev-parse --git-dir)"
GIT_COMMON="$(git rev-parse --git-common-dir)"
WORKTREE_PATH="$(git rev-parse --show-toplevel)"
BRANCH="$(git branch --show-current)"
```

| State | Detection | Behavior |
|---|---|---|
| Normal repository | `GIT_DIR` equals `GIT_COMMON` and `BRANCH` non-empty | 3-option menu; no worktree removal |
| Named-branch worktree | `GIT_DIR` differs from `GIT_COMMON` and `BRANCH` non-empty | 3-option menu; clean up only if under `.worktrees/` or `worktrees/` |
| Detached HEAD | `BRANCH` is empty | Reduced 2-option menu; leave externally managed worktree in place |

## Step 3: Determine Base Branch

Never assume `main`. Inspect the fork point against candidate base branches (`git merge-base`, `git log --oneline --decorate`) and ask the partner:
`"This branch split from <your best guess> - is that correct?"`

## Step 4: Present Options

**Normal or named-branch worktree (verbatim 3-option menu):**
1. Merge back to <base-branch> locally
2. Push and create a Pull Request
3. Keep the branch as-is (I'll handle it later)

**Detached HEAD (verbatim 2-option menu):**
1. Push as new branch and create a Pull Request
2. Keep as-is (I'll handle it later)

Never offer `"Discard"` in the default menu. Discard happens only when the partner explicitly requests it.

## Step 5: Execute Choice

- **Option 1 (Merge Locally)**: Resolve `MAIN_ROOT="$(dirname "$GIT_COMMON")"` (when `GIT_COMMON` ends in `/.git`). Run `mise x bun -- bun .agents/scripts/exec/cli.ts pr checkpoint` and `mise x bun -- bun .agents/scripts/exec/cli.ts pr sync --base <base-branch>`. Switch to `MAIN_ROOT`, run `git checkout <base-branch> && git pull && git merge <feature-branch>`, then **re-verify tests on the merged result** before deleting the worktree or running `git branch -d <feature-branch>`. If merged tests fail, stop and leave branch and worktree intact.
- **Option 2 (Push and PR)**: Push with `git push -u origin <feature-branch>` (or `git push origin HEAD:refs/heads/<new-branch>` from detached HEAD). Run `mise x bun -- bun .agents/scripts/exec/cli.ts pr prepare` and `pr complete --merge --retain-branch` (or forge PR CLI/URL). **Keep the worktree** for PR feedback. See [references/dual-lane-pr-and-retro.md](references/dual-lane-pr-and-retro.md) for `PR_PREPARE_GATES` and conflict recovery.
- **Option 3 (Keep As-Is)**: Report `"Keeping branch <name>. Worktree preserved at <path>."` and do not clean up.
- **Explicit Discard Flow**: When the partner explicitly asks to discard, present a multi-line confirmation listing the branch name, all commits (`git log --oneline <base-branch>..HEAD`), and `WORKTREE_PATH`. Require the exact typed word `'discard'` before running `cd "$MAIN_ROOT"`, cleaning up the worktree, and deleting the branch with `git branch -D <feature-branch>`.
- **Session Brain Retrospective**: Record session learnings via `mise x bun -- bun .agents/scripts/exec/cli.ts retro --brain-dir <abs>` (never write inside the repo root).

## Step 6: Cleanup Workspace

Only remove worktrees located under `.worktrees/` or `worktrees/`; all other worktrees belong to the host. Never pass `--force` to `git worktree remove`. If removal refuses because the worktree contains modified or untracked files, run `git -C "$WORKTREE_PATH" status --porcelain -uall` and present:
1. Commit them to <branch>
2. Move them into <main repo root>
3. Delete them (unrecoverable)

## Quick Reference

| Option | Merge | Push | Keep Worktree | Cleanup Branch |
|---|---|---|---|---|
| 1. Merge locally | Yes | No | No | Yes (`-d`) |
| 2. Push & PR | No | Yes | Yes | No |
| 3. Keep as-is | No | No | Yes | No |
| Explicit `'discard'` | No | No | No | Yes (`-D`) |

## Common Rationalizations

| Excuse | Reality |
|---|---|
| "Tests passed earlier this session" | Run the suite on the tree you are about to integrate. A green run only proves the tree it ran on. |
| "They obviously want it merged" | Integration is your human partner's decision. Present the menu and wait. |
| "They seem done with this feature — I'll offer to discard it" | The menu is complete as written. Discard happens only when your human partner asks for it in so many words. |
| "'Yeah, get rid of it' counts as confirmation" | Only the typed word `discard` authorizes deletion. |
| "The PR is up, so the worktree is clutter now" | PR feedback gets fixed in that worktree. It stays until the work lands. |
| "This other worktree looks stale — I'll clean it too" | Clean up only worktrees under `.worktrees/` or `worktrees/`. Everything else belongs to the host. |
| "Removal refused — `--force` is just finishing the cleanup" | The refusal means files exist only in that worktree. `--force` destroys them permanently. Show your human partner and ask. |
| "The merged-result failure is probably flaky" | A failing merged result stops everything. Branch and worktree stay put while you investigate. |
| "The base branch is obviously main" | Confirm the fork point or ask. Merging into the wrong base is expensive to undo. |
| "The push was rejected — force-push will fix it" | A rejected push means the remote moved. Investigate; force-push only on your human partner's explicit request. |

## Red Flags

- Presenting the integration menu while tests or RKB gates are failing
- Assuming `main` without confirming the fork point
- Adding "Discard" to the default menu or deleting without exact `'discard'`
- Passing `--force` to `git worktree remove` or `git push` without explicit authorization
- Skipping post-merge test re-verification before deleting a merged branch or worktree
