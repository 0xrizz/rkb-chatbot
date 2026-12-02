# Pre-Production Full Integration Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mengintegrasikan dan memverifikasi seluruh komponen Pre-Production (`rkb-chatbot`: Cloudflare Workers, Cloudflare Tunnel, `n8n` `WF-01`–`WF-06`, `hermes`, `redis`, Google Sheets staging, Telegram Bot, dan endpoint MacroDroid `WF-04`) hingga siap untuk live review tanpa mengubah kode aplikasi.

**Architecture:** `cloudflared` mengekspos `rkb-n8n-preprod` ke `https://staging.rkb-chatbot-hobby.my.id`. `n8n` berkomunikasi dengan `hermes` dan `redis` di jaringan internal `rkb_internal`, serta memanggil `qris-staging.rkb-chatbot-hobby.my.id` dan `pdf-staging.rkb-chatbot-hobby.my.id` melalui egress setelah aturan Bypass Cloudflare Access aktif.

**Tech Stack:** Docker Compose (`docker-compose.preprod.yml`), `n8n` v`3.4.2` CLI, Cloudflare Workers & Zero Trust Access, Redis 7.2, Python FastAPI (`hermes`), Telegram Bot API, MacroDroid (`WF-04`).

**Spec:** [GRILL-preprod-integration.md](file:///home/rizz/.gemini/antigravity/brain/cb319a18-cc4f-4f0d-a2d6-2ba815109cbf/GRILL-preprod-integration.md)

## Global Constraints

- Dilarang mengubah file sumber `workers/**`, `hermes/**`, `workflows/**`, atau `scripts/**` di luar `ExecutionLease`.
- Dilarang mencetak nilai rahasia (`.env.preprod`, `/run/secrets/google-sa.json`) ke output terminal atau log.
- `rkb-email-ingest-worker`, Cloudflare Email Routing, dan VPS Production (`bot.rkb-chatbot-hobby.my.id`) berada di luar cakupan rencana ini.
- Akun owner UI `n8n` dibuat pengguna secara manual saat membuka browser nanti; seluruh setup credential dan workflow dijalankan via `n8n` CLI.

## Review Focus

- `qris-staging` / `pdf-staging` masih mengembalikan `302` ke `cloudflareaccess.com` -> `n8n` gagal memanggil Worker; verifikasi status HTTP non-302 pada Task 1.
- ID credential `googleApi` di `n8n` tidak sama persis dengan `rkb-google-sheets-sa` -> `WF-03`/`WF-04`/`WF-06` gagal otentikasi Sheets; verifikasi ID saat import di Task 2.
- `WF02_INTAKE_WORKFLOW_ID`, `WF04_SETTLEMENT_WORKFLOW_ID`, `WF05_DELIVERY_WORKFLOW_ID` kosong saat `n8n` start -> `WF-01`/`WF-02` gagal memanggil sub-workflow; verifikasi env di container setelah restart pada Task 2.
- Webhook Telegram terpasang ke URL lama atau tanpa `secret_token` -> `WF-01` menolak request `401`/`403`; verifikasi `getWebhookInfo` pada Task 3.
- `WF-04` mengembalikan `404` untuk MacroDroid karena workflow belum dipublikasikan (`active: true`) -> verifikasi `POST /webhook/settlement-matching` mengembalikan `200` pada Task 4.

---

### Task 1: Bypass Cloudflare Access untuk Workers Staging

**Files:**
- None (konfigurasi remote Cloudflare Zero Trust Access via MCP atau Dashboard)

**Interfaces:**
- Consumes: `cloudflare_cloudflare` MCP (`execute`)
- Produces: Akses HTTP langsung (tanpa `302` Access login) ke `https://qris-staging.rkb-chatbot-hobby.my.id` dan `https://pdf-staging.rkb-chatbot-hobby.my.id`

- [ ] **Step 1: Periksa dan tambahkan aturan Bypass pada `qris-staging.rkb-chatbot-hobby.my.id` & `pdf-staging.rkb-chatbot-hobby.my.id`**

Gunakan `cloudflare_cloudflare` MCP (`search` / `execute`) untuk mengecek aplikasi Access `All Workers` (`43f4a60b-4f31-4e79-90a8-4dca00b5cf89`) atau membuat policy/app Bypass untuk kedua hostname staging. Jika API MCP tidak memiliki izin mutasi Access, minta pengguna menambahkan Bypass di Cloudflare Zero Trust Dashboard lalu lanjut ke Step 2.

- [ ] **Step 2: Verifikasi tidak ada lagi redirect `302` ke `cloudflareaccess.com`**

Run:
```bash
curl -sI https://qris-staging.rkb-chatbot-hobby.my.id/ | head -n 5
curl -sI https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate | head -n 5
```
Expected: Status HTTP bukan `302` ke `tiny-bonus-5ddf.cloudflareaccess.com` (misal `401`, `404`, atau `405` langsung dari Worker).

---

### Task 2: Setup Credential Google Sheets & Import/Aktivasi `WF-01`–`WF-06` di `n8n`

**Files:**
- Modify: `.env.preprod` (tambahkan `WF02_INTAKE_WORKFLOW_ID`, `WF04_SETTLEMENT_WORKFLOW_ID`, `WF05_DELIVERY_WORKFLOW_ID`)

**Interfaces:**
- Consumes: `workflows/wf01-ingress.json`..`workflows/wf06-expiry-rollback.json`, `/run/secrets/google-sa.json` di container `rkb-n8n-preprod`
- Produces: Credential `rkb-google-sheets-sa` aktif, 6 workflow aktif di `rkb-n8n-preprod`, 3 env `WF0X_*_WORKFLOW_ID` terisi di `.env.preprod`

- [ ] **Step 1: Import credential `RKB Google Sheets SA` (`id: rkb-google-sheets-sa`) ke `n8n`**

Di dalam container `rkb-n8n-preprod` (tanpa mencetak secret ke stdout), buat `/tmp/rkb-creds.json` dari `/run/secrets/google-sa.json` dengan format credential `googleApi` (`id: "rkb-google-sheets-sa"`, `name: "RKB Google Sheets SA"`), jalankan `n8n import:credentials --input=/tmp/rkb-creds.json`, lalu hapus `/tmp/rkb-creds.json`.

- [ ] **Step 2: Copy dan import `wf01`–`wf06` via `n8n` CLI**

Run:
```bash
docker cp workflows/. rkb-n8n-preprod:/tmp/rkb-workflows/
docker exec rkb-n8n-preprod sh -c 'rm -f /tmp/rkb-workflows/package.json && n8n import:workflow --separate --input=/tmp/rkb-workflows/ && rm -rf /tmp/rkb-workflows'
```
Expected: 6 workflow ter-import tanpa error.

- [ ] **Step 3: Ambil ID `WF-02`, `WF-04`, `WF-05` dan tulis ke `.env.preprod`**

Jalankan `docker exec rkb-n8n-preprod n8n export:workflow --all --output=/tmp/wf-export.json` lalu ekstrak mapping `name -> id` untuk `WF-02`, `WF-04`, `WF-05` (dan hapus `/tmp/wf-export.json`). Tulis `WF02_INTAKE_WORKFLOW_ID`, `WF04_SETTLEMENT_WORKFLOW_ID`, dan `WF05_DELIVERY_WORKFLOW_ID` ke `.env.preprod`.

- [ ] **Step 4: Restart `rkb-n8n-preprod` dan publikasikan seluruh workflow**

Run:
```bash
docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d n8n
docker exec rkb-n8n-preprod n8n publish:workflow --all || docker exec rkb-n8n-preprod n8n update:workflow --all --active=true
```
Expected: `rkb-n8n-preprod` sehat dan seluruh 6 workflow berstatus aktif.

---

### Task 3: Registrasi Webhook Bot Telegram Staging

**Files:**
- None (mutasi remote ke Telegram Bot API)

**Interfaces:**
- Consumes: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `N8N_WEBHOOK_URL` dari `.env.preprod`
- Produces: Webhook Telegram aktif menuju `https://staging.rkb-chatbot-hobby.my.id/webhook/telegram-rkb`

- [ ] **Step 1: Panggil Telegram `setWebhook` dan verifikasi dengan `getWebhookInfo`**

Jalankan script Python (tanpa mencetak token) untuk memanggil `POST https://api.telegram.org/bot<TOKEN>/setWebhook` dengan `url: "https://staging.rkb-chatbot-hobby.my.id/webhook/telegram-rkb"` dan `secret_token: <TELEGRAM_WEBHOOK_SECRET>`, lalu cek `getWebhookInfo`.
Expected: `ok: true`, `result.url` menunjuk ke `https://staging.rkb-chatbot-hobby.my.id/webhook/telegram-rkb`, dan `pending_update_count` / `last_error_message` bersih.

---

### Task 4: Smoke Test End-to-End Integrasi Pre-Production

**Files:**
- None (verifikasi runtime)

**Interfaces:**
- Consumes: Stack aktif dari Task 1–3
- Produces: Bukti integrasi live di semua jalur utama

- [ ] **Step 1: Uji Worker `qris-staging` & `pdf-staging` dengan secret valid**

Kirim request uji terautentikasi ke `https://qris-staging.rkb-chatbot-hobby.my.id/` dan `https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate` menggunakan secret dari `.env.preprod` (tanpa mencetak secret).
Expected: Keduanya merespons `200` (QRIS menghasilkan string dinamis, PDF menghasilkan bytes `%PDF-`).

- [ ] **Step 2: Uji `hermes` & konektivitas internal `rkb_internal`**

Run:
```bash
docker exec rkb-hermes-preprod python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8642/health').status)"
```
Expected: Status `200`.

- [ ] **Step 3: Uji endpoint MacroDroid `WF-04` (`/webhook/settlement-matching`)**

Kirim `POST https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching` dengan header `X-Settlement-Secret` dan payload uji aman `{ "settlement_ref_id": "smoke-test-001", "amount_paid": 1, "sender_domain": "macrodroid.local" }`.
Expected: HTTP `200` dengan `code: "RKB_SETTLEMENT_SILENT_DROP"` (membuktikan webhook `WF-04` aktif, secret lolos, dan Lua CAS Redis berjalan tanpa mengubah pesanan nyata).
