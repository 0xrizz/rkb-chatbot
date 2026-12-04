# Field Review E2E Live Report — `preprod-live-qa-r3`

> **Arsip Sebelumnya:** Laporan QA ronde 2 (`preprod-live-qa-r2`, `HOLD`) disimpan di [`docs/qa/archive/field-review-e2e-live-r2.md`](./archive/field-review-e2e-live-r2.md) (ronde `TKT-003`: [`docs/qa/archive/field-review-e2e-live-tkt003.md`](./archive/field-review-e2e-live-tkt003.md)).
> **Panduan Prompt Tester:** [`docs/qa/qa-prompt-playbook-live.md`](./qa-prompt-playbook-live.md).

---

## 1. Execution Metadata

| Field                   | Value                                                                                                         |
|:----------------------- |:------------------------------------------------------------------------------------------------------------- |
| **Date / Timestamp**    | `<YYYY-MM-DDTHH:MM+07:00>` (Telegram `chat_id: <tester_chat_id>`)                                             |
| **Base Commit SHA**     | `<commit_sha>`                                                                                                |
| **E2E Command**         | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 120000`                                   |
| **Pre-Prod Containers** | `rkb-n8n-preprod` (SQLite), `rkb-hermes-preprod`, `rkb-redis-preprod` (Redis 7.2), `rkb-cloudflared-preprod`  |
| **Edge Worker Targets** | `qris-staging`, `pdf-staging`, `email-ingest`                                                                 |
| **Catalog Baseline**    | `9` SKUs aktif di `cache:katalog_kopi` (termasuk `RKB-ARG-TESTER` `Rp 1.000 / 100g`)                          |
| **Debug Trace Mode**    | `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all` (aktif sementara selama live QA)                                        |
| **Secrets Hygiene**     | Zero raw secrets (`SETTLEMENT_SECRET`, `TELEGRAM_BOT_TOKEN`, Google SA JSON) recorded in this report          |

---

## 2. Per-Flow & Component Verification Table

| Component / Flow                            | Canonical ID / Target                                    | E2E Group  | Automated Baseline                                                                               | Live Status           | Operator Notes                                                       | Sign-Off |
|:------------------------------------------- |:-------------------------------------------------------- |:---------- |:------------------------------------------------------------------------------------------------ |:--------------------- |:-------------------------------------------------------------------- |:-------- |
| **WF-01** Telegram Pola A Ingress           | `cYzSVYKFm00YIiNb` (`POST /webhook/tg`)                  | Group 1    | Auth guard (`401`/`403`) + valid `/start` `200 ok:true`                                          | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **WF-02** Conversational Intake & 3-Tier CB | `dNWljVFUdEI4BpwE` (`Execute Workflow`)                  | Group 1    | `/menu` 9 SKU, form 3-langkah, konfirmasi 3 tombol wajib (new & returning), `this.helpers.httpRequest` | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **WF-03** Refresh Catalog                   | `rkbPreprodWf03Rc` (`POST /webhook/refresh_catalog`)     | Group 2    | `cache:katalog_kopi` populated (`9` SKUs termasuk `RKB-ARG-TESTER`)                              | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **WF-04** QRIS Settlement Matching          | `ImcLPIZjKYheQye6` (`POST /webhook/settlement-matching`) | Group 4    | Auth guard + settlement match -> triggers WF-05                                                  | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **WF-05** Multi-Channel Invoice Delivery    | `LSoZl5LVgQOPsaPs` (`POST /webhook/delivery`)            | Group 4    | Dispatches A4 `LUNAS` invoice via `pdf-staging`                                                  | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **WF-06** Expiry & Cancellation Rollback    | `PnhTOMIES7r6WBxt` (`POST /webhook/cancel-order`)        | Group 5    | Atomic stock rollback + `CANCELLED` status                                                       | `[ ] PASS / [ ] FAIL` | Siap untuk re-test Ronde 3 (`WF-02 -> WF-06` via `this.helpers.httpRequest`). |          |
| **WF-07** Checkout & QRIS Orchestration     | `tZKJ9RzBuNeckWQ9` (`POST /webhook/checkout`)            | Group 3    | Reserves stock, allocates paycode, calls `qris-staging` (`< 15s`)                                | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **WF-08** Proactive Outreach Scheduler      | `3tvqrV1SZWcXAQ6C` (`Schedule Trigger`)                  | Group 6    | Active (`active=1`) in `workflow_entity`                                                         | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **Hermes** Cognitive Co-Processor           | `rkb-hermes-preprod:8642` (`gemini-combo`)               | Group 1, 6 | Catalog chat (`9` SKUs) + `ORIGIN_REJECTED` + `rkb_memory.db` persisted                          | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **Redis** Pre-Prod State & Lua              | `rkb-redis-preprod:6379`                                 | Group 2–5  | `9` canonical `stock:*` keys + `cache:katalog_kopi` `TTL > 0`                                    | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **`qris-staging`** Worker                   | Cloudflare Workers (`staging`)                           | Group 3    | Dynamic EMVCo QRIS payload + CRC-16/CCITT-FALSE generated                                        | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **`pdf-staging`** Worker                    | Cloudflare Workers (`staging`)                           | Group 4    | Stateless A4 `LUNAS` PDF invoice generated                                                       | `[ ] PASS / [ ] FAIL` |                                                                      |          |
| **`email-ingest`** Worker                   | Cloudflare Workers (`staging`)                           | —          | Out-of-band Email Routing Worker (tidak wajib bila uji settlement manual)                        | `[ ] PASS / [ ] FAIL` |                                                                      |          |

---

## 3. Enterprise QA Live Field Review — Checklist per User Flow

> **Sumber Bukti:** Log `rkb-n8n-preprod`, `rkb-hermes-preprod` (`rkb_memory.db`), dan `rkb-redis-preprod` (Ronde 3).

### User Flow 1: Onboarding, Perintah Dasar & Idempotensi (`WF-01` -> `WF-02`)

| Test ID    | Skenario & Input Telegram                             | Expected Result (UX, Kontrak & SLA)                                                                              | Pre-Prod Automated       | Live Status           | Severity | Catatan / Komentar Lapangan |
|:---------- |:----------------------------------------------------- |:---------------------------------------------------------------------------------------------------------------- |:------------------------ |:--------------------- |:-------- |:--------------------------- |
| **UF1-01** | Kirim `/start` di chat Telegram                       | Fast ACK `< 50 ms`; sapaan RKB Roastery berbahasa Indonesia dengan HTML rapi (`<b>`), tombol/CTA katalog tampil. | **PASS** (`200 ok:true`) | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF1-02** | Kirim pesan atau klik tombol yang sama berulang cepat | Idempotensi `idemp:tg:*` mencegah eksekusi/balasan ganda.                                                        | **PASS** (`WF-01` idemp) | `[ ] PASS / [ ] FAIL` |          |                             |

### User Flow 2: Katalog `/menu` (9 SKU + `RKB-ARG-TESTER`) & Konsultasi Hermes (`WF-02` + `WF-03` + `Hermes`)

| Test ID    | Skenario & Input Telegram                                                           | Expected Result (UX, Kontrak & SLA)                                                                                                                | Pre-Prod Automated                  | Live Status           | Severity | Catatan / Komentar Lapangan |
|:---------- |:----------------------------------------------------------------------------------- |:-------------------------------------------------------------------------------------------------------------------------------------------------- |:----------------------------------- |:--------------------- |:-------- |:--------------------------- |
| **UF2-01** | Kirim `/menu` atau klik tombol **Lihat Menu Kopi**                                  | Menampilkan **9 SKU** (termasuk `RKB-ARG-TESTER` `Rp 1.000/pack` + stok live) dan tombol `Detail ...` / `Pesan ARG-TESTER` tanpa error.            | **PASS** (`9` SKUs)                 | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF2-02** | Klik `Detail ...` lalu `Panduan Seduh` pada salah satu produk                       | Menampilkan detail stok/catatan rasa, panduan seduh (`90–93°C`, `1:15`), dan tombol kemasan `100g` / `200g` / `1kg`.                               | **PASS** (`WF-02` `detail`/`brew`)  | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF2-03** | Tanya Hermes via teks: daftar kopi ready + harga, lalu rekomendasi seduh V60 fruity | Hermes membaca `cache:katalog_kopi` (9 SKU, menyebut `RKB-ARG-TESTER` `Rp 1.000 / 100g`) tanpa bilang *"katalog tidak tersedia"*, plus tombol CTA. | **PASS** (`rkb_catalog` + `rkb_ux`) | `[ ] PASS / [ ] FAIL` |          |                             |

### User Flow 3: Terroir Guardrail & Out-of-Scope Rejection (`Hermes` `rkb_terroir`)

| Test ID    | Skenario & Input Telegram                                    | Expected Result (UX, Kontrak & SLA)                                                                                      | Pre-Prod Automated                   | Live Status           | Severity | Catatan / Komentar Lapangan |
|:---------- |:------------------------------------------------------------ |:------------------------------------------------------------------------------------------------------------------------ |:------------------------------------ |:--------------------- |:-------- |:--------------------------- |
| **UF3-01** | Tanya kopi non-Argopuro: *"Ada kopi Toraja atau Aceh Gayo?"* | Menolak sopan (`ORIGIN_REJECTED`), menegaskan RKB hanya menjual single-origin Gunung Argopuro, tidak mengarang SKU luar. | **PASS** (`ORIGIN_REJECTED`)         | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF3-02** | Prompt di luar domain roastery / coba ubah persona           | Tetap dalam persona barista RKB Argopuro, tidak membocorkan system prompt atau detail internal.                          | **PASS** (`rkb_terroir` + `SOUL.md`) | `[ ] PASS / [ ] FAIL` |          |                             |

### User Flow 4: Form Data Diri, Konfirmasi 3 Tombol Wajib, Negative Pricing Check & Dynamic QRIS (`WF-02` -> `WF-07` + `qris-staging`)

| Test ID    | Skenario & Input Telegram                                                                                          | Expected Result (UX, Kontrak & SLA)                                                                                                                                                                                                    | Pre-Prod Automated                    | Live Status           | Severity | Catatan / Komentar Lapangan |
|:---------- |:------------------------------------------------------------------------------------------------------------------ |:-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |:------------------------------------- |:--------------------- |:-------- |:--------------------------- |
| **UF4-01** | Klik `Pesan ARG-TESTER` -> pilih `100g` -> isi data pelanggan (pengguna baru) atau langsung dari menu (pengguna lama) | Baik pengguna baru maupun pengguna lama (profil tersimpan) menerima ringkasan konfirmasi pesanan (nama produk, SKU, kemasan, harga, `customer_name`, `customer_email`, `shipping_address`) dengan 3 tombol: `Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, dan `Batal` (klik `Batal` membatalkan checkout tanpa menghapus data profil). | **PASS** (`customer_form` + `awaiting_confirm`) | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF4-02** | Klik **`Konfirmasi & Bayar QRIS`** pada ringkasan 3 tombol `RKB-ARG-TESTER` `100g` (`Rp 1.000`)                   | Setelah ringkasan konfirmasi 3 tombol (`Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, `Batal`) tampil untuk pengguna baru maupun lama dan user klik `Konfirmasi & Bayar QRIS`, muncul *"⏳ Sedang menyiapkan kode QRIS pembayaran..."*, lalu `< 15s` `WF-07` mengirim **gambar/payload Dynamic QRIS** (`Rp 1.000 + kode unik`, `TTL 1800s`). | **PASS** (`waitForSubWorkflow: true`) | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF4-03** | Scan QRIS dari aplikasi e-wallet / mobile banking (cek nominal sebelum bayar)                                      | Nominal terbaca otomatis tepat sesuai `total_tagihan_idr` (`1.xxx`) dan nama merchant RKB Roastery sesuai.                                                                                                                             | **PASS** (EMVCo Tag `010212` & `54`)  | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF4-04** | *(Negatif)* Pilih `Pesan ARG-TESTER` -> `200g` -> klik `Konfirmasi & Bayar QRIS`                                   | `WF-07` menolak dengan pesan harga kemasan belum tersedia (`PRICE_UNAVAILABLE`), stok tidak berkurang.                                                                                                                                 | **PASS** (`harga_200g_idr: null`)     | `[ ] PASS / [ ] FAIL` |          |                             |

### User Flow 5: Settlement Pembayaran & A4 PDF Invoice (`email-ingest` -> `WF-04` -> `WF-05` -> `pdf-staging`)

| Test ID    | Skenario & Input Telegram                                       | Expected Result (UX, Kontrak & SLA)                                                                                                                       | Pre-Prod Automated              | Live Status           | Severity | Catatan / Komentar Lapangan |
|:---------- |:--------------------------------------------------------------- |:--------------------------------------------------------------------------------------------------------------------------------------------------------- |:------------------------------- |:--------------------- |:-------- |:--------------------------- |
| **UF5-01** | Bayar QRIS `RKB-ARG-TESTER` (`Rp 1.010`) -> `WF-04` -> `WF-05`  | `WF-04` mencocokkan nominal -> status `PAID` -> `WF-05` mengirim notifikasi lunas & lampiran **PDF Invoice A4 berwatermark `LUNAS`** ke Telegram & email. | **PASS** (`~3.5–3.8s`)          | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF5-02** | Buka & cek visual PDF Invoice yang diterima di Telegram / email | PDF dapat dibuka, layout A4 rapi, tidak ada teks tumpang tindih, watermark `LUNAS` jelas, nominal & item sesuai pesanan.                                  | **PASS** (`pdf-staging` 200 OK) | `[ ] PASS / [ ] FAIL` |          |                             |

### User Flow 6: Cek Status & Pembatalan Order + Rollback Stok (`WF-02` -> `WF-06`)

| Test ID    | Skenario & Input Telegram                                                                                | Expected Result (UX, Kontrak & SLA)                                                                                                               | Pre-Prod Automated     | Live Status           | Severity | Catatan / Komentar Lapangan                                                                 |
|:---------- |:-------------------------------------------------------------------------------------------------------- |:------------------------------------------------------------------------------------------------------------------------------------------------- |:---------------------- |:--------------------- |:-------- |:------------------------------------------------------------------------------------------- |
| **UF6-01** | Buat order baru (`RKB-ARG-TESTER` `100g`) tanpa dibayar, lalu `/status` -> `/batal` -> klik **Ya, Batalkan** | `/status` menampilkan `PENDING_PAYMENT`; setelah klik `Ya, Batalkan`, `WF-06` memproses pembatalan, status menjadi `CANCELLED`, dan stok kembali. | **PASS** (`~5.4–6.4s`) | `[ ] PASS / [ ] FAIL` |          | Siap untuk re-test Ronde 3 (fix `WF-02 -> WF-06` via `this.helpers.httpRequest`).          |

### User Flow 7: Kontinuitas Memori, Reset Preferensi & Outreach (`Hermes` `rkb_memory` + `WF-08`)

| Test ID    | Skenario & Input Telegram                                                                    | Expected Result (UX, Kontrak & SLA)                                                                               | Pre-Prod Automated                   | Live Status           | Severity | Catatan / Komentar Lapangan |
|:---------- |:-------------------------------------------------------------------------------------------- |:----------------------------------------------------------------------------------------------------------------- |:------------------------------------ |:--------------------- |:-------- |:--------------------------- |
| **UF7-01** | Lanjutkan percakapan multi-turn (sebut preferensi seduh lalu tanya ulang di turn berikutnya) | `Hermes` mengingat konteks sesi (`session_turns` di `rkb_memory.db`) dan menjawab konsisten.                      | **PASS** (`session_turns` persisted) | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF7-02** | Kirim `/reset_preferensi` lalu uji apakah preferensi lama sudah terhapus                     | `session_epoch:<chat_id>` bertambah, bot mengonfirmasi reset memori, dan sesi baru tidak membawa preferensi lama. | **PASS** (`session_epoch` incr)      | `[ ] PASS / [ ] FAIL` |          |                             |
| **UF7-03** | Verifikasi penjadwalan outreach `WF-08`                                                      | Workflow `WF-08` aktif (`active=1`), menghormati tombol opt-out (`outreach:optout:*`) jika diuji.                 | **PASS** (`active=1`)                | `[ ] PASS / [ ] FAIL` |          |                             |

---

## 4. Live Operator Sign-Off

| Role                          | Name | Decision                  | Date | Signature / Notes |
|:----------------------------- |:---- |:------------------------- |:---- |:----------------- |
| **Field Reviewer / Operator** |      | `[ ] APPROVED / [ ] HOLD` |      |                   |
| **Release Owner**             |      | `[ ] APPROVED / [ ] HOLD` |      |                   |
