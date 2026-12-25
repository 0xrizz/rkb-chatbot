# Issue tracker: Local Markdown

Issues and specs for this repository live as local markdown files under `.scratch/<feature-slug>/`.

## Directory Structure

Each active effort or feature is isolated in its own directory:

```
.scratch/<feature-slug>/
├── spec.draft.md              # In-flight draft specification
├── dossiers/                  # Synthesised context-shielding dossiers
│   └── TECH-<slug>.md         # Technical architecture & schemas
└── issues/                    # Atomic implementation tickets
    ├── 01-<slug>.md           # Ticket 1 (BOT-01-<slug>.md)
    ├── 02-<slug>.md           # Ticket 2 (BOT-02-<slug>.md)
    └── ...
```

## Conventions

- **Feature Directory**: One feature per directory at `.scratch/<feature-slug>/`.
- **Draft Spec**: The in-flight working specification is `spec.draft.md`.
- **Dossiers**: Low-level wire schemas (`TECH-*.md`) live in `dossiers/`, shielding implementer agents from context bloat. Research syntheses (`RSH-*.md`) and grilling logs (`GRILL-*.md`) stay quarantined in Session Brain only.
- **Implementation Tickets**: Atomic tickets are stored one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md` (or `BOT-<NN>-<slug>.md`), numbered starting from `01`. Tickets are never combined into a single file.
- **Triage State**: Triage role is recorded as `status: <role>` in YAML frontmatter or a `Status: <role>` header near the top of each ticket (see `docs/agents/triage-labels.md` for canonical role strings).
- **Context Pointers**: Tickets point to sections in `spec.draft.md` and `dossiers/` rather than embedding duplicated wire schemas.
- **Comments & History**: Conversation history, notes, and agent findings append to the bottom of the issue file under a `## Comments` heading.

## Workflow Operations

### When a skill says "publish to the issue tracker"
Create the file under `.scratch/<feature-slug>/issues/` (creating directories as needed).

### When a skill says "fetch the relevant ticket"
Read the ticket markdown file at the referenced path.

### Graduation to Living Documentation
When all tickets for a feature are implemented, tested, and passing in CI, graduate the draft specification with `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature <slug> --bump <patch|minor|major> --json`:
- Moves to `docs/specs/<feature-slug>/spec.md` with `status: living`.
- Dossiers move to `docs/specs/<feature-slug>/dossiers/`.
- The `.scratch/<feature-slug>/` directory is cleaned up.

To update an existing living specification, reopen it with `mise x bun -- bun .agents/scripts/sdd/cli.ts reopen --feature <slug> --bump <patch|minor|major> --json`. See [Spec-Driven Development Operating Guide](./spec-driven-development.md) for the full CLI reference and Scenario Loss Guard.

## Wayfinding Operations

Used by `/wayfinder` and task tracking.
- **Map**: `.scratch/<feature-slug>/map.md` (Notes, Decisions-so-far, Fog).
- **Child Ticket**: `.scratch/<feature-slug>/issues/<NN>-<slug>.md`. Contains `Type:` (`tracer-bullet`/`research`/`prototype`/`task`) and `Status:`.
- **Blocking**: A `Blocked by: <NN>, <NN>` field. A ticket is unblocked when all prerequisites are `resolved`.
- **Frontier**: Scan `.scratch/<feature-slug>/issues/` for tickets that are open, unblocked, and unclaimed.
- **Claim**: Set status to in-progress / claimed before starting work.
- **Resolve**: Append resolution details under `## Resolution`, set status to `resolved`, and update `map.md`.
