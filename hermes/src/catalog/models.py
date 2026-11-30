"""Pydantic v2 value objects for the read-only RKB coffee catalog cache."""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

AllowedSku = Literal[
    "RKB-ARG-CIKAS",
    "RKB-ARG-TAPAI",
    "RKB-ARG-WINEY",
    "RKB-ARG-HONEY",
    "RKB-ARG-FWASH",
    "RKB-ROB-TAPAI",
    "RKB-BLD-RENGG",
    "RKB-DRP-ASSORT",
]

ALLOWED_SKUS: tuple[str, ...] = (
    "RKB-ARG-CIKAS",
    "RKB-ARG-TAPAI",
    "RKB-ARG-WINEY",
    "RKB-ARG-HONEY",
    "RKB-ARG-FWASH",
    "RKB-ROB-TAPAI",
    "RKB-BLD-RENGG",
    "RKB-DRP-ASSORT",
)


class TerroirProductVO(BaseModel):
    """Immutable-boundary catalog entry for one canonical RKB SKU."""

    model_config = ConfigDict(extra="forbid")

    sku: Annotated[AllowedSku, Field()]
    nama_produk: Annotated[str, Field(min_length=1, max_length=120)]
    kategori: Annotated[Literal["Arabika", "Robusta", "Blend", "Assorted"], Field()]
    proses_pasca_panen: Annotated[str, Field(min_length=1)]
    cupping_score: Annotated[float | None, Field(ge=0, le=100, allow_inf_nan=False)] = None
    tasting_notes: Annotated[list[str], Field(default_factory=list)]
    rekomendasi_seduh: Annotated[list[str], Field(default_factory=list)]
    harga_100g_idr: Annotated[int, Field(gt=0)]
    harga_200g_idr: Annotated[int | None, Field(gt=0)]
    harga_1kg_idr: Annotated[int | None, Field(gt=0)]
    stok_tersedia_kg: Annotated[float, Field(ge=0, allow_inf_nan=False)]
    status_aktif: Annotated[bool, Field()]

    @model_validator(mode="after")
    def _validate_nullable_weight_tiers(self) -> TerroirProductVO:
        if self.sku != "RKB-DRP-ASSORT" and (
            self.harga_200g_idr is None or self.harga_1kg_idr is None
        ):
            raise ValueError(
                "harga_200g_idr and harga_1kg_idr may only be None for RKB-DRP-ASSORT"
            )
        return self


class CatalogCacheEnvelope(BaseModel):
    """Envelope stored under Redis key cache:katalog_kopi with 300s TTL."""

    model_config = ConfigDict(extra="forbid")

    version: Annotated[str, Field(min_length=1)]
    ttl_seconds: Annotated[Literal[300], Field()]
    source: Annotated[Literal["Katalog_Kopi"], Field()]
    items: Annotated[list[TerroirProductVO], Field(min_length=1, max_length=8)]

    @model_validator(mode="after")
    def _validate_unique_skus(self) -> CatalogCacheEnvelope:
        seen: set[str] = set()
        for item in self.items:
            if item.sku in seen:
                raise ValueError(f"Duplicate SKU in CatalogCacheEnvelope: {item.sku}")
            seen.add(item.sku)
        return self
