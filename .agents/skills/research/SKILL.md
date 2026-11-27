---
name: research
description: Use when investigating codebase symbols, verifying library APIs via primary sources, or resolving factual unknowns into Session Brain RSH-*.md notes.
origin: inspired
inspired_by: "mattpocock/skills#research"
---

# Research

Investigate factual questions against **primary sources** (official docs, source code, specs, first-party APIs) rather than secondary write-ups or memory. Follow every claim back to the source that owns it.

## Fresh-Context Dispatch & Execution Mode

- **If** invoked from a main session -> spin up a **background agent** with a **fresh context window** to run the research so the main session keeps working without context pollution.
- **If** running inside the research subagent -> activate `researcher` mode and stay strictly read-only on repository code, specs, `dossiers/`, `issues/`, and `tickets/`:

```bash
bun run .agents/scripts/sdd/cli.ts mode set researcher
bun run .agents/scripts/sdd/cli.ts validate --json
```

## Primary-Source Investigation Hierarchy

- **If** researching a codebase symbol or seam -> query `graphify` -> `ast-grep` -> targeted `read_file` ranges.
- **If** researching an external SDK, framework, or API -> call Context7 MCP (`resolve-library-id` -> `query-docs`, one concept per query).
- **If** researching CLI or runtime behavior -> run `--help`, `--json`, or read the CLI entrypoint source directly.

## `RSH-<topic>.md` Output Shape (Positive Recipe)

Write findings to `<session-brain>/RSH-<topic>.md` with these three sections in order:

1. `## Question` — exact factual question(s) and scope investigated.
2. `## Verified Findings` — every claim paired with its primary-source citation (`path/to/file.ts:L10-L42`, `context7` library ID + concept, or exact CLI command + output).
3. `## Remaining Questions & Gaps` — unverified items, missing permissions, or open unknowns.

## Session Brain Quarantine

Write `RSH-*.md` **only** to Session Brain (`<appDataDir>/brain/<conversation-id>/RSH-<topic>.md`). Never write `RSH-*.md` into `dossiers/`, `.scratch/`, `.products/`, or `docs/specs/`.

`sdd/cli.ts` `isQuarantinedDocPath()` and `runLocalValidate()` scan `dossiers/` and `docs/specs/` only; they do **not** scan `.scratch/` or `.products/`. Enforce Session Brain quarantine as a hard discipline rule rather than relying on `validate` to catch `.scratch/` leaks.

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "I will do a quick read in the main session instead of spawning a background agent." | Reading raw files in the main session pollutes its context window. Spin up a fresh-context background subagent. |
| "I remember how this library works, so I do not need to cite source lines." | Follow every claim back to the source that owns it. Unverified memory is a gap, not a finding. |
| "Putting `RSH-notes.md` in `.scratch/` is safe because `sdd/cli.ts validate` passed." | `runLocalValidate()` does not scan `.scratch/`. Write `RSH-*.md` strictly to Session Brain. |
| "I spotted a typo while researching, so I will fix it right now." | `researcher` mode is strictly read-only. Record the finding and return. |

## Red Flags

- Running multi-file research inline in the main context window instead of a fresh-context background subagent.
- Writing `RSH-*.md` to `.scratch/`, `dossiers/`, `.products/`, or `docs/specs/`.
- Making factual claims without primary-source `file:line`, `context7`, or CLI citations.
- Editing repository code or specs while in `researcher` mode.
