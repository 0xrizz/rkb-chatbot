# Dual-Lane PR Automation and Session Brain Retrospective

Operational reference for RKB's `.agents/scripts/exec/cli.ts pr` lane and `.agents/scripts/exec/cli.ts retro` isolation.

## 1. Dual-Lane PR Workflow (`exec/cli.ts pr`)

When executing Option 1 (Merge Locally) or Option 2 (Push and PR) inside an RKB feature or component branch, pair git operations with the deterministic PR lifecycle CLI:

```bash
# 1. Stage and checkpoint verified changes
mise x bun -- bun .agents/scripts/exec/cli.ts pr checkpoint

# 2. Rebase or sync against the confirmed base branch (--base is mandatory)
mise x bun -- bun .agents/scripts/exec/cli.ts pr sync --base <base-branch>

# 3. Run PR_PREPARE_GATES (typecheck, lint, tdd audit, edge check, layer tests)
mise x bun -- bun .agents/scripts/exec/cli.ts pr prepare

# 4. Complete PR or local merge while retaining branch history when requested
mise x bun -- bun .agents/scripts/exec/cli.ts pr complete --merge --retain-branch
```

### `PR_PREPARE_GATES` and Conflict Recovery

1. `pr prepare` executes RKB's deterministic pre-PR checks (`tdd/cli.ts verify`, `edge/cli.ts check`, and `tdd/cli.ts audit`) and refuses to proceed if any gate fails.
2. If `pr sync --base <base-branch>` hits merge conflicts:
   - Never force-resolve with `git checkout --theirs` or `git push --force`.
   - Resolve conflicts carefully, re-run `tdd/cli.ts verify --layer all` and `edge/cli.ts check`, and record a fresh checkpoint before `pr prepare`.
3. If `git push` is rejected because the remote moved, fetch and inspect remote commits first; force-push only on the human partner's explicit request.

## 2. Session Brain Retrospective (`exec/cli.ts retro`)

After integration or branch preservation completes, capture engineering learnings into the Session Brain directory (outside the repository root):

```bash
mise x bun -- bun .agents/scripts/exec/cli.ts retro --brain-dir /abs/path/to/session-brain
```

- **Repo-Write Quarantine**: `retro.ts` rejects any `--brain-dir` inside the repository root with `ERR_REPO_WRITE_FORBIDDEN`. Always pass an absolute path in the Session Brain directory.
- **Suggested Retrospective Sections**:
  - What slowed the cycle down (spec gaps, missing seams, environment friction)
  - Which `tdd/cli.ts` or `edge/cli.ts` gates caught real defects
  - Concrete follow-up rules or skill improvements to feed into future tickets
