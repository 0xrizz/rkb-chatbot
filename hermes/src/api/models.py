"""Strict Annotated Pydantic v2 schemas for /v1/chat/completions and grinding gate."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    field_validator,
    model_validator,
)

from catalog.models import AllowedSku

GrindSize = Literal["Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"]
_GRIND_SIZE_ADAPTER = TypeAdapter(GrindSize)
BrewingMethod = Literal[
    "V60",
    "Aeropress",
    "Tubruk",
    "Espresso",
    "Cold Brew",
    "French Press",
    "Moka Pot",
]


class ChatMessage(BaseModel):
    """Single OpenAI-compatible chat turn."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    role: Annotated[Literal["system", "user", "assistant", "tool"], Field()]
    content: Annotated[str, Field(min_length=1, max_length=8000)]


class ChatCompletionRequest(BaseModel):
    """OpenAI-compatible /v1/chat/completions request contract."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    model: Annotated[str | None, Field(min_length=1, max_length=64)] = None
    messages: Annotated[list[ChatMessage], Field(min_length=1, max_length=50)]
    temperature: Annotated[float | None, Field(ge=0, le=2)] = None
    stream: Annotated[bool, Field()] = False
    user: Annotated[str | None, Field(max_length=64)] = None
    sku: Annotated[str | None, Field(min_length=1, max_length=64)] = None
    order_draft: Annotated[dict[str, Any] | None, Field()] = None


class OrderSlotPayload(BaseModel):
    """Order slot payload enforcing brewing_method_confirmed on irreversible ground profiles."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    sku: Annotated[AllowedSku, Field()]
    grind_size: Annotated[GrindSize, Field()]
    brewing_method: Annotated[BrewingMethod | None, Field()] = None
    brewing_method_confirmed: Annotated[bool, Field()]

    @model_validator(mode="after")
    def _validate_grinding_gate(self) -> OrderSlotPayload:
        if self.grind_size != "Biji Utuh" and (
            self.brewing_method is None or self.brewing_method_confirmed is not True
        ):
            raise ValueError(
                "RKB_NEEDS_BREWING_METHOD: brewing_method and brewing_method_confirmed=True "
                "are required when grind_size is not 'Biji Utuh'"
            )
        return self

    def with_grind_size(self, new_grind: GrindSize) -> OrderSlotPayload:
        """Return a new payload with updated grind_size, resetting confirmation on change."""
        validated_grind = _GRIND_SIZE_ADAPTER.validate_python(new_grind)
        updates: dict[str, Any] = {"grind_size": validated_grind}
        if validated_grind != self.grind_size:
            updates["brewing_method_confirmed"] = False
        return self.model_copy(update=updates)


MicroCtaVerb = Literal["menu", "detail", "order", "brew", "reset", "optout"]


class MicroCtaButton(BaseModel):
    """Single Telegram inline micro-CTA button within 64-byte callback_data budget."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    label: Annotated[str, Field(min_length=1, max_length=40)]
    verb: Annotated[MicroCtaVerb, Field()]
    target: Annotated[str | None, Field(max_length=32)] = None
    callbackData: Annotated[str, Field(min_length=1, max_length=64)]

    @field_validator("callbackData")
    @classmethod
    def _validate_callback_bytes(cls, value: str) -> str:
        if len(value.encode("utf-8")) > 64:
            raise ValueError("callbackData must be <= 64 UTF-8 bytes")
        return value


class RkbUxEnvelope(BaseModel):
    """Validated sales UX envelope attached to Hermes /v1/chat/completions responses."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    microCta: Annotated[list[MicroCtaButton], Field(max_length=4)]
    mediaSku: Annotated[str | None, Field(max_length=32)] = None
    editInPlace: Annotated[bool, Field()] = False
    fallbackUsed: Annotated[bool, Field()] = False
