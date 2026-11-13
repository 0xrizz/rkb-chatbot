# 05 - Datastore Entity-Relationship Model

**Specification Reference**: [RFC.md](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) Section 5.1  
**Target Enterprise**: RKB Roastery (Rumah Kopi Banjarsengon)  
**Renderer Compatibility**: Obsidian Pele / Mermaid Standard (`erDiagram`)  

---

## Datastore Architecture

The operational datastore resides in a structured Google Spreadsheet acting as the Single Source of Truth (SSOT). The architecture decouples inventory definitions from transaction records across two primary tabs: `Katalog_Kopi` and `Pesanan_B2B`.

An in-memory or append-only audit stream records edge settlement anomalies and idempotency collisions.

```mermaid
erDiagram
    KATALOG_KOPI ||--o{ PESANAN_B2B : "fulfilled_by"

    KATALOG_KOPI {
        string sku PK "Unique SKU, e.g., RKB-ARGO-TPM01"
        string nama_produk "Commercial name, e.g., Arabika Argopuro Tapai Moka"
        string proses_pasca_panen "Method: SIAF, Tapai Moka, Winey, Honey, Fullwash"
        decimal cupping_score "SCA cupping score (>= 83.5)"
        string tasting_notes "Sensory descriptors, comma-separated"
        int harga_100g_idr "Retail sample price in IDR"
        int harga_200g_idr "Standard pouch price in IDR"
        int harga_1kg_idr "Commercial wholesale price in IDR"
        decimal stok_tersedia_kg "Real-time inventory available in kilograms"
        boolean status_aktif "TRUE if visible to bot; FALSE if hidden"
    }

    PESANAN_B2B {
        string order_id PK "Unique Order ID, e.g., RKB-20261113-A1B2"
        string waktu_pesan "ISO-8601 timestamp of order initiation"
        string telegram_chat_id "Customer Telegram 64-bit identifier"
        string nama_pemesan "Customer full name"
        string nomor_kontak "Customer phone / WhatsApp number"
        string alamat_pengiriman "Destination shipping address"
        string customer_email "Optional email for transactional invoice delivery"
        string sku_dipesan FK "Foreign key referencing KATALOG_KOPI.sku"
        string opsi_kemasan "Packaging tier: 100g | 200g | 1kg"
        string opsi_gilingan "Grind size: Biji Utuh | Kasar | Sedang | Halus"
        int jumlah_unit "Quantity of packages ordered"
        decimal total_berat_kg "Total order weight in kg (for stock decrement)"
        int subtotal_idr "Base price before unique code injection"
        int kode_unik "2-digit integer [10..99] or 3-digit fallback"
        int total_tagihan_idr "Final payable amount: subtotal + kode_unik"
        string status_pesanan "Enum: DRAFT, PENDING_PAYMENT, PAID, CANCELLED, EXPIRED"
        string shopee_ref_id "Unique settlement transaction ID from Airpay"
        string waktu_dibayar "ISO-8601 timestamp of payment settlement"
        string waktu_kedaluwarsa "ISO-8601 timestamp when reservation expires (waktu_pesan + 30m)"
    }

    PESANAN_B2B ||--o| AUDIT_ANOMALI : "logs"

    AUDIT_ANOMALI {
        string log_id PK "Auto-generated UUID"
        string timestamp "ISO-8601 timestamp of event"
        int nominal_diterima "Settlement amount reported by Airpay"
        string shopee_ref_id "Raw reference ID from settlement email"
        string alasan_drop "Silent drop reason: EXPIRED_TTL | NOMINAL_MISMATCH | DUPLICATE"
    }
```

---

## Relational Constraints & Data Integrity

1. **Foreign Key Integrity**: Every row in `Pesanan_B2B` references a valid, active (`status_aktif == TRUE`) record in `Katalog_Kopi`.
2. **Inventory Invariant**: Transitioning an order to `PENDING_PAYMENT` requires $\text{stok\_tersedia\_kg} \ge \text{total\_berat\_kg}$.
3. **Unique Nominal Invariant**: No two concurrent orders with status `PENDING_PAYMENT` and identical `subtotal_idr` may share the same `kode_unik`.
4. **Permanent Mutation**: Once `status_pesanan` mutates to `PAID`, the record is locked against further automatic modifications.
