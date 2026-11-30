"""Tests for OrderDraftPayload, OrderItemPayload, ShippingAddressVO, grinding gate, and slots.SessionDB."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from catalog.models import ALLOWED_SKUS
from slots.models import (
    ALLOWED_PACKAGING_TIERS,
    OrderDraftPayload,
    OrderItemPayload,
    ShippingAddressVO,
    SlotValidationResult,
)
from slots.session_db import SessionDB, sanitize_fts5_query
from slots.validator import validate_order_draft


def _valid_address(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "recipient_name": "Budi Santoso",
        "phone_number": "+6281234567890",
        "address_text": "Jl. Kalimantan No. 37, Sumbersari",
        "city": "Jember",
        "postal_code": "68121",
    }
    data.update(overrides)
    return data


def _valid_item(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "sku": "RKB-ARG-CIKAS",
        "packaging_grams": "200g",
        "grind_size": "Biji Utuh",
        "brewing_method_confirmed": False,
        "quantity": 2,
    }
    data.update(overrides)
    return data


def _valid_draft(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "chat_id": 99123456,
        "items": [_valid_item()],
        "shipping_address": _valid_address(),
        "customer_email": "buyer@roastery.id",
        "status": "DRAFT",
    }
    data.update(overrides)
    return data


def test_canonical_8_skus_and_packaging_tiers() -> None:
    expected_skus = (
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
    )
    assert ALLOWED_SKUS == expected_skus
    assert ALLOWED_PACKAGING_TIERS == ("100g", "200g", "1kg", "25kg")


@pytest.mark.parametrize(
    ("sku", "tier", "expected_outcome"),
    [
        ("RKB-ARG-CIKAS", "100g", "VALID"),
        ("RKB-ARG-CIKAS", "200g", "VALID"),
        ("RKB-ARG-CIKAS", "1kg", "VALID"),
        ("RKB-ARG-CIKAS", "25kg", "VALID"),
        ("RKB-ARG-TAPAI", "25kg", "VALID"),
        ("RKB-ARG-WINEY", "25kg", "VALID"),
        ("RKB-ARG-HONEY", "25kg", "VALID"),
        ("RKB-ARG-FWASH", "25kg", "VALID"),
        ("RKB-ROB-TAPAI", "25kg", "VALID"),
        ("RKB-BLD-RENGG", "100g", "VALID"),
        ("RKB-BLD-RENGG", "200g", "VALID"),
        ("RKB-BLD-RENGG", "1kg", "VALID"),
        ("RKB-BLD-RENGG", "25kg", "REJECT"),
        ("RKB-DRP-ASSORT", "100g", "VALID"),
        ("RKB-DRP-ASSORT", "200g", "REJECT"),
        ("RKB-DRP-ASSORT", "1kg", "REJECT"),
        ("RKB-DRP-ASSORT", "25kg", "REJECT"),
    ],
)
def test_per_sku_packaging_matrix(
    sku: str,
    tier: str,
    expected_outcome: str,
) -> None:
    payload = _valid_draft(
        items=[_valid_item(sku=sku, packaging_grams=tier, grind_size="Biji Utuh")]
    )
    result = validate_order_draft(payload)

    assert isinstance(result, SlotValidationResult)
    if expected_outcome == "VALID":
        assert result.status == "VALID"
        assert result.outcome == "VALID"
        assert result.action_required == "NONE"
        assert result.draft is not None
        assert result.draft.items[0].sku == sku
        assert result.draft.items[0].packaging_grams == tier
    else:
        assert result.status == "VALIDATION_FAILED"
        assert result.outcome == "REJECT"
        assert result.action_required == "NONE"
        assert result.draft is None
        with pytest.raises(ValidationError):
            OrderItemPayload.model_validate(payload["items"][0])


@pytest.mark.parametrize(
    "grind_size", ["Giling Kasar", "Giling Sedang", "Giling Halus"]
)
def test_grinding_gate_unconfirmed_non_whole_bean_emits_inline_keyboard(
    grind_size: str,
) -> None:
    payload = _valid_draft(
        items=[
            _valid_item(
                sku="RKB-ARG-CIKAS",
                packaging_grams="200g",
                grind_size=grind_size,
                brewing_method_confirmed=False,
            )
        ]
    )
    result = validate_order_draft(payload)

    assert result.status == "VALIDATION_FAILED"
    assert result.outcome == "REJECT"
    assert result.action_required == "EMIT_INLINE_KEYBOARD"
    assert result.draft is None
    assert len(result.errors) >= 1


def test_multi_item_draft_with_confirmed_grind_and_whole_bean_passes() -> None:
    payload = _valid_draft(
        items=[
            _valid_item(
                sku="RKB-ARG-CIKAS",
                packaging_grams="25kg",
                grind_size="Biji Utuh",
                brewing_method_confirmed=False,
                quantity=2,
            ),
            _valid_item(
                sku="RKB-BLD-RENGG",
                packaging_grams="1kg",
                grind_size="Giling Halus",
                brewing_method_confirmed=True,
                quantity=3,
            ),
            _valid_item(
                sku="RKB-DRP-ASSORT",
                packaging_grams="100g",
                grind_size="Giling Sedang",
                brewing_method_confirmed=True,
                quantity=5,
            ),
        ]
    )
    result = validate_order_draft(payload)

    assert result.status == "VALID"
    assert result.outcome == "VALID"
    assert result.action_required == "NONE"
    assert result.draft is not None
    assert len(result.draft.items) == 3
    assert result.draft.customer_email == "buyer@roastery.id"


def test_multi_item_draft_fails_grinding_gate_if_any_ground_item_unconfirmed() -> None:
    payload = _valid_draft(
        items=[
            _valid_item(
                sku="RKB-ARG-CIKAS",
                packaging_grams="200g",
                grind_size="Biji Utuh",
                brewing_method_confirmed=False,
            ),
            _valid_item(
                sku="RKB-ARG-HONEY",
                packaging_grams="200g",
                grind_size="Giling Sedang",
                brewing_method_confirmed=False,
            ),
        ]
    )
    result = validate_order_draft(payload)

    assert result.status == "VALIDATION_FAILED"
    assert result.outcome == "REJECT"
    assert result.action_required == "EMIT_INLINE_KEYBOARD"
    assert result.draft is None


def test_extra_forbid_enforced_across_all_slot_models() -> None:
    for model_cls in (
        OrderItemPayload,
        ShippingAddressVO,
        OrderDraftPayload,
        SlotValidationResult,
    ):
        assert model_cls.model_config.get("extra") == "forbid"

    with pytest.raises(ValidationError) as item_exc:
        OrderItemPayload.model_validate({**_valid_item(), "discount_override": 50})
    assert any(err["type"] == "extra_forbidden" for err in item_exc.value.errors())

    with pytest.raises(ValidationError) as addr_exc:
        ShippingAddressVO.model_validate({**_valid_address(), "vip": True})
    assert any(err["type"] == "extra_forbidden" for err in addr_exc.value.errors())

    with pytest.raises(ValidationError) as draft_exc:
        OrderDraftPayload.model_validate({**_valid_draft(), "payment_status": "PAID"})
    assert any(err["type"] == "extra_forbidden" for err in draft_exc.value.errors())

    with pytest.raises(ValidationError) as res_exc:
        SlotValidationResult.model_validate(
            {
                "status": "VALID",
                "outcome": "VALID",
                "action_required": "NONE",
                "unexpected": 1,
            }
        )
    assert any(err["type"] == "extra_forbidden" for err in res_exc.value.errors())

    rejected = validate_order_draft({**_valid_draft(), "injected": "bad"})
    assert rejected.status == "VALIDATION_FAILED"
    assert rejected.outcome == "REJECT"
    assert rejected.action_required == "NONE"
    assert rejected.draft is None


@pytest.mark.parametrize(
    "bad_sku",
    ["EXT-GAYO-100", "RKB-ARG-KLPK", "RKB-ARG-MNTG", "RKB-ARG-GB", "UNKNOWN"],
)
def test_unknown_and_outdated_skus_rejected(bad_sku: str) -> None:
    result = validate_order_draft(_valid_draft(items=[_valid_item(sku=bad_sku)]))

    assert result.status == "VALIDATION_FAILED"
    assert result.outcome == "REJECT"
    assert result.action_required == "NONE"
    assert result.draft is None


def test_empty_items_tier2_status_and_invalid_bounds_rejected() -> None:
    for mut in (
        {"items": []},
        {"chat_id": 0},
        {"status": "PAID"},
        {"items": [_valid_item(quantity=0)]},
        {"items": [_valid_item(quantity=501)]},
    ):
        result = validate_order_draft(_valid_draft(**mut))
        assert result.status == "VALIDATION_FAILED"
        assert result.outcome == "REJECT"
        assert result.action_required == "NONE"
        assert result.draft is None


@pytest.mark.parametrize(
    ("field", "value", "should_pass"),
    [
        ("phone_number", "+6281234567890", True),
        ("phone_number", "6281234567890", True),
        ("phone_number", "081234567890", True),
        ("phone_number", "0215551234", False),
        ("phone_number", "12345", False),
        ("postal_code", "68121", True),
        ("postal_code", "6812", False),
        ("postal_code", "6812A", False),
        ("recipient_name", "A", False),
        ("address_text", "Short", False),
        ("city", "ID", False),
    ],
)
def test_shipping_address_vo_validation_and_pii_redaction(
    field: str,
    value: str,
    should_pass: bool,
) -> None:
    payload = _valid_draft(shipping_address=_valid_address(**{field: value}))
    result = validate_order_draft(payload)

    if should_pass:
        assert result.status == "VALID"
        assert result.outcome == "VALID"
        assert result.draft is not None
    else:
        assert result.status == "VALIDATION_FAILED"
        assert result.outcome == "REJECT"
        assert result.action_required == "NONE"
        assert result.draft is None
        for err_msg in result.errors:
            assert value not in err_msg


@pytest.mark.parametrize(
    ("email_val", "should_pass"),
    [
        (None, True),
        ("buyer@roastery.id", True),
        ("b2b+ops@argopuro.co.id", True),
        ("not-an-email", False),
        ("buyer@localhost", False),
        ("@roastery.id", False),
        ("", False),
    ],
)
def test_optional_customer_email_regex_validation(
    email_val: str | None,
    should_pass: bool,
) -> None:
    payload = _valid_draft(customer_email=email_val, shipping_address=None)
    result = validate_order_draft(payload)

    if should_pass:
        assert result.status == "VALID"
        assert result.outcome == "VALID"
        assert result.draft is not None
        assert result.draft.customer_email == email_val
    else:
        assert result.status == "VALIDATION_FAILED"
        assert result.outcome == "REJECT"
        assert result.action_required == "NONE"
        assert result.draft is None
        for err_msg in result.errors:
            if email_val:
                assert email_val not in err_msg


def test_non_mapping_payload_rejected_cleanly() -> None:
    invalid_input: Any = ["not", "a", "dict"]
    result = validate_order_draft(invalid_input)

    assert result.status == "VALIDATION_FAILED"
    assert result.outcome == "REJECT"
    assert result.action_required == "NONE"
    assert result.draft is None
    assert len(result.errors) == 1


def test_slots_session_db_wal_busy_timeout_fts5_and_readonly(tmp_path: Path) -> None:
    db_path = tmp_path / "slots" / "state.db"
    db = SessionDB(db_path, read_only=False)
    try:
        assert db.journal_mode() == "wal"
        timeout_row = db.conn.execute("PRAGMA busy_timeout;").fetchone()
        assert timeout_row is not None and int(timeout_row[0]) == 3000

        turn_id = db.append_turn("99123456", "user", "Pesan RKB-ARG-CIKAS 200g V60")
        db.append_turn("88888888", "user", "Pesan RKB-ARG-CIKAS chat lain")

        assert turn_id > 0
        hits = db.search("99123456", "Cikasur V60")
        assert len(hits) == 1
        assert hits[0]["chat_id"] == "99123456"

        assert sanitize_fts5_query('NOT OR NEAR * " - V60') == '"NOT" "OR" "NEAR" "V60"'
        safe_hits = db.search("99123456", 'V60 * " NEAR -')
        assert len(safe_hits) == 1
    finally:
        db.close()

    ro_db = SessionDB(db_path, read_only=True)
    try:
        assert ro_db.journal_mode() == "wal"
        ro_timeout = ro_db.conn.execute("PRAGMA busy_timeout;").fetchone()
        assert ro_timeout is not None and int(ro_timeout[0]) == 3000
        assert len(ro_db.search("99123456", "V60")) == 1
        with pytest.raises(PermissionError, match="RKB_SESSION_READ_ONLY"):
            ro_db.append_turn("99123456", "user", "blocked write")
    finally:
        ro_db.close()
