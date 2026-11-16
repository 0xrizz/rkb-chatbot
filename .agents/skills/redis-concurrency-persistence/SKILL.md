---
name: Redis Concurrency Persistence
description: Enforces Redis concurrency controls, atomic Lua inventory decrements, ZSET unique payment code allocation, and write-behind persistence. Use when writing Redis operations, distributed locks, inventory CAS routines, or external datastore synchronization.
---

# Redis Concurrency Persistence

This skill governs Redis concurrency controls, atomic data manipulation, memory policy enforcement, and asynchronous persistence for Rumah Kopi Banjarsengon (RKB). It establishes strict operational rules for inventory decrementing, unique payment code generation, conversational state buffering, and external datastore throttling.

## Core Architectural Invariants

Every Redis integration and persistence workflow must satisfy two foundational architectural invariants:

1. **`INV-CONCURRENCY` (Deterministic Concurrency and QRIS Settlement)**: Run Redis instances strictly with a `noeviction` memory policy. Execute inventory decrement routines through atomic Compare-And-Swap (CAS) Lua scripts (`atomic_stock_decrement.lua`). Allocate unique QRIS transfer codes through atomic Sorted Set (ZSET) transactions with lazy score pruning. Run automated 60-second cron rollback sweeps to release expired reservations.
2. **`INV-ZERO-WRITE` (Zero-Write Ephemeral Buffering)**: Conversational turns (`INIT`, `FAQ_CONSULT`, `DRAFT`) must never issue synchronous write calls to external datastores like Google Sheets. Buffer conversational state in ephemeral Redis hashes and SQLite session stores. Commit rows to Google Sheets strictly once upon explicit order confirmation (`commit_order_reservation`) via a rate-limited write-behind queue (`queue:sheets_sync`).

## Rule 1: Memory Eviction Hardening

All Redis instances hosting business state must run with `--maxmemory-policy noeviction`.

### Protection of Mission-Critical State

Redis provides several memory eviction policies when hitting its configured `maxmemory` ceiling, including `volatile-lru`, `allkeys-lru`, `volatile-lfu`, and `allkeys-random`. In generic caching layers, dropping older keys prevents out-of-memory crashes.

In the RKB architecture, Redis serves as a high-speed transactional datastore rather than a disposable cache. It hosts mission-critical operational state:

- Inventory allocation counters and micro-lot reservations
- Active distributed locks protecting customer checkout flows
- Payment unique code allocations (`active_codes:{subtotal_idr}`)
- Pending write-behind tasks in `queue:sheets_sync`

Allowing Redis to evict keys under memory pressure causes silent state corruption. For example, evicting an active payment code set allows duplicate payment codes for identical invoice totals, breaking automatic payment reconciliation. Evicting stock reservation counters leads to overselling scarce green coffee micro-lots.

### Required Server Configuration

Always enforce the `noeviction` policy across all environments (local development, Docker Compose, staging, and production). When memory exhausts, Redis must reject write commands with an out-of-memory error, alerting monitoring systems while preserving existing transactional state.

Deploy Redis with explicit memory limits and `noeviction`:

```bash
redis-server \
  --maxmemory 256mb \
  --maxmemory-policy noeviction \
  --appendonly yes \
  --appendfsync everysec
```

In `docker-compose.yml` or container manifests, specify the command flags explicitly:

```yaml
services:
  redis:
    image: redis:7-alpine
    command: ["redis-server", "--maxmemory", "256mb", "--maxmemory-policy", "noeviction"]
    restart: unless-stopped
    ports:
      - "127.0.0.1:6379:6379"
```

## Rule 2: Atomic Stock CAS Script

Inventory decrement on coffee micro-lots must execute via `atomic_stock_decrement.lua` on the target key `stock:{sku}` in under 0.1 milliseconds.

### Elimination of Race Conditions and Overselling

Green coffee micro-lots have finite availability (often only 10 to 50 kilograms per harvest). Multi-step read-modify-write patterns (`GET stock:SKU` followed by application-level logic and `SET stock:SKU`) suffer from race conditions under concurrent customer requests:

```
Client A: GET stock:RKB-ARG-CIKAS -> returns 10
Client B: GET stock:RKB-ARG-CIKAS -> returns 10
Client A: Checks 10 >= 8 -> OK -> SET stock:RKB-ARG-CIKAS 2
Client B: Checks 10 >= 5 -> OK -> SET stock:RKB-ARG-CIKAS 5 (Overwrites A, oversold by 3 kg!)
```

Coarse-grained distributed locks prevent race conditions but introduce network latency round-trips and deadlock risks.

### Atomic Lua Implementation

The atomic script `atomic_stock_decrement.lua` performs an atomic Compare-And-Swap (CAS) evaluation in a single Redis engine turn:

```lua
-- atomic_stock_decrement.lua
-- KEYS[1]: stock key (e.g., stock:RKB-ARG-CIKAS)
-- ARGV[1]: requested decrement quantity
local current = tonumber(redis.call('get', KEYS[1]) or '0')
local qty = tonumber(ARGV[1])

if current >= qty then
    return redis.call('decrby', KEYS[1], qty)
else
    return -1
end
```

### Return Contract and Rollback Handling

The script yields a deterministic integer:
- **Remaining Stock (>= 0)**: Decrement succeeded. The returned value represents the new stock level.
- **`-1`**: Insufficient stock. The requested quantity exceeds available stock; no state changes occurred.

When an unconfirmed order expires or a customer cancels checkout, release reserved inventory using atomic incrementation:

```bash
redis-cli INCRBY stock:RKB-ARG-CIKAS 15
```

## Rule 3: ZSET Unique Payment Code Allocation

Bank transfer verification requires unique 2-digit payment code suffixes added to invoice subtotals. Manage allocated codes using Redis Sorted Sets (ZSET) on key `active_codes:{subtotal_idr}` with score set to expiration epoch timestamp (`now + 1800`).

### The RESP Nil Bulk Evaluation Defect

When querying a non-existent member in a Redis Sorted Set with `ZSCORE key member`, the Redis engine returns a RESP Nil Bulk reply (`$-1\r\n`).

Inside the Redis Lua scripting environment, the Lua interpreter translates a RESP Nil Bulk reply into the boolean value `false`, not Lua `nil`.

If an implementation checks `if redis.call("ZSCORE", KEYS[1], member) == nil then`, the condition evaluates to `false` because boolean `false` does not equal `nil`. Consequently, the code incorrectly assumes every tested candidate code is already allocated, resulting in complete allocation failure.

To ensure correct execution across all Redis engine versions, always evaluate the check using boolean falsiness:

```lua
if not redis.call("ZSCORE", KEYS[1], member) then
```

### Complete Atomic Allocation Script

The allocation script lazily prunes expired codes, tests the primary 2-digit range (10 to 99), and falls back dynamically to the 3-digit range (100 to 999) under high concurrency:

```lua
-- atomic_allocate_unique_code.lua
-- KEYS[1]: active codes ZSET key (active_codes:{subtotal_idr})
-- ARGV[1]: current unix epoch timestamp in seconds
-- ARGV[2]: reservation TTL in seconds (typically 1800)

local zkey = KEYS[1]
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

-- Step 1: Lazy-prune expired reservation codes
redis.call('ZREMRANGEBYSCORE', zkey, '-inf', now)

-- Step 2: Primary scan across 2-digit range (10 to 99)
for code = 10, 99 do
    local member = tostring(code)
    -- Certified fix: Redis Nil Bulk returns boolean false, not nil
    if not redis.call("ZSCORE", KEYS[1], member) then
        redis.call('ZADD', zkey, now + ttl, member)
        return code
    end
end

-- Step 3: Dynamic fallback across 3-digit range (100 to 999)
for code = 100, 999 do
    local member = tostring(code)
    if not redis.call("ZSCORE", KEYS[1], member) then
        redis.call('ZADD', zkey, now + ttl, member)
        return code
    end
end

-- Step 4: Exhaustion signal
return -1
```

### Background Rollback Sweeper

Complementing lazy pruning via `ZREMRANGEBYSCORE`, configure a periodic 60-second cron task that cleans up orphaned reservations, reconciles payment timeouts, and releases reserved stock back to `stock:{sku}`.

## Rule 4: Zero-Write Ephemeral Buffering and Write-Behind Queue

Conversational customer turns must never trigger synchronous write calls to external datastores like Google Sheets.

### Ephemeral State Buffering

During conversational states (`INIT`, `FAQ_CONSULT`, `DRAFT`), chat turns buffer inside Redis hashes keyed by chat identifier:

```
Key: session:{chat_id}
Fields:
  - state: "DRAFT"
  - items: '[{"sku":"RKB-ARG-CIKAS","qty":2,"grind":"Biji Utuh"}]'
  - subtotal_idr: "150000"
  - unique_code: "42"
  - updated_at: "1731760000"
```

Only when the customer explicitly issues confirmation (`commit_order_reservation`) does the application transition the order to final commitment.

### Write-Behind Throttling

Google Sheets API v4 enforces strict project quotas (60 write requests per minute per project). Synchronous external writes during checkout create two severe defects:
1. High request latency (200 to 800 ms per Google Sheets API round-trip) degrades user experience.
2. Sudden bursts of concurrent checkouts exceed Google Sheets rate limits with HTTP 429 quota errors.

To decouple high-speed order reservations from external datastore latency, enqueue committed orders into a Redis list:

```bash
RPUSH queue:sheets_sync '{"order_id":"RKB-2026-001","customer":"Budi","subtotal":150000,"code":42}'
```

### Asynchronous Worker Invariants

Dedicated worker processes consume from `queue:sheets_sync` using blocking pops (`BLPOP`) and adhere to strict pacing:
- **Maximum Throughput**: Capped at 45 writes per minute (1 write every 1.33 seconds), maintaining a safe margin below Google Sheets quotas.
- **Exponential Backoff**: On HTTP 429 or network errors, workers re-queue the task with backoff intervals of 2, 4, 8, and 16 seconds.
- **Dead-Letter Queue**: If a row write fails after 5 retries, divert the payload to `queue:sheets_sync:dlq` for manual operator review.

## Rule 5: Dynamic Header Introspection

Never hardcode spreadsheet column indices. Build and maintain an in-memory column index map by fetching row 1 (`Pesanan_B2B!1:1`) on startup and refreshing it periodically.

### The Problem of Human Column Reordering

Business users routinely edit operational spreadsheets. Warehouse staff or managers may insert notes, move the "Status" column from column D to column G, or swap customer phone and shipping address columns.

Hardcoded array indexes cause silent data corruption:
- An order ID written into a phone number column
- Payment confirmation timestamps written into coffee origin notes
- Invalid cell types corrupting downstream financial formulas

### Header Mapping Implementation

On worker startup, issue a single read against the header row:

```typescript
// Read row 1 of the target worksheet
const response = await sheets.spreadsheets.values.get({
  spreadsheetId: SHEET_ID,
  range: "Pesanan_B2B!1:1",
});

const headers: string[] = response.data.values?.[0] || [];
const columnIndexMap = new Map<string, number>();

headers.forEach((header, index) => {
  columnIndexMap.set(header.trim(), index);
});
```

### Safe Row Construction

Map incoming order payload fields to column indices dynamically. Fill unmapped intermediate indices with empty strings to guarantee accurate column placement regardless of column order:

```typescript
export function buildSheetRow(
  order: OrderRecord,
  columnIndexMap: Map<string, number>
): string[] {
  const maxIndex = Math.max(...columnIndexMap.values());
  const row: string[] = new Array(maxIndex + 1).fill("");

  const fieldMapping: Record<string, string> = {
    "Order ID": order.id,
    "Timestamp": order.timestamp,
    "Customer Name": order.customerName,
    "Phone Number": order.phone,
    "SKU": order.sku,
    "Quantity": String(order.quantity),
    "Grind Size": order.grindSize,
    "Subtotal IDR": String(order.subtotalIdr),
    "Unique Code": String(order.uniqueCode),
    "Total IDR": String(order.totalIdr),
    "Payment Status": order.paymentStatus,
  };

  for (const [header, value] of Object.entries(fieldMapping)) {
    const colIndex = columnIndexMap.get(header);
    if (colIndex !== undefined) {
      row[colIndex] = value;
    }
  }

  return row;
}
```

If a required business header is missing during startup introspection, the service must fail fast with a descriptive configuration error rather than writing malformed rows.
