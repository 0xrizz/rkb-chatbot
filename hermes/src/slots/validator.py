"""Deterministic order-draft slot validation and grinding irreversibility gate."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from pydantic import ValidationError

from slots.models import OrderDraftPayload, SlotValidationResult


def validate_order_draft(payload: dict[str, Any]) -> SlotValidationResult:
    """Validate an OrderDraftPayload and enforce the brewing_method_confirmed grinding gate."""
    if not isinstance(payload, Mapping):
        return SlotValidationResult(
            status="VALIDATION_FAILED",
            outcome="REJECT",
            action_required="NONE",
            draft=None,
            errors=["RKB_INVALID_PAYLOAD: payload must be a JSON object"],
        )

    try:
        draft = OrderDraftPayload.model_validate(payload)
    except ValidationError as exc:
        formatted_errors = [
            f"{'.'.join(str(part) for part in err.get('loc', ())) or 'payload'}: "
            f"{err.get('msg', 'validation error')}"
            for err in exc.errors(include_url=False, include_input=False)
        ]
        return SlotValidationResult(
            status="VALIDATION_FAILED",
            outcome="REJECT",
            action_required="NONE",
            draft=None,
            errors=formatted_errors,
        )

    unconfirmed_items = [
        (idx, item)
        for idx, item in enumerate(draft.items)
        if item.grind_size != "Biji Utuh" and not item.brewing_method_confirmed
    ]
    if unconfirmed_items:
        gate_errors = [
            f"RKB_NEEDS_BREWING_METHOD: items.{idx} ({item.sku}) with grind_size "
            f"'{item.grind_size}' requires brewing_method_confirmed=True"
            for idx, item in unconfirmed_items
        ]
        return SlotValidationResult(
            status="VALIDATION_FAILED",
            outcome="REJECT",
            action_required="EMIT_INLINE_KEYBOARD",
            draft=None,
            errors=gate_errors,
        )

    return SlotValidationResult(
        status="VALID",
        outcome="VALID",
        action_required="NONE",
        draft=draft,
        errors=[],
    )
