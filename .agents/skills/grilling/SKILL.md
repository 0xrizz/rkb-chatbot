---
name: grilling
description: Use when clarifying ambiguous requirements, stress-testing a plan or design tree, or establishing a Shared Understanding before authoring spec.draft.md or issues/.
origin: inspired
inspired_by: "mattpocock/skills#grilling"
---

# Grilling

Interview the user relentlessly until every branch of the design tree is settled and both parties reach an explicit Shared Understanding. Map every requirement as a **design tree** where each settled decision unlocks downstream branches.

## Core Discipline

Never guess at unstated user decisions, and never ask the user for facts you can verify from the codebase or tools.

- **If** a frontier node is a verifiable codebase fact -> dispatch a background `researcher` subagent with a **fresh context window** (`bun run .agents/scripts/sdd/cli.ts mode set researcher` inside the subagent) and continue asking independent frontier decisions without blocking.
- **If** a frontier node depends on another question still open in the current round -> defer that dependent question to a _later_ round.
- **If** the user mentions ADRs, glossary terms, or domain terminology -> pair `grilling` with `domain-modeling` and inspect existing `docs/` or `specs/` before drafting questions.
- **If** all frontier branches are resolved -> summarize the Shared Understanding, list explicit out-of-scope boundaries, and ask for explicit user confirmation before authoring `spec.draft.md` or `issues/`.
- **If** persisting interview state -> write only to `<session-brain>/GRILL-<slug>.md`.

## Round Format (Positive Recipe)

Work the tree in **rounds**. The **frontier** holds every open decision whose prerequisites are already settled. Present the entire current frontier in one numbered round using this exact shape, and word each question so `"yes"` accepts your recommended answer:

```markdown
❓ **Q1** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>
```

Wait for the user's answers before computing the next round. Each round reshapes the tree: settled decisions push the frontier outward and unblock downstream questions.

## Mode & Session Brain Quarantine

Activate `architect` or `standard` mode during interrogation:

```bash
bun run .agents/scripts/sdd/cli.ts mode set architect
bun run .agents/scripts/sdd/cli.ts mode get --json
```

Only the 9 `VALID_ACTIVE_MODES` (`standard`, `architect`, `lead-orchestrator`, `pm`, `planner`, `researcher`, `adversarial-reviewer`, `implementer`, `patch-subagent`) are valid.

Persist `GRILL-<slug>.md` exclusively in Session Brain (`<appDataDir>/brain/<conversation-id>/`). `sdd/cli.ts` `runLocalValidate()` scans `dossiers/` and `docs/specs/` only and does **not** scan `.scratch/` or `.products/`, so enforce Session Brain quarantine as a strict discipline rule: never write `GRILL-*.md` into `.scratch/`, `dossiers/`, `specs/`, or `docs/`.

## Rationalization Table

| Excuse | Reality |
| :--- | :--- |
| "The user wants to move fast, so I will skip grilling and draft `spec.draft.md`." | Unsettled branches become silent assumptions in `spec.draft.md`. Wait for explicit Shared Understanding confirmation. |
| "I will ask the user which file path or schema the codebase uses." | Finding facts is your job, never the user's. Dispatch a fresh-context `researcher` subagent. |
| "I will include downstream follow-up questions in this round to save time." | Dependent questions belong to a _later_ round once their prerequisite is settled. |
| "I will wait for the `researcher` subagent to finish before asking any questions." | An active exploration blocks only the branches downstream of it; ask independent frontier decisions now. |
| "Saving `GRILL-topic.md` in `.scratch/` is fine because `validate` passes." | `runLocalValidate()` ignores `.scratch/`. Keep `GRILL-*.md` strictly in Session Brain. |

## Red Flags

- Drafting `spec.draft.md`, `TECH-XXX`, `issues/`, or `tickets/` before explicit user confirmation of Shared Understanding.
- Compressing questions into prose without `❓ **Q<N>**`, `➡️`, and `---` separators.
- Asking a question whose answer depends on an open question in the same round.
- Writing `GRILL-*.md` anywhere inside the repository or `.scratch/`.
