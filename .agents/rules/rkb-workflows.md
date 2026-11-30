---
trigger: glob
globs: "**/workflows/**"
description: "Governance rules for n8n workflow authoring and ingress boundaries under workflows/ in rkb-chatbot."
---

# RKB Workflows Governance

This rule governs n8n workflow authoring and ingress boundaries under `workflows/**` in `rkb-chatbot`.

## Ingress and Fast Acknowledgment

Pola A ingress routes webhook traffic through `n8n` on port `5678` behind `cloudflared` using `responseMode: "responseNode"`. Workflows MUST execute an atomic Redis idempotency check (`SET idemp:tg:{update_id} 1 NX EX 900`) and return an acknowledgment in under 50 ms.

## Network Isolation and Complexity

HTTP requests from workflows to the cognitive co-processor MUST target the isolated Docker bridge `rkb_internal` (`172.28.10.0/24`). References to `app_internal` are strictly forbidden. Each workflow (`WF-01` through `WF-06`) MUST contain at most 25 nodes.

## Ephemeral State and Telegram Hygiene

Workflows MUST buffer ephemeral state in Redis and MUST NOT write directly to Google Sheets. Outbound Telegram messages MUST set `parse_mode: "HTML"`. Inline keyboard `callback_data` payloads MUST stay within 64 bytes, and media uploads MUST use `multipart/form-data`.

## Export Hygiene

Version-controlled workflow JSON exports MUST set `active: false` and strip all environment variables and credentials.
