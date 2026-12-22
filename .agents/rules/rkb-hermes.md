---
trigger: glob
globs: "**/hermes/**"
description: "Governance rules for Python cognitive co-processor code under hermes/ in rkb-chatbot."
---

# RKB Hermes Governance

This rule governs Python cognitive co-processor code under `hermes/**` in `rkb-chatbot`.

## Network Isolation and Service Port

Hermes MUST bind and communicate over the isolated Docker bridge `rkb_internal` (`172.28.10.0/24`) on port `8642`. References to `app_internal` are strictly forbidden.

## Three-Layer Argopuro Terroir Defense

Catalog validation MUST enforce the strict allowlist of 9 `ALLOWED_SKUS` (including `RKB-ARG-TESTER`). Whenever an input requests an unlisted SKU or foreign origin, the validator MUST raise `OriginRejectedException`.

## Schema Validation and Session Memory

Pydantic v2 schema definitions MUST use `typing.Annotated` for slot constraints and forbid `Field(...)` ellipses. Grinding state transitions MUST enforce irreversibility through `brewing_method_confirmed`. Conversation search and recall MUST use `SessionDB` backed by SQLite FTS5.

## Settlement Boundary and Dependency Hygiene

Hermes holds zero settlement authority and MUST NOT mark orders as paid or bypass Cloudflare Workers / MacroDroid settlement ingest. Per `ADR-0003`, `hermes/` is permitted to run the locked-down `NousResearch/hermes-agent` runtime (`terminal`, `file`, `web`, `browser`, `computer_use`, `cron`, `delegation` disabled globally), while coding-agent harness tooling remains strictly excluded from `hermes/`.
