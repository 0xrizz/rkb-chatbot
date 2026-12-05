# RKB Roastery Domain Glossary

This glossary defines the ubiquitous language for the Rumah Kopi Banjarsengon (RKB Roastery) conversational chatbot ecosystem. Systems engineers, autonomous agents, and domain experts must use these exact terms across specifications, issue tickets, source code identifiers, and database schemas to eliminate semantic drift.

## Terroir Advisory and Catalog (`TerroirAdvisoryCatalog`)

**Pegunungan Argopuro Lereng Selatan (*Java Rengganis*)**:  
The geographic coffee-growing terroir in northern Jember Regency (elevation 1,100 to 1,400 meters above sea level for Arabica; 600 to 800 meters for Robusta and Liberica) characterized by volcanic andisols and cool night drafts from the Yang Plateau.  
_Avoid_: Argopuro Utara, Gunung Ijen, generic East Java coffee.

**Artaloka Jember (*Amerta Sangkhara Loka*)**:  
The in-house experimental post-harvest research division of RKB Roastery. It enforces selective harvesting ($\ge 95\%$ red ripe cherries, $\ge 19^\circ\text{ Brix}$), zero-defect water floatation, and logged anaerobic batch fermentations.  
_Avoid_: External processing lab, third-party wet mill.

**Self-Induced Anaerobic Fermentation (SIAF)**:  
A signature processing protocol where whole cherries or pulped beans ferment in airtight stainless steel or HDPE tanks with one-way valves for 72 to 120 hours until pH drops to 3.8 to 4.2.  
_Avoid_: Wet fermentation, standard wash, aerated fermentation.

**Tapai Moka Fermentation**:  
An indigenous solid-state fermentation protocol inoculating cherry mucilage with traditional cassava tapai cultures (*Saccharomyces cerevisiae* and *Amylomyces rouxii*) to produce warm fermented sweetness and cocoa notes without unpalatable acetic acidity.  
_Avoid_: Yeast experiment, vinegar wash, fruit inoculation.

**Micro-Lot**:  
A single-origin coffee batch traceable to a specific smallholder farmer community cluster on Mount Argopuro (Batuampar, Tunjungangin, Nonggilap, Sumberkembang, or Slakek).  
_Avoid_: Commodity bulk lot, blend base, commercial grade.

**Three-Layer Terroir Defense**:  
An architectural security and domain guardrail enforcing zero sales of external non-Argopuro beans across three computational boundaries: regex pre-hook interceptor, system prompt invariant, and Pydantic tool schema gating.  
_Avoid_: Single prompt filter, post-response filter.

**Mandatory Redirection**:  
An automated conversational protocol that politely declines requests for out-of-region coffees (such as Gayo or Toraja) and redirects the customer toward an Argopuro sensory equivalent.  
_Avoid_: Abrupt refusal, silent ignore, apologetic decline.

**Cupping Score**:  
A standardized Specialty Coffee Association (SCA) numerical score from 0.0 to 100.0 evaluating fragrance, flavor, aftertaste, acidity, body, balance, and sweetness.  
_Avoid_: Star rating, internal grade.

**Brix Degree**:  
A refractometric measurement of soluble sugar content in coffee cherry fruit pulp at harvest time.  
_Avoid_: Sweetness index, sugar rating.

## Commercial and Order Lifecycle (`OrderLifecycle`)

**Order Draft**:  
An ephemeral collection of customer purchasing preferences maintained in Tier 1 storage (`SessionDB` and Redis) during natural language dialogue.  
_Avoid_: Pending order, cart, uncommitted transaction.

**Mandatory Slot Tuple ($\mathcal{S}$)**:  
The four required attributes for a valid order: packaging format, calibrated grind size, quantity, and validated delivery address.  
_Avoid_: Order parameters, shopping details.

**Grinding Irreversibility Advisory**:  
A mandatory conversational gate requiring customer confirmation of their brewing device before finalizing an order for ground coffee (`brewing_method_confirmed = true`).  
_Avoid_: Grind warning, milling disclaimer.

**Zero-Write Ephemeral Buffering**:  
The architectural invariant protecting Google Sheets from API write quota exhaustion (60 writes per minute) by buffering conversational turns in Tier 1 storage and writing to Google Sheets strictly once upon final checkout.  
_Avoid_: Direct database logging, chat turn persistence.

**Supervised Two-Tier State**:  
The architectural separation dividing conversational negotiation (Tier 1: `INIT`, `FAQ_CONSULT`, `DRAFT`) from the authoritative financial ledger (Tier 2: `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`).  
_Avoid_: Single-tier database state, distributed agent state.

**Redlock Distributed Mutex**:  
An in-memory distributed locking protocol in Redis 7.2 acquiring resource-scoped mutexes (`lock:inventory:{sku}` and `lock:order:{order_id}`) to prevent overselling and checkout race conditions.  
_Avoid_: Optimistic database lock, table lock.

**4-Step 30-Minute Expiry Rollback**:  
A deterministic background routine running every 60 seconds that identifies expired `PENDING_PAYMENT` orders, marks them `EXPIRED`, restores stock to Redis and Google Sheets, releases the unique nominal code, and sends a Telegram re-order prompt.  
_Avoid_: Lazy timeout cleanup, manual cancellation.

**Order Reservation**:  
An authoritative commercial order record created in Google Sheets `Pesanan_B2B` with status `PENDING_PAYMENT` and a 30-minute expiration window.  
_Avoid_: Booking, invoice draft, cart checkout.

## Concurrency, Financial, and Settlement (`SettlementReconciliation`)

**Unique Code Disambiguation ($k$)**:  
A 2-digit integer ($10 \le k \le 99$, dynamically escalating to $100 \le k \le 999$) added to an order subtotal to distinguish concurrent payments of identical amounts on flat merchant QRIS accounts.  
_Avoid_: Transaction fee, merchant surcharge, random salt.

**Dynamic QRIS**:  
An EMVCo Merchant-Presented Mode (MPM) QR code generated at checkout by mutating Tag 01 to dynamic (`12`), injecting Tag 54 with the exact payable nominal, and recalculating Tag 63 CRC16-CCITT.  
_Avoid_: Static QRIS, printed QR, payment link.

**Settlement Ingestion Webhook (`WF-04` & Deferred EOD Worker)**:  
The settlement reconciliation pathway in `WF-04` that receives real-time Shopee Partner payment notifications forwarded by MacroDroid Android POS (with `ADMIN_CHAT_ID` manual fallback per `ADR-0002`), while keeping the Cloudflare Workers `email-ingest` MIME parser as a deferred EOD audit channel.  
_Avoid_: Email scraper, IMAP poller.

**Silent Drop Policy**:  
The security rule requiring unmatched or expired payment notifications to be recorded in audit logs without mutating order states or sending user alerts.  
_Avoid_: Payment error bounce, customer exception dialog.

**Nominal Reconciliation**:  
The deterministic matching algorithm comparing inbound settlement amounts against active `PENDING_PAYMENT` orders within the 30-minute payment window.  
_Avoid_: Fuzzy matching, approximate settlement.

## Invoicing and Delivery (`DocumentFulfillment`)

**Serverless PDF Invoice**:  
A commercial receipt compiled on Cloudflare Workers using `pdf-lib` in under 200 milliseconds to avoid headless browser memory consumption on the host VPS.  
_Avoid_: HTML screenshot, Puppeteer PDF, headless print.

**Multi-Channel Dispatch**:  
The simultaneous delivery of finalized invoices via Telegram `sendDocument` and transactional SMTP email with verified SPF, DKIM, and DMARC alignments.  
_Avoid_: Single-channel alert, raw download URL.
