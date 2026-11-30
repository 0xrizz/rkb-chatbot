"""Strict Pydantic v2 schemas for multi-item order intake and 4-slot validation."""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from api.models import GrindSize
from catalog.models import ALLOWED_SKUS, AllowedSku

PackagingTier = Literal["100g", "200g", "1kg", "25kg"]
ALLOWED_PACKAGING_TIERS: tuple[str, ...] = ("100g", "200g", "1kg", "25kg")
DraftStatus = Literal["INIT", "FAQ_CONSULT", "DRAFT"]
ValidationStatus = Literal["VALID", "VALIDATION_FAILED"]
ValidationOutcome = Literal["VALID", "REJECT"]
ActionRequired = Literal["NONE", "EMIT_INLINE_KEYBOARD"]

SKU_ALLOWED_PACKAGING_TIERS: dict[str, tuple[str, ...]] = {
    sku: (
        ("100g",)
        if sku == "RKB-DRP-ASSORT"
        else ("100g", "200g", "1kg")
        if sku == "RKB-BLD-RENGG"
        else ALLOWED_PACKAGING_TIERS
    )
    for sku in ALLOWED_SKUS
}

_EMAIL_PATTERN = r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"


class OrderItemPayload(BaseModel):
    """Single SKU line item enforcing canonical Argopuro SKUs and per-SKU packaging tiers."""

    model_config = ConfigDict(extra="forbid")

    sku: Annotated[AllowedSku, Field()]
    packaging_grams: Annotated[PackagingTier, Field()]
    grind_size: Annotated[GrindSize, Field()]
    brewing_method_confirmed: Annotated[bool, Field()]
    quantity: Annotated[int, Field(strict=True, ge=1, le=500)]

    @model_validator(mode="after")
    def _validate_sku_packaging_tier(self) -> OrderItemPayload:
        allowed = SKU_ALLOWED_PACKAGING_TIERS.get(self.sku, ALLOWED_PACKAGING_TIERS)
        if self.packaging_grams not in allowed:
            raise ValueError(
                f"RKB_PACKAGING_EXCLUDED: SKU '{self.sku}' forbids packaging '{self.packaging_grams}'"
            )
        return self


class ShippingAddressVO(BaseModel):
    """Validated Indonesian shipping address value object."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    recipient_name: Annotated[str, Field(min_length=2, max_length=60)]
    phone_number: Annotated[str, Field(pattern=r"^(?:\+62|62|08)[0-9]{8,13}$")]
    address_text: Annotated[str, Field(min_length=10, max_length=250)]
    city: Annotated[str, Field(min_length=3, max_length=50)]
    postal_code: Annotated[str, Field(pattern=r"^[0-9]{5}$")]


class OrderDraftPayload(BaseModel):
    """Tier 1 conversational order draft payload with multi-item slots and optional email."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    chat_id: Annotated[int, Field(strict=True, ge=1)]
    items: Annotated[list[OrderItemPayload], Field(min_length=1)]
    shipping_address: Annotated[ShippingAddressVO | None, Field()] = None
    customer_email: Annotated[
        str | None,
        Field(pattern=_EMAIL_PATTERN, max_length=254),
    ] = None
    status: Annotated[DraftStatus, Field()] = "DRAFT"


class SlotValidationResult(BaseModel):
    """Deterministic result returned by validate_order_draft."""

    model_config = ConfigDict(extra="forbid")

    status: Annotated[ValidationStatus, Field()]
    outcome: Annotated[ValidationOutcome, Field()]
    action_required: Annotated[ActionRequired, Field()]
    draft: Annotated[OrderDraftPayload | None, Field()] = None
    errors: Annotated[list[str], Field(default_factory=list)]
