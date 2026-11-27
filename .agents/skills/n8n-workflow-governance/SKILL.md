---
name: n8n-workflow-governance
description: "Use when authoring, reviewing, or debugging RKB n8n workflows (WF-01..WF-06), Pola A webhook ingress, Redis idempotency locks, node error outputs, or self-hosted n8n security."
origin: inspired
inspired_by: "czlonkowski/n8n-skills, n8n-io/skills"
---

# n8n Workflow Governance

## Overview

Enforce Pola A `< 50 ms` Fast-ACK webhook orchestration, Redis idempotency locking, two-step error output wiring, `rkb_internal` network isolation, and `<= 25`-node workflow discipline across `WF-01` through `WF-06`.

**Core Principle:** Never block the Telegram webhook response on LLM reasoning or payment generation, and never leave a fallible node half-wired for errors.

## Pola A Fast-ACK & `$json.body` Contract

Telegram retries any webhook call that stalls or returns non-`200`. Every ingress workflow (`WF-01`) MUST acknowledge in `< 50 ms` on `rkb-n8n:5678` behind `cloudflared`.

1. **Webhook `responseMode: "responseNode"`**: Mandatory for Fast-ACK.
   - `onReceived` ignores `Respond to Webhook` nodes and removes status/body control.
   - `lastNode` waits for the entire workflow to finish, violating the `< 50 ms` SLA.
   - `responseNode` pairs with `Respond to Webhook` (`responseCode: 200`, Webhook v2+ compatible) immediately after the idempotency gate.
2. **`$json.body` Nesting Gotcha**: In n8n Webhook nodes, the HTTP JSON payload sits under `$json.body`, while headers, route params, and query strings sit at `$json.headers['...']`, `$json.params`, and `$json.query`.
   - Wrong: `{{ $json.update_id }}` (evaluates `undefined`).
   - Right: `{{ $json.body.update_id }}` and `{{ $json.body.message.chat.id }}`.
3. **Redis Idempotency Lock**: Acquire `SET idemp:tg:{update_id} 1 NX EX 900` before dispatching downstream work. If the lock returns `nil` (key already exists), return HTTP `200` immediately and drop the duplicate update.

### Fast-ACK Ingress Node & Expression Snippet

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

Read the update ID and secret header with explicit v2 paths:

```text
update_id : {{ $json.body.update_id }}
chat_id   : {{ $json.body.message?.chat?.id ?? $json.body.callback_query?.message?.chat?.id }}
secret    : {{ $json.headers['x-telegram-bot-api-secret-token'] }}
```

## Two-Step Error Output Wiring & Retry Caps

n8n node error routing requires **both** configuration and connection wiring. Static workflow validation (`validate_workflow`) does NOT catch half-wired error outputs.

1. **Step 1 — Node Property**: Set `onError: "continueErrorOutput"` on the fallible HTTP/Redis node. Without it, `main[1]` does not exist; wiring `main[1]` alone halts the workflow on failure (`stopWorkflow` default).
2. **Step 2 — Connection `main[1]`**: Explicitly connect `sourceIndex: 1` (`main[1]`) to an error-handler or dead-letter node. Setting `onError: "continueErrorOutput"` without wiring `main[1]` silently discards errors while marking the execution green.
3. **Retry Policy**: On transient HTTP/Redis nodes, enable:
   ```json
   {
     "onError": "continueErrorOutput",
     "retryOnFail": true,
     "maxTries": 3,
     "waitBetweenTries": 5000
   }
   ```
   Respect the n8n engine hard ceiling: `maxTries <= 5` and `waitBetweenTries <= 5000` ms.

## `WF-06` `Error Trigger` Correlation Gap

`Error Trigger` provides `$json.execution.id`, `$json.execution.url`, `$json.execution.lastNodeExecuted`, `$json.execution.error`, and `$json.workflow.{id,name}`—but **omits the failing input payload**.

- Never assume `$json.body` or `update_id` exists inside `WF-06`.
- Before calling `rkb-hermes` or `workers/**`, persist `SET errctx:exec:{$execution.id} '{"chat_id":...,"update_id":...}' EX 3600` in `rkb-redis:6379`.
- Inside `WF-06`, read `GET errctx:exec:{$json.execution.id}` from `rkb-redis` (or query the n8n execution API by `$json.execution.id`) to recover `chat_id` and `update_id` before sending alerts.

## Network, Node Budget & Security Boundaries

| Invariant | Mandatory Rule | Forbidden Pattern |
| :--- | :--- | :--- |
| **Network** | Route exclusively over `rkb_internal` (`172.28.10.0/24`) | `app_internal` or external bridge networks |
| **Node Budget** | `<= 25` nodes per workflow (`WF-01`..`WF-06`) | Monolithic `> 25`-node canvases |
| **Sub-Workflows** | `Execute Workflow Trigger` in `"Define Below"` mode + `waitForSubWorkflow: false` | Passthrough triggers or blocking waits on ingress |
| **HMAC Webhook** | Enable `options.rawBody: true`; hash raw binary `data` buffer | Re-serializing parsed `$json.body` for HMAC |
| **Credentials** | n8n encrypted credentials only (`N8N_ENCRYPTION_KEY`) | Secrets in `Set` nodes, `$vars`, or `$env` |
| **Self-Hosting** | `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` + `N8N_SSRF_ALLOWED_HOSTNAMES` | Unrestricted `process.env` or SSRF to metadata IPs |
| **Google Sheets** | Read-only catalog reads; persist state in Redis/PostgreSQL | Writing/appending order rows to Google Sheets |
| **Exports** | Version-controlled JSON exports MUST set `active: false` | Committing `active: true` or plaintext secrets |

## Sub-Workflow Extraction Pattern

When a workflow approaches `25` nodes or repeats auth/formatting logic:

1. Create a dedicated sub-workflow starting with `Execute Workflow Trigger` in `"Define Below"` mode with typed input fields (`update_id`, `chat_id`, `text`).
2. Invoke it from the parent workflow with `waitForSubWorkflow: false` for fire-and-forget async branches (such as `WF-02` cognitive dispatch after Fast-ACK).
3. Keep stateless pure transforms separate from deliberately stateful sub-workflows.

### `WF-01`..`WF-06` Topology Summary

| Workflow | Responsibility | Node Cap | Sheets Access |
| :--- | :--- | :--- | :--- |
| `WF-01` | Telegram Pola A ingress, HMAC check, Redis `NX` gate, `< 50 ms` ACK | `<= 25` | None |
| `WF-02` | Async cognitive dispatch to `http://rkb-hermes:8642` (`waitForSubWorkflow: false`) | `<= 25` | Read-only |
| `WF-03` | Order confirmation, `answerCallbackQuery`, Lua CAS reservation | `<= 25` | None |
| `WF-04` | QRIS status handling and payment-code lookup | `<= 25` | None |
| `WF-05` | Invoice PDF streaming (`multipart/form-data` to Telegram) | `<= 25` | None |
| `WF-06` | `Error Trigger` dead-letter correlation and operator alerting | `<= 25` | None |

## Self-Hosting Hardening Env Profile

```dotenv
N8N_BLOCK_ENV_ACCESS_IN_NODE=true
N8N_SSRF_PROTECTION_ENABLED=true
N8N_SSRF_ALLOWED_HOSTNAMES=rkb-hermes,rkb-redis
N8N_DIAGNOSTICS_ENABLED=false
N8N_SECURE_COOKIE=true
```

### HMAC Raw Body Verification Rule

When verifying webhook HMAC signatures, enable `options.rawBody: true` on the Webhook node and compute the HMAC-SHA256 digest over `items[0].binary.data` (`Buffer.from(binaryData.data, 'base64')`). Never re-serialize `$json.body` with `JSON.stringify`, because key ordering or whitespace differences break signature matching.

## Export & Pre-Commit Checklist

- [ ] Webhook ingress uses `responseMode: "responseNode"` and reads `$json.body`.
- [ ] `SET idemp:tg:{update_id} 1 NX EX 900` runs before `Respond to Webhook` (`< 50 ms`).
- [ ] Every `onError: "continueErrorOutput"` node has `main[1]` (`sourceIndex: 1`) connected.
- [ ] `WF-01`..`WF-06` each contain `<= 25` nodes and zero Google Sheets writes.
- [ ] All internal URLs target `rkb_internal` (`172.28.10.0/24`: `rkb-hermes:8642`, `rkb-redis:6379`).
- [ ] Exported JSON sets `active: false` and strips credentials and environment secrets.

## Troubleshooting Common Failures

| Symptom / Error | Root Cause | Fix |
| :--- | :--- | :--- |
| `$json.update_id` is `undefined` | Webhook v2+ nests body under `$json.body` | Read `$json.body.update_id` |
| Telegram retries same update | `responseMode: "lastNode"` or slow call before ACK | Switch to `responseMode: "responseNode"` (`< 50 ms`) |
| Execution green, error dropped | `onError: "continueErrorOutput"` without `main[1]` | Wire `sourceIndex: 1` to error handler |
| Error handler never fires | `main[1]` wired without `onError: "continueErrorOutput"` | Set `onError: "continueErrorOutput"` on node |
| `WF-06` alert lacks `chat_id` | `Error Trigger` omits failing input data | Look up `errctx:exec:{execution_id}` in Redis |
| HMAC signature mismatch | Computed over re-serialized JSON | Enable `options.rawBody: true` and hash binary `data` |
| `ECONNREFUSED` to `rkb-hermes` | Workflow calling `app_internal` or blocked by SSRF | Route via `rkb_internal` and add to `N8N_SSRF_ALLOWED_HOSTNAMES` |

## Deep References

- Read [pola-a-webhook-contract.md](references/pola-a-webhook-contract.md) for Telegram webhook JSON, `WF-01`..`WF-06` topologies, `WF-06` correlation, `"Define Below"` sub-workflows, HMAC `rawBody` verification, and SSRF hardening.
