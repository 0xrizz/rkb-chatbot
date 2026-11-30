"""Layer 3 Pydantic v2 AllowedSku gate and OriginRejectedException contract."""

from __future__ import annotations

from collections.abc import Collection, Mapping
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, ValidationInfo, field_validator

from catalog.models import ALLOWED_SKUS, AllowedSku


class OriginRejectedException(Exception):
    """Fail-closed 422 exception raised when a non-canonical or foreign SKU is requested."""

    status: int = 422
    code: str = "RKB_ORIGIN_REJECTED"

    def __init__(
        self,
        requested: str,
        trace_id: str = "local",
        detail: str | None = None,
    ) -> None:
        self.status = 422
        self.code = "RKB_ORIGIN_REJECTED"
        self.requested = requested
        self.trace_id = trace_id
        self.detail = (
            detail
            or f"Origin or SKU '{requested}' is not in the canonical Argopuro catalog."
        )
        super().__init__(self.detail)


class TerroirToolPayload(BaseModel):
    """Strict Layer 3 tool payload enforcing the 8 canonical Argopuro SKUs."""

    model_config = ConfigDict(extra="forbid")

    sku: Annotated[AllowedSku, Field()]

    @field_validator("sku", mode="after")
    @classmethod
    def _validate_active_context(
        cls,
        value: AllowedSku,
        info: ValidationInfo,
    ) -> AllowedSku:
        if isinstance(info.context, dict) and info.context.get("enforce_active"):
            active_skus = info.context.get("active_skus")
            if (
                isinstance(active_skus, Collection)
                and not isinstance(active_skus, (str, bytes))
                and value not in active_skus
            ):
                raise ValueError(f"SKU '{value}' is not active in cache:katalog_kopi")
        return value


class TerroirValidationResult(BaseModel):
    """Structured outcome returned by TerroirGate.validate_sku."""

    model_config = ConfigDict(extra="forbid")

    outcome: Annotated[
        Literal["accepted", "redirected", "sold_out", "origin_rejected"],
        Field(),
    ]
    sku: Annotated[str | None, Field(default=None)]
    redirect_skus: Annotated[list[str], Field(default_factory=list)]


class TerroirGate:
    """Deterministic Layer 3 validator separating foreign SKUs from sold-out canonical SKUs."""

    @staticmethod
    def validate_sku(
        payload: Mapping[str, Any],
        active_skus: Collection[str],
        stock_by_sku: Mapping[str, float] | None = None,
        trace_id: str = "local",
    ) -> TerroirValidationResult:
        """Validate a SKU payload against extra="forbid", AllowedSku, and live stock."""
        active_sku_set = set(active_skus)
        try:
            validated = TerroirToolPayload.model_validate(
                payload,
                context={"active_skus": active_sku_set},
            )
        except ValidationError as exc:
            if any(err.get("type") == "extra_forbidden" for err in exc.errors()):
                raise
            if isinstance(payload, Mapping) and "sku" in payload:
                raise OriginRejectedException(
                    requested=str(payload["sku"]),
                    trace_id=trace_id,
                ) from exc
            raise

        sku = validated.sku
        is_inactive = sku not in active_sku_set
        is_sold_out = stock_by_sku is not None and stock_by_sku.get(sku, 1.0) <= 0

        if is_inactive or is_sold_out:
            alternatives = sorted(
                candidate
                for candidate in active_sku_set
                if candidate in ALLOWED_SKUS
                and candidate != sku
                and (stock_by_sku is None or stock_by_sku.get(candidate, 1.0) > 0)
            )
            return TerroirValidationResult(
                outcome="sold_out",
                sku=sku,
                redirect_skus=alternatives,
            )

        return TerroirValidationResult(
            outcome="accepted",
            sku=sku,
            redirect_skus=[],
        )
