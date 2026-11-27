---
name: cognitive-coprocessor-patterns
description: "Use when building or auditing the Python FastAPI cognitive coprocessor under hermes/**, Argopuro Terroir Defense, Annotated Pydantic v2 schemas, or SessionDB FTS5 retrieval."
origin: inspired
inspired_by: "NousResearch/hermes-agent, jeffallan/claude-skills#fastapi-expert, fastapi/fastapi, pydantic/pydantic"
---

# Cognitive Coprocessor Patterns

## Overview

Enforce `rkb_internal:8642` network isolation, Three-Layer Argopuro Terroir Defense (`8` `ALLOWED_SKUS`, `OriginRejectedException`, `brewing_method_confirmed`), `typing.Annotated` Pydantic v2 / FastAPI schemas with `ConfigDict(extra="forbid")`, `SessionDB` SQLite `WAL` + `FTS5` sanitization, zero settlement authority, and minimal `hermes/pyproject.toml` dependencies.

**Core Principle:** The cognitive coprocessor advises on Argopuro coffee SKUs only—it never hallucinates foreign origins and never mutates payment or settlement state.

## Network & Settlement Boundaries

- **Network Binding**: Bind `rkb-hermes` exclusively on `rkb_internal` (`172.28.10.0/24`) port `8642`:
  ```bash
  uvicorn hermes.app:app --host 0.0.0.0 --port 8642
  ```
  Never expose on `app_internal` or public interfaces.
- **Zero Settlement Authority**: The coprocessor MUST NEVER mark orders `paid`, generate QRIS mutations, or write settlement records. It returns structured intent and SKU recommendation payloads only.

## Three-Layer Argopuro Terroir Defense

Every coffee recommendation passes three deterministic gates:

1. **Layer 1 — `ALLOWED_SKUS` & `OriginRejectedException`**: Restrict all recommendations to the `8` canonical Argopuro SKUs (`ALLOWED_SKUS`). Any request or model output referencing a non-Argopuro origin (such as Gayo, Toraja, Kintamani) or unlisted SKU MUST raise `OriginRejectedException`, handled by a registered FastAPI exception handler returning a structured `422` rejection payload.
2. **Layer 2 — `brewing_method_confirmed` State Gate**: Require `brewing_method_confirmed: bool` to be `True` before emitting a purchasable SKU or irreversible grind-size recommendation. When `False`, return `needs_brewing_method=True` and ask the customer's brewing method first.
3. **Layer 3 — Zero Settlement Isolation**: Output schemas (`RecommendationResponse`) carry advisory fields only—never payment confirmation or invoice triggers.

```python
from fastapi import FastAPI, Request, status
from fastapi.responses import JSONResponse

ALLOWED_SKUS = (
    "ARG-NAT-250", "ARG-NAT-1000",
    "ARG-WASH-250", "ARG-WASH-1000",
    "ARG-HON-250", "ARG-HON-1000",
    "ARG-WINE-250", "ARG-EXP-250",
)

class OriginRejectedException(Exception):
    def __init__(self, requested_origin: str) -> None:
        self.requested_origin = requested_origin
        super().__init__(f"Origin or SKU not in Argopuro catalog: {requested_origin}")

def register_terroir_handlers(app: FastAPI) -> None:
    @app.exception_handler(OriginRejectedException)
    async def handle_origin_rejected(_req: Request, exc: OriginRejectedException) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={"error": "origin_rejected", "requested": exc.requested_origin},
        )
```

## `Annotated[...]` & `ConfigDict(extra="forbid")` Contract

Per `rkb-hermes.md`, all Pydantic v2 field constraints and FastAPI dependencies MUST use `typing.Annotated[...]`. Bare `Field(...)` default assignments are forbidden.

```python
from typing import Annotated, Literal
from fastapi import Depends, Path
from pydantic import BaseModel, ConfigDict, Field

class RecommendationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    chat_id: Annotated[int, Field(gt=0)]
    query: Annotated[str, Field(min_length=1, max_length=500)]
    brewing_method_confirmed: bool = False

class RecommendationResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sku: str | None = None
    needs_brewing_method: bool
    reply_html: Annotated[str, Field(min_length=1, max_length=4096)]
```

- **Unknown Keys (`extra_forbidden`)**: `ConfigDict(extra="forbid")` rejects unexpected JSON keys at the boundary with `extra_forbidden`. Never copy the upstream `model_config` call-syntax typo; `model_config` is an attribute assignment.
- **Recursive & Literal Strictness**: Call `Model.model_validate(data, extra="forbid")` on nested payloads and use `Literal[...]` for `AllowedSku` so invalid SKUs fail with `literal_error`:
  ```python
  validated = RecommendationResponse.model_validate(raw_payload, extra="forbid")
  ```
- **FastAPI DI**: Declare dependencies and path/query params as type aliases:
  ```python
  SessionDBDep = Annotated[SessionDB, Depends(get_session_db)]

  @router.get("/sessions/{chat_id}")
  def get_session(chat_id: Annotated[int, Path(gt=0)], db: SessionDBDep) -> dict:
      return {"chat_id": chat_id, "turns": db.count_turns(chat_id)}
  ```

## `SessionDB` SQLite `WAL` & `FTS5` Sanitization

Configure `SessionDB` (`state.db`) with Write-Ahead Logging and safe `FTS5` query quoting:

1. **WAL Mode**: Execute `PRAGMA journal_mode=WAL;` on writable `state.db` initialization so concurrent reads do not block writes.
2. **Read-Only Retrieval**: Open pure search/recall paths with `read_only=True` (SQLite URI `?mode=ro`) to prevent accidental mutations.
3. **Query Sanitization (`sanitize_fts5_query`)**: Strip or quote FTS5 syntax operators (`"`, `*`, `NEAR`, `AND`, `OR`, `NOT`, `^`, `-`) before passing user input to `MATCH`, preventing `sqlite3.OperationalError: fts5: syntax error`.

```python
import re, sqlite3

def sanitize_fts5_query(raw: str) -> str:
    tokens = re.findall(r"[0-9A-Za-z_]+", raw)
    return " ".join(f'"{tok}"' for tok in tokens[:12]) if tokens else ""

def open_session_db(db_path: str, read_only: bool = False) -> sqlite3.Connection:
    if read_only:
        return sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, check_same_thread=False)
    conn = sqlite3.connect(db_path, check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL;")
    return conn
```

## `hermes/pyproject.toml` Dependency Hygiene

Keep `hermes/pyproject.toml` strictly minimal: `fastapi`, `pydantic` (v2), `uvicorn`, and standard-library `sqlite3`. Never add agent harness CLIs, ORMs, or unused packages.

## Common Anti-Patterns

- **Returning SKUs before `brewing_method_confirmed`**: Emitting grind-specific SKUs without confirming V60/Tubruk/Espresso causes wrong-grind fulfillment.
- **Passing raw Telegram text into `FTS5 MATCH`**: Unescaped `*`, `-`, or `NEAR` triggers `fts5: syntax error` crashes.
- **Using `dict` instead of `ConfigDict(extra="forbid")`**: Allows prompt-injected extra fields to slip past FastAPI validation.
- **Opening writable `sqlite3.connect()` in read-only endpoints**: Contends on write locks instead of using `read_only=True`.

## Pre-Merge Checklist

- [ ] Service binds exclusively on `rkb_internal` (`172.28.10.0/24`) port `8642`.
- [ ] All `8` `ALLOWED_SKUS` enforced; foreign origins raise `OriginRejectedException`.
- [ ] `brewing_method_confirmed` checked before emitting any purchasable SKU.
- [ ] Every Pydantic v2 / FastAPI constraint uses `Annotated[...]` + `ConfigDict(extra="forbid")`.
- [ ] `SessionDB` uses `PRAGMA journal_mode=WAL`, `read_only=True` on read paths, and `sanitize_fts5_query`.
- [ ] `hermes/pyproject.toml` contains only minimal runtime dependencies.

## Troubleshooting Validation & FTS5 Errors

| Error / Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| `sqlite3.OperationalError: fts5: syntax error` | Unsanitized `*`, `"`, `NEAR`, or `-` in `MATCH` | Pass query through `sanitize_fts5_query()` |
| Pydantic `extra_forbidden` | Caller sent undeclared key | Remove extra key or update schema; keep `ConfigDict(extra="forbid")` |
| Pydantic `literal_error` | SKU outside the `8` `ALLOWED_SKUS` | Map or reject via `OriginRejectedException` |
| Bare `Field(...)` lint failure | Used bare `Field(...)` default instead of `Annotated` | Rewrite with `Annotated[T, Field(...)]` |
| SQLite `database is locked` | Default rollback journal under concurrency | Enable `PRAGMA journal_mode=WAL` on writable `state.db` |
| Foreign origin leaked in reply | Missing `assert_allowed_sku` check | Validate output SKU and raise `OriginRejectedException` |

## Deep References

- Read [terroir-defense-and-pydantic.md](references/terroir-defense-and-pydantic.md) for the `8` `ALLOWED_SKUS`, `OriginRejectedException` + FastAPI handler, `Annotated[...]` schemas, `SessionDBDep` DI, and `brewing_method_confirmed` state machine.
- Read [sessiondb-fts5.md](references/sessiondb-fts5.md) for `SessionDB` `WAL` + `FTS5` schema, `sanitize_fts5_query`, `read_only=True` connection lifecycle, and `hermes/pyproject.toml` allowlist.
