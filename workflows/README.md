# n8n Workflows (`workflows/`)

Orchestration & ingress layer for `rkb-chatbot` implementing **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State** (`n8n` as public webhook gateway + Tier 2 state owner; `hermes` as internal cognitive co-processor) per [`ADR-0001`](../docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) and [`ADR-0002`](../docs/adr/0002-macrodroid-realtime-settlement.md).

All workflow JSON files are committed with `"active": false` and `"id": null` in Git.

---

## Workflow Inventory

| ID | File | Name | Nodes | Trigger(s) |
| :--- | :--- | :--- | :---: | :--- |
| **WF-01** | `wf01-ingress.json` | `WF-01 Telegram Fast-Acknowledge Ingress` | 15 | `POST /webhook/tg` (`X-Telegram-Bot-Api-Secret-Token`) |
| **WF-02** | `wf02-intake.json` | `WF-02 Conversational Intake & Dev 3-Tier CB` | 25 | `executeWorkflowTrigger` (invoked by `WF-01`) |
| **WF-03** | `wf03-refresh-catalog.json` | `WF-03 Refresh Catalog` | 23 | `scheduleTrigger` (4 min) + `POST /webhook/refresh_catalog` |
| **WF-04** | `wf04-settlement.json` | `WF-04 QRIS Settlement Matching` | 14 | `POST /webhook/settlement-matching` (`X-Settlement-Secret`) |
| **WF-05** | `wf05-delivery.json` | `WF-05 Multi-Channel Invoice Delivery` | 22 | `POST /webhook/delivery` + `executeWorkflowTrigger` |
| **WF-06** | `wf06-expiry-rollback.json` | `WF-06 Expiry & Cancellation Atomic Rollback` | 25 | `scheduleTrigger` (60 s) + `executeWorkflowTrigger` + `POST /webhook/cancel-order` |
| **WF-07** | `wf07-checkout.json` | `WF-07 Checkout & QRIS Payment Orchestration` | 22 | `executeWorkflowTrigger` + `POST /webhook/checkout` |
| **WF-08** | `wf08-proactive-outreach.json` | `WF-08 Proactive Outreach Scheduler` | 17 | `scheduleTrigger` (5 min) |

---

## Verification & Linting

```bash
# Static security & best-practices lint
mise run lint:workflows

# Deep schema validation against n8n engine
mise run validate:workflows:deep

# L2 workflow contract tests
mise run test:contracts
```

For full HTTP webhook payloads and internal headers, see [`docs/reference/api-and-events.md`](../docs/reference/api-and-events.md).
