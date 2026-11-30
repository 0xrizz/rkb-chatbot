---
trigger: glob
globs: "**/workers/**"
description: "Governance rules for Cloudflare Workers edge fulfillment code under workers/ in rkb-chatbot."
---

# RKB Workers Governance

This rule governs Cloudflare Workers edge fulfillment code under `workers/**` in `rkb-chatbot`.

## Pure V8 Isolate Budgets

Workers MUST stay within the 128 MB isolate memory limit. Lightweight endpoints (`/qris/generate` and settlement ingest) MUST execute in under 10 ms CPU time. The `/invoice/generate` endpoint (`pdf-lib`) MUST stay under 50 ms CPU time and under 200 ms total latency.

## Banned APIs and Dependency Hygiene

Code under `workers/**` MUST NOT import `puppeteer`, `playwright`, `sharp`, `pdfkit`, `node:fs`, or `node:child_process`. The `workers/package.json` manifest MUST contain zero agent tooling dependencies.

## Dynamic QRIS and Settlement Ingest

Dynamic QRIS generation MUST mutate Tag `01` and Tag `54`, then recompute Tag `63` using `CRC-16/CCITT-FALSE`. Email settlement webhooks MUST parse payloads with `postal-mime`, verify `X-Settlement-Secret`, and apply Silent Drop to unauthenticated or malformed requests.

## Serverless PDF Invoices

Invoice generation MUST use `pdf-lib` with Standard 14 fonts to produce A4 documents bearing the `LUNAS` watermark.
