# 02 - Conversational Order State Machine

**Specification Reference**: [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) Section 5.2  
**Target Enterprise**: RKB Roastery (Rumah Kopi Banjarsengon)  
**Renderer Compatibility**: Obsidian Pele / Mermaid Standard (`stateDiagram-v2`)  

---

## State Transition Architecture

The order lifecycle is governed by a deterministic, non-blocking finite state machine (FSM) executed within n8n. Dialogue state context is maintained per `telegram_chat_id` using a sliding window buffer memory ($K=4$). Stock reservation is atomic: transitioning to `PENDING_PAYMENT` temporarily reserves inventory, while timeouts (`EXPIRED`) or user aborts (`CANCELLED`) trigger an immediate automated rollback.

```mermaid
stateDiagram-v2
    [*] --> INIT: Customer Sends Telegram Message

    INIT --> DRAFT: Intent Classified as ORDER\n(Window Buffer K=4)
    INIT --> FAQ_CONSULTATION: Intent Classified as FAQ\n(Barista RKB Advisory)
    FAQ_CONSULTATION --> DRAFT: Customer Initiates Purchase
    FAQ_CONSULTATION --> [*]: Consultation Concluded

    state DRAFT {
        [*] --> Slot_Inspection
        Slot_Inspection --> Slot_Missing: Missing Required Parameter\n(SKU / Packaging / Grind / Qty)
        Slot_Missing --> Slot_Inspection: User Clicks Inline Keyboard\nor Submits Text Parameter
        Slot_Inspection --> Stock_Check: All 4 Slots Settled
    }

    DRAFT --> CANCELLED: User Cancels or Aborts Dialogue
    DRAFT --> OUT_OF_STOCK: Insufficient Inventory in Katalog_Kopi
    OUT_OF_STOCK --> DRAFT: User Selects Alternative Varietal

    DRAFT --> PENDING_PAYMENT: Stock Confirmed\nAtomic Soft Stock Decrement\nAllocate Unique Code (10..99)\nGenerate Dynamic QRIS\nArm 30-Minute Expiry Daemon

    state PENDING_PAYMENT {
        [*] --> Awaiting_Airpay_Settlement
        Awaiting_Airpay_Settlement --> Payment_Matched: Inbound Settlement Matches\namount_paid == total_tagihan_idr
        Awaiting_Airpay_Settlement --> Timer_Expired: Expiry Daemon Fired\nElapsed Time > 30 Minutes
        Awaiting_Airpay_Settlement --> Manual_Abort: Customer Cancels Order
    }

    PENDING_PAYMENT --> PAID: Payment Confirmed by Airpay\nLog waktu_dibayar & shopee_ref_id\nTrigger PDF Worker & SMTP
    PENDING_PAYMENT --> EXPIRED: Timer Elapsed (30-Min TTL)\nAtomic Stock Rollback (+kg)\nNotify Telegram of Expiry
    PENDING_PAYMENT --> CANCELLED: Order Aborted\nAtomic Stock Rollback (+kg)

    PAID --> DELIVERED: Roastery Staff Dispatches Package\nPhysical Fulfillment Completed
    DELIVERED --> [*]: Transaction Finalized
    EXPIRED --> [*]: Order Purged from Active Memory
    CANCELLED --> [*]: Order Purged from Active Memory
```

---

## State Transition Invariants

| From State | To State | Trigger Condition | System Side Effects & Action |
| :--- | :--- | :--- | :--- |
| `DRAFT` | `PENDING_PAYMENT` | Mandatory slots resolved; `stok_tersedia_kg >= order_kg`. | Atomic soft reservation in `Katalog_Kopi`; collision-aware 2-digit unique code allocation; dynamic QRIS image sent via Telegram. |
| `PENDING_PAYMENT` | `PAID` | Settlement webhook received; `amount_paid == total_tagihan_idr`. | Mutate order state to `PAID` in `Pesanan_B2B`; trigger serverless PDF invoice rendering; dispatch document via Telegram & SMTP. |
| `PENDING_PAYMENT` | `EXPIRED` | 30-minute background schedule fires; order remains unpaid. | Atomic rollback of reserved kg back to `stok_tersedia_kg`; mutate status to `EXPIRED`; notify user via Telegram. |
| `PENDING_PAYMENT` | `CANCELLED` | Customer emits explicit cancel callback before settlement. | Immediate inventory rollback; mutate status to `CANCELLED`; purge active memory state. |
