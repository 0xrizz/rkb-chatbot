# MacroDroid Setup Guide — RKB Settlement Matching (`WF-04`)

> [!NOTE]
> The examples below target **Pre-Production / Staging** (`staging.rkb-chatbot-hobby.my.id`, `.env.preprod`). For **Production**, use `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` with `SETTLEMENT_SECRET` from `.env.prod` (see [`production-deployment.md`](production-deployment.md) and [`rkb-qris-settlement.macro`](../specs/settlement-matching/artifacts/rkb-qris-settlement.macro)).

Configure MacroDroid on Android to forward Shopee Partner QRIS payment notifications to `WF-04` (`workflows/wf04-settlement.json`, 15 nodes) idempotently in real time per [`ADR-0002`](../adr/0002-macrodroid-realtime-settlement.md).

---

## 1. Receiver Endpoint Contract (`WF-04`)

- **Method & URL (Pre-Production):** `POST https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching`
- **Required Headers:**
  - `Content-Type: application/json`
  - `X-Settlement-Secret: <SETTLEMENT_SECRET value from .env.preprod>`
- **JSON Body:**
  ```json
  {
    "settlement_ref_id": "sp-112177516730348905",
    "amount_paid": 123,
    "sender_domain": "macrodroid.shopeepartner"
  }
  ```
  - `settlement_ref_id`: String (`1..128` chars) formatted as `sp-{trx_id}` from the notification transaction number to preserve Redis and Google Sheets idempotency (`idemp:settle:{refId}`).
  - `amount_paid`: Positive integer (**unquoted**, with no `.` or `,` thousand separators).
  - `sender_domain`: Non-empty string (`"macrodroid.shopeepartner"`).
  - `received_at_epoch`: Omit; `WF-04` populates Unix epoch seconds on arrival.
- **Response Behaviour (Fast-ACK):**
  - On a valid match (`PENDING_PAYMENT -> PAID`), `WF-04` returns `HTTP 200` in `< 2,000 ms` with `code === "RKB_SETTLEMENT_PAID"` before asynchronously updating `Pesanan_B2B` and invoking `WF-05`.
  - On an unmatched nominal, duplicate `settlement_ref_id`, or `EXPIRED` order, `WF-04` records a silent-drop audit log (`auto_refund: false`) and still returns `HTTP 200` (`RKB_SETTLEMENT_SILENT_DROP`) so MacroDroid does not retry endlessly.
  - On an invalid `X-Settlement-Secret`, `WF-04` returns `HTTP 401` (`RKB_SETTLEMENT_UNAUTHORIZED`).

---

## 2. Real Notification Artifact Example

From a `Write to File` test in MacroDroid using:
`{not_title}_{not_ticker}_{notification}_{not_sub_text}_{not_text_lines}_{not_text_big}_{not_action_names}_{not_timestamp}_{not_id}`

Sample output (Indonesian Shopee Partner push literal preserved verbatim):

```text
Pembayaran sebesar Rp123 diterima_Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905._Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905.___Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905.__1796213111465_916781521
```

Extracted fields:

- `{notification}`: `Pembayaran sebesar Rp123 telah diterima pada transaksi 112177516730348905.`
- `{not_timestamp}`: `1796213111465` (millisecond epoch, used for fallback)
- `{not_id}`: `916781521` (Android notification ID, used for fallback)

---

## 3. MacroDroid Local Variables

Create 4 **Local Variables** in your macro:

| Variable Name | Type | Purpose |
| :--- | :--- | :--- |
| `nominal` | String | Cleaned integer amount (`123`, `150321`) |
| `tx_ref` | String | Raw transaction ID (`112177516730348905`) or fallback ID |
| `http_status` | Integer | HTTP status code returned by `WF-04` |
| `http_body` | String | HTTP response body for error logging |

---

## 4. Trigger Configuration

1. **Triggers → Device Events → Notification Received**
2. **Select Application(s):** Choose the **Shopee Partner** merchant app.
3. **Text Content:** Choose **Contains** (or **Matches (Regex)**) and enter:
   - `Pembayaran sebesar Rp` (or Regex: `Pembayaran sebesar Rp.*pada transaksi`)
4. **Constraints** *(optional)*: Leave empty so notifications run with the screen on or off. Disable Android battery optimisation for both MacroDroid and Shopee Partner.

---

## 5. Step-by-Step Actions

### Step 1 — Extract Amount (`nominal`)
- **Text Manipulation → Extract Text**
- **Source text:** `{notification}`
- **Text to match (Regex):** `Rp\s*([0-9.,]+)`
- **Extract option:** **Group 1**
- **Save to variable:** `nominal`

### Step 2 — Strip Thousand Separators (`nominal`)
- **Text Manipulation → Replace All**
- **Source text:** `{lv=nominal}`
- **Text to match (Regex):** `[.,]`
- **Replace with:** *(leave empty)*
- **Save to variable:** `nominal`

### Step 3 — Extract Transaction ID (`tx_ref`)
- **Text Manipulation → Extract Text**
- **Source text:** `{notification}`
- **Text to match (Regex):** `pada transaksi (\d+)`
- **Extract option:** **Group 1**
- **Save to variable:** `tx_ref`

### Step 4 — Fallback `tx_ref` If Empty
- **Conditions / Loops → If Condition:**
  - Condition: Local Variable `tx_ref` `=` *(empty)*
  - **Set Variable:** `tx_ref` = `md-{not_timestamp}-{not_id}`
- **End If**

### Step 5 — Send HTTP Request to `WF-04` (+ 1x Retry & Error Log)
- **If Condition:** Local Variable `nominal` `!=` *(empty)*
  1. **Connectivity → HTTP Request** (Attempt 1):
     - **Request Method:** `POST`
     - **URL:** `https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching`
     - **Headers:**
       - `Content-Type`: `application/json`
       - `X-Settlement-Secret`: `<SETTLEMENT_SECRET value from .env.preprod>`
     - **Content Body** (`application/json`):
       ```json
       {
         "settlement_ref_id": "sp-{lv=tx_ref}",
         "amount_paid": {lv=nominal},
         "sender_domain": "macrodroid.shopeepartner"
       }
       ```
       *(Write `{lv=nominal}` **without quotes** so it serialises as a JSON integer.)*
     - **Save HTTP response code to:** `http_status`
     - **Save HTTP response in string variable:** `http_body`
  2. **If Condition:** `http_status` `!=` `200`
     - **MacroDroid Specific → Wait Before Next Action:** `3 seconds`
     - **HTTP Request** *(repeat the identical configuration saving to `http_status` and `http_body`)*
     - **If Condition:** `http_status` `!=` `200`
       - **Files → Write to File** (Append to `/Download/rkb-macrodroid-errors.log`):
         ```text
         {year}-{month_digit}-{dayofmonth} {hour}:{minute}:{second} | status={lv=http_status} | ref=sp-{lv=tx_ref} | nominal={lv=nominal} | body={lv=http_body}
         ```
       - **Notification → Display Notification:**
         - Title: `RKB Settlement Failed ({lv=http_status})`
         - Text: `Ref sp-{lv=tx_ref} | Rp{lv=nominal}`
     - **End If**
  - **End If**
- **End If**

---

## 6. Note on `.macro` Backup Files

Internal `.macro` serialisation (`m_actionList`, `m_triggerList`, `m_applicationNameList`) depends on the MacroDroid app version and device package names. Build the macro using Sections 3–5 to avoid import errors, then export a `.macro` backup directly from MacroDroid on your device.

---

## 7. Terminal Simulation (`curl`)

Once `WF-04` is active in `n8n`, test the exact payload contract from a terminal before testing on Android:

```bash
SECRET=$(grep '^SETTLEMENT_SECRET=' .env.preprod | cut -d= -f2-)
curl -i -X POST "https://staging.rkb-chatbot-hobby.my.id/webhook/settlement-matching" \
  -H "Content-Type: application/json" \
  -H "X-Settlement-Secret: ${SECRET}" \
  -d '{"settlement_ref_id":"sp-112177516730348905","amount_paid":123,"sender_domain":"macrodroid.shopeepartner"}'
```
