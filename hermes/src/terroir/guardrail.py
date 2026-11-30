"""Layer 1 regex pre-hook and Layer 2 sensory redirection for Argopuro Terroir Defense."""

from __future__ import annotations

import re
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

GUARDRAIL_DIRECTIVE: str = (
    "[GUARDRAIL TRIGGERED: Customer asked about an external origin. "
    "Refuse politely and execute mandatory redirection to Argopuro equivalent. "
    "DO NOT accept orders for external origins.]"
)

SENSORY_REDIRECT_MAP: dict[str, list[str]] = {
    "malic_fruit_winey": ["RKB-ARG-CIKAS", "RKB-ARG-WINEY"],
    "bright_citrus_floral": ["RKB-ARG-FWASH", "RKB-ARG-HONEY"],
    "heavy_body_dark_cocoa": ["RKB-ROB-TAPAI", "RKB-BLD-RENGG"],
}

_CORE_ORIGIN_TOKENS: tuple[str, ...] = (
    "gayo",
    "toraja",
    "mandailing",
    "sidikalang",
    "kintamani",
    "bajawa",
    "preanger",
    "wamena",
    "lampung",
    "temanggung",
    "ciwidey",
    "ethiopia",
    "colombia",
    "kenya",
)

# Extended safe regional/varietal aliases; bare "java" is intentionally excluded
# so "Java Rengganis" (Mount Argopuro) passes with zero false positives.
_EXTENDED_SAFE_ALIASES: tuple[str, ...] = (
    "aceh",
    "kalosi",
    "sapan",
    "flores",
    "manggarai",
    "papua",
    "ijen",
    "puntang",
    "kerinci",
    "brasil",
    "brazil",
    "guatemala",
    "panama",
    "geisha",
    "luwak",
)

# Place multi-word `java\s+preanger` before single-word `preanger` so the full
# phrase is captured cleanly while bare `java` never matches.
_EXTERNAL_ORIGIN_PATTERN: re.Pattern[str] = re.compile(
    r"\b(?:"
    + r"java\s+preanger|"
    + "|".join((*_CORE_ORIGIN_TOKENS, *_EXTENDED_SAFE_ALIASES))
    + r")\b",
    re.IGNORECASE,
)

_TOKEN_TO_SENSORY_BUCKET: dict[str, str] = {
    "gayo": "malic_fruit_winey",
    "aceh": "malic_fruit_winey",
    "colombia": "malic_fruit_winey",
    "kenya": "malic_fruit_winey",
    "puntang": "malic_fruit_winey",
    "kerinci": "malic_fruit_winey",
    "kintamani": "bright_citrus_floral",
    "ethiopia": "bright_citrus_floral",
    "bajawa": "bright_citrus_floral",
    "flores": "bright_citrus_floral",
    "manggarai": "bright_citrus_floral",
    "preanger": "bright_citrus_floral",
    "java preanger": "bright_citrus_floral",
    "ciwidey": "bright_citrus_floral",
    "wamena": "bright_citrus_floral",
    "papua": "bright_citrus_floral",
    "panama": "bright_citrus_floral",
    "geisha": "bright_citrus_floral",
    "mandailing": "heavy_body_dark_cocoa",
    "toraja": "heavy_body_dark_cocoa",
    "kalosi": "heavy_body_dark_cocoa",
    "sapan": "heavy_body_dark_cocoa",
    "sidikalang": "heavy_body_dark_cocoa",
    "lampung": "heavy_body_dark_cocoa",
    "temanggung": "heavy_body_dark_cocoa",
    "ijen": "heavy_body_dark_cocoa",
    "brasil": "heavy_body_dark_cocoa",
    "brazil": "heavy_body_dark_cocoa",
    "guatemala": "heavy_body_dark_cocoa",
    "luwak": "heavy_body_dark_cocoa",
}


class TerroirScanResult(BaseModel):
    """Structured result from Layer 1 inbound external-origin scan."""

    model_config = ConfigDict(extra="forbid")

    triggered: Annotated[bool, Field()]
    matched_tokens: Annotated[list[str], Field(default_factory=list)]
    directive: Annotated[str | None, Field(default=None)]
    redirect_skus: Annotated[list[str], Field(default_factory=list)]


def scan_terroir_inbound(text: str) -> TerroirScanResult:
    """Scan inbound user text for external coffee origins without blocking Java Rengganis."""
    matched_tokens: list[str] = []
    seen_tokens: set[str] = set()
    redirect_skus: list[str] = []
    seen_skus: set[str] = set()

    for match in _EXTERNAL_ORIGIN_PATTERN.finditer(text):
        normalized = re.sub(r"\s+", " ", match.group(0).strip().lower())
        if normalized not in seen_tokens:
            seen_tokens.add(normalized)
            matched_tokens.append(normalized)

        bucket = _TOKEN_TO_SENSORY_BUCKET.get(normalized, "bright_citrus_floral")
        for sku in SENSORY_REDIRECT_MAP[bucket]:
            if sku not in seen_skus:
                seen_skus.add(sku)
                redirect_skus.append(sku)

    if not matched_tokens:
        return TerroirScanResult(
            triggered=False,
            matched_tokens=[],
            directive=None,
            redirect_skus=[],
        )

    return TerroirScanResult(
        triggered=True,
        matched_tokens=matched_tokens,
        directive=GUARDRAIL_DIRECTIVE,
        redirect_skus=redirect_skus,
    )
