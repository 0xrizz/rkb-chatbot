# Terroir Defense, `OriginRejectedException` & `Annotated` Pydantic v2

Authoritative schemas, `OriginRejectedException` FastAPI handler, `Annotated[...]` dependency injection, and `brewing_method_confirmed` state rules for `hermes/**`.

## 1. Three-Layer Argopuro Terroir Defense

Every recommendation request passes three deterministic gates:

1. **Layer 1 — `8` `ALLOWED_SKUS` & `OriginRejectedException`**: Only the `8` canonical Argopuro SKUs are permitted. Foreign origins or unlisted SKUs raise `OriginRejectedException`.
2. **Layer 2 — `brewing_method_confirmed` Gate**: Prevent irreversible grind-size or SKU commitment until `brewing_method_confirmed` is `True`.
3. **Layer 3 — Zero Settlement Authority**: Never mutate QRIS, payment, or order settlement records from `hermes/**`.

```python
from typing import Literal

ALLOWED_SKUS = (
    "ARG-NAT-250",
    "ARG-NAT-1000",
    "ARG-WASH-250",
    "ARG-WASH-1000",
    "ARG-HON-250",
    "ARG-HON-1000",
    "ARG-WINE-250",
    "ARG-EXP-250",
)

AllowedSku = Literal[
    "ARG-NAT-250",
    "ARG-NAT-1000",
    "ARG-WASH-250",
    "ARG-WASH-1000",
    "ARG-HON-250",
    "ARG-HON-1000",
    "ARG-WINE-250",
    "ARG-EXP-250",
]
```

### `OriginRejectedException` & FastAPI Handler

```python
from fastapi import FastAPI, Request, status
from fastapi.responses import JSONResponse


class OriginRejectedException(Exception):
    def __init__(self, requested_origin: str) -> None:
        self.requested_origin = requested_origin
        super().__init__(f"Origin or SKU not in Argopuro catalog: {requested_origin}")


def register_terroir_handlers(app: FastAPI) -> None:
    @app.exception_handler(OriginRejectedException)
    async def handle_origin_rejected(
        _request: Request, exc: OriginRejectedException
    ) -> JSONResponse:
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content={
                "error": "origin_rejected",
                "requested": exc.requested_origin,
                "message": "Maaf, RKB hanya menyediakan kopi Arabika Argopuro.",
            },
        )


def assert_allowed_sku(sku: str) -> AllowedSku:
    if sku not in ALLOWED_SKUS:
        raise OriginRejectedException(sku)
    return sku  # type: ignore[return-value]
```

## 2. `Annotated[...]` Pydantic v2 Schemas & `ConfigDict(extra="forbid")`

All field constraints MUST use `typing.Annotated[...]`. Never use bare `Field(...)` default assignments or `model_config` call-syntax.

```python
from typing import Annotated
from fastapi import APIRouter, Depends, Path
from pydantic import BaseModel, ConfigDict, Field


class RecommendationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    chat_id: Annotated[int, Field(gt=0)]
    query: Annotated[str, Field(min_length=1, max_length=500)]
    requested_sku: Annotated[str | None, Field(default=None, max_length=32)] = None
    brewing_method_confirmed: bool = False


class RecommendationResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sku: AllowedSku | None = None
    needs_brewing_method: bool
    reply_html: Annotated[str, Field(min_length=1, max_length=4096)]


def get_session_db() -> "SessionDB":
    ...


SessionDBDep = Annotated["SessionDB", Depends(get_session_db)]
router = APIRouter()


@router.post("/recommend", response_model=RecommendationResponse)
def recommend(payload: RecommendationRequest, db: SessionDBDep) -> RecommendationResponse:
    if payload.requested_sku is not None:
        assert_allowed_sku(payload.requested_sku)

    if not payload.brewing_method_confirmed:
        return RecommendationResponse(
            sku=None,
            needs_brewing_method=True,
            reply_html="Metode seduh apa yang digunakan (V60, Tubruk, Espresso)?",
        )

    validated_sku = assert_allowed_sku(payload.requested_sku or "ARG-NAT-250")
    return RecommendationResponse(
        sku=validated_sku,
        needs_brewing_method=False,
        reply_html=f"Rekomendasi: <code>{validated_sku}</code>",
    )


@router.get("/sessions/{chat_id}")
def get_session(chat_id: Annotated[int, Path(gt=0)], db: SessionDBDep) -> dict:
    return {"chat_id": chat_id, "turns": db.count_turns(chat_id)}
```

### Recursive Validation & `extra_forbidden` / `literal_error`

When validating nested dictionaries from LLM tool calls, invoke `RecommendationResponse.model_validate(raw_dict, extra="forbid")` so unknown keys fail with `extra_forbidden` and non-catalog SKUs fail with `literal_error`.

### `brewing_method_confirmed` State Transitions

| `brewing_method_confirmed` | `requested_sku` | Coprocessor Action |
| :--- | :--- | :--- |
| `False` | `None` or valid SKU | Return `needs_brewing_method=True`, `sku=None`; ask brewing method |
| `True` | Valid SKU in `ALLOWED_SKUS` | Return `needs_brewing_method=False`, validated `sku` |
| Any | Foreign origin / unlisted SKU | Raise `OriginRejectedException` (`422 origin_rejected`) |

## 3. Network Binding (`rkb_internal:8642`)

```bash
uvicorn hermes.app:app --host 0.0.0.0 --port 8642
```

Bind exclusively inside the `rkb_internal` (`172.28.10.0/24`) Docker network.
