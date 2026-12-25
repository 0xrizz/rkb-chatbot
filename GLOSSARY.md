# RKB Roastery Domain Glossary

This glossary defines the ubiquitous language for the Rumah Kopi Banjarsengon (`rkb-chatbot`) ecosystem. Engineers, agents, and domain experts use these exact terms across specs, tickets, source code, and schemas to prevent semantic drift.

## Terroir Advisory and Catalogue (`TerroirAdvisoryCatalog`)

**Pegunungan Argopuro Lereng Selatan (*Java Rengganis*)**:  
The coffee-growing terroir in northern Jember Regency (1,100–1,400 m above sea level for Arabica; 600–800 m for Robusta and Liberica), characterised by volcanic andisols and cool night draughts from the Yang Plateau.  
_Lives in_: `docs/business-context/rkb-roastery.md`, `hermes/.hermes/SOUL.md`.  
_Avoid_: Argopuro Utara, Gunung Ijen, generic East Java coffee.

**Artaloka Jember (*Amerta Sangkhara Loka*)**:  
RKB Roastery's in-house experimental post-harvest research division. It enforces selective harvesting ($\ge 95\%$ red ripe cherries, $\ge 19^\circ\text{ Brix}$), zero-defect water floatation, and logged anaerobic batch fermentations.  
_Lives in_: `docs/business-context/rkb-roastery.md`, `hermes/knowledge/`.  
_Avoid_: External processing lab, third-party wet mill.

**Self-Induced Anaerobic Fermentation (SIAF)**:  
A processing protocol where whole cherries or pulped beans ferment in airtight stainless steel or HDPE tanks with one-way valves for 72 to 120 hours until pH drops to 3.8–4.2.  
_Lives in_: `hermes/knowledge/`.  
_Avoid_: Wet fermentation, standard wash, aerated fermentation.

**Tapai Moka Fermentation**:  
An indigenous solid-state fermentation protocol inoculating cherry mucilage with traditional cassava tapai cultures (*Saccharomyces cerevisiae* and *Amylomyces rouxii*) for warm sweetness and cocoa notes without harsh acetic acidity.  
_Lives in_: `hermes/knowledge/`.  
_Avoid_: Yeast experiment, vinegar wash, fruit inoculation.

**Micro-Lot**:  
A single-origin coffee batch traceable to a smallholder farmer cluster on Mount Argopuro (Batuampar, Tunjungangin, Nonggilap, Sumberkembang, or Slakek).  
_Lives in_: `hermes/knowledge/`, Google Sheets `Katalog_Kopi`.  
_Avoid_: Commodity bulk lot, blend base, commercial grade.

**Three-Layer Terroir Defence**:  
A security and domain guardrail blocking sales of non-Argopuro beans across three boundaries: a regex pre-hook interceptor, a system prompt invariant, and Pydantic tool schema gating.  
_Lives in_: `hermes/plugins/rkb_terroir/`, `hermes/.hermes/SOUL.md`.  
_Avoid_: Single prompt filter, post-response filter.

**Mandatory Redirection**:  
A conversational protocol that politely declines out-of-region coffees (such as Gayo or Toraja) and steers the customer towards an Argopuro sensory equivalent.  
_Lives in_: `hermes/.hermes/SOUL.md`, `hermes/plugins/rkb_terroir/`.  
_Avoid_: Abrupt refusal, silent ignore, apologetic decline.

**Cupping Score**:  
A standardised Specialty Coffee Association (SCA) score from 0.0 to 100.0 measuring fragrance, flavour, aftertaste, acidity, body, balance, and sweetness.  
_Lives in_: Google Sheets `Katalog_Kopi`, `hermes/knowledge/`.  
_Avoid_: Star rating, internal grade.

**Brix Degree**:  
A refractometric measurement of soluble sugar content in coffee cherry pulp at harvest time.  
_Lives in_: `docs/business-context/rkb-roastery.md`, `hermes/knowledge/`.  
_Avoid_: Sweetness index, sugar rating.

## Gateway, Intake, and Order Lifecycle (`OrderLifecycle`)

**`bot/` (`bot-telegram` Gateway `:3000`)**:  
The grammY + Bun Telegram ingress gateway (`services.bot`, `rkb-bot-preprod` / `rkb-bot-dev`) listening on `:3000` (`BOT_MODE=polling|webhook`, `POST /webhook/tg`, `GET /health`). It owns `idemp:tg:{update_id}` deduplication, centralised HTML templates, interactive callbacks, and routing to `hermes:8642` and `n8n:5678`.  
_Lives in_: `bot/src/`, `docs/specs/bot-telegram/spec.md`.  
_Avoid_: `conversational-intake`, n8n-only Telegram ingress.

**Order Draft**:  
An ephemeral collection of customer purchasing preferences buffered in Tier 1 storage (`draft:{chatId}` in Redis via `bot/` and `SessionDB` in `hermes/`) during natural-language dialogue.  
_Lives in_: `bot/src/redis.ts`, `hermes/plugins/rkb_memory/`.  
_Avoid_: Pending order, cart, uncommitted transaction.

**Mandatory Slot Tuple ($\mathcal{S}$)**:  
The four required attributes for a valid order: packaging format (`tier`), calibrated `grind_size`, quantity, and validated `shipping_address`.  
_Lives in_: `bot/src/templates.ts`, `workflows/wf02-intake.json`, `docs/specs/bot-telegram/spec.md`.  
_Avoid_: Order parameters, shopping details.

**`awaiting_grind`**:  
The first deterministic state in the `WF-02` and `bot/` intake flow (`awaiting_grind -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm`), prompting the customer to choose a grind size before entering contact details.  
_Lives in_: `workflows/wf02-intake.json`, `bot/src/bot.ts`, `docs/specs/bot-telegram/spec.md`.  
_Avoid_: Implicit default grind, post-checkout grind selection.

**`grind_size`**:  
The per-item grind selection (`"Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus"`) reset at the start of each new order and carried through `draft:{chatId}`, `order:{orderId}:meta`, `WF-07`, `WF-05`, and `rkb-pdf-worker` (`Giling: <grind_size>`).  
_Lives in_: `bot/src/templates.ts`, `workflows/wf07-checkout.json`, `workers/src/pdf/compile.ts`.  
_Avoid_: `Gilingan` label, global sticky grind preference.

**`brewing_method_confirmed` (Grinding Irreversibility Advisory)**:  
A boolean gate on `order_draft` / `draft:{chatId}` requiring customer confirmation of their brewing method (`brew_confirm:true`) before checkout proceeds for ground coffee (`Giling Kasar`, `Giling Sedang`, `Giling Halus`). `"Whole Bean"` bypasses this gate.  
_Lives in_: `bot/src/bot.ts`, `workflows/wf02-intake.json`, `docs/specs/bot-telegram/spec.md`.  
_Avoid_: Grind warning, milling disclaimer.

**`cb:state:hermes` (Hermes Circuit Breaker)**:  
The Redis circuit breaker (`cb:state:hermes`, `cb:failures:hermes`, `cb:probe:hermes`) protecting `POST http://hermes:8642/v1/chat/completions` (`HERMES_TIMEOUT_MS=90000` in Compose; `60000` fallback in `bot/src/config.ts`). When Hermes fails or times out repeatedly, it trips to a `/menu` fallback without blocking webhook acknowledgement, replacing the obsolete `GEMINI_API_KEY` `4s` fallback.  
_Lives in_: `bot/src/redis.ts`, `bot/src/clients.ts`, `docs/specs/bot-telegram/spec.md`.  
_Avoid_: Tier 2 Gemini Flash fallback, `GEMINI_API_KEY`.

**Zero-Write Ephemeral Buffering**:  
The architectural invariant protecting Google Sheets from API write quota exhaustion (60 writes per minute) by buffering conversational turns in Tier 1 storage and writing to Google Sheets once at checkout.  
_Lives in_: `docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md`.  
_Avoid_: Direct database logging, chat turn persistence.

**Supervised Two-Tier State**:  
The separation between conversational negotiation (Tier 1: `INIT`, `FAQ_CONSULT`, `DRAFT`) and the authoritative financial ledger (Tier 2: `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`).  
_Lives in_: `docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md`.  
_Avoid_: Single-tier database state, distributed agent state.

**Redlock Distributed Mutex**:  
An in-memory Redis 7.2 locking protocol acquiring resource-scoped mutexes (`lock:inventory:{sku}` and `lock:order:{order_id}`) to prevent overselling and checkout race conditions.  
_Lives in_: `scripts/lua/`, `workflows/wf07-checkout.json`.  
_Avoid_: Optimistic database lock, table lock.

**4-Step 30-Minute Expiry Rollback**:  
A deterministic background routine running every 60 seconds (`WF-06`) that finds expired `PENDING_PAYMENT` orders, marks them `EXPIRED`, restores stock to Redis and Google Sheets, releases the unique nominal code, and sends a Telegram re-order prompt.  
_Lives in_: `workflows/wf06-expiry-rollback.json`, `docs/specs/expiry-rollback/spec.md`.  
_Avoid_: Lazy timeout cleanup, manual cancellation.

**Order Reservation**:  
An authoritative commercial order record in Google Sheets `Pesanan_B2B` created with status `PENDING_PAYMENT` and a 30-minute payment window.  
_Lives in_: `workflows/wf07-checkout.json`.  
_Avoid_: Booking, invoice draft, cart checkout.

## Concurrency, Financial, and Settlement (`SettlementReconciliation`)

**Unique Code Disambiguation ($k$)**:  
A 2-digit integer ($10 \le k \le 99$, escalating to $100 \le k \le 999$) added to an order subtotal to distinguish concurrent payments of identical amounts on flat merchant QRIS accounts.  
_Lives in_: `scripts/lua/`, `docs/specs/unique-code-allocation/spec.md`.  
_Avoid_: Transaction fee, merchant surcharge, random salt.

**Dynamic QRIS**:  
An EMVCo Merchant-Presented Mode (MPM) QR code generated at checkout by mutating Tag 01 to dynamic (`12`), injecting Tag 54 with the exact payable nominal, and recalculating Tag 63 CRC16-CCITT.  
_Lives in_: `workers/src/qris/`, `docs/specs/dynamic-qris/spec.md`.  
_Avoid_: Static QRIS, printed QR, payment link.

**`WF-04` `Fast-ACK` (Settlement Ingestion Webhook)**:  
The parallel response branch in `workflows/wf04-settlement.json` that returns `HTTP 200` within `< 2,000 ms` once Redis CAS settles an order to `PAID`, while updating Google Sheets `Pesanan_B2B` and triggering `WF-05` asynchronously. Accepts real-time MacroDroid POS pushes (`sp-{trx_id}`), Cloudflare `email-ingest` audit events, and Telegram Admin `/settle` (`admin-{order_id}`).  
_Lives in_: `workflows/wf04-settlement.json`, `docs/specs/settlement-matching/spec.md`.  
_Avoid_: Email scraper, IMAP poller, blocking Sheets write before `200 OK`.

**Silent Drop Policy**:  
The security rule requiring unmatched, duplicate, or `EXPIRED` payment notifications to be logged for audit without mutating order state or alerting the customer.  
_Lives in_: `workflows/wf04-settlement.json`, `workers/src/email-ingest/handler.ts`.  
_Avoid_: Payment error bounce, customer exception dialogue.

**Nominal Reconciliation**:  
The deterministic matching algorithm comparing inbound settlement amounts against active `PENDING_PAYMENT` orders (`pending_nominal:{amountPaid}`) within the 30-minute payment window.  
_Lives in_: `workflows/wf04-settlement.json`, `docs/specs/settlement-matching/spec.md`.  
_Avoid_: Fuzzy matching, approximate settlement.

## Invoicing, Delivery, and Verification (`DocumentFulfillment` & Ops)

**Serverless PDF Invoice**:  
A print-ready A4 receipt compiled on Cloudflare Workers (`rkb-pdf-worker`) using `pdf-lib` in under 200 ms, including `shipping_address` and optional `items[].grind_size`, with zero headless browser overhead.  
_Lives in_: `workers/src/pdf/`, `docs/specs/pdf-compilation/spec.md`.  
_Avoid_: HTML screenshot, Puppeteer PDF, headless print.

**Multi-Channel Dispatch**:  
Simultaneous delivery of finalised invoices via Telegram `sendDocument` and transactional email via Resend HTTP API (`SMTP_API_URL=https://api.resend.com/emails`) with verified SPF, DKIM, and DMARC alignment.  
_Lives in_: `workflows/wf05-delivery.json`, `docs/specs/multi-channel-delivery/spec.md`.  
_Avoid_: Single-channel alert, raw download URL.

**`automated-qa-bot` (`QA_LIVE_RUN=1`)**:  
The automated live QA CLI harness driving `UF1`–`UF6` against `@stagingrkbchatbot` via a GramJS MTProto user client and Gmail (`gmail.readonly`), verifying `awaiting_grind`, dynamic QRIS checkout, `WF-04` settlement, dual-channel `%PDF-` delivery, and `/batal` rollback. Refuses live network calls unless `QA_LIVE_RUN=1` is set.  
_Lives in_: `scripts/qa-live/run-qa.ts`, `docs/specs/automated-qa-bot/spec.md`.  
_Avoid_: Manual-only Telegram QA sign-off.

**`eval-hermes` (`TECH-015`–`TECH-016`)**:  
The local-only evaluation and red-team harness (DeepEval `hermes/tests/evals/` and Promptfoo `tests/evals/promptfoo/`) verifying `hermes-nousresearch` with `DEEPEVAL_TELEMETRY_OPT_OUT=1` and `PROMPTFOO_DISABLE_TELEMETRY=1`.  
_Lives in_: `hermes/tests/evals/`, `tests/evals/promptfoo/`, `docs/specs/eval-hermes/spec.md`.  
_Avoid_: Cloud-hosted eval telemetry, treating LLM-judge scores as Tier 2 runtime gates.

**`scripts/preprod.sh`**:  
The pre-production Docker Compose runner (`up`, `rebuild`, `down`, `status`, `logs`, `shell`, `reset`), wrapped by `mise run preprod:{up,down,status,logs,rebuild}`. Runs strict preflight checks on `.env.preprod`, Google Service Account files, dev-stack conflicts, and host `9router` (`:20128`) before starting all 6 services (`redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, and `cloudflared`).  
_Lives in_: `scripts/preprod.sh`, `.mise.toml`, `docker-compose.preprod.yml`.  
_Avoid_: Raw `docker compose up` without preflight checks.
