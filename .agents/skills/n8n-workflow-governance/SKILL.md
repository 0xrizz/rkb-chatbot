---
name: n8n Workflow Governance
description: Governs n8n workflow construction, Fast-ACK webhook ingress, sub-workflow modularity, and zero-write buffering. Use when creating or modifying n8n workflow JSON, configuring webhook triggers, or setting up workflow execution data hygiene.
---

# n8n Workflow Governance

This skill defines engineering standards and architectural guardrails for creating, editing, and maintaining n8n workflows within the Rumah Kopi Banjarsengon (RKB) system.

## Architectural Invariants

Every workflow authoring task must honor three core invariants:

1. **`INV-POLA-A` (Pola A Ingress Master)**: n8n serves as the sole public gateway exposed through Cloudflare Tunnel. Hermes Agent and internal microservices must never expose public webhooks directly. They communicate exclusively within the private Docker bridge network (`app_internal`).
2. **`INV-FAST-ACK` (Sub-50ms Fast-ACK)**: Telegram webhook ingress must acknowledge incoming updates with `HTTP 200 OK` within 50 milliseconds to prevent duplicate deliveries from Telegram retry loops.
3. **`INV-ZERO-WRITE` (Zero-Write Ephemeral Buffering)**: Conversational turns must never trigger synchronous Google Sheets writes. State must buffer in Redis session hashes and Hermes SQLite until explicit order confirmation.

## Rule 1: Immediate Response Mode and Ingress Deduplication

Telegram Webhook Trigger nodes must run in immediate response mode with atomic deduplication.

### Node Configuration
- Set the Webhook node parameter `responseMode: "responseNode"`.
- Configure the immediate child node to execute atomic Redis deduplication with the following key pattern:
  ```text
  SET idemp:tg:{update_id} 1 NX EX 900
  ```
- If the Redis command returns `OK` (fresh update):
  1. Route to a `Respond to Webhook` node returning `HTTP 200 OK` with JSON body `{"status":"ok"}`.
  2. Emit Telegram API call `sendChatAction` with action `typing` to inform the user that processing has begun.
  3. Dispatch the payload asynchronously to the cognitive router sub-workflow.
- If the Redis command returns `nil` (duplicate update):
  1. Route immediately to a `Respond to Webhook` node returning `HTTP 200 OK`.
  2. Terminate the execution branch immediately without re-invoking downstream sub-workflows.

## Rule 2: Sub-Workflow Modularity

Monolithic canvases degrade maintainability and complicate error isolation. Authors must enforce a strict canvas budget:

- A single workflow canvas must never exceed 25 nodes.
- Orchestration logic must decompose into six discrete sub-workflows:
  1. **`WF-01-TelegramIngress`**: Ingress handling, idempotency deduplication, Fast-ACK response, and payload normalization.
  2. **`WF-02-CognitiveRouter`**: Session state extraction, payload forwarding to Hermes coprocessor, and conversational dispatch.
  3. **`WF-03-StockReservation`**: Concurrency-safe inventory decrement via Redis Lua scripts, cart ttl management, and stock rollback.
  4. **`WF-04-Settlement`**: Ingress for payment confirmation callbacks, secret validation (`X-Settlement-Secret`), and order status mutation to `PAID`.
  5. **`WF-05-ExpiryDaemon`**: Cron-driven background monitor sweeping expired reservations and replenishing stock balances.
  6. **`WF-06-DigitalInvoicing`**: Serverless PDF receipt and invoice rendering, cloud storage upload, and customer messaging dispatch.

Use the `Execute Sub-Workflow` node (`n8n-nodes-base.executeWorkflow`) to pass context between components. Pass only normalized payloads across sub-workflow boundaries.

## Rule 3: Zero-Write Ephemeral Buffering

Writing to Google Sheets during chat interactions introduces latency and risks hitting rate quotas.

- Never insert Google Sheets append, update, or clear nodes inside conversational turn workflows (`INIT`, `FAQ_CONSULT`, `DRAFT`).
- Store transient session state, shopping cart selections, and consultation context in Redis hash sets (`session:{chat_id}`) and Hermes SQLite storage.
- Restrict Google Sheets write operations strictly to the terminal settlement domain event:
  - Triggered exclusively by `commit_order_reservation` upon successful cart reservation.
  - Updated upon confirmed payment transition in `WF-04-Settlement`.

## Rule 4: Execution Data Hygiene

Production stability requires minimal execution footprint in the n8n database:

- Set `active: false` on all exported workflow JSON definitions stored in version control.
- Never commit hardcoded API keys, bot tokens, database passwords, or webhook secrets inside JSON nodes. Use n8n credentials or environment variable expressions (`$env.VAR_NAME`).
- Configure the container environment with the following mandatory pruning directives:
  ```env
  EXECUTIONS_DATA_SAVE_ON_SUCCESS=none
  EXECUTIONS_DATA_SAVE_ON_ERROR=all
  EXECUTIONS_DATA_PRUNE=true
  EXECUTIONS_DATA_MAX_AGE=168
  ```
- Store workflow JSON files under `deploy/n8n/workflows/` using kebab-case filenames matching their sub-workflow identifier (for example, `wf-01-telegram-ingress.json`).

## Verification Checklist

Before committing any n8n workflow definition, verify:

1. Webhook node uses `responseMode: "responseNode"`.
2. Redis deduplication key `SET idemp:tg:{update_id} 1 NX EX 900` executes before heavy processing.
3. Canvas contains no more than 25 nodes.
4. Google Sheets write nodes execute only on `commit_order_reservation` and payment settlement.
5. Exported JSON has `active: false` and zero plain-text secrets.
6. Execution data pruning configuration matches production policy.
