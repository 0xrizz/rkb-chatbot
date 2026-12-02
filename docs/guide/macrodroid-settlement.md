# Panduan Setup MacroDroid — RKB Settlement Matching (`WF-04`)

Dokumen ini menjelaskan konfigurasi MacroDroid di Android untuk meneruskan notifikasi pembayaran QRIS masuk ke workflow `WF-04` (`workflows/wf04-settlement.json`) secara idempoten dan efisien.

## 1. Kontrak Endpoint Penerima (`WF-04`)

- **Method & URL (Pre-Production)**: `POST https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching`
- **Headers Wajib**:
  - `Content-Type: application/json`
  - `X-Settlement-Secret: <nilai SETTLEMENT_SECRET dari .env.preprod>`
- **Body JSON**:
  ```json
  {
    "settlement_ref_id": "112177516730348905",
    "amount_paid": 123,
    "sender_domain": "macrodroid"
  }
  ```
  - `settlement_ref_id`: String (`1..128` karakter). Diambil dari nomor transaksi pada notifikasi untuk menjaga idempotensi di Redis/Google Sheets.
  - `amount_paid`: Integer positif (**tanpa tanda kutip** dan tanpa pemisah ribuan `.` atau `,`).
  - `sender_domain`: String non-kosong (`"macrodroid"`).
  - `received_at_epoch`: Tidak perlu dikirim; `WF-04` otomatis mengisi epoch detik saat request diterima.

## 2. Contoh Artifact Notifikasi Nyata

Dari hasil uji `Write to File` di MacroDroid dengan skema:
`{not_title}_{not_ticker}_{notification}_{not_sub_text}_{not_text_lines}_{not_text_big}_{not_action_names}_{not_timestamp}_{not_id}`

Contoh output:
```text
Pembayaran sebesar Rp123 diterima_Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905._Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905.___Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905.__1796213111465_916781521
```

Field yang dipakai:
- `{notification}`: `Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905.`
- `{not_timestamp}`: `1796213111465` (epoch milidetik, untuk fallback)
- `{not_id}`: `916781521` (ID notifikasi Android, untuk fallback)

## 3. Persiapan Local Variables di MacroDroid

Buat 4 **Local Variables** pada macro baru Anda:

| Nama Variabel | Tipe | Fungsi |
| :--- | :--- | :--- |
| `nominal` | String | Menampung nominal bersih (`123`, `150321`) |
| `tx_ref` | String | Menampung ID transaksi (`112177516730348905`) atau fallback |
| `http_status` | Integer | Menampung HTTP status code dari `WF-04` |
| `http_body` | String | Menampung response body untuk log error |

## 4. Konfigurasi Trigger

1. **Triggers → Device Events → Notification Received**
2. **Select Application(s)**: Pilih **1 aplikasi merchant/e-wallet** yang menerima notifikasi QRIS masuk.
3. **Text Content**: Pilih **Contains** (atau **Matches (Regex)**) dan isi:
   - `Pembayaran sebesar Rp` (atau Regex: `Pembayaran sebesar Rp.*pada transaksi`)
4. **Constraints** *(opsional)*: Kosongkan agar notifikasi tetap diproses baik saat layar mati maupun aktif.

## 5. Urutan Actions (Step-by-Step)

### Langkah 1 — Ekstrak Nominal (`nominal`)
- **Text Manipulation → Extract Text**
- **Source text**: `{notification}`
- **Text to match (Regex)**: `Rp\s*([0-9.,]+)`
- **Extract option**: **Group 1**
- **Save to variable**: `nominal`

### Langkah 2 — Hapus Pemisah Ribuan (`nominal`)
- **Text Manipulation → Replace All**
- **Source text**: `{lv=nominal}`
- **Text to match (Regex)**: `[.,]`
- **Replace with**: *(kosongkan)*
- **Save to variable**: `nominal`

### Langkah 3 — Ekstrak ID Transaksi (`tx_ref`)
- **Text Manipulation → Extract Text**
- **Source text**: `{notification}`
- **Text to match (Regex)**: `pada transaksi (\d+)`
- **Extract option**: **Group 1**
- **Save to variable**: `tx_ref`

### Langkah 4 — Fallback `tx_ref` Jika Kosong
- **Conditions / Loops → If Condition**:
  - Kondisi: Local Variable `tx_ref` `=` *(kosong)*
  - **Set Variable**: `tx_ref` = `md-{not_timestamp}-{not_id}`
- **End If**

### Langkah 5 — Kirim HTTP Request ke `WF-04` (+ Retry 1x & Log Error)
- **If Condition**: Local Variable `nominal` `!=` *(kosong)*
  1. **Connectivity → HTTP Request** (Percobaan 1):
     - **Request Method**: `POST`
     - **URL**: `https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching`
     - **Headers**:
       - `Content-Type` : `application/json`
       - `X-Settlement-Secret` : `<nilai SETTLEMENT_SECRET dari .env.preprod>`
     - **Content Body** (`application/json`):
       ```json
       {
         "settlement_ref_id": "{lv=tx_ref}",
         "amount_paid": {lv=nominal},
         "sender_domain": "macrodroid"
       }
       ```
       *(Penting: `{lv=nominal}` ditulis **tanpa tanda kutip** agar terkirim sebagai integer JSON).*
     - **Save HTTP response code to**: `http_status`
     - **Save HTTP response in string variable**: `http_body`
  2. **If Condition**: `http_status` `!=` `200`
     - **MacroDroid Specific → Wait Before Next Action**: `3 seconds`
     - **HTTP Request** *(ulangi konfigurasi HTTP Request yang sama ke `http_status` dan `http_body`)*
     - **If Condition**: `http_status` `!=` `200`
       - **Files → Write to File** (Append ke `/Download/rkb-macrodroid-errors.log`):
         ```text
         {year}-{month_digit}-{dayofmonth} {hour}:{minute}:{second} | status={lv=http_status} | ref={lv=tx_ref} | nominal={lv=nominal} | body={lv=http_body}
         ```
       - **Notification → Display Notification**:
         - Title: `RKB Settlement Gagal ({lv=http_status})`
         - Text: `Ref {lv=tx_ref} | Rp{lv=nominal}`
     - **End If**
  - **End If**
- **End If**

## 6. Catatan Mengenai File `.macro`

Struktur internal `.macro` (serialisasi objek Java MacroDroid seperti `m_actionList`, `m_triggerList`, dan `m_applicationNameList`) bergantung pada versi aplikasi MacroDroid dan package name aplikasi di perangkat masing-masing. Karena itu, menyusun macro langsung lewat urutan UI di Bagian 3–5 jauh lebih aman dari error kompatibilitas import, lalu Anda dapat mengekspor hasilnya dari aplikasi MacroDroid sebagai backup `.macro` perangkat Anda sendiri.

## 7. Uji Simulasi dari Terminal (`curl`)

Setelah `WF-04` diaktifkan di `n8n`, Anda dapat menguji kontrak payload yang sama dari terminal sebelum menguji dari HP:

```bash
SECRET=$(grep '^SETTLEMENT_SECRET=' .env.preprod | cut -d= -f2-)
curl -i -X POST "https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching" \
  -H "Content-Type: application/json" \
  -H "X-Settlement-Secret: ${SECRET}" \
  -d '{"settlement_ref_id":"112177516730348905","amount_paid":123,"sender_domain":"macrodroid"}'
```
