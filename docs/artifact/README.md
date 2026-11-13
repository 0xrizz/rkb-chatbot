# Architectural Artifacts & Visual Atlas: RKB Roastery Chatbot

**Specification Standard**: [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md)  
**Enterprise Target**: RKB Roastery (Rumah Kopi Banjarsengon, Jember)  
**Renderer Target**: Obsidian Pele (Instant Zero-DOM Mermaid Engine) & Standard Markdown Viewers  

---

## Overview

This directory contains the canonical architectural diagrams specifying the automated Telegram chatbot, dynamic QRIS settlement pipeline, and invoicing ecosystem for **RKB Roastery**. 

All diagrams are authored in pure **Mermaid** using strict syntactical standards (fully quoted node text, no unescaped HTML tags, and clean layout flow) to guarantee native compatibility with **Obsidian's Pele renderer** as well as standard GitHub / IDE Markdown previewers.

When viewed inside Obsidian, Pele processes these diagrams asynchronously into crisp, theme-aware SVGs that automatically adapt to your light or dark mode styling via native CSS variables.

---

## Diagram Gallery & Index

| # | Artifact Document | Diagram Type | Core Architectural Focus |
| :--- | :--- | :--- | :--- |
| **01** | [01-system-topology.md](file:///home/rizz/dev/rkb-chatbot/docs/artifact/01-system-topology.md) | `flowchart TD` | **Zero-Trust Network Access & Ingress Topology**: Closed VPS inbound ports, Cloudflare Tunnel connector (`cloudflared`), serverless edge workers, and third-party SaaS integrations. |
| **02** | [02-order-state-machine.md](file:///home/rizz/dev/rkb-chatbot/docs/artifact/02-order-state-machine.md) | `stateDiagram-v2` | **Conversational Order State Machine**: Complete lifecycle transitions from dialogue slot-filling (`DRAFT`) to atomic soft stock reservation (`PENDING_PAYMENT`), settlement (`PAID`), timeout rollback (`EXPIRED`), and cancellation. |
| **03** | [03-dynamic-qris-sequence.md](file:///home/rizz/dev/rkb-chatbot/docs/artifact/03-dynamic-qris-sequence.md) | `sequenceDiagram` | **Dynamic QRIS (EMVCo) Generation Pipeline**: Edge worker mutation of static merchant QRIS (Tag 01 $\to$ `12`, Tag 54 exact nominal injection, Tag 63 CRC16-CCITT recomputation) and sub-100ms PNG buffer delivery to Telegram. |
| **04** | [04-settlement-reconciliation.md](file:///home/rizz/dev/rkb-chatbot/docs/artifact/04-settlement-reconciliation.md) | `sequenceDiagram` | **Airpay Settlement Reconciliation & Silent Drop Flow**: Shopee Partner settlement email ingestion via Cloudflare Email Worker, secret token validation, exact nominal ledger matching, silent drop policy, and serverless PDF/SMTP dispatch. |
| **05** | [05-datastore-er.md](file:///home/rizz/dev/rkb-chatbot/docs/artifact/05-datastore-er.md) | `erDiagram` | **Datastore Entity-Relationship Model**: Relational contracts, constraints, and data types between Google Sheets tabs `Katalog_Kopi` (inventory SSOT), `Pesanan_B2B` (transactional ledger), and audit anomaly streams. |

---

## Obsidian Pele Compatibility Notes

1. **Theme Awareness**: All diagrams use semantic Mermaid classes. In Obsidian, node colors, text contrast, and stroke lines automatically bind to your active theme without requiring manual style injections.
2. **Instant Rendering**: Pele computes bounding boxes and renders SVGs synchronously with near-zero latency, avoiding the layout shift common in legacy Mermaid engines.
3. **Quoted Node Text**: All labels containing spaces, parentheses, slashes, or special characters are safely enclosed in double quotes (`["..."]`) to prevent parse errors.
