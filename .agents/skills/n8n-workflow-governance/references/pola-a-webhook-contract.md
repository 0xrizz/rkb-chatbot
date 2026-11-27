# Pola A Webhook Contract, Error Routing & Hardening

Authoritative reference for `WF-01` through `WF-06` topologies, `$json.body` webhook contracts, two-step error outputs, `WF-06` `Error Trigger` correlation, sub-workflow extraction, and self-hosted n8n hardening.

## 1. Pola A Fast-ACK Sequence (`< 50 ms`)

Telegram expects HTTP `200` promptly on webhook delivery. Any blocking call to `rkb-hermes` (`8642`) or PDF/QRIS workers before `Respond to Webhook` breaches the `< 50 ms` SLA and triggers duplicate Telegram retries.

```text
Telegram POST /webhook/rkb (via cloudflared -> rkb-n8n:5678)
  -> [1] Webhook Trigger (httpMethod: POST, responseMode: "responseNode", options.rawBody: true)
  -> [2] Verify Secret / HMAC over binary rawBody (if enabled)
  -> [3] Redis SET idemp:tg:{$json.body.update_id} 1 NX EX 900
  -> [4] IF lock acquired (result == "OK"):
        True  -> [5a] Respond to Webhook (responseCode: 200, < 50 ms)
                  -> [6] Execute Workflow (WF-02, waitForSubWorkflow: false)
        False -> [5b] Respond to Webhook (responseCode: 200, body: { "ok": true, "dedup": true })
```

### Webhook Node JSON Contract

```json
{
  "name": "Telegram Webhook",
  "type": "n8n-nodes-base.webhook",
  "typeVersion": 2,
  "parameters": {
    "httpMethod": "POST",
    "path": "rkb-telegram",
    "responseMode": "responseNode",
    "options": {
      "rawBody": true
    }
  }
}
```

### `$json.body` Payload & Expression Mapping

In n8n Webhook v2+, incoming JSON sits inside `$json.body`:

```json
{
  "headers": { "x-telegram-bot-api-secret-token": "..." },
  "params": {},
  "query": {},
  "body": {
    "update_id": 847291034,
    "message": {
      "message_id": 142,
      "from": { "id": 99123456, "is_bot": false, "first_name": "Budi" },
      "chat": { "id": 99123456, "type": "private" },
      "date": 1732700000,
      "text": "/order ARG-NAT-250"
    }
  }
}
```

| Field | Correct Expression | Broken Expression |
| :--- | :--- | :--- |
| Update ID | `{{ $json.body.update_id }}` | `{{ $json.update_id }}` |
| Chat ID | `{{ $json.body.message.chat.id }}` | `{{ $json.message.chat.id }}` |
| Callback Query ID | `{{ $json.body.callback_query.id }}` | `{{ $json.callback_query.id }}` |
| Header Secret | `{{ $json.headers['x-telegram-bot-api-secret-token'] }}` | `{{ $json.headers.secret }}` |

## 2. Two-Step Error Output Wiring & Retry Policy

A node's error branch works only when **both** `onError: "continueErrorOutput"` and `main[1]` (`sourceIndex: 1`) are present.

```json
{
  "name": "Call Hermes Coprocessor",
  "type": "n8n-nodes-base.httpRequest",
  "onError": "continueErrorOutput",
  "retryOnFail": true,
  "maxTries": 3,
  "waitBetweenTries": 5000,
  "parameters": {
    "method": "POST",
    "url": "http://rkb-hermes:8642/recommend"
  }
}
```

Connection wiring for `main[0]` (success) and `main[1]` (error):

```json
{
  "connections": {
    "Call Hermes Coprocessor": {
      "main": [
        [{ "node": "Send Telegram Reply", "type": "main", "index": 0 }],
        [{ "node": "Record Error Context & Alert", "type": "main", "index": 0 }]
      ]
    }
  }
}
```

- **Silent-Drop Trap**: `onError: "continueErrorOutput"` with an empty `main[1]` array discards the error and marks the execution as **succeeded**.
- **Halt Trap**: Wiring `main[1]` while leaving `onError` at `"stopWorkflow"` leaves the error handler unreachable.
- **Engine Retry Cap**: `maxTries` cannot exceed `5`; `waitBetweenTries` cannot exceed `5000` ms.

## 3. `WF-06` `Error Trigger` Correlation Pattern

`Error Trigger` emits execution metadata without the original webhook body:

```json
{
  "execution": {
    "id": "94821",
    "url": "https://n8n.internal/workflow/wf02/executions/94821",
    "lastNodeExecuted": "Call Hermes Coprocessor",
    "error": {
      "name": "NodeApiError",
      "message": "connect ETIMEDOUT 172.28.10.20:8642"
    }
  },
  "workflow": { "id": "wf02", "name": "WF-02 Cognitive Dispatch" }
}
```

Because `$json.body` is absent:
1. Write `SET errctx:exec:{$execution.id} '{"chat_id":..., "update_id":...}' EX 3600` in `WF-01`..`WF-05` before risky steps.
2. In `WF-06`, read `GET errctx:exec:{$json.execution.id}` from `rkb-redis:6379` (or query the n8n executions API) to recover `chat_id` and `update_id` before notifying ops or sending a fallback message.

## 4. Internal Network (`rkb_internal`) & `WF-01`..`WF-06` Budgets

All container-to-container calls MUST traverse `rkb_internal` (`172.28.10.0/24`). Never attach workflows or HTTP nodes to `app_internal`.

| Workflow | Responsibility | Node Cap | Sheets Access |
| :--- | :--- | :--- | :--- |
| `WF-01` | Telegram Pola A ingress, HMAC check, Redis `NX` gate, `< 50 ms` ACK | `<= 25` | None |
| `WF-02` | Async cognitive dispatch to `http://rkb-hermes:8642` (`waitForSubWorkflow: false`) | `<= 25` | Read-only |
| `WF-03` | Order confirmation, `answerCallbackQuery`, Lua CAS reservation | `<= 25` | None |
| `WF-04` | QRIS status handling and payment-code lookup | `<= 25` | None |
| `WF-05` | Invoice PDF streaming (`multipart/form-data` to Telegram) | `<= 25` | None |
| `WF-06` | `Error Trigger` dead-letter correlation and operator alerting | `<= 25` | None |

## 5. Sub-Workflow Extraction (`"Define Below"`)

Use `Execute Workflow Trigger` in `"Define Below"` mode so callers pass explicit typed fields (`update_id`, `chat_id`, `text`) rather than brittle passthrough blobs:

1. Declare typed fields (`chat_id: number`, `update_id: number`, `text: string`) on the child `Execute Workflow Trigger`.
2. In the parent `Execute Workflow` node, set `waitForSubWorkflow: false` whenever the parent has already sent the Pola A HTTP `200` ACK.

## 6. HMAC `rawBody` Verification & Self-Hosting Hardening

- **HMAC over Raw Binary**: With `options.rawBody: true`, verify `X-Hub-Signature-256` or webhook HMACs against `items[0].binary.data` (`Buffer.from(binaryData.data, 'base64')`), never `JSON.stringify($json.body)`.
- **Self-Hosting Env Vars**:
  ```dotenv
  N8N_BLOCK_ENV_ACCESS_IN_NODE=true
  N8N_SSRF_PROTECTION_ENABLED=true
  N8N_SSRF_ALLOWED_HOSTNAMES=rkb-hermes,rkb-redis
  N8N_ENCRYPTION_KEY=<32-byte-base64-secret>
  ```
- **Export Hygiene**: Before committing any workflow JSON, verify `"active": false` and zero hardcoded API keys, tokens, or `$env` lookups.

## 7. Anti-Pattern Reference

| Anti-Pattern | Failure Mode | Required Alternative |
| :--- | :--- | :--- |
| `responseMode: "lastNode"` on `WF-01` | Breaches `< 50 ms` budget; Telegram retries | `responseMode: "responseNode"` + `Respond to Webhook` |
| `SET idemp:tg:{id} 1 EX 900` (no `NX`) | Race condition processes update twice | `SET idemp:tg:{update_id} 1 NX EX 900` |
| `onError: "continueErrorOutput"` alone | Silent error drop, green execution | Pair with `main[1]` (`sourceIndex: 1`) connection |
| Secrets in `Set` node or `$vars` | Plaintext leak in exported JSON | n8n encrypted credentials + `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` |
| Writing rows to Google Sheets | Violates Zero-Write Sheets governance | Persist state in `rkb-redis` / PostgreSQL only |
| `active: true` in git-tracked JSON | Auto-activates unreviewed triggers on import | Export with `"active": false` |
