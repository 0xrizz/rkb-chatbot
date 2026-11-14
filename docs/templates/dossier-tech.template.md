---
dossier_id: "TECH-<slug>"
feature_slug: "<feature-slug>"
status: active
author: "<Architect / Implementer>"
last_updated: "YYYY-MM-DD"
---

# Technical Dossier: [TECH-slug] — [Component / Interface Subject]

> [!NOTE]
> **Dossier Governance: Technical Design & Wire Schema**  
> This document defines low-level contracts, wire schemas, and concurrency protocols for a specific subsystem. Tickets reference this document directly to access exact schemas without duplicating them in ticket bodies.

---

## 1. Low-Level Topology

### 1.1 Process & Network Boundaries
<!-- Define process execution context, network ports, bridge networks, and IPC mechanisms. -->

```mermaid
graph TD
  Ingress[Ingress Controller] -->|Internal HTTP / Private Network| Subsystem[Subsystem Component]
  Subsystem -->|Redis Protocol :6379| Redis[(Redis State & Mutex)]
```

### 1.2 Environment & Configuration Contracts
| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SUBSYSTEM_PORT` | No | `8080` | Internal listening port |
| `REDIS_URL` | Yes | - | Redis connection URI |

---

## 2. Schema Contracts & Wire Formats

### 2.1 Inbound Payload Schema
```typescript
export interface InboundPayloadContract {
  readonly eventId: string;
  readonly correlationId: string;
  readonly timestamp: number;
  readonly data: {
    readonly orderId: string;
    readonly amount: number;
    readonly currency: "IDR";
  };
}
```

### 2.2 Outbound Response Schema
```typescript
export interface OutboundResponseContract {
  readonly success: boolean;
  readonly correlationId: string;
  readonly code: string;
  readonly result?: Record<string, unknown>;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}
```

---

## 3. Concurrency & Mutex Protocols (Redis/Lua)

### 3.1 Key Topology & TTL Conventions
| Key Pattern | Data Structure | TTL | Purpose |
| :--- | :--- | :--- | :--- |
| `lock:<feature>:<id>` | String (Mutex) | 10 seconds | Redlock concurrency gate |
| `idempotency:<id>` | String (Hash) | 24 hours | Duplicate event suppression |

### 3.2 Atomic Lua Mutation Script
```lua
-- Atomic check-and-set key acquisition
local key = KEYS[1]
local value = ARGV[1]
local ttl = tonumber(ARGV[2])

if redis.call("exists", key) == 1 then
    return 0
else
    redis.call("set", key, value, "PX", ttl)
    return 1
end
```

---

## 4. Sequence Flows

```mermaid
sequenceDiagram
  autonumber
  actor Caller
  participant Gateway
  participant Lock as Redis Mutex
  participant Core as Subsystem Logic

  Caller->>Gateway: Submit Request (correlationId)
  Gateway->>Lock: Acquire Mutex (lock:<feature>:<id>)
  alt Lock Acquired
    Lock-->>Gateway: OK
    Gateway->>Core: Process Payload
    Core-->>Gateway: Response Payload
    Gateway->>Lock: Release Mutex
    Gateway-->>Caller: 200 OK
  else Lock Contended
    Lock-->>Gateway: Busy
    Gateway-->>Caller: 409 Conflict (ERR_LOCK_BUSY)
  end
```

---

## 5. Error Taxonomy & Fallback Paths

### 5.1 Error Code Registry
| Error Code | HTTP Status | Retryable | Remediation Action |
| :--- | :--- | :--- | :--- |
| `ERR_SCHEMA_VIOLATION` | 400 | No | Drop message; alert on DLQ |
| `ERR_MUTEX_TIMEOUT` | 409 | Yes (3x backoff) | Retry after 50ms jitter |
| `ERR_IO_FAILURE` | 502 | Yes (linear) | Reconnect socket / retry |

### 5.2 Fallback Strategy
<!-- Specify failover circuits, default cached data, or degraded mode behavior. -->
- If external validation fails, apply cached default profile.
- If storage write times out, enqueue event to dead-letter queue (DLQ) for asynchronous replay.
