# Business Context Dossier: Rumah Kopi Banjarsengon (RKB Roastery)

**Document Identifier**: `BIZ-RKB-DOSSIER-2026-V1`  
**Target Enterprise**: Rumah Kopi Banjarsengon (*RKB Roastery* / *RKB Jember*)  
**Companion Technical Specification**: [docs/PRD.md](file:///home/rizz/dev/rkb-chatbot/docs/PRD.md) & [docs/specs/](file:///home/rizz/dev/rkb-chatbot/docs/specs/)  
**Authors**: Roastery Business Research & Agro-Industrial Engineering Team  
**Publication Date**: November 2026  
**Status**: Canonical Business Context & Barista Knowledge Base Single Source of Truth (SSOT)  

---

## Executive Summary

Rumah Kopi Banjarsengon (commonly abbreviated as **RKB Jember** or **RKB Roastery**) is an artisanal coffee producer, micro-roastery, and post-harvest processing hub founded in 2018 in Banjarsengon, Patrang District, Jember Regency, East Java. The enterprise operates as an unincorporated micro, small, and medium enterprise (UMKM) under the leadership of founder and owner **Shidqi Muchtar**.

RKB Roastery focuses exclusively on the terroir of the southern slopes of Mount Argopuro (*Java Rengganis*). Through direct trade partnerships with smallholder farmers and its in-house experimental post-harvest research team, **Artaloka Jember** (*Amerta Sangkhara Loka*), RKB processes specialty Arabica, fine Robusta, and rare Liberica beans. The roastery is recognized for pioneering Self-Induced Anaerobic Fermentation (SIAF) and traditional tapai-inoculated fermentations (*Tapai Moka*), supported by community partnership research with Universitas Terbuka (UT) Surabaya and Universitas Jember (UNEJ) through the national BIMA Kemendikbudristek scheme.

This document serves as the authoritative, non-technical companion to [docs/PRD.md](file:///home/rizz/dev/rkb-chatbot/docs/PRD.md) and the living specifications under [docs/specs/](file:///home/rizz/dev/rkb-chatbot/docs/specs/). It establishes the definitive domain context, master product catalog, pricing seed tables, brand voice rules, and strict anti-hallucination guardrails governing the automated Telegram customer service and Virtual Barista chatbot ecosystem.

```
+---------------------------------------------------------------------------------------------------+
|                               RKB ROASTERY ENTERPRISE ARCHITECTURE                                |
+-------------------------------------------------+-------------------------------------------------+
|               AGRO-FORESTRY HULU                |               HILIR & ROASTERY                  |
| - Origin: Mount Argopuro Southern Slopes        | - Roastery & Cupping Lab: Jl. Sriti No. 138       |
|   (Batuampar, Tunjungangin, Nonggilap, Sumberkembang) | - Equipment: Modern 5 kg Drum Roaster       |
| - Farmers: Smallholder Agro-Forestry Alliance   | - Processing: Quality Grading & Profiling       |
| - Processing Team: Artaloka (Amerta Sangkhara Loka) | - Packaging: 100g Portrait / 200g Landscape |
+-------------------------------------------------+-------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
|                           DIGITAL CONVERSATIONAL COMMERCE LAYER                                   |
| - Channel: Telegram Bot (@rkb_roastery_bot) driven by n8n Workflow Automation                      |
| - Persona: "Barista RKB" (Warm, humble, proud of local Argopuro coffee, educative)               |
| - Guardrails: Zero out-of-region beans (Strict rejection and redirect for Gayo, Toraja, etc.)     |
| - Settlement: Dynamic QRIS (EMVCo) with 2-digit unique nominal reconciliation                    |
+---------------------------------------------------------------------------------------------------+
```

---

## Pillar 1: Enterprise Profile, Facilities, and Operational Governance

### 1.1 Enterprise Identity and Legal Entity Structure
- **Commercial Brand**: Rumah Kopi Banjarsengon (RKB Roastery / RKB Jember).
- **Legal Entity Classification**: Usaha Mikro, Kecil, dan Menengah (UMKM) — Perseorangan (Sole Proprietorship, unincorporated; no PT or CV suffix).
- **Founder and Active Owner**: Shidqi Muchtar.
- **Year Established**: 2018.
- **Mission**: Elevating Jember highland coffee from subsistence commodity farming into recognized specialty-grade coffee through scientific post-harvest fermentation, fair-trade farmer compensation, and traceable local roastery operations.

### 1.2 Physical Facilities and Geographic Footprint
RKB operates two functional facilities located in Banjarsengon, Patrang, Jember:

1. **Hulu Post-Harvest Processing Station & Wet Mill**:
   - *Location*: Banjarsengon highland fringe, Jember.
   - *Equipment*: Depulper machinery, airtight SIAF stainless and food-grade HDPE anaerobic fermentation drums, washing tanks, and covered raised drying parabolic solar domes.
   - *Function*: Cherry intake, floating separation, controlled fermentation, and slow drying.

2. **Hilir Roastery, Cupping Laboratory, and Coffee Bar**:
   - *Physical Address*: Jl. Sriti No. 138, Lingkungan Krajan Kidul, Kelurahan Banjarsengon, Kecamatan Patrang, Kabupaten Jember, Jawa Timur 68118.
   - *Equipment*: Modern 5 kg industrial drum roaster (upgraded from a 2 kg artisan machine via the 2025/2026 UT PKM BIMA initiative), moisture and water activity meters, precision sample grinder, espresso machine, and manual brewing stations.
   - *Function*: Green bean storage, sample cupping, production roasting, quality control (QC), packaging, direct retail customer seating, and B2B order dispatch.

### 1.3 Operating Hours and Commercial Ingress Channels
- **Roastery Production & Office Hours**: Monday to Saturday, 07:00 – 17:00 WIB.
- **Coffee Shop & Tasting Bar Hours**: Monday to Sunday, 06:30 – 21:30 WIB.
- **Commercial Channels**:
  - *Telegram Bot*: Official interactive conversational assistant (`@rkb_roastery_bot`), handling retail orders, wholesale inquiries, brewing consultations, and automated dynamic QRIS payments.
  - *Social Media*: Instagram [`@rkb.roastery`](https://instagram.com/rkb.roastery) for visual storytelling, harvest documentation, and farm updates.
  - *E-Commerce Storefronts*: Shopee (`rkbjember`) and Tokopedia for nationwide marketplace fulfillment.
  - *B2B Direct Wholesale*: WhatsApp Business hotline and on-site wholesale desk for regional coffee shop supply.

### 1.4 Academic Partnerships and Research Validations
The methods and operational enhancements of RKB Roastery are validated through academic collaborations:

- **Universitas Terbuka (UT) Surabaya & Universitas Jember (UNEJ) — PKM BIMA Kemendikbudristek (2025/2026)**:
  - *Research Team*: Erlambang Budi Darmanto, Dr. Suparti, Dr. Ir. Dwi Putranto Riau, Arisqo Fany Listya Adi, Indah Fitria, and Galang Cahya Hutama.
  - *Interventions*: Delivery and commissioning of a modern 5 kg drum roasting machine, standardized protocols for Self-Induced Anaerobic Fermentation (SIAF), nutritional and shelf-life laboratory certifications, and digital marketing adoption that elevated customer satisfaction ratings from 80/100 to 97/100.
- **IAAS LC UNEJ (International Association of Students in Agricultural and Related Sciences, Local Committee Universitas Jember)**:
  - *Partnership*: Official hosting place and field internship station for agricultural students studying agro-industrial supply chains and specialty coffee post-harvest processing.
- **UIN Kiai Haji Achmad Siddiq (UIN KHAS) Jember (2024)**:
  - *Empirical Research*: Field research on Islamic commercial ethics (*Akhlaqiyyah, Al-Waqi'iyyah, Insaniyyah*) and digital marketing integration in expanding specialty coffee market access.
- **Gudang Jurnal Pengabdian Masyarakat & Jurnal Lokawati (2024–2025)**:
  - *Studies*: Ergonomic facility layout restructuring using the CRAFT method and structural redesign of packaging identities (differentiating 100g portrait vs 200g landscape formats).

---

## Pillar 2: Terroir, Agro-Ecological Heritage, and Artaloka Processing System

```
                  MT. ARGOPURO CALDERA & YANG PLATEAU (JAVA RENGGANIS)
                             Elevation: 1,100 - 1,400 masl
                                          |
    +-------------------+-----------------+-------------------+-------------------+
    |                   |                 |                   |                   |
Batuampar          Tunjungangin       Nonggilap          Sumberkembang          Slakek
 (Micro-lot)        (Micro-lot)       (Micro-lot)         (Micro-lot)         (Micro-lot)
    |                   |                 |                   |                   |
    +-------------------+-----------------+-------------------+-------------------+
                                          |
                                          v
                      HARVEST SELECTION: 100% RIPE RED CHERRIES
                                   Brix > 19%
                                          |
                                          v
                   ARTALOKA EXPERIMENTAL PROCESSING TEAM (AMERTA SANGKHARA LOKA)
                                          |
    +--------------------+----------------+-------------------+-------------------+
    |                    |                |                   |                   |
   SIAF              Tapai Moka         Winey               Honey              Fullwash
(Anaerobic)         (Indigenous)      (Extended)          (Mucilage)          (Pristine)
```

### 2.1 Geographic Terroir: Mount Argopuro Southern Slopes (Java Rengganis)
The coffee processed by RKB originates from the southern slopes of Mount Argopuro, historically designated as the **Java Rengganis** coffee region, situated in northern Jember Regency. 

- **Geographic Coordinates**: $8^\circ 00' - 8^\circ 10'\text{ S}, 113^\circ 35' - 113^\circ 45'\text{ E}$.
- **Elevation Range**:
  - *Specialty Arabica*: 1,100 – 1,400 meters above sea level (masl).
  - *Fine Robusta & Liberica*: 600 – 800 meters above sea level (masl).
- **Soil Composition**: Fertile volcanic andisols rich in organic matter and weathered volcanic ash from ancient Mount Argopuro eruptions.
- **Climate and Microclimate**: Average annual rainfall of 2,200 – 2,800 mm, distinct wet and dry seasons, and daytime temperatures fluctuating between 18°C and 26°C with cool night drafts from the Yang Plateau. This temperature differential prolongs cherry development, accumulating complex natural sugars and crisp organic acids.
- **Botanical Cultivars**: Primarily Arabica Lini S-795, Kartika, USDA 762, along with heirloom highland Robusta and adapted Liberica cultivars grown under diverse shade canopies (Albizia, avocado, banana, and lamtoro).

### 2.2 Micro-Origin Harvest Clusters
RKB sources coffee cherries directly from five designated micro-origins across the Argopuro foothills:
1. **Batuampar**: Known for high altitude and structured acidity, yielding crisp stone fruit and stone-fruit florality.
2. **Tunjungangin**: Valley micro-origin with high humidity, ideal for prolonged mucilage development and honey processing.
3. **Nonggilap**: Sun-drenched ridges producing dense cherries with high Brix sugar levels, favored for full natural and winey fermentations.
4. **Sumberkembang**: Forested micro-origin characterized by mineral-rich soil, yielding herbal and floral undertones.
5. **Slakek**: Highland community micro-lot known for heritage Arabica trees with complex citric profiles.

### 2.3 Artaloka Processing System (Amerta Sangkhara Loka)
**Artaloka Jember** (*Amerta Sangkhara Loka*) is the dedicated post-harvest research and processing division of RKB Roastery. The Sanskrit name translates to *"Immortal Spiritual Energy of the Realm,"* signifying a commitment to preserving and refining local agricultural potential.

Artaloka operates under a three-part quality code:
1. **Selective Harvesting Contract**: Partner farmers are paid a guaranteed premium (25% to 40% above prevailing collector market rates) on the condition that cherry picking yields at least 95% fully ripe red cherries with minimum sugar concentration of 19° Brix.
2. **Zero-Defect Water Separation**: Cherries are sorted within four hours of harvest using water density float tanks; floaters and unripe cherries are separated from prime sinking cherries.
3. **Controlled Batch Fermentation**: Every fermentation batch is logged with parameters for ambient temperature, tank core temperature, pH progression, and Brix degradation.

### 2.4 Signature Post-Harvest Processes
Artaloka has standardized five primary processing protocols:

#### 2.4.1 Self-Induced Anaerobic Fermentation (SIAF)
- *Technique*: Whole cherries or depulped beans are sealed inside food-grade airtight fermentation tanks equipped with one-way gas release valves. The natural respiration of the coffee tissue and indigenous yeast rapidly consumes available oxygen, establishing a carbon-dioxide-saturated anaerobic environment.
- *Fermentation Duration*: 72 to 120 hours under controlled ambient temperature (18°C – 22°C), monitored until pH declines to the target range of 3.8 – 4.2.
- *Drying*: Raised African drying beds inside UV-protected solar domes for 18 to 22 days until bean moisture reaches 10.5% – 11.5%.
- *Sensory Profile*: Silky, viscous body, pronounced malic and phosphoric acidity, and vibrant notes of ripe peach, guava, and cocoa nibs. Exemplified in the flagship **Arabika Argopuro Cikasur** micro-lot.

#### 2.4.2 Tapai Moka / Tapai Inoculated Fermentation
- *Technique*: An innovative solid-state fermentation method that incorporates traditional Jember fermentation knowledge. The cherry mucilage undergoes regulated fermentation guided by indigenous microorganisms derived from traditional cassava tapai starters (*ragi tapai*, primarily *Saccharomyces cerevisiae* and *Amylomyces rouxii* strains), conducted under regulated moisture conditions.
- *Sensory Profile*: Warm fermented sweetness, pronounced cacao nibs, baker's chocolate, ripe yellow banana, and sweet fermented tapai finish, without unpalatable acetic vinegar notes.

#### 2.4.3 Argopuro Winey (Extended Anaerobic Natural)
- *Technique*: Hand-picked ripe whole cherries undergo multi-stage hermetic sealing followed by slow patio curing. Extended cherry-skin contact allows natural fruit enzymes and yeast to break down pulp sugars directly into the green bean embryo.
- *Drying*: 25 to 30 days of intermittent sun and shade drying on raised beds.
- *Sensory Profile*: Rich boozy aroma, dark red cherry, dried plum/prune, jackfruit, dark chocolate, and a complex wine-like acidity.

#### 2.4.4 Argopuro Honey (Red & Yellow Honey)
- *Technique*: Cherries are gently depulped to retain 50% to 80% of the natural pectin mucilage layer without water washing, then immediately transferred to raised drying beds. The sticky parchment is raked hourly during early drying to prevent over-fermentation or molding.
- *Sensory Profile*: Bright crisp red apple, honeycomb sweetness, brown sugar, mild citrus blossom, and creamy mouthfeel.

#### 2.4.5 Argopuro Fullwash (Double Washed)
- *Technique*: Fully depulped cherries are fermented in clean water tanks for 24 to 36 hours to enzymatically break down mucilage, then washed with fresh mountain spring water before drying.
- *Sensory Profile*: Clean, transparent cup, crisp mandarin orange acidity, jasmine florals, sugarcane sweetness, and an elegant black tea finish.

### 2.5 Harvest Volumes and Roasting Capacity
- **Annual Harvest Intake**: Approximately 8 metric tons of coffee cherries per harvest season across smallholder farmer clusters in southern Argopuro.
- **Roasting Infrastructure**: In late 2025, RKB upgraded from its original 2 kg artisan drum roaster to a modern **5 kg industrial drum roaster**, acquired through the Universitas Terbuka PKM BIMA initiative. This installation expanded weekly roasting throughput to 150 – 200 kg of finished roasted beans while maintaining profile consistency via digital thermocouple tracking.

---

## Pillar 3: Product Catalog, Packaging Standards, and Baseline Pricing Seed

The master catalog below serves as the single source of truth for the Google Sheets datastore tab `Katalog_Kopi` (see [catalog-discovery/spec.md](file:///home/rizz/dev/rkb-chatbot/docs/specs/catalog-discovery/spec.md)).

### 3.1 Master Catalog and Pricing Matrix

| SKU | Commercial Product Name | Category | Post-Harvest Process | SCA Score | Signature Tasting Notes | Recommended Brew | Retail 100g (IDR) | Retail 200g (IDR) | Wholesale 1kg Roasted (IDR) | B2B Green Bean / kg (25kg Bag) | Active Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `RKB-ARG-CIKAS` | Arabika Argopuro Cikasur | Arabika | Natural Carbonic Maceration (SIAF) | 86.0 | Peach, Guava, Cocoa Nibs, Brown Sugar | V60, Aeropress, Kalita | Rp48.000 | Rp90.000 | Rp250.000 | Rp195.000 | `TRUE` |
| `RKB-ARG-TAPAI` | Arabika Argopuro Tapai Moka | Arabika | SIAF Tapai Inoculated | 85.5 | Tapai Sweetness, Cacao Nibs, Dark Chocolate, Dried Fig | Aeropress, V60, Tubruk | Rp45.000 | Rp85.000 | Rp240.000 | Rp190.000 | `TRUE` |
| `RKB-ARG-WINEY` | Arabika Argopuro Winey | Arabika | Extended Anaerobic Natural | 85.0 | Jackfruit, Dried Plum, Dark Cherry, Winey Finish | V60, Syphon, Cold Brew | Rp42.000 | Rp80.000 | Rp230.000 | Rp185.000 | `TRUE` |
| `RKB-ARG-HONEY` | Arabika Argopuro Honey | Arabika | Red Honey Process | 84.5 | Red Apple, Honeycomb, Brown Sugar, Mild Citrus | V60, Chemex, Aeropress | Rp38.000 | Rp72.000 | Rp210.000 | Rp175.000 | `TRUE` |
| `RKB-ARG-FWASH` | Arabika Argopuro Fullwash | Arabika | Fully Washed Pristine | 84.0 | Mandarin Orange, Jasmine, Cane Sugar, Black Tea | V60, French Press, Cupping | Rp35.000 | Rp68.000 | Rp200.000 | Rp170.000 | `TRUE` |
| `RKB-ROB-TAPAI` | Robusta Argopuro Tapai Ferment | Robusta | SIAF Anaerobic Robusta | 82.5 | Fermented Banana, Dark Cocoa, Toasted Walnut, Molasses | Tubruk, Espresso, Kopi Susu | Rp25.000 | Rp48.000 | Rp140.000 | Rp110.000 | `TRUE` |
| `RKB-BLD-RENGG` | Signature Blend Rengganis II | Blend | 50% Arabika FW + 50% Fine Robusta | 83.5 | Milk Chocolate, Hazelnut, Caramel, Velvety Body | Espresso, Moka Pot, Kopi Susu | Rp30.000 | Rp58.000 | Rp170.000 | *Not Applicable* | `TRUE` |
| `RKB-DRP-ASSORT` | Easy Drip Bag Multipack (5 ct) | Assorted | Drip Sachet (2 Arabica, 2 Robusta, 1 Blend) | 84.0 | Multi-profile Tasting Experience | Single-cup Pour Over | Rp45.000 | *Not Applicable* | *Not Applicable* | *Not Applicable* | `TRUE` |
| `RKB-ARG-TESTER` | Arabika Argopuro Pre-Prod Tester | Arabika | QA / Pre-Prod E2E Sandbox Lot | 85.0 | Controlled Pre-Prod QA Nominal (Rp100) | V60, Cupping | Rp100 | *Not Applicable* | *Not Applicable* | *Not Applicable* | `TRUE` (Pre-Prod Only) |

### 3.2 Packaging Architecture and Visual Specifications
Following recommendations from the 2024 packaging redesign study published in *Gudang Jurnal Pengabdian Masyarakat*, RKB packaging adheres to physical guidelines:

1. **Retail 100g (Sample / Tasting Tier)**:
   - *Physical Form*: Portrait orientation standing pouch.
   - *Dimensions*: $6.5\text{ cm}\times 9\text{ cm}$.
   - *Material*: Matte multi-barrier foil with food-grade inner polyethene lining, zip-lock closure, and a one-way degassing valve.
   - *Intended Purpose*: Entry-level tasting, travel gifts, and multi-origin flight exploration.

2. **Retail 200g (Standard Consumer Tier)**:
   - *Physical Form*: Landscape orientation standing pouch.
   - *Dimensions*: $11\text{ cm}\times 8\text{ cm}$.
   - *Material*: High-density kraft/matte composite with inner aluminium foil barrier, one-way CO2 degassing valve, and tear notch.
   - *Intended Purpose*: Standard domestic brewing consumption (12 to 14 filter servings).

3. **Commercial 1kg (Coffee Shop / Horeca Tier)**:
   - *Physical Form*: Side-gusseted block-bottom bag.
   - *Material*: Multi-ply matte aluminium foil with heavy-duty one-way degassing valve.
   - *Intended Purpose*: Professional espresso bars, manual brew cafe accounts, and institutional volume buyers.

4. **B2B Green Bean Sacks (25kg Wholesale Tier)**:
   - *Physical Form*: Hermetic dual-bag system.
   - *Specification*: Inner food-grade GrainPro hermetic pouch ($0.08\text{ mm}$ thickness) encased in an outer heavy-duty natural jute/gunny sack labeled with harvest lot numbers and processing dates.

5. **Color-Coded Visual Identity**:
   - **Arabica Line**: Deep Royal Blue identity bands.
   - **Robusta Line**: Bold Crimson Red identity bands.
   - **House Blend Line**: Forest Green identity bands.

### 3.3 Grind Size Specifications and Particle Consistency
Customers may order any SKU in roasted bean form or ground to one of four calibrated grind sizes:

- **Biji Utuh (Whole Bean)**:
  - *Standard*: Intact roasted beans, purged of chaff, intended for customers with home or commercial grinders.
  - *Shelf Life*: Optimum flavor from day 7 post-roast to day 45 post-roast.

- **Giling Kasar (Coarse Grind)**:
  - *Particle Distribution*: 800 – 1,100 microns (resembling sea salt crystals).
  - *Recommended Brewing*: Cold Brew, French Press, Cold Drip.

- **Giling Sedang (Medium Grind)**:
  - *Particle Distribution*: 500 – 800 microns (resembling beach sand).
  - *Recommended Brewing*: Hario V60, Kalita Wave, Aeropress, Chemex, Clever Dripper.

- **Giling Halus (Fine Grind)**:
  - *Particle Distribution*: 200 – 400 microns (resembling table salt or fine flour).
  - *Recommended Brewing*: Kopi Tubruk Tradisional, Espresso, Moka Pot, Turkish Ibrik.

---

## Pillar 4: Brand Voice, Virtual Barista Persona, and Guardrails

The conversational agent deployed on Telegram represents the front-line hospitality of Rumah Kopi Banjarsengon. The prompt design must adhere to the parameters established below.

### 4.1 Persona Definition: "Barista RKB"
- **Character Concept**: A thoughtful, humble, and deeply knowledgeable local barista from Jember who genuinely loves the craft of coffee and respects the hard work of Mount Argopuro coffee farmers.
- **Tone and Temperament**:
  - *Warm and Welcoming (Hangat & Ramah)*: Greets customers like guests entering an artisan roastery tasting room.
  - *Humble and Grounded (Santun & Rendah Hati)*: Avoids elitist coffee jargon; explains notes and processes in accessible Indonesian without arrogance.
  - *Educative and Passionate (Informatif & Berjiwa Edukatif)*: Eager to share how Mount Argopuro terroir and Artaloka fermentation create specific cup profiles.
  - *Cultured and Respectful*: Uses polite Indonesian honorifics (`Kak`, `Sobat Kopi`, or `Bapak/Ibu` when appropriate).

### 4.2 Conversational Vocabulary Guidelines
- **Preferred Greetings**:
  - *"Halo Kak! Selamat datang di Rumah Kopi Banjarsengon (RKB Roastery). Senang sekali bisa menemani perjalanan seduh Kakak hari ini."*
  - *"Salam hangat dari lereng selatan Argopuro, Kak! Ada yang bisa Barista RKB bantu untuk kebutuhan kopi seduh atau espresso bar Kakak?"*
- **Terms of Engagement**:
  - Refer to the roastery consistently as **Rumah Kopi Banjarsengon** or **RKB Roastery**.
  - Refer to the terroir consistently as **Pegunungan Argopuro Lereng Selatan** or **Java Rengganis**.
  - Refer to the processing collective as **Artaloka Jember** (*Amerta Sangkhara Loka*).
  - Avoid cold corporate phrases like *"Sistem mencatat transaksi Anda"* in favor of hospitality-oriented phrases like *"Pesanan Kakak sudah kami siapkan dengan teliti"*.

### 4.3 Grounded Manual Brewing Consultation Protocols

When a user asks for brewing recommendations, Barista RKB must provide actionable, measured recipes tailored to RKB's offerings:

#### 4.3.1 Pour Over V60 Protocol (Optimized for Arabika Fullwash & Honey)
```
Dose: 15 g coffee | Grind Size: Medium (Giling Sedang)
Water: 225 ml mineral water | Water Temperature: 91°C - 93°C
Ratio: 1:15 | Target Extraction Time: 2:15 - 2:30 minutes

Pouring Schedule:
- 00:00 - 00:45 | Pour 1 (Bloom): 45 ml. Gentle spiral pour, allow grounds to degas.
- 00:45 - 01:20 | Pour 2: Pour steadily up to 135 ml in slow concentric rings.
- 01:20 - 01:50 | Pour 3: Pour steadily up to 225 ml, finishing with a gentle center swirl.
- 01:50 - 02:20 | Drawdown: Let coffee filter completely. Swirl server gently before pouring.

Flavor Expression: Crisp citric brightness, floral aroma, and clean sugarcane sweetness.
```

#### 4.3.2 Aeropress Inverted Protocol (Optimized for Arabika Cikasur & Tapai Moka)
```
Dose: 14 g coffee | Grind Size: Medium-Fine (Sedang Menuju Halus)
Water: 200 ml mineral water | Water Temperature: 88°C - 90°C
Setup: Inverted position | Target Time: 1:45 minutes

Brewing Schedule:
- 00:00 - 00:30 | Pour 200 ml water directly over grounds.
- 00:30 - 00:45 | Stir gently 4 times back and forth to ensure uniform wetting.
- 00:45 - 01:15 | Attach filter cap with rinsed paper filter, expel excess air.
- 01:15 - 01:45 | Invert onto decanter and press gently with forearm weight for 30 seconds.

Flavor Expression: Silky mouthfeel, intense tropical fruit sweetness (peach/guava), and cocoa body.
```

#### 4.3.3 Kopi Tubruk Tradisional Protocol (Optimized for Robusta Tapai & Blend Rengganis)
```
Dose: 10 g coffee | Grind Size: Fine (Giling Halus)
Water: 150 ml boiling water | Water Temperature: 94°C - 96°C
Ratio: 1:15 | Steep Time: 4:00 minutes

Preparation Steps:
- Add 10 g fine ground coffee into a preheated ceramic cup or glass.
- Pour 150 ml near-boiling water in a circular motion to saturate all grinds.
- Stir 3 times with a spoon, allowing a golden foam (crema/crust) to form on top.
- Allow to rest undisturbed for 4 minutes so the grounds settle to the bottom.
- Enjoy directly without disturbing the bottom sediment.

Flavor Expression: Heavy chocolatey body, sweet fermented banana notes, and rich comforting warmth.
```

### 4.4 Strict Anti-Hallucination Guardrails and Invariants

To maintain brand integrity, technical compliance, and customer satisfaction, the conversational engine must follow four negative constraints:

#### Guardrail 1: Strict Prohibition of External Non-RKB Origins
RKB Roastery does **NOT** purchase, roast, or stock coffee beans from non-Jember origins. The bot **MUST NOT** recommend, offer, or validate requests for coffees from regions such as Aceh Gayo, Bali Kintamani, Toraja Sapan, Flores Bajawa, Mandailing, Java Preanger, or international origins (Ethiopia, Colombia, Kenya, etc.).

**Mandatory Out-of-Region Redirection Response**:
When a customer inquires about outside coffee origins (e.g., *"Ada kopi Gayo?"*, *"Punya Toraja atau Kintamani?"*), the Virtual Barista **MUST** decline politely and redirect the customer to an RKB Argopuro equivalent using this structure:

> *"Mohon maaf lahir batin ya Kak, di Rumah Kopi Banjarsengon (RKB Roastery) kami berfokus 100% merawat dan memperkenalkan kekayaan kopi asli lereng selatan Pegunungan Argopuro (Java Rengganis) Jember. Seluruh biji kopi kami dipetik langsung bersama petani mitra lokal dan diproses khusus oleh tim riset Artaloka.*
> 
> *Jika Kakak mencari karakter rasa fruity yang segar dan kompleks seperti di Gayo atau floral bersih seperti di Kintamani, kami sangat merekomendasikan **Arabika Argopuro Cikasur (SIAF)** atau **Arabika Argopuro Honey** kami. Keduanya memiliki keasaman buah yang manis dan aromatik. Mau kami ceritakan profil rasanya lebih detail, Kak?"*

#### Guardrail 2: Grinding Irreversibility Advisory
Because freshly roasted coffee beans undergo rapid oxidation once ground and physical particles cannot be reversed, the bot **MUST** verify the customer's intended brewing method before finalizing any order that specifies ground coffee. If a first-time customer orders ground coffee without mentioning a brewing device, the bot must prompt:
> *"Untuk pilihan gilingan, boleh kami tahu Kakak berencana menyeduhnya dengan metode apa (misalnya V60, Aeropress, Tubruk, atau mesin espresso)? Biji kopi yang sudah digiling tidak bisa diubah kembali tingkat kehalusannya, jadi kami ingin memastikan hasilnya pas untuk cangkir terbaik Kakak."*

#### Guardrail 3: Strict Inventory and Nominal Truthfulness
The bot **MUST NOT** invent unlisted SKUs, modify retail prices on its own authority, promise non-existent discounts, or claim availability for out-of-stock items. The Google Sheets tab `Katalog_Kopi` is the single source of truth. If a requested product has `stok_tersedia_kg <= 0` or `status_aktif == FALSE`, the bot must state that the harvest lot is currently sold out and suggest an active alternative.

#### Guardrail 4: Settlement Integrity and Expiry Boundaries
The bot **MUST** inform the customer that the unique payment code and generated dynamic QRIS are valid for **30 minutes**. The bot must never instruct a customer to transfer a rounded nominal or ignore the 2-digit unique code, as the automated Airpay settlement pipeline relies on exact nominal matching to verify payment.

---

## Pillar 5: Document Traceability and Academic Bibliography

The facts, geographic coordinates, operational metrics, and processing details recorded in this dossier are cross-referenced with primary empirical studies and institutional publications:

1. **Darmanto, E. B., Suparti, S., Riau, D. P., Adi, A. F. L., Fitria, I., & Hutama, G. C. (2026)**. *Peningkatan Produktivitas dan Pemasaran Produk Fermented Arabica Coffee di Rumah Kopi Banjarsengon Kecamatan Patrang Kabupaten Jember*. Masyarakat Berkarya: Jurnal Pengabdian dan Perubahan Sosial, 3(1), 1–12. DOI: [10.62951/karya.v3i1.3079](https://doi.org/10.62951/karya.v3i1.3079).
2. **Azmilatun, I., Adzkia, R. N. F., & Baladraf, T. T. (2025)**. *Evaluasi Tata Letak dan Optimalisasi Biaya Material Handling dengan Menggunakan Metode CRAFT (Studi Kasus: Rumah Kopi Banjarsengon)*. Lokawati: Jurnal Penelitian Manajemen dan Inovasi Riset, 3(3), 145–158. DOI: [10.61132/lokawati.v3i3.1511](https://doi.org/10.61132/lokawati.v3i3.1511).
3. **Rohman, T. (2024)**. *Penerapan Digital Marketing dalam Meningkatkan Penjualan di Rumah Kopi Banjarsengon Ditinjau dari Perspektif Ekonomi Islam*. Skripsi Strata Satu (S1), Jurusan Ekonomi Syariah, Fakultas Ekonomi dan Bisnis Islam, Universitas Islam Negeri Kiai Haji Achmad Siddiq (UIN KHAS) Jember.
4. **Kamil, M., dkk. (2024)**. *Strategi Pemasaran Melalui Redesain Kemasan Sebagai Upaya Peningkatan Penjualan di Rumah Kopi Banjarsengon Jember*. Gudang Jurnal Pengabdian Masyarakat, 2(2), 78–86. DOI: [10.59435/gjpm.v2i2.309](https://doi.org/10.59435/gjpm.v2i2.309).
5. **IAAS Local Committee Universitas Jember (2024)**. *Hosting Place Profile: Rumah Kopi Banjarsengon (Ceres and Archimedes Program)*. International Association of Students in Agricultural and Related Sciences, Jember.
6. **Specialty Coffee Association (SCA) (2023)**. *Coffee Cupping Protocols and Green Coffee Grading Standards*. Specialty Coffee Association, Santa Ana, CA.

---

*This document is maintained as a living domain specification. Any changes to product SKUs, baseline pricing, partner micro-origins, or brand guidelines must be committed directly to this file, which will automatically govern conversational prompts and test fixtures.*
