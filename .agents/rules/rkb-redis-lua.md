---
trigger: glob
globs: "**/scripts/**"
description: "Governance rules for Redis state, atomic Lua scripts, and Redlock mutexes under scripts/ in rkb-chatbot."
---

# Redis State and Atomic Lua Script Governance

Rules governing Redis configuration, atomic Lua execution, distributed locking, and ephemeral checkout buffering under `scripts/**` for `rkb-chatbot`.

## 1. Memory Eviction Policy

Redis 7.2 instances holding stock, lock, or payment state MUST set `maxmemory-policy noeviction`. Memory pressure MUST return an explicit error rather than silently evicting active keys.

## 2. Atomic Lua Stock Mutations

Stock reservation and release mutations MUST run inside single atomic Lua scripts invoked via `EVAL` or `EVALSHA`. Split `GET` followed by `SET` sequences in application code are prohibited because concurrent checkout requests cause overselling.

## 3. Unique Payment Code Allocation

Payment code allocation MUST draw from a Redis `ZSET` using primary range `10..99` and fallback range `100..999`. Scripts MUST track lease ownership and expiry atomically within the `ZSET` mutation.

## 4. Distributed Mutexes With Redlock

Redlock mutexes MUST set finite positive TTL values using `PX` or `EX` options. Release scripts MUST verify the caller lock token before deleting the key. Unbounded locks without expiry are prohibited.

## 5. Ephemeral Buffering and Read-Only Sheets

Checkout and order state stays buffered in Redis until settlement confirmation. Google Sheets remains strictly read-only from the bot runtime.

## 6. One-Way Door and Layer L3 Testing

Changes under `scripts/lua/**` require an explicit One-Way Door lease flag (`--one-way-door "scripts/lua/**"`) passed to `sdd/cli.ts`. All Lua concurrency changes MUST pass `mise run test:redis:lua` at Layer `L3` against an ephemeral Redis server on port `16379`.
