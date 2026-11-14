---
ticket_id: "BOT-NN-<slug>"
parent_feature: "<feature-slug>"
status: ready-for-agent
type: tracer-bullet
---

# Ticket [BOT-NN]: [Ticket Title]

## 1. What to Build
<!-- Describe the specific feature increment, bug fix, or refactor from the user and consumer perspective. Be concrete and concise. -->

---

## 2. Blocked by
<!-- List preceding ticket IDs or external conditions required before starting this task. -->
- Preceding Tickets: `None` (or `BOT-NN-<prior-task>`)
- External Requirements: None

---

## 3. Context Pointers
<!-- Implementer agents read ONLY these pointers to shield context and avoid polluting context windows. -->
- **Parent Draft Spec**: [`.scratch/<feature-slug>/spec.draft.md`](../spec.draft.md)
- **Technical Wire Schema**: [`.scratch/<feature-slug>/dossiers/TECH-<slug>.md`](../dossiers/TECH-<slug>.md)
- **Domain Terminology**: [`GLOSSARY.md`](../../../GLOSSARY.md)
- **Relevant ADR**: [`docs/adr/ADR-<NNNN>-<slug>.md`](../../../docs/adr/)

---

## 4. Acceptance Criteria
- [ ] Primary code changes implemented at designated public interface seams.
- [ ] Strict input validation enforced against target schemas.
- [ ] No regression introduced to existing automated test suites.
- [ ] Edge cases handled with typed error returns rather than unhandled exceptions.

---

## 5. Verification Command
```bash
# Deterministic command to prove completion (TDD Green)
./tests/verify-<feature-slug>.sh
```
