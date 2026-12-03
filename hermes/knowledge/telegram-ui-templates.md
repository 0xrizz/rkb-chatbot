---
title: Telegram UI Template RKB Roastery
type: template
domain: rkb-roastery
updated: "2026-12-04"
---

# Telegram UI Template RKB Roastery

Panduan resmi **Telegram UI Template** HTML (`<b>`, `<i>`, `<code>`) dan tombol `rkb_ux` `microCta` dengan pilihan kemasan kanonik `100g`, `200g`, dan `1kg` untuk konsultasi kopi Argopuro. Dilarang memakai tag Markdown (`**`, `_`, `` ` ``) atau tier non-kanonik.

## 1. Kartu Katalog Varian (Catalog Card)

Gunakan format HTML ringkas berikut saat menampilkan daftar atau sorotan varian dari `rkb_lookup_catalog`:

```html
<b>☕ {{NAMA_VARIAN}}</b> (<code>{{SKU}}</code>)
<i>{{PROCESS}} • {{ELEVATION}} mdpl</i>
Karakter rasa: {{TASTING_NOTES}}
Pilihan kemasan: <code>100g</code> | <code>200g</code> | <code>1kg</code>
```

Pola `rkb_ux` `microCta` untuk kartu katalog:

```json
{
  "editInPlace": false,
  "microCta": [
    { "label": "Detail {{NAMA_SINGKAT}}", "callback_data": "detail:RKB-ARG-CIKAS" },
    { "label": "Pesan 100g", "callback_data": "order:RKB-ARG-CIKAS:100g" },
    { "label": "Pesan 200g", "callback_data": "order:RKB-ARG-CIKAS:200g" },
    { "label": "Pesan 1kg", "callback_data": "order:RKB-ARG-CIKAS:1kg" }
  ]
}
```

## 2. Detail Varian & Profil Cangkir (Variant Detail)

Gunakan blok HTML berikut saat pelanggan menanyakan profil rasa, pascapanen, atau kecocokan metode seduh untuk satu SKU:

```html
<b>🌿 {{NAMA_VARIAN}}</b> — <code>{{SKU}}</code>
<b>Asal:</b> Pegunungan Argopuro Lereng Selatan
<b>Proses:</b> <i>{{PROCESS}}</i>
<b>Profil Rasa:</b> {{TASTING_NOTES}}
<b>Rekomendasi Seduh:</b> <code>V60</code> / <code>Tubruk</code>
```

Pola `rkb_ux` `microCta` untuk detail varian (tombol pesan kanonik `100g`, `200g`, `1kg` dan panduan seduh):

```json
{
  "editInPlace": true,
  "microCta": [
    { "label": "Cara Seduh", "callback_data": "brew:RKB-ARG-HONEY" },
    { "label": "Pesan 100g", "callback_data": "order:RKB-ARG-HONEY:100g" },
    { "label": "Pesan 200g", "callback_data": "order:RKB-ARG-HONEY:200g" },
    { "label": "Pesan 1kg", "callback_data": "order:RKB-ARG-HONEY:1kg" }
  ]
}
```

## 3. Panduan Seduh (Brew Guide)

Gunakan format HTML terstruktur untuk langkah penyeduhan manual (`V60`, `Tubruk`, `Espresso`, `Cold Brew`):

```html
<b>🫖 Panduan Seduh {{METODE}} — {{NAMA_VARIAN}}</b>
• <b>Gilingan:</b> <code>{{GRIND_SIZE}}</code>
• <b>Rasio:</b> <code>{{RATIO}}</code>
• <b>Suhu Air:</b> <code>{{WATER_TEMP}}</code>
<i>Tips:</i> {{BREW_TIP}}
```

Pola `rkb_ux` `microCta` setelah panduan seduh:

```json
{
  "editInPlace": false,
  "microCta": [
    { "label": "Lihat Detail Varian", "callback_data": "detail:RKB-ARG-FWASH" },
    { "label": "Pesan 200g", "callback_data": "order:RKB-ARG-FWASH:200g" },
    { "label": "Pesan 1kg", "callback_data": "order:RKB-ARG-FWASH:1kg" }
  ]
}
```

## 4. Aturan Ketat `microCta` & Kemasan Kanonik

- Panjang `label` maksimal `40` karakter dan `callback_data` maksimal `64` byte UTF-8.
- Aksi `callback_data` hanya mengizinkan `order:<ALLOWED_SKU>:<100g|200g|1kg>`, `detail:<ALLOWED_SKU>`, dan `brew:<ALLOWED_SKU>`.
- Pilihan kemasan pada tombol `order:` hanya boleh `100g`, `200g`, atau `1kg`.
- Setiap angka ketersediaan dan tarif wajib diambil langsung dari `rkb_lookup_catalog` saat runtime, tidak pernah ditulis statis di templat.
