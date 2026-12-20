# Copilot Instructions

Read and follow [`AGENTS.md`](../AGENTS.md) as the single source of truth for commands, architecture boundaries, Docker network isolation (`rkb_internal`), TDD verification layers, and research quarantine rules.

Key reminders for PR reviews and edits:
- Never commit secrets, tokens, `.env.*` values, or customer PII.
- Keep `bot/`, `hermes/`, and `workers/` free of `.agents/` tooling.
- Keep `RSH-*.md` and `GRILL-*.md` out of repository directories.
- Run targeted checks (`mise run test:python`, `bot/`, `workers/`, `scripts/qa-live/`, `mise run validate:sdd`) rather than aggregate lint/test targets.
