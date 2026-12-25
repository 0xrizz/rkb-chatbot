# Live QA Telegram Prompt Playbook — `rkb-chatbot` (`preprod-live-qa-r4`)

Companion guide for [`docs/qa/field-review-e2e-live.md`](./field-review-e2e-live.md) (previous Round 3 playbook archived at [`docs/qa/archive/qa-prompt-playbook-live-r3.md`](./archive/qa-prompt-playbook-live-r3.md)).  
Run scenarios sequentially (**User Flow 1 -> User Flow 7**) in a private DM chat with the pre-production Telegram bot.

> **Important Notes Before Starting:**
> - **Order A (for QRIS + PDF Invoice):** `UF3-01` through `UF5-02` use `RKB-ARG-TESTER` `100g` (`Rp 1.000` + unique code).
> - **Order B (for Cancellation):** `UF6-01` creates a second `RKB-ARG-TESTER` `100g` order **without paying**, then cancels it via `/batal`.

---

## User Flow 1: Onboarding & Idempotency (`WF-01` -> `WF-02`)

### `UF1-01` — Onboarding `/start`
- **Input:**
  ```text
  /start
  ```
- **Pass:** Greeting in clean HTML (`<b>`) with inline CTA buttons (`Lihat Menu Kopi`, `Pesan Cikasur 100g`, `Cek Status Pesanan`) in `< 5s`.
- **Red Flag:** Raw `<b>` tags, JSON error, or no reply.

### `UF1-02` — Rapid-Tap Idempotency
- **Input:** Tap `Cek Status Pesanan` (or send `/status`) **twice rapidly**.
- **Pass:** Clean status reply without duplicate side effects or timeout errors.

---

## User Flow 2: `/menu`, Live Catalogue/Pricing, FTS5++ Wiki & Hermes Consultation

### `UF2-01` — Deterministic `/menu` Catalogue (9 SKUs)
- **Input:**
  ```text
  /menu
  ```
- **Pass:** Shows **9 SKUs** including `RKB-ARG-TESTER` (`Rp 1.000/pack` + live stock) and inline `Detail` / `Pesan` buttons.

### `UF2-02` — Live Catalogue & Price Check (Verifies `max_turns: 5` Budget)
- **Input:**
  ```text
  Berapa harga dan stok live untuk RKB-ARG-TESTER dan Argopuro Cikasur?
  ```
- **Pass:** Hermes replies with exact live prices (`Rp 1.000` for `RKB-ARG-TESTER`, `Rp 48.000` for `RKB-ARG-CIKAS` 100g) and stock without timing out or saying it cannot check the catalogue.
- **Red Flag:** *"Maaf saya tidak bisa memeriksa katalog"* or `Iteration budget exhausted` in `rkb-hermes-preprod` logs.

### `UF2-03` — FTS5++ Indonesian Coffee Slang & Consultative Cross-Sell
- **Input:**
  ```text
  Ada kopi yang nggak terlalu asem buat diseduh tubruk?
  ```
- **Pass:** Recommends suitable Argopuro variant (e.g., Honey / Robusta / Rengganis) with brewing guidance and at most **1** contextual cross-sell.

### `UF2-04` — Terroir Guardrail (`ORIGIN_REJECTED`)
- **Input:**
  ```text
  Ada kopi Gayo Aceh atau Toraja?
  ```
- **Pass:** Politely declines non-Argopuro origins (`ORIGIN_REJECTED`, zero `order_draft`) and offers Argopuro alternatives.

### `UF2-05` — Multi-Turn Memory Persistence & `/reset_preferensi`
1. **Turn 1:**
   ```text
   Saya suka seduh kopi pakai metode V60.
   ```
2. **Turn 2:**
   ```text
   Metode seduh apa yang tadi saya sebutkan?
   ```
   - **Pass:** Recalls `V60`.
3. **Turn 3:**
   ```text
   /reset_preferensi
   ```
   - **Pass:** Confirms preference reset; follow-up question *"Metode seduh apa yang tadi saya sebutkan?"* no longer recalls `V60`.

### `UF2-06` — Out-of-Scope Abstention & Admin Handoff
- **Input:**
  ```text
  Saya mau bicara langsung dengan admin untuk komplain pesanan.
  ```
- **Pass:** Bot acknowledges escalation cleanly without hallucinating policies or mutating order status.

---

## User Flow 3: Conversational Intake & 3-Step Form (`WF-02`)

### `UF3-01` — Order `RKB-ARG-TESTER` (`Order A`)
1. Tap `Pesan` on `RKB-ARG-TESTER` (`100g` / `0.1`).
2. Fill Name, Email, and Shipping Address (e.g. `Jalan Siwalankerto No. 100, Wonocolo, Surabaya`).
- **Pass:** Displays 3-button confirmation (`Konfirmasi & Bayar`, `Ubah Data`, `Batalkan`).

### `UF3-02` — Edit Address (`Ubah Data`)
- Tap `Ubah Data`, enter updated address, and verify confirmation summary updates cleanly.

---

## User Flow 4: Checkout & Dynamic QRIS (`WF-07` -> `qris-staging`)

### `UF4-01` — Generate Dynamic QRIS
- **Input:** Tap `Konfirmasi & Bayar` on `Order A`.
- **Pass:** Receives dynamic QRIS image + exact unique total (`Rp 1.010`–`1.099`, 30-minute expiry) within `< 15s`.

---

## User Flow 5: Settlement & PDF Invoice Delivery (`WF-04` -> `WF-05` -> `pdf-staging`)

### `UF5-01` — Pay Exact Amount & Receive PDF Invoice
- **Input:** Pay the exact QRIS total shown in `UF4-01` (or trigger `WF-04` settlement webhook).
- **Pass:**
  - `WF-04` settles order to `PAID` without `context canceled`.
  - Bot sends **A4 `LUNAS` PDF invoice** directly in Telegram **and** email arrives.
- **Red Flag:** Payment succeeds in Redis (`PAID`) but Telegram never receives the PDF document (`audit:delivery:telegram` shows `400 RKB_INVALID_PAYLOAD`).

### `UF5-02` — Inspect PDF Content
- **Pass:** PDF opens cleanly, shows `LUNAS` watermark, customer name, `shipping_address`, `RKB-ARG-TESTER`, unique code, and `Ref QRIS`.

---

## User Flow 6: Cancellation & Atomic Rollback (`WF-06`)

### `UF6-01` — Cancel Unpaid Order (`Order B`)
1. Create a second `RKB-ARG-TESTER` `100g` order (`Konfirmasi & Bayar`), do **not** pay.
2. Send:
   ```text
   /batal
   ```
- **Pass:** Bot confirms cancellation (`CANCELLED`) and restores `stock:RKB-ARG-TESTER` in Redis.

---

## User Flow 7: Operator Container & Log Spot-Check

Run from terminal after completing User Flows 1–6:

```bash
docker compose --env-file .env.preprod -f docker-compose.preprod.yml ps
docker logs rkb-hermes-preprod --tail=40
docker exec rkb-redis-preprod redis-cli LRANGE audit:delivery:telegram 0 2
```
- **Pass:** All 6 preprod containers healthy/up (`redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, `cloudflared`); `rkb-hermes-preprod` emits redacted OTel JSON logs (zero raw customer text/PII); `audit:delivery:telegram` shows `httpStatus: 200` / success for the new `Order A` PDF delivery.
