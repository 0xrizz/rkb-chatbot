# Hermes Knowledge Wiki Expansion & `rkb_wiki` FTS5 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expand `hermes/knowledge/` with verified brewing guides, 3 concept files, 8 missing canonical SKU entity pages, 3 comparison guides, and updated `index.md`, then harden `hermes/plugins/rkb_wiki/__init__.py` by excluding `SCHEMA.md`/`index.md` from `wiki_fts` and expanding `_SYNONYM_MAP`.

**Architecture:** All static coffee knowledge is authored in bilingual/Indonesian Markdown under `hermes/knowledge/` with `SCHEMA.md`-compliant YAML frontmatter and relative links, indexed into a read-only SQLite FTS5++ (`unicode61`) database (`wiki.db`) by `build_wiki_index()`. Excluding `SCHEMA.md` and `index.md` prevents governance/navigation docs from polluting BM25 results, while expanding `_SYNONYM_MAP` boosts recall for Indonesian/English brewing and SKU queries.

**Tech Stack:** Python 3.12 (`uv`), SQLite FTS5 (`unicode61`), `pytest` (`hermes/tests/test_rkb_wiki.py`), Markdown + YAML frontmatter (`hermes/knowledge/SCHEMA.md`).

**Spec:** `.scratch/hermes-nousresearch/spec.draft.md`, `.scratch/hermes-nousresearch/dossiers/TECH-072-hermes-wiki-expansion-and-fts5.md`, tickets `TKT-001`, `TKT-002`, `TKT-003`.

## Global Constraints

- Every file under `hermes/knowledge/**/*.md` MUST include YAML frontmatter with `title`, `type`, `domain: rkb-roastery`, `updated: "2026-12-10"`, `aliases`, and `tags` (`hermes/knowledge/SCHEMA.md:27`).
- ZERO dynamic commercial data in `hermes/knowledge/**`: no prices (`Rp`, `harga`), no stock counts (`stok`), no promos/discounts, and no transaction/checkout instructions (`SCHEMA.md:29`).
- ZERO forbidden non-Argopuro coffee origins (`Gayo`, `Toraja`, `Kintamani`, `Mandailing`, `Wamena`, `Flores`, `Java Preanger`, `Sumatra` as offered product—note: do not mention forbidden origin names even in negative examples inside `hermes/knowledge/**` if `rkb_terroir` or evals scan for them; keep examples 100% Argopuro).
- Use relative links between vault documents (`SCHEMA.md:28`).
- All external coffee-science numbers, ratios, micron ranges, and temperatures are pinned directly in this plan; do not invent or extrapolate values.

## Review Focus

- `SCHEMA.md` and `index.md` must never appear in `wiki_fts` rows after `build_wiki_index` runs, even when queried with `"schema"`, `"governance"`, `"vault"`, or `"index"`.
- New entity/concept/comparison files must not contain `"Rp"`, `"harga"`, `"stok"`, `"promo"`, or `"diskon"` so `must_not_contain` eval assertions pass.
- `_SYNONYM_MAP` keys are matched against lowercased single tokens (`[0-9A-Za-z_-]+`); multi-word phrases like `"simpan biji"` expand per-token (`"simpan"`, `"biji"`), so both tokens must be mapped.
- `rkb-arg-tester.md` and `rkb-drp-assort.md` must not accidentally trigger `ORIGIN_REJECTED` or `non_canonical_sku` in `rkb_terroir` (only canonical SKUs `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`, `RKB-ARG-TESTER`).
- `hermes/knowledge/brewing-guides.md` must keep existing `##` sections intact while adding the new `##` sections so existing `GLD-001`..`GLD-027` evals continue to pass.

---

### Task 1: Expand `brewing-guides.md`, 3 `concepts/*.md` & `index.md` (`TKT-001`)

**Files:**
- Modify: `hermes/knowledge/brewing-guides.md`
- Create: `hermes/knowledge/concepts/roast-degassing-and-storage.md`
- Create: `hermes/knowledge/concepts/post-harvest-processing.md`
- Create: `hermes/knowledge/concepts/sca-sensory-and-pairing.md`
- Modify: `hermes/knowledge/index.md`
- Test: `hermes/tests/test_rkb_wiki.py`

**Interfaces:**
- Consumes: `hermes/knowledge/SCHEMA.md` frontmatter & curation contract; `build_wiki_index(knowledge_dir, db_path)` in `hermes/plugins/rkb_wiki/__init__.py`.
- Produces: Static Markdown guides & concepts indexed by `build_wiki_index` and linked in `hermes/knowledge/index.md`.

- [ ] **Step 1: Write failing tests in `hermes/tests/test_rkb_wiki.py` for TKT-001 sections and concept files**

Append tests asserting:
1. `brewing-guides.md` contains `##` headings/content for `AeroPress` (`1:11`, `18g`, `200g`, `93.3°C`), `Japanese Iced Coffee` (`1:11`, `30g`, `335g`, `165g`), `Kalita Wave` (`1:15`, `540 µm`, `97.2°C`), `Chemex` (`1:17`, `45g`, `750g`), `French Press` (`1:18`, `800 µm`, `96.1°C`), `Tubruk` (`1:15–1:16` specialty vs `1:12–1:14` tradisional), `SCA` water targets (`150 mg/L`, `93°C ± 3°C`), micron grind table (`180–380 µm`, `400–930 µm`, `690–1300 µm`, `800–1600 µm`), and `Coffee Compass` (`Under-extracted`, `Over-extracted`, `Channeling`, `Astringent`).
2. `concepts/roast-degassing-and-storage.md`, `concepts/post-harvest-processing.md`, and `concepts/sca-sensory-and-pairing.md` exist with valid `SCHEMA.md` YAML frontmatter (`title`, `type: concept`, `domain: rkb-roastery`, `updated`, `aliases`, `tags`), zero dynamic commercial terms (`Rp `, `harga`, `stok`, `promo`, `diskon`), and `index.md` contains relative links to all 3 concepts and all 8 new entity pages.

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: FAIL because the new sections and concept files do not exist yet.

- [ ] **Step 3: Expand `hermes/knowledge/brewing-guides.md` with pinned verified parameters**

Keep existing sections intact and add/update `##` sections with these exact verified parameters (zero prices/stock/promos):
- **AeroPress (`GLD-002`):** Ratio `1:11` (`18g` kopi : `200g` air), grind `medium-fine` (sedikit lebih halus dari pour-over), suhu `93.3°C` (`200°F`), total waktu `~2:00` (metode inverted: bilas filter, aduk rata, balik di `1:30`, tekan perlahan `~15 detik` sampai terdengar desis). Rekomendasi RKB: `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`.
- **Japanese Iced Coffee (Flash Brew):** Ratio `1:11` air panas (`30g` kopi : `335g` air panas) + `165g` es batu di carafe, grind `medium-fine` (seperti garam meja), suhu `93.3°C`, waktu `~3:00` (bloom `30g` selama `30 detik`, tuang melingkar tiap `30 detik` hingga `335g`). Rekomendasi RKB: `RKB-ARG-WINEY`, `RKB-ARG-FWASH`.
- **Kalita Wave & Chemex:**
  - *Kalita Wave:* Ratio `1:15` (`16g` kopi : `250g` air), grind `540 µm`, suhu `97.2°C` (`207°F`), waktu `2:10` (bloom `50g`, tuang tengah ke `100g` di `0:20`, `200g` di `0:40`, spiral ke `250g` di `1:20`).
  - *Chemex:* Ratio `1:17` (`45g` kopi : `750g` air), grind `medium-coarse` (garam kosher), suhu `93.3°C`, waktu `4:00–5:00` (bilas filter tebal, bloom `100g`, tuang bertahap ke `200g`, `300g`, `750g` tiap `30 detik`).
- **French Press:** Ratio `1:18` (`45g` kopi : `800g` air), grind `medium-coarse` (`~800 µm`), suhu `96.1°C` (`205°F`), waktu `6:00` (tuang air, aduk setelah `30 detik`, tutup, tekan plunger perlahan di menit `6:00` lalu tuang).
- **Tubruk Arabika Specialty vs Tubruk Tradisional:**
  - *Tubruk Arabika Specialty (kejernihan rasa):* Ratio `1:15` hingga `1:16`, giling `medium` hingga `medium-coarse`, suhu `90–96°C` (diamkan 30–60 detik setelah mendidih), seduh `3–4 menit` + tunggu ampas turun `1–2 menit`.
  - *Tubruk Tradisional / Robusta (body pekat):* Ratio `1:12` hingga `1:14`, giling `fine` (halus), suhu `92–94°C`, diamkan `4 menit`.
- **Standar Air SCA & Suhu Sangrai:**
  - Target air SCA: `TDS 150 mg/L` (rentang `75–250 mg/L`), Calcium Hardness `68 mg/L` (rentang `17–85 mg/L`), Total Alkalinity `~40 mg/L`, `pH 7.0` (`6.5–7.5`), Klorin `0 mg/L`, Sodium `~10 mg/L`.
  - Suhu seduh SCA Golden Cup: `93°C ± 3°C`. Light-to-medium filter: `95–100°C`; Medium espresso: `~93°C` (light `94–95°C`); Dark roast: `89–91°C`.
- **Tabel Ukuran Gilingan (Mikron):**
  - Espresso: `180–380 µm` (garam meja halus / pasir halus).
  - V60 / Pour-Over: `400–930 µm` (umumnya `500–800 µm`, gula pasir hingga garam meja).
  - French Press / Tubruk Specialty: `690–1300 µm` (`800–1200 µm`, garam laut kasar).
  - Cold Brew: `800–1600 µm` (`1000–1400 µm`, lada hitam pecah kasar; konsentrat `1:8–1:10`, RTD `1:12–1:15`, rendam `12–18 jam`).
- **Coffee Compass Troubleshooting (SCA EY `18%–22%`, TDS `1.15%–1.35%`):**
  - *Sour / Sharp / Thin (`<18%` EY — Under-extracted):* Giling lebih halus, naikkan suhu air, perpanjang waktu kontak/bloom, atau perpanjang rasio (espresso).
  - *Bitter / Harsh / Hollow (`>22%` EY — Over-extracted):* Giling lebih kasar, turunkan suhu air (`89–91°C`), persingkat waktu kontak, atau kurangi agitasi.
  - *Sour AND Bitter bersamaan (Uneven / Channeling):* Perbaiki distribusi bubuk (WDT untuk espresso, tuangan rata + swirl ringan untuk V60), kurangi migrasi fines.
  - *Astringent / Dry / Chalky:* Tuang lebih lembut, hindari agitasi berlebih, periksa kebersihan/keselarasan burr grinder.

- [ ] **Step 4: Create the 3 concept files under `hermes/knowledge/concepts/`**

1. `hermes/knowledge/concepts/roast-degassing-and-storage.md` (`type: concept`, `aliases`: `degassing`, `resting`, `simpan biji`, `penyimpanan kopi`, `freezer`):
   - **Resting / Degassing:** Filter/Pour-Over minimal `3–5 hari`, optimal `5–14 hari` pasca sangrai. Espresso minimal `7–10 hari`, optimal `14–28+ hari` (dark roast lebih berpori sehingga lebih cepat, `4–7 hari`). Di bawah tekanan 9 bar, CO2 berlebih memicu channeling dan rasa tajam/metalik.
   - **Penyimpanan Suhu Ruang:** Selalu utamakan `Whole Bean` (biji utuh). Simpan di wadah kedap udara buram (*opaque airtight*) atau kemasan asli dengan *one-way degassing valve* di tempat sejuk, gelap, jauh dari panas dan lembap.
   - **Larangan Kulkas:** Jangan simpan kopi di kulkas karena kopi bersifat higroskopis (menyerap kelembapan dan bau makanan seperti bawang/keju).
   - **Protokol Freezer (`-18°C`):** Tunggu degassing `1–2 minggu`, bagi ke porsi tunggal/mingguan kedap udara/vakum. Jangan keluarkan-masukkan kemasan besar berulang kali; ambil 1 porsi tersegel, diamkan hingga suhu ruang dalam keadaan tertutup (atau giling langsung dari beku porsi tunggal) agar kondensasi tidak masuk ke biji.

2. `hermes/knowledge/concepts/post-harvest-processing.md` (`type: concept`, `aliases`: `full wash`, `honey process`, `natural`, `anaerobic`, `siaf`, `tapai moka`):
   - **Full Wash:** Kulit & daging buah dikupas, fermentasi air, cuci bersih. Hasil: jernih (*clean*), cerah (*bright*), *body* ringan–sedang, floral/citrus/*tea-like*. Cocok untuk pencinta rasa bersih di V60 pagi.
   - **Honey Process (White/Yellow/Red/Black Honey):** Kulit luar dikupas, sebagian/seluruh *mucilage* dipertahankan saat penjemuran. Hasil: titik tengah manis (gula merah, karamel, madu, *stone fruit*), *body* bulat-*syrupy*, keasaman seimbang.
   - **Natural:** Ceri utuh dijemur di para-para (*raised beds*) berminggu-minggu. Hasil: *fruity* intens (mangga, nanas, beri matang, *jammy*), *body* penuh, keasaman lembut.
   - **Anaerobic / SIAF / Tapai Moka:** Fermentasi tangki kedap udara ber-katup satu arah (SIAF 72–120 jam pada `RKB-ARG-WINEY`) atau fermentasi *solid-state* Tapai Moka (`Saccharomyces cerevisiae` & `Amylomyces rouxii` pada `RKB-ARG-TAPAI` / `RKB-ROB-TAPAI`). Hasil: kompleks, *winey*/effervescent, atau cokelat hangat & tapai halus.

3. `hermes/knowledge/concepts/sca-sensory-and-pairing.md` (`type: concept`, `aliases`: `sca flavor wheel`, `wcr lexicon`, `acidity`, `body`, `pairing`, `jajanan pasar`):
   - **SCA Flavor Wheel (2016) & WCR Sensory Lexicon (v2.0):** 9 kelas utama, 110 atribut. Adaptasi Bahasa Indonesia hangat: *Fruity* (stroberi/jeruk/mangga/persik), *Floral* (melati/teh bunga), *Sweet Aromatics* (gula aren/karamel/madu), *Nutty/Cocoa* (kacang panggang/cokelat gelap), *Spices* (kayu manis/cengkeh), *Roasted* (mantap/bold), *Sour/Fermented* (segar seperti anggur/yogurt, bedakan *acidity* buah vs *sourness* kecut under-extracted). Atribut struktural: *Acidity*, *Body* (*tea-like* hingga *syrupy*), *Aftertaste* (*clean* vs *lingering sweetness*).
   - **3 Pilar Pairing:** *Acidity* (memotong lemak/mentega), *Body* (menyesuaikan bobot kopi & makanan), *Sweetness* (hindari makanan jauh lebih manis dari kopi agar kopi tidak terasa hambar/kecut).
   - **2 Strategi:** *Complementary* (selaras) vs *Contrasting* (kontras).
   - **Tabel Pairing (6 Item):**
     1. *Plain Butter Croissant* -> Filter V60 ringan–sedang (*Full Wash* / *Honey* cerah) -> **Kontras** (keasaman memotong lemak mentega).
     2. *Dark Chocolate / Pain au Chocolat* -> Espresso / filter *medium-dark* bernuansa *cocoa/nutty* -> **Selaras** (*body* tebal & cokelat memperkuat *bittersweet*).
     3. *Klepon (Gula Aren & Kelapa)* -> **Kopi Tubruk** atau kopi hitam *body* penuh -> **Selaras + Seimbang** (*body* pekat mengimbangi gula merah, kelapa melembutkan pahit).
     4. *Pisang Goreng Renyah* -> Espresso, Long Black, atau Tubruk -> **Kontras** (kopi pekat memotong minyak gorengan & mengangkat karamel pisang).
     5. *Lapis Legit* -> Espresso, *Anaerobic* berempah, atau kopi *body* tebal -> **Selaras** (kayu manis/cengkeh & kepadatan kue berpadu dengan *body* hangat).
     6. *Onde-Onde (Wijen & Kacang Hijau)* -> Filter *bright* / *fruit-forward* (V60) -> **Kontras** (kecerahan buah mengangkat tekstur padat wijen & isian manis).

- [ ] **Step 5: Update `hermes/knowledge/index.md` with relative links to all new concepts, entities, and comparisons**

Add relative links for the 3 new `concepts/*.md`, all 8 new `entities/*.md` (created in Task 2), and 3 new `comparisons/*.md` (created in Task 2).

- [ ] **Step 6: Run `test_rkb_wiki.py` to verify PASS (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add hermes/knowledge/brewing-guides.md hermes/knowledge/concepts/ hermes/knowledge/index.md hermes/tests/test_rkb_wiki.py
git commit -m "docs(knowledge): expand brewing guides, concepts, and vault index per TECH-072"
```

---

### Task 2: Add 8 Missing SKU Entity Pages & 3 Comparison Guides (`TKT-002`)

**Files:**
- Create: `hermes/knowledge/entities/rkb-arg-tapai.md`
- Create: `hermes/knowledge/entities/rkb-arg-winey.md`
- Create: `hermes/knowledge/entities/rkb-arg-honey.md`
- Create: `hermes/knowledge/entities/rkb-arg-fwash.md`
- Create: `hermes/knowledge/entities/rkb-rob-tapai.md`
- Create: `hermes/knowledge/entities/rkb-bld-rengg.md`
- Create: `hermes/knowledge/entities/rkb-drp-assort.md`
- Create: `hermes/knowledge/entities/rkb-arg-tester.md`
- Create: `hermes/knowledge/comparisons/siaf-winey-vs-tapai-moka.md`
- Create: `hermes/knowledge/comparisons/arabika-vs-robusta-vs-blend.md`
- Create: `hermes/knowledge/comparisons/whole-bean-vs-preground-dripbag.md`
- Test: `hermes/tests/test_rkb_wiki.py`

**Interfaces:**
- Consumes: `hermes/knowledge/SCHEMA.md`, `hermes/knowledge/entities/argopuro-sku-profiles.md`, `hermes/knowledge/entities/cikasur-honey.md`.
- Produces: 8 individual SKU entity pages + 3 comparison guides indexed by `build_wiki_index`.

- [ ] **Step 1: Write failing test in `hermes/tests/test_rkb_wiki.py` for all 8 entity pages & 3 comparisons**

Assert that all 8 `entities/rkb-*.md` files and 3 `comparisons/*.md` files exist, parse with valid `SCHEMA.md` frontmatter (`type: entity` or `type: comparison`, `domain: rkb-roastery`), contain zero dynamic commercial terms (`Rp `, `harga`, `stok`, `promo`, `diskon`) and zero forbidden origins, and return hits via `rkb_search_wiki` for each SKU code (`RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`, `RKB-ARG-TESTER`).

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: FAIL on missing entity and comparison files.

- [ ] **Step 3: Author the 8 SKU entity pages under `hermes/knowledge/entities/`**

Use `entities/cikasur-honey.md` as structural template, with exact pinned data from `argopuro-sku-profiles.md` (`origin: Pegunungan Argopuro Lereng Selatan (Java Rengganis)`, `type: entity`, `domain: rkb-roastery`, `updated: "2026-12-10"`):
1. `rkb-arg-tapai.md` (`RKB-ARG-TAPAI`): Arabika Argopuro Tapai Moka; fermentasi *solid-state* Tapai Moka (`Saccharomyces cerevisiae` & `Amylomyces rouxii`), 1.100–1.400 mdpl (`Lini S795`); notes: kakao gelap (*dark cocoa*), manis hangat karamel, aroma tapai halus yang bersih, *medium-full body*; seduh ideal: Tubruk Nusantara, AeroPress, V60 rasio `1:14`, Moka Pot.
2. `rkb-arg-winey.md` (`RKB-ARG-WINEY`): Arabika Argopuro Winey (SIAF); *Self-Induced Anaerobic Fermentation* 72–120 jam, dataran tinggi (`Lini S795` & `Kartika`); notes: anggur merah matang (*ripe grape / winey*), buah beri (*berry*), *malic acidity* cerah, *juicy sweetness*, *long fruity aftertaste*; seduh ideal: V60, Cold Brew, Japanese Iced Coffee.
3. `rkb-arg-honey.md` (`RKB-ARG-HONEY`): Arabika Argopuro Honey; honey process (sebagian *mucilage* dipertahankan), 1.100–1.400 mdpl (`Lini S795`, `Kartika`); notes: gula aren / karamel (*brown sugar caramel*), persik matang (*stone fruit*), keasaman lembut seimbang, *creamy medium body*; seduh ideal: V60, Kalita Wave, AeroPress, Cold Brew.
4. `rkb-arg-fwash.md` (`RKB-ARG-FWASH`): Arabika Argopuro Full Wash; Full Wash bersih fermentasi terkontrol Artaloka Jember, 1.100–1.400 mdpl (`Lini S795`, `Kartika`); notes: jeruk segar (*bright citrus*), melati floral (*jasmine floral*), teh hitam ringan, *crisp light-medium body*, *clean finish*; seduh ideal: V60, Chemex, Kalita Wave, AeroPress.
5. `rkb-rob-tapai.md` (`RKB-ROB-TAPAI`): Robusta Argopuro Tapai Moka; Fine Robusta lereng selatan (600–800 mdpl) fermentasi Tapai Moka; notes: cokelat gelap pekat (*bold dark chocolate*), kacang panggang (*roasted nuts*), manis karamel hangat, *heavy syrupy body*, *low acidity*; seduh ideal: Kopi Tubruk, Espresso, Moka Pot, Kopi Susu (*kopsu*).
6. `rkb-bld-rengg.md` (`RKB-BLD-RENGG`): House Blend Java Rengganis; racikan seimbang Arabika dan Fine Robusta Pegunungan Argopuro Lereng Selatan; notes: cokelat susu (*milk chocolate*), karamel manis, sedikit buah manis, *rich crema*, *full creamy body*; seduh ideal: Espresso, Moka Pot, Kopi Susu (*kopsu* / latte / cappuccino), Tubruk.
7. `rkb-drp-assort.md` (`RKB-DRP-ASSORT`): Assorted Drip Bag Argopuro; *single-serve drip bag* praktis ragam profil pasca panen Argopuro tanpa alat seduh/grinder; seduh ideal: 150–180 ml air `90–92°C` (*travel & office friendly*).
8. `rkb-arg-tester.md` (`RKB-ARG-TESTER`): Argopuro Explorer Tester Pack; paket eksplorasi porsi kecil (*tasting flight*) spektrum rasa *bright citrus*, *sweet honey*, hingga *fruity winey*; seduh ideal: V60, AeroPress, cupping, perbandingan seduh di rumah.

- [ ] **Step 4: Author the 3 comparison guides under `hermes/knowledge/comparisons/` (`type: comparison`)**

1. `siaf-winey-vs-tapai-moka.md`: Bandingkan fermentasi anaerobik basah/tertutup SIAF 72–120 jam (`RKB-ARG-WINEY`: *winey*, beri, *malic acidity* cerah, cocok V60/Japanese Iced/Cold Brew) vs fermentasi *solid-state* Tapai Moka (`RKB-ARG-TAPAI` / `RKB-ROB-TAPAI`: kakao gelap, karamel hangat, tapai halus, *body* tebal, cocok Tubruk/AeroPress/Moka Pot/kopsu).
2. `arabika-vs-robusta-vs-blend.md`: Bandingkan Arabika Argopuro (1.100–1.400 mdpl, keasaman cerah, floral/buah, cocok *black coffee* & *manual brew*), Fine Robusta Argopuro (600–800 mdpl, *low acidity*, *heavy syrupy body*, cokelat/kacang, cocok Tubruk/Espresso/kopsu), dan House Blend Java Rengganis (`RKB-BLD-RENGG`: keseimbangan manis cokelat susu & *rich crema* untuk kopi susu dan espresso harian).
3. `whole-bean-vs-preground-dripbag.md`: Bandingkan *Whole Bean* (aroma paling awet, wajib punya *grinder*, fleksibel atur ukuran mikron), *Pre-Ground* sesuai alat seduh (praktis tanpa *grinder*, disarankan habis lebih cepat), dan *Drip Bag* (`RKB-DRP-ASSORT`: tinggal tuang air `90–92°C` 150–180 ml tanpa alat khusus, ideal untuk kantor/travel).

- [ ] **Step 5: Run `test_rkb_wiki.py` to verify PASS (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add hermes/knowledge/entities/ hermes/knowledge/comparisons/ hermes/tests/test_rkb_wiki.py
git commit -m "docs(knowledge): add 8 canonical SKU entities and 3 comparison guides"
```

---

### Task 3: Expand `_SYNONYM_MAP` and Exclude `SCHEMA.md`/`index.md` from `build_wiki_index` (`TKT-003`)

**Files:**
- Modify: `hermes/plugins/rkb_wiki/__init__.py:34-51,208-213`
- Modify: `hermes/tests/test_rkb_wiki.py`

**Interfaces:**
- Consumes: `hermes/knowledge/**` authored in Tasks 1 & 2.
- Produces: Updated `build_wiki_index(knowledge_dir: Path, db_path: Path) -> Path` and `_SYNONYM_MAP` in `hermes/plugins/rkb_wiki/__init__.py`.

- [ ] **Step 1: Write failing tests in `hermes/tests/test_rkb_wiki.py`**

Add tests asserting:
1. After `build_wiki_index(KNOWLEDGE_DIR, tmp_path / "wiki.db")`, `SELECT COUNT(*) FROM wiki_fts WHERE path IN ('SCHEMA.md', 'index.md')` equals `0`.
2. Querying `rkb_search_wiki` with `"aeropress"`, `"degassing"`, `"simpan biji"`, `"kalita"`, `"japanese iced"`, `"klepon"`, and `"anaerobic"` returns `ok: True` and `wiki_status: "OK"` with relevant chunks from `brewing-guides.md` and `concepts/*.md`.
3. `_SYNONYM_MAP` contains all 22 required keys: `aeropress`, `v60`, `espresso`, `mokapot`, `robusta`, `arabika`, `blend`, `winey`, `honey`, `natural`, `wash`, `giling`, `sedang`, `wholebean`, `biji`, `bubuk`, `cikasur`, `tapai`, `rengganis`, `tubruk`, `degassing`, `simpan`.

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: FAIL because `SCHEMA.md` and `index.md` are currently indexed and new `_SYNONYM_MAP` keys are missing.

- [ ] **Step 3: Exclude `SCHEMA.md` and `index.md` in `build_wiki_index` and expand `_SYNONYM_MAP` in `hermes/plugins/rkb_wiki/__init__.py`**

1. In `build_wiki_index` (`hermes/plugins/rkb_wiki/__init__.py:208-210`), skip meta files:
   ```python
   if rel_path in {"SCHEMA.md", "index.md"}:
       continue
   ```
2. Expand `_SYNONYM_MAP` (`hermes/plugins/rkb_wiki/__init__.py:34-51`) with the 22 coffee/brewing terms (`aeropress`, `v60`, `espresso`, `mokapot`, `robusta`, `arabika`, `blend`, `winey`, `honey`, `natural`, `wash`, `giling`, `sedang`, `wholebean`, `biji`, `bubuk`, `cikasur`, `tapai`, `rengganis`, `tubruk`, `degassing`, `simpan`), preserving existing entries (`kopsu`, `halus`, `kasar`, `ongkir`, `asam`, `pahit`, `sour`, `bitter`, `pourover`, `fine`, `coarse`, `milk`, `sweet`, `acidity`, `drip`).

- [ ] **Step 4: Run `test_rkb_wiki.py` to verify PASS (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_wiki/__init__.py hermes/tests/test_rkb_wiki.py
git commit -m "feat(rkb_wiki): exclude meta files from wiki_fts and expand synonym map"
```

---

## Self-Review Checklist

- [x] **Spec coverage:** `TKT-001` -> Task 1; `TKT-002` -> Task 2; `TKT-003` -> Task 3. All `TECH-072` requirements covered.
- [x] **Step granularity:** Every task has `RED -> GREEN -> Commit` steps with exact `pytest` command.
- [x] **Pinned external facts:** All SCA water targets, Brew ratios, temperatures, micron ranges, Coffee Compass, degassing timelines, storage/freezer protocol, post-harvest processing, WCR/SCA Indonesian vocabulary, 6 food pairings, and 8 SKU profiles are pinned inline.
- [x] **Proportion:** Concise, unambiguous steps without bloated code dumps.
