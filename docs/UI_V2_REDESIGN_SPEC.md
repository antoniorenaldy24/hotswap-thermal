# HOTSWAP-THERMAL — UI-V2 Redesign Spec ("Drawing Set v2: Carbon Sheet")

> **Tanggal:** 2026-12-21, dikoreksi 2026-12-22 (lihat §7) · **Status:** DISETUJUI founder 2026-12-22. SSOT `05` sudah diamandemen ke v2.2 (§6.0.1 di sana). **Jika spec ini dan SSOT berbeda, SSOT menang.**
> **Lingkup sesi ini:** analisis & spesifikasi saja. Tidak ada perubahan di `static/` atau `src/`.
> **File pendamping:** [`UI_V2_tokens.proposal.css`](./UI_V2_tokens.proposal.css) (lolos `lintCssContent` dari `tools/check-ui-dist.ts`: 0 pelanggaran, 0 `text-transform: uppercase`).
> **Tag sumber:** `[review]` ui-review + ui-compare · `[taste]` taste-skill:design-taste-frontend · `[fd]` frontend-design · `[a11y]` A11y Enforcer · `[copy]` taste-skill:taste-copywriting

---

## 0. Preflight, bahan, dan batasan

**Skill yang dicek di sesi ini (semua ada):** `taste-skill:design-taste-frontend`, `taste-skill:taste-copywriting`, `frontend-design:frontend-design`, `ui-design-review:ui-review`, `ui-design-review:ui-compare`, `ui-design-review:ui-polish` (tidak dipakai: sesi ini tanpa perubahan kode), `a11y-enforcer:a11y-enforcer`, `a11y-enforcer:contrast`.

**UXKIN MCP:** terpasang tapi **belum diotorisasi** di sesi ini. Jadi ui-compare membandingkan dengan konvensi publik yang dikenal (Linear, Vercel, Datadog Host Map, Grafana, Honeycomb). **Tidak ada layar nyata yang dibuka**, dan tabel §1.4 harus dibaca sebagai pola umum, bukan kutipan layar.

**Bahan yang dibaca sebelum menilai:** 13 screenshot `panel_01..panel_08b`, `UI_UX_LIVE_AUDIT_CLAUDE.md`, SSOT `05_UI_UX_REALTIME_DEMO.md` §6.0–6.13, `static/shared/styles/tokens.css`, `static/rack-wall/src/styles/rack-wall.css`, `static/shared/styles/fonts.css`, `tools/check-ui-dist.ts`, `tools/copy-lint.ts`, ditambah potongan `GlobalPage.tsx`, `RackWall.tsx`, `SlotDrawer.tsx`, `PortalCutSheetView.tsx`.

**Tool yang dijalankan:**
- `taste-skill/scripts/style.mjs dashboard … --media data` (offline, **tanpa `--start`**, histori di scratchpad). Hasil: lane **worktop / audit (operations)**, font **Instrument Sans** (judul 520, menu 470, tracking native).
- `a11y-enforcer/scripts/a11y_scan.py` di `static/rack-wall/src`, `static/shared`, `static/portal-cutsheet/src`.
- `a11y-enforcer/scripts/contrast.py` untuk setiap pasangan token (alpha dikomposit ke hex dulu).
- Simulasi CVD sendiri (Machado 2009, deuteranopia/protanopia, jarak OKLab).

**Tidak dijalankan (sesuai brief):** `gate.mjs`, `.taste-skill/build.json`, `photos.mjs`, `icons.mjs`, `type.mjs`, `consistency.mjs`.

**Batasan jujur:**
- Semua screenshot diambil di iframe **735 px**. Lebar 1440 px **tidak terlihat live**. Angka untuk 1180/1440 di §3 adalah perhitungan, bukan pengamatan.
- Motion tidak bisa dinilai dari still. Kritik "kaku" di §4 berasal dari membaca CSS/kode (mis. drawer menganimasikan `grid-template-columns`), bukan dari menonton.
- Usulan visual belum dirender. Kontras sudah dihitung, tetapi komposisinya belum dilihat di layar.

**Urutan otoritas dan cara konflik diputuskan:**

| # | Otoritas | Contoh konflik di spec ini | Keputusan |
|:-:|---|---|---|
| 1 | Batasan Forge/CSP + kontrak SSOT (semantik state, INV-15, copy contract, 0 idle rAF, non-occluding) | taste-skill: "never violet" (hue 270–330) vs SSOT UI-D4: bay = magenta `#D16BD6` | **SSOT menang.** Magenta bay tetap (sudah lolos uji CVD SSOT). |
| 1 | Gate: dilarang shadow, semua fungsi gradient, blur filter | craft.md menyarankan shadow untuk depth | **Gate menang.** Depth diganti lewat langkah surface + 3 tone flat di cutaway. |
| 2 | WCAG 2.2 AA | Light fault `#C2410C` di `raise` = 4.37:1 | Diganti `#B03A0A` (5.13:1). |
| 3 | taste-skill (pemimpin) vs frontend-design (pembanding) | Panel step ≥1.3:1 (taste) | Deviasi yang disengaja, lihat §2.4. |
| 4 | Estetika lain | — | — |

> Catatan: bagian **estetika** UI-D1/D3/D6 (label uppercase 11 px, title block di setiap tab, hairline opak, satu easing) justru yang diminta founder untuk dirombak. Bagian **kontrak** UI-D1..D8 (CSP, palet state, glyph path, push drawer, 0 idle rAF, Guilloche deterministik) tidak berubah.

---

## 1. Roast jujur: kenapa UI ini terbaca "AI slop" dan generik

### 1.1 Vonis

Drawing Set saat ini adalah **tema devtool gelap yang memakai kostum lembar teknik**. Semua tanda "drafting" (mono uppercase, kotak hairline, title block, meta bertitik-tengah) dipakai **merata di setiap elemen**. Hasilnya tidak ada yang menonjol, termasuk bintang utamanya. Gambar teknik sungguhan justru sebaliknya: lembar gambarnya lebar, title block cuma satu di pojok, dan anotasinya ditarik ke margin dengan garis penunjuk.

Kalibrasi frontend-design menyebut 5 pola klise generator. UI ini kena **3 dari 5** `[fd]`:
- **(2)** Near-black dengan satu aksen terang: slate kebiruan `#0B0F14` + cyan `#56D4F5`. Ink `#E6EDF3` dan beberapa hue drift identik dengan palet dark GitHub Primer.
- **(3)** Hairline + radius 0 + kolom padat.
- **(5)** Label mono ALL-CAPS di atas semua hal; meta bertitik-tengah (`HALL H1 · REV 9362 · PLAN -------- · SHEET 1/5`); label `WORD — fragment` (`MCP Envelope — lot-health`); dan audit sendiri sudah mengusulkan tombol berpanah (`Open Rack Wall (2,048 GPUs) →`).

### 1.2 Temuan terurut (paling merusak lebih dulu)

**Must fix: menghalangi tugas utama, merusak aksesibilitas, atau mempermalukan di depan juri**

| ID | Di mana | Masalah | Kenapa penting | Tag |
|---|---|---|---|---|
| R-01 | `panel_03`, `panel_04a`, `panel_04b` | **Bintang utamanya kelaparan ruang.** Dengan drawer terbuka di 735 px, Rack Wall hanya ~106 px tinggi = **13.6%** dari iframe 777 px. Masthead 2 baris ~100 px + KPI 200 px + toolbar/filter ~278 px memakan sisanya. Tanpa drawer (`panel_02`) pun wall cuma ~338 px (**43%**). | 2.048 GPU adalah alasan juri ingat produk ini. Di sini wall kalah luas oleh panel kontrol. | [review] |
| R-02 | Semua sheet, terutama `panel_05a`, `panel_06`, `panel_07a`, `panel_08b` | **Ledger 6 kotak sama besar diulang di setiap sheet (≈200 px).** Di Waves/Lots/Logs/MCP konten utama terdorong ke bawah lipatan; forest plot di `panel_06` baru mulai di y≈490. Di sel "Open faults" angka `9` mengambang di dasar kotak setinggi ~110 px yang kosong. Enam tombol `i` 20 px berbingkai menambah kebisingan. | Setiap sheet kehilangan seperempat layar untuk angka yang sama. | [review] [a11y] |
| R-03 | `panel_02`, `panel_03` | **Banjir kontrol:** 6 chip + 7 `<select>` native + Reset + Seed/N/Generate cascade + `?` + Solve + segmented 3 tombol + Hall Tilt. Di stage 375 px ini wrap jadi **8–9 baris (288 px)**. Generator cascade (alat demo/QA) bobotnya sama dengan aksi utama. `<select>` native membawa chevron OS dan popup terang ke UI gelap. | Pengguna baru tidak tahu harus mulai dari mana; juri melihat "form", bukan "instrumen". | [review] [taste] |
| R-04 | `panel_02b` dan semua panel | **Cyan ada di mana-mana, jadi tidak berarti apa-apa.** SSOT: cyan = satu-satunya aksen "certified". Di `panel_02b` saja cyan dipakai untuk fokus search, tab aktif, tombol Solve, segmen Optimal, halo hover, border tooltip, dan label slot. | Saat sertifikat muncul, warnanya sudah "habis" dipakai chrome. | [review] [taste] [fd] |
| R-05 | Semua panel | **ALL-CAPS mono 10–11 px jadi suara default:** tab, tombol, judul seksi, chip, header tabel, label KPI, caption, ticker. Akar masalahnya `.hs-meta` (**147 pemakaian**) + `.hs-btn`, `.hs-chip`, `.hs-tab`, `.hs-seg-btn`, `.hs-table th`, `.hs-section-title`, semuanya uppercase. Ditambah **69 `fontSize` inline** di TSX. | Uppercase mono kecil adalah teks paling lambat dipindai, dan semua label "berteriak" sama kerasnya. | [review] [taste] [fd] |
| R-06 | `panel_01`, `panel_04a`, `panel_05a` | **Kotak dalam kotak dalam kotak.** `panel_01`: halaman → frame wizard → frame step → frame progress. `panel_04a`: drawer → kartu sertifikat → seksi savings → 2 kotak metrik. `panel_05a`: frame daftar wave → kartu wave → tombol berbingkai → banner hijau berbingkai. Semua hairline opak (`#243041` / `#37475E`), jadi struktur "digambar dua kali": oleh jarak dan oleh garis. | Inilah sumber kesan "anak magang bikin dark theme": tidak ada keputusan mana yang penting. | [review] [taste] |
| R-07 | Beberapa panel | **State rusak atau kontradiktif yang terlihat juri:** <br>• `panel_07b`: header tabel sticky menimpa baris isi (P0-3). <br>• `panel_07a/07b`: Drift menampilkan **"0 SLOTS"** + "No open drift findings in the latest reconciliation run" padahal rekonsiliasi **belum pernah jalan** (nol ≠ belum jalan) (P0-2). <br>• `panel_03`: chip `FAULTED · BAY QUARANTINED` tepat di atas kalimat *"No active Bad-Bay or Card-Suspect escalation."* Ini fallback di `SlotDrawer.tsx:171` yang mengabaikan status bay. <br>• `panel_05a`: progress bar wave tampil sebagai garis terang selebar penuh padahal `0/8 VERIFIED`, jadi terbaca 100%. <br>• `panel_02` (baseline sebelum v2.10.0): kartu SPC-D tertimpa SPC-Z. <br>• `panel_01`: banner "queued" saat progress DONE 100% (audit: sudah diperbaiki di kode, **verifikasi live**). <br>• Masthead `PLAN --------`: placeholder garis yang terbaca seperti error. <br>• `panel_08b`: Markdown mentah (`#`, `|---|`) dan jawaban Captain yang **mengaku tidak bisa menafsirkan** fakta (P1-2). | Juri menilai kejujuran dan kerapian. Kontradiksi seperti ini meruntuhkan klaim "deterministic, certified". | [review] [copy] [taste] |
| R-08 | `panel_01` | **Onboarding tanpa jalan.** Enam tab step sama berat dalam grid 3×2; tombol jargon (`PROBE CAPABILITIES`, `RUN DETECTIVE NOW`, `CREATE EPOCH SEAL (SPC-A)`); setelah DONE tidak ada langkah berikutnya; judul ganda (judul halaman Jira + title block internal). | Juri yang baru install tidak punya tombol "selanjutnya". | [review] [copy] |
| R-09 | Token & markup saat ini | **Gagal AA (dihitung dengan `contrast.py`):** `--hs-text-3 #6B7C8F` untuk placeholder & hitungan filter = **4.49 / 4.17 / 3.79 : 1** di bg-0/1/2. Border input `#37475E` di bg-0 = **2.04:1** (1.4.11 butuh 3:1). Light cyan `#0284C7` di putih = **4.10:1**; light warn `#A16207` di bg-2 = **4.38:1**. **Markup:** tombol tutup bernama "×" (dibaca "times") di `GlobalPage.tsx:932/951/960`; grid ARIA tidak punya tab stop sebelum ada sel terpilih (`tabIndex` semua sel = −1, `RackWall.tsx:640`), jadi pengguna keyboard tidak bisa masuk; grid itu memakai `.visually-hidden:where(:not(:focus-within))`, jadi saat sel difokus seluruh grid tersembunyi bisa muncul ke layout (**perlu cek manual**). | AA adalah otoritas #2; token yang gagal tidak boleh dibawa ke V2. | [a11y] |

**Should fix: membuatnya terasa generik, tidak konsisten, atau belum jadi**

| ID | Di mana | Masalah | Tag |
|---|---|---|---|
| R-10 | `panel_02b` | Halo blast-radius mengisi **1.024 sel dengan garis cyan solid** di dua band penuh. Fault di R03 dan bay magenta di R02 tenggelam justru di area yang sedang dijelaskan. Tooltip berbingkai cyan menutup sel. | [review] [taste] |
| R-11 | Semua | **Skala tipografi rata:** angka terbesar `$3,814.40/hr` hanya 24 px, mono yang sama dengan label 10 px (rasio 2.4×; craft.md minta ≥6×). Tidak ada kontras editorial. | [taste] [fd] |
| R-12 | `panel_05b` | IssuePanel light terasa seperti **wireframe yang ditempel ke Jira**: kotak abu di halaman putih, mono di semua teks, sel wrap (`SPC-`/`A`, `DEMO-H100-`/`01025`), string dev `NONE pending=0 · acked=0 · rejected=0`. Seal satu-satunya yang berkarakter, tapi pucat 64 px. | [review] [copy] |
| R-13 | `panel_06` | Forest plot di bawah lipatan; garis θ digambar **merah-fault putus-putus** (warna fault dipakai untuk ambang); baris karantina ada di **paling bawah** (urut ID, bukan urut temuan); label kanan menduplikasi tabel di bawahnya. | [review] [taste] |
| R-14 | Ticker semua panel | Ticker bicara ke developer: `Listening on hotswap.v1.fleet · 0 idle rAF frames`. Event: `WAVE_PLANNED W:01MAC4JN hint 1419 ms`. | [copy] |
| R-15 | Kode (bukan still) | **Kenapa terasa kaku:** drawer menganimasikan `grid-template-columns` (layout + resize canvas per frame); tab, chip, dan popover tidak punya transisi sama sekali; `<select>` OS memutus kontinuitas; toolbar yang wrap membuat konten melompat. | [fd] [taste] |
| R-16 | `panel_02`, `panel_08b` | Chip kapabilitas `SQL RT LLM MCP JSM` hijau berbingkai di masthead (terpotong jadi `LL` di `panel_02`); di `panel_08b` ada 12 chip, 10 di antaranya `FACT:`, dengan satu duplikat. Ini pola "badge spam". | [review] [taste] |

**Nice to have**

| ID | Di mana | Masalah | Tag |
|---|---|---|---|
| R-17 | `panel_08a` | Jargon di modal: `SANDBOX-SAFE EXPORT (ZERO BLOB: URI)`. | [copy] |
| R-18 | `panel_02` | Spare cover `H100 1390d` (3,8 tahun). Angka di luar rentang wajar tanpa konteks. Tampilkan `> 1 year`, angka persis di popover INV-15. **Verifikasi data seeder.** | [review] |

### 1.3 Akar masalah struktural (kenapa ganti warna saja tidak cukup)

1. **337 prop `style={{…}}` di 18 file TSX** (terbanyak: `AdminPage` 60, `WavesTab` 44, `RmaLotsTab` 42, `McpCaptainTab` 41, `LogDriftTab` 35). CSP tidak memblokirnya (Preact menulis lewat CSSOM), jadi live tetap "0 CSP violations". Tapi **rombakan token tidak akan menjangkau elemen-elemen ini**. → UI-V2-02.
2. **147 pemakaian `.hs-meta`** = satu kelas yang menjadi sumber utama ALL-CAPS mono. → Retype satu kelas memperbaiki sebagian besar suara UI sekaligus (UI-V2-01).
3. **Hairline opak** (`--hs-line #243041`) dipakai sebagai border setiap container, bukan hanya di antara pane.
4. **Cyan dipakai sebagai warna "terpilih"** untuk chrome (tab, seg, filter, focus), bukan hanya untuk "certified".

### 1.4 ui-compare: cara produk lain menyelesaikan masalah yang sama `[review]`

> Pola umum dari pengetahuan publik. **Tidak ada layar nyata yang dibuka** (UXKIN belum diotorisasi).

| Produk / pola | Filter | Porsi kanvas | KPI | Panel detail | First run |
|---|---|---|---|---|---|
| Linear (issue views) | Satu tombol **Filter** → popover; filter aktif jadi pill yang bisa dihapus, satu baris | Daftar ≈ 85–90% | Tidak di kanvas; hitungan di header grup | Peek/side panel, Esc menutup | Impor/buat item pertama, hint keyboard |
| Vercel (dashboard) | Search + 2–3 dropdown, satu baris | Konten dulu | 0–1 baris ringkasan | Detail = halaman sendiri | Satu CTA "Import" |
| Datadog Host Map | Satu baris: Filter by / Group by / Fill by / Size by | Peta ≈ 80%+ | Tidak di peta; legenda di bawah | Klik host → side panel | — |
| Grafana | Baris variabel (dropdown), bisa di-collapse; kiosk menyembunyikan chrome | Panel mengisi layar | Stat panel | Drawer "inspect" | Panel checklist getting-started |
| Honeycomb | Query builder menciut jadi satu baris setelah dijalankan | Chart dulu | — | Hasil di bawah chart | Dataset sandbox |
| **HOTSWAP hari ini** | 6 chip + 7 select native + reset, **wrap 3–9 baris** | **Wall 13–43%** | 6 kotak sama besar, ~200 px, **di setiap sheet** | Push drawer (bagus) tapi menekan wall ke 106 px | 6 tile step sama berat; tidak ada aksi lanjut setelah seed |

**Yang dilakukan kebanyakan:** satu baris kontrol; filter di balik satu tombol + pill aktif; kanvas ≥ 75%; KPI kecil atau tidak ada di atas peta; legenda yang sekaligus jadi filter (pola "Fill by" ala Host Map); first run = satu aksi utama + checklist.
**Di mana HOTSWAP berbeda:** semua kontrol di atas panggung dan KPI diulang di setiap sheet. Perbedaan ini **merugikan**.
**Yang diubah:** §3.1.

### 1.5 Yang sudah benar (pertahankan)

Disiplin hue **di dalam wall** (graphite sunyi + vermilion fault, `panel_02`) sudah tepat. Push drawer (bukan overlay) itu benar. Guilloche seal adalah artefak tanda tangan yang asli. Coretan XID app-class di `panel_07a` menjelaskan "diabaikan" tanpa kata.

---

## 2. Arah visual: elevasi, bukan pivot. "Drawing Set v2: Carbon Sheet"

### 2.1 Satu ide dominan

> **Wall adalah gambarnya. Semua yang lain adalah catatan di margin.**
> Tidak ada kotak di sekitar informasi. Informasi ditarik dari objeknya dengan garis penunjuk (leader), diberi skala lewat tipografi, dan dipisahkan dengan jarak. Warna hanya berarti **state**, tidak pernah dekorasi.

### 2.2 taste-skill vs frontend-design (dua pendapat, satu keputusan)

| Sumbu | taste-skill (pemimpin) | frontend-design (pembanding) | Keputusan + alasan |
|---|---|---|---|
| Elevasi vs pivot | Lane **worktop/operations**: "fill the screen with the work, open tools at the selection, hold work still". Grade gelap boleh untuk tech. | Pertimbangkan **pivot ke lembar terang ("bond paper")**: gambar teknik sungguhan dicetak hitam di atas putih, dan near-black + satu aksen terang adalah klise #2. | **Elevasi, tetap gelap** untuk global page. (1) SSOT mengunci global page gelap. (2) 2.048 sel kecil: di dasar gelap fault punya pop luminans, sedangkan di putih 2.040 sel abu terang jadi bidang bising. (3) Video demo dan Hall Tilt + arc lebih terbaca di gelap. (4) Risiko 1 sprint. **Diadopsi dari fd:** chrome tanpa aksen (cyan hanya untuk certified), tanpa label mono, tanpa meta bertitik-tengah, tanpa `→`, dan ground bukan slate kebiruan. Itu cukup untuk keluar dari klise #2: yang tersisa bukan "aksen brand", tapi semantik data. |
| Tipografi | Dealt: **Instrument Sans** (judul 520, menu 470, tracking native). Sentence case; label 13/500; "never tracked capitals". | Pilih huruf yang berakar pada subjek (mis. turunan DIN dari papan rambu/rak); IBM Plex adalah pilihan default untuk brief "teknis". | **Instrument Sans** (OFL, variable wght 400–700) untuk semua UI dan angka hero. **IBM Plex Mono** dipertahankan **hanya untuk identifier mesin** (slot path, serial, hash, request id, angka di tabel padat), sehingga mono jadi bermakna: "ini bisa disalin ke terminal". Plex Sans dibuang. Turunan DIN (mis. Barlow) ditolak karena terminal membulat dan terasa tren 2018. |
| Garis | "Rules 1 px ink at 8–16%, never an opaque grey"; "never text in a box in a box". | "Visual structure is information": border hanya jika mengkodekan sesuatu. | Sepakat. Hairline jadi **ink alpha 9%** dan hanya di antara pane / di bawah header tabel. Kotak container dihapus. |
| Motion | Kontrol: hover 130–150 ms, press .97, menu 180/120 ms, sheet 280 ms; kurva expo-out untuk kedatangan. | Motion yang menjawab aksi itu bagus; satu momen orkestrasi > efek tersebar. | Gabungkan ke token §4.1. Tetap **0 idle rAF**, **tanpa loop**. |
| Panel step | Panel di dasar gelap harus ≥ 1.3:1 terhadap ground. | — | **Deviasi sadar**, lihat §2.4. |

### 2.3 Prinsip (cek setiap PR terhadap ini)

1. **Annotate, don't box.** Label menempel ke objeknya; tidak ada kotak di sekitar label. `[taste][fd]`
2. **Warna = state.** Chrome akromatik. Cyan hanya untuk certified/Optimal/seal. Fokus dan seleksi memakai ink. `[taste][review]`
3. **Satu angka hero per sheet**, ditulis besar dengan Instrument Sans; sisanya teks biasa. `[taste][fd]`
4. **Mono = identifier mesin.** Bukan label, bukan judul, bukan tombol. `[fd]`
5. **Sentence case di mana-mana.** Nol `text-transform: uppercase`. `[taste][fd]`
6. **Jarak dulu, garis kemudian.** Garis hanya di antara pane atau di bawah header tabel. `[taste]`
7. **Nol ≠ belum jalan ≠ tidak tersedia.** Setiap angka punya state "pending / stale / unavailable / zero" yang berbeda. `[taste]` (subskill operations)
8. **Satu tombol terisi per view** (aksi utama). Sisanya quiet/outline. `[taste]`

### 2.4 Token (level `tokens.css`) + hasil A11y Enforcer

Nilai lengkap ada di [`UI_V2_tokens.proposal.css`](./UI_V2_tokens.proposal.css). Semua rasio dihitung dengan `a11y-enforcer/scripts/contrast.py` (WCAG 2.2): teks ≥ 4.5:1; batas field, fokus, glyph state, dan sel state ≥ 3:1.

**Dark: global page ("Carbon")**

| Token | Nilai | Pada ground `#0E0F10` | Pada surface `#18191B` | Pada raise `#232427` | Peran |
|---|---|---|---|---|---|
| `--hs-ground` | `#0E0F10` | — | — | — | Stage **dan** chrome (satu ground) |
| `--hs-surface` | `#18191B` | 1.09 (dekoratif) | — | — | Drawer, popover, dialog |
| `--hs-raise` | `#232427` | — | — | — | Hover, seg terpilih, baris terpilih |
| `--hs-ink-1` | `#EDEBE7` | **16.12** | **14.78** | **13.04** | Teks utama, fokus, tombol utama |
| `--hs-ink-2` | `#ABA9A4` | **8.17** | **7.49** | **6.61** | Label, teks sekunder, arc greedy |
| `--hs-ink-3` | `#93918C` | **6.09** | **5.59** | **4.93** | Placeholder, catatan (lama `#6B7C8F` gagal) |
| `--hs-rule` | ink @ 9% (`#222323`) | 1.22 | — | — | Pemisah pane (dekoratif) |
| `--hs-edge` | ink @ 16% (`#323232`) | 1.50 | — | — | Tepi kontrol yang labelnya sudah mengidentifikasi |
| `--hs-field` | ink @ 40% (`#676766`) | **3.39** | **3.40** | — | Batas input/select (1.4.11) |
| `--hs-cell` | `#1E1F22` | 1.16 (sengaja sunyi) | — | — | Sel HEALTHY, tanpa stroke |
| `--hs-cell-empty` | ink @ 42% | **3.61** | — | — | Outline EMPTY |
| `--hs-fault` | `#F0603C` | **5.89** | **5.40** | **4.76** | vs sel sehat **5.06** |
| `--hs-warn` | `#E3B341` | **9.86** | **9.04** | **7.97** | vs sel **8.47** |
| `--hs-bay` | `#D16BD6` | **6.20** | **5.68** | **5.01** | vs sel **5.32** |
| `--hs-verified` | `#57D28A` | **10.04** | **9.21** | **8.12** | vs sel **8.63** |
| `--hs-optimal` | `#56D4F5` | **11.08** | **10.16** | **8.97** | vs sel **9.52**; hanya certified |
| `--hs-greedy` | = ink-2 | **8.17** | — | — | 1 px, opacity 50%, dash 4/4 |
| Drift | stale `#F2CC60` 12.41 · unrecorded `#F59E42` 9.00 · walkdown `#E5534B` 5.18 · conflict `#FF7AB2` 7.93 · unobserved `#8A8883` 5.42 | | | | unobserved diganti dari slate `#5B6B7F` |
| Tombol utama | label `#0E0F10` di fill `#EDEBE7` | **16.12** | | | Satu per view |

**Light: IssuePanel, Admin, Portal di host terang**

| Token | Nilai | Pada ground `#FFFFFF` | Pada surface `#F6F6F4` | Pada raise `#ECECE9` | Perubahan |
|---|---|---|---|---|---|
| `--hs-ink-1` | `#1B1B19` | **17.25** | **15.94** | **14.57** | |
| `--hs-ink-2` | `#4D4B47` | **8.70** | **8.04** | **7.35** | |
| `--hs-ink-3` | `#63615C` | **6.19** | **5.72** | **5.23** | |
| `--hs-field` | ink @ 52% | **3.55** | **3.46** | — | |
| `--hs-fault` | `#B03A0A` | **6.08** | **5.62** | **5.13** | dari `#C2410C` (4.37 di raise) |
| `--hs-warn` | `#946000` | **5.34** | **4.94** | **4.51** | dari `#A16207` (4.38 di bg-2 lama) |
| `--hs-bay` | `#A3239E` | **6.38** | **5.90** | **5.39** | dari ungu `#9333EA` → magenta, konsisten dengan dark |
| `--hs-verified` | `#126D36` | **6.43** | **5.94** | **5.43** | dari `#15803D` (4.24 di raise) |
| `--hs-optimal` | `#0A6A92` | **6.02** | **5.56** | **5.08** | dari `#0284C7` (4.10 di putih) |
| Sel state vs sel sehat `#E4E4E0` | fault 4.77 · warn 4.19 · bay 5.00 · verified 5.04 · optimal 4.72 | | | | semua ≥ 3:1 |
| Drift | stale `#8A6A00` 5.07 · unrecorded `#B45309` 5.02 · walkdown `#B91C1C` 6.47 · conflict `#BE185D` 6.04 · unobserved `#63615C` 6.19 | | | | |

**Batas pemakaian warna drift.** Angka drift di kedua tabel dihitung di atas ground. Di surface semuanya tetap ≥ 4.5, tetapi di `raise` empat warna turun: walkdown dark 4.19, unobserved dark 4.38, stale light 4.28, unrecorded light 4.24. Jadi di baris hover/terpilih teks drift memakai ink-1 dan warnanya hanya di glyph (≥ 3:1). `[a11y]`

**Deviasi sadar dari taste-skill: panel step 1.09:1, bukan 1.3:1.** Untuk mencapai 1.3:1 terhadap `#0E0F10`, surface harus sekitar `#2B2B2B`. Drawer 400 px berwarna abu-tengah di samping wall hitam akan terbaca seperti "kartu abu di atas hitam", persis kesan murah yang dikeluhkan founder. Drawer dipisahkan oleh langkah surface 1.09 + rule 1 px + gerak masuk. WCAG tidak mewajibkan kontras batas panel karena batas drawer bukan informasi yang dibutuhkan untuk memahami konten.

**Hasil simulasi buta warna** (jarak OKLab < 0.10 = harus dibedakan oleh bentuk, bukan hanya warna):

| Tema | Penglihatan | Pasangan yang terlalu dekat | Penanganan |
|---|---|---|---|
| Dark | normal | — | — |
| Dark | deutan | warn~verified 0.088; verified~greedy 0.063 | Hue SSOT tidak diubah. Glyph `!` vs `✓` wajib. Greedy adalah arc, verified adalah sel (bentuk berbeda). |
| Dark | protan | warn~verified 0.081 | sama |
| Light | normal | fault~warn 0.095 | **Fill style berbeda:** chip fault = fill solid + label putih (6.08:1), chip warn = outline + teks warn |
| Light | deutan | **fault~warn 0.013**, bay~optimal 0.026, fault~verified 0.082, warn~verified 0.092, verified~greedy 0.073 | Sama dengan di atas + bay selalu glyph `⊘` + hatch; optimal hanya garis solid. **Kritis di portal** (kartu merah DOA vs kartu amber "awaiting power-on"): kartu harus beda judul, glyph, dan fill, bukan hanya warna. |
| Light | protan | fault~warn 0.066, warn~verified 0.034, … | sama |

> Uji ΔE + CVD SSOT (UI-D4) harus **dijalankan ulang untuk set light** karena hue light berubah.

### 2.5 Tipografi

| Peran | Font | Ukuran / berat / leading | Dipakai untuk |
|---|---|---|---|
| Ribbon | Instrument Sans | **40 px tetap** / 560 / 1.05, satu baris dengan labelnya | Angka hero di ribbon Rack wall: `$3,814.40/hr` |
| Monument | Instrument Sans | `clamp(56px, 6vw, 88px)` / 560 / 0.95, tracking −0.035em | Momen penghematan certified, kartu penutup demo |
| Hero | Instrument Sans | `clamp(40px, 4.4vw, 64px)` / 560 / 1.05, −0.03em | Satu angka per sheet di Sheet 2–5. **Tidak di ribbon:** di 1440 px tingginya ±66 px, ribbon hanya 56 px |
| Figure | Instrument Sans | 28 / 560 / 1.05 | Angka di drawer (savings, verified count) |
| Title | Instrument Sans | 20 / 560 / 1.35 | Judul drawer, headline sheet |
| Lead | Instrument Sans | 16 / 400 / 1.5 | Kalimat temuan di bawah headline |
| Body | Instrument Sans | 14 / 400 / 1.5 | Teks drawer dan sheet |
| Label | Instrument Sans | 13 / 500 / 1.35, **sentence case**, tracking 0 | Tombol, tab, label metrik, header tabel |
| Identifier | IBM Plex Mono | 12 / 400–500, `tabular-nums slashed-zero` | Slot path, serial, hash, request id, sel tabel numerik |
| Key cap | IBM Plex Mono | 11 | Hanya `<kbd>` di dalam kontrol berlabel |

Rasio terbesar/terkecil: 88/12 = **7.3×** (craft.md: ≥ 6×). Font yang di-bundle: Instrument Sans variable (1 file, ~30 KB latin wght) + Plex Mono 400/500. **Plex Sans 400/500/600 dan Plex Mono 600 dibuang.** Plex Sans Condensed dibuang **hanya jika** file variable yang dipakai membawa axis `wdth`; tanpa itu, Condensed 500 tetap untuk tabel padat. Paket `@fontsource-variable/instrument-sans` 5.3.1 menyediakan dua file latin: `wght` (30 KB) dan `wdth` (57 KB). Axis di file `wdth` belum dibaca langsung, jadi pastikan di UI-V2-01. Semua OFL 1.1, di-bundle oleh Vite dari `node_modules`, nol jaringan saat runtime.

### 2.6 Ruang, bentuk, geometri

- **Spasi 4 px:** 4 · 8 · 12 · 16 · 24 · 32 · 48 · 64. Tidak ada nilai di luar skala.
- **Radius:** kontrol 4 px; popover/dialog 6 px; drawer menempel ke tepi = 0. (SSOT lama 2 px; 4 px masih "sharp" tapi tidak lagi terlihat seperti wireframe.)
- **Target:** kontrol global page 32 px (WCAG 2.5.8 minimal 24); portal 44 px.
- **Geometri shell:** masthead 48 · ribbon 56 (Rack wall) / 48 (sheet lain) · command bar 44 · ticker 24 · drawer `clamp(320px, 32vw, 400px)` · cage rail 112 px.

### 2.7 Amandemen SSOT (sudah diterapkan 2026-12-22, SSOT `05` v2.2)

Catatan perubahan resmi ada di SSOT `05` §6.0.1. Tabel ini hanya ringkasan.

| SSOT | Sekarang | UI-V2 |
|---|---|---|
| UI-D1 | Title block di setiap tab; hairline opak 1 px; sudut 2/4 px | Title block hanya di masthead; rule = ink alpha di antara pane; sudut 4/6 px. Larangan shadow, gradient, dan blur tetap. |
| UI-D2 | KPI Ledger ~64 px berisi 6 sel; drawer 420 px | Ribbon satu baris 56/48 px (tetap 6 KPI + INV-15); drawer `clamp(320, 32vw, 400)`; command bar satu baris; legenda = filter |
| UI-D3 | IBM Plex Sans/Condensed/Mono; skala 11/13/16/24/56/88; label 11 px uppercase +6% | Instrument Sans + Plex Mono (identifier saja); skala 12/13/14/16/20/28/ribbon 40/hero/monument; **tanpa uppercase** |
| UI-D4 | Greedy `#9FB0C3`; cyan juga untuk chrome; light hue lama | Greedy = ink-2; **cyan hanya certified**; light hue baru (§2.4); aturan fill-style di light |
| UI-D6 | Satu easing; 120/240/600 | Tiga easing (standard/enter/exit); token gerak vs warna terpisah; drawer 280 ms; 600 ms dan 5 signature beats tetap |
| §6.1 | Tabel token | Diganti §2.4 |
| §6.2 | Nama tab `Command · Waves & Custody · RMA & Lots · Log Drop & Drift · MCP & Captain` | `Rack wall · Swap waves · Lots & RMA · Logs & drift · Captain & MCP` |
| §6.12 | Aturan "optimal" ada di kontrak tapi **belum diimplementasi** di `tools/copy-lint.ts` | Implementasi di UI-V2-12 |

---

## 3. Arsitektur layout: stage-first

### 3.1 Command Center (Rack wall)

**Sebelum (diukur dari screenshot, iframe 735×777):**

| Lapisan | Tanpa drawer (`panel_02`) | Dengan drawer (`panel_03`) |
|---|---|---|
| Masthead | 52 px | ~100 px (2 baris) |
| KPI ledger | ~197 px | 200 px |
| Toolbar + filter | ~165 px | ~278 px (8–9 baris) |
| **Wall** | **~338 px (43%)** | **~106 px (13.6%)** |
| Cage strip / ticker | 28 px | ~58 + 28 px |

**Sesudah (dihitung):**

| Lapisan | 735×777 | 735×777 + drawer | 1180×780 |
|---|---|---|---|
| Masthead | 48 | 48 | 48 |
| Ribbon (1 baris, scroll horizontal di bawah 1100 px) | 48 | 48 | 56 |
| Command bar (1 baris, overflow "More") | 44 | 44 | 44 |
| Ticker | 24 | 24 | 24 |
| **Stage (wall + legenda 28 px)** | **613 (79%)** | **613 (79%)**, lebar 415 → auto-zoom ke band terpilih | **608 (78%)** |

**Wireframe ≥ 1100 px**

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ Hall H1   Rack wall  Swap waves  Lots & RMA  Logs & drift  Captain & MCP              │ 48
│                                               [ Find slot or serial      / ]  ● Live   │
├──────────────────────────────────────────────────────────────────────────────────────┤
│ $3,814.40/hr          9 open faults   1 bay quarantined   1 lot on hold   0 NetBox     │ 56
│ capacity offline      Spare nodes [ None | Available ]                                 │
├──────────────────────────────────────────────────────────────────────────────────────┤
│ [ Plan swaps  S ]   Greedy | Certified | Both   Tilt T   Fit        Filter (2)   More  │ 44
├────────────────────────────────────────────────────────────────────────────┬─────────┤
│ C1  ▢▢▢▢ ▢▢▢▢ ▢▢▢▢ ▢▢▢▢ ▢▢▢▢ ▢▢▢▢ ▢▢▢▢ ▢▢▢▢                                   │ SPC-A   │
│ C2  ......................................................................   │ 24      │
│ C3  .......................... 2,048-GPU WALL ...............................│ 2/wave  │
│ C4  ......................................................................   │ SPC-B … │
│ × Faulted 9   ! Warning 0   ⇄ Swapping 0   ⊘ Bay quarantined 1   Liquid 512  │         │ 28 legend = filters
├────────────────────────────────────────────────────────────────────────────┴─────────┤
│ ● Live    Wave planned   01MAC4JN   1.42 s                            ? Shortcuts     │ 24
└──────────────────────────────────────────────────────────────────────────────────────┘
```

**Wireframe 735 px + drawer (split-pane sempit)**

```
┌──────────────────────────────────────────────────────────────┐
│ Hall H1   Rack wall ▾                      [ / ]     ● Live  │ 48  tab → menu sheet
├──────────────────────────────────────────────────────────────┤
│ $3,814.40/hr offline   9 faults   1 bay   1 lot   0 NetBox ▸ │ 48  satu baris, scroll-x
├──────────────────────────────────────────────────────────────┤
│ [ Plan swaps ]  Fit   Filter (2)  More  ┃ H1.C1.R02.N01.G01  ✕│ 44
├──────────────────────────────┬───────────────────────────────┤
│ Band C1 (auto-zoom)          │  (cutaway, full-bleed)        │
│ R01 R02 R03 R04 R05 … R08    │                               │
│ ▢▢▢▢ ▣▢▢▢ ▢▢×▢ …             │  Faulted, bay quarantined     │
│                              │  H100-SXM5-80G  SPC-A         │
│ × 9  ⊘ 1  ! 0  ⇄ 0           │  …                            │
├──────────────────────────────┴───────────────────────────────┤
│ ● Live   Wave planned   01MAC4JN   1.42 s         ? Shortcuts│ 24
└──────────────────────────────────────────────────────────────┘
```

**Keputusan per elemen**

| Elemen | Sekarang | UI-V2 | Tag |
|---|---|---|---|
| Masthead | 2 baris di < 1180 px; chip kapabilitas berbingkai | 1 baris. Tab jadi menu sheet di < 900 px. Search ≥ 200 px dengan hint `/` (P1-6). Kapabilitas jadi **satu titik status** "Live" → popover berisi SQL / Realtime / LLM / JSM / MCP (teks SSOT §6.8). | [review][taste] |
| KPI | 6 sel × ~100 px, tombol `i` per sel | **Ribbon satu baris.** Angka hero `$3,814.40/hr` (40 px tetap, label di kanannya) + 5 metrik inline (angka ink-1 600 + kata ink-2). **Metrik itu sendiri adalah pemicu popover INV-15** (garis bawah titik-titik di angka); 6 tombol `i` dihapus. Spare cover tetap di ribbon sebagai metrik keenam, karena rumusnya per SKU, bukan per cage. Cage rail hanya berisi jumlah spare dan kapasitas. | [review][taste][a11y] |
| Toolbar | Solve, seg 3, Tilt, Seed/N/Generate, `?` | **Command bar satu baris, prioritas + overflow:** 1 Plan swaps (satu-satunya tombol terisi) · 2 view toggle (muncul **hanya setelah ada plan**) · 3 Filter (n) · 4 Fit · 5 Tilt · 6 Certificate · 7 More → *Random cascade…*, *Shortcuts*. Yang tidak muat pindah ke More (diukur via `ResizeObserver` saat resize: event-driven, bukan loop rAF). | [review][taste] |
| Filter | 6 chip + 7 `<select>` native | Tombol **Filter (n)** → popover 7 facet (Fault axis, SKU, Lot status, Job, Drift result, Cooling, Slot state) sebagai grup checkbox dengan hitungan + "Clear filters". Di ≥ 1100 px filter aktif tampil sebagai pill yang bisa dihapus di samping tombol. Nol `<select>` native. | [review][a11y] |
| Chip state | Chip berbingkai di toolbar | **Legenda = filter**: baris 28 px di bawah wall, glyph path + label + hitungan, klik untuk memfilter. Sekaligus mengajarkan kosakata glyph ke pengguna baru. | [review][taste] |
| Cage dock | Kartu berbingkai dengan `i` | **Rail teks** 112 px: `SPC-A` / `24 spares` / `2 per wave`. Nama cage = pemicu popover INV-15. Tetap jadi anchor arc. Di < 560 px menyempit ke 72 px (`SPC-A 24`). | [taste] |
| Drawer | 420/360 px, mendorong wall dengan animasi `grid-template-columns` | `clamp(320, 32vw, 400)`, **push** tetap (UI-D2), animasi transform + FLIP (§4). Saat stage < 560 px dan ada slot terpilih: **auto-zoom ke band slot itu**; Fit kembali ke seluruh hall; drawer ditutup → auto-fit 1× (P0-4). | [review][fd] |
| Ticker | 28 px, `0 idle rAF frames` | 24 px, sentence case, 3 event terakhir sebagai kolom (`Wave planned  01MAC4JN  1.42 s`). Penghitung rAF hanya di dev (`?debug`). | [copy] |

### 3.2 Onboarding & setup (Panel 1) + first run di global page

**Admin page (judul halaman sudah disediakan Jira; title block internal dihapus):**

```
Set up the demo hall
Seeds a sample hall with 2,048 GPUs so you can try fault triage, swap planning
and the certificate. Takes about 90 seconds.

  ✓  Ops project        IT Operations (ITO), request type Service request      Change
  ✓  Signing keys       Custody and bridge keys created.  Copy runner secret (shown once)
  ●  Capability check   Checking SQL, realtime, LLM and JSM…
  ○  Demo hall          2,048 GPUs, seed 20261222

  [ Set up demo hall ]     Clean up demo

  ─── selesai ───────────────────────────────────────────────────────────────
  Demo hall ready: 2,048 GPUs, 9 open faults, 1 bay quarantined.
  [ Open rack wall ]

  Try these first
  1  Click a red cell to see why that slot is faulted.
  2  Press S to plan swaps and compare them with the greedy baseline.
  3  Open the certificate and run the tamper test.

▸ Advanced setup (6 steps)
▸ Integrity sweep (0 open findings)
About
  Complementing Jira Assets. HOTSWAP-THERMAL runs on Atlassian with zero egress. It adds
  XID/DCGM fault triage, certified min-cost-flow spare planning, Ed25519 custody chaining
  and two-way NetBox reconciliation, and can link to existing Jira Assets objects.
```

- **Quick start** menjalankan step 1 (project JSM pertama yang bisa di-ADMINISTER + request type pertama, terlihat dengan tautan **Change**), step 3 (keys), probe, lalu step 6 (seed) secara berurutan memakai **resolver yang sudah ada** (orkestrasi di klien, tanpa backend baru). Setiap baris checklist memperbarui `aria-live="polite"`. `[copy][review]`
- **Error:** baris yang gagal menyebut step dan alasannya, plus tombol **Retry {step name}**. Isian tidak hilang. `[copy]`
- **Open rack wall:** navigasi lewat `router.navigate({ target: NavigationTarget.Module, moduleKey })` dari `@forge/bridge`. API ini ada di type definition versi yang terpasang, tetapi **belum dicoba live di Jira**. Jika gagal, tampilkan teks "Open Apps, then HOTSWAP-THERMAL".
- **Advanced setup:** stepper vertikal dengan judul sentence case: *Ops project and request type · Cages and NetBox bridge · Signing keys · Webtriggers and CLI · Workflow validator · Capabilities, demo data and cleanup*.
- **Daftar "Try these first"** memang bernomor karena isinya urutan nyata (aturan fd).

**Global page sebelum seed (empty state):** `No hall data yet.` / `Seed the 2,048-GPU demo hall in Setup. It takes about 90 seconds.` / **[Open setup]** (untuk non-admin: `Ask a Jira admin to run HOTSWAP-THERMAL Setup.`).

**Kunjungan pertama setelah seed:** strip 32 px di bawah command bar: `Start here: click a red cell, then press S to plan swaps.` + **Hide**. Hilang setelah Solve pertama; status disimpan per user di store KVS yang sama dengan toggle spare-nodes.

### 3.3 Sheet 2–5: satu titik fokus per halaman

**Swap waves (fokus: progres wave aktif + seal)**

```
┌ Waves ─────────────┬──────────────────────────────────────────────────────────┐
│ ITO-9651   Active  │ [seal 96]   0 of 8 swaps verified                         │
│ 0 of 8, 13 min     │             ▕░░░░░░░░░░░░░░░░░░▏   (track terlihat, 0%)   │
│                    │             Saves $3,771.76 in modeled cost.              │
│ 01MAC4FR17F9       │             Greedy baseline = first-come-first-served     │
│ Planned, 14 min    │             + nearest compatible spare                    │
│                    │ [ Simulate remote hands ]  Verify custody chain  Print    │
│                    │ cut-sheet  More                         Cancel wave       │
│                    │ Slot                 Spare            Scan state  Action  │
│                    │ H1.C1.R03.N02.G04    DEMO-H100-01025  Reserved    Simulate│
└────────────────────┴──────────────────────────────────────────────────────────┘
```
Di 735 px daftar wave jadi pemilih di header (`Wave ITO-9651 ▾`). Tombol utama kontekstual: *Simulate remote hands* saat JSM tidak ada atau mode preview, selain itu *Verify custody chain*. *Cancel wave* dipisah ke kanan + dialog konfirmasi. Banner hijau "Wave committed live" jadi toast. `[review][copy]`

**Lots & RMA (fokus: forest plot):** headline dari data → forest plot (§5.5) → *Show lot table* (disclosure) → papan RMA. Kolom RMA kosong diciutkan jadi satu baris `No open RMA cases.` (P1-3). `[taste][review]`

**Logs & drift (fokus: "apa yang akan diubah log ini")**
1. *Paste a GPU log*: textarea mono + 3 contoh + *Load log file…* (label bergaya tombol, input tersembunyi) → **Parse log** (dry run).
2. **What this log will change**: tiap sinyal satu baris besar: `XID 79 on H1.C2.R12.N03.G04` → `Marks the slot faulted. A second card failing in this bay within 30 days quarantines the bay.` XID 13 tercoret: `App-class error. No hardware action.` → **Commit to fleet**.
3. *Drift check*: state **belum jalan** / berjalan / `No drift found in the run at 14:02` / donut + temuan; tombol **Run drift check** (P0-2).
`[copy][taste]`

**Captain & MCP (fokus: percakapan Captain)**: ≥ 1100 px dua kolom (Captain 3fr / MCP console 2fr). Di bawah itu satu kolom scroll dengan tinggi natural (P0-1). Status kapabilitas jadi satu baris. Jawaban: Markdown aman di-render (heading, `code`, list, tabel → `.hs-table`); `Facts used (9)` sebagai disclosure tanpa duplikat; chip sumber `claude-sonnet-5-5`. `[review][copy]`

### 3.4 Jira IssuePanel (light, 415 px)

```
[seal 56]  Swap wave ITO-9651
           Active. 0 of 8 swaps verified.
           ▕░░░░░░░░░░░░░░░░░░▏
           Dual certificate verified, 0 violations    sha8 03a36357

Slot                      Spare              Status
H1.C1.R03.N02.G04         DEMO-H100-01025    Reserved
SPC-A
H1.C2.R10.N05.G06         DEMO-H100-01049    Reserved
SPC-B
…
Custody  Showing 12 of 16 legs. Open the full ledger in HOTSWAP-THERMAL.
NetBox bridge  Nothing pending.
```
- Ground `#FFFFFF` sama dengan view isu Jira, **tanpa kotak abu luar**. Struktur hanya dari jarak + rule 10%. `[review][taste]`
- Sel slot dan serial `nowrap` (mono 12). Cage jadi baris kedua di kolom Slot. `sha8` ditampilkan. Catatan `Showing 12 of 16` (P2-1). `[review]`
- Status `Reserved`/`Verified`/`Mismatch` memakai aturan fill-style light (§2.4). `[a11y]`
- Tanpa unit `vh` (modul auto-sized).

### 3.5 Copy deck (taste-copywriting) `[copy]`

Aturan: tombol 2–4 kata, sebut aksi + objek; sentence case; nol ≠ belum jalan; tidak mengarang angka atau fitur. **Kepatuhan §6.12:** tidak ada frasa terlarang; "optimal" hanya di komponen status sertifikat; definisi baseline greedy muncul di setiap tempat savings tampil; "Complementing Jira Assets" ada di About admin.

| Lokasi | Sekarang | UI-V2 | Catatan kontrak |
|---|---|---|---|
| Tab | `COMMAND · WAVES & CUSTODY · RMA & LOTS · LOG DROP & DRIFT · MCP & CAPTAIN` | `Rack wall` · `Swap waves` · `Lots & RMA` · `Logs & drift` · `Captain & MCP` | Amandemen §6.2 |
| Masthead | `HALL H1 REV 9362 PLAN -------- SHEET 1/5` | `Hall H1` (rev & plan sha8 di popover status; tidak ada placeholder garis) | |
| Search | `/ Slot or serial…` + `GO` | Label `Find slot or serial`, hint `/`, Enter mencari (tombol GO dihapus) | |
| Tidak ditemukan | — | `No slot or serial matches "H1.C9". Try a full path like H1.C2.R12.N03.G04.` | |
| KPI hero | `CAPACITY OFFLINE UNTIL HEALTHY` | `$3,814.40/hr` + `capacity offline until healthy` | |
| Spare nodes | `NONE (HARD STALL) \| AVAILABLE (CKPT)` | `Spare nodes`: `None, jobs stall` \| `Available, restart from checkpoint` | |
| Open faults | `9` + `C:8 · S:1 · U:0` | `9 open faults` → popover: `8 card, 1 slot, 0 unmapped` | C/S/U = `CARD_HW / SLOT_HW / UNMAPPED` (GlobalPage.tsx:831) |
| Bays | `D ≥ 2 / 30d` | `1 bay quarantined` → popover: `2 or more cards failed in the same bay within 30 days` | |
| Lots | `LOTS ON HOLD 1 · β-Binomial` | `1 lot on hold` (metode di popover) | |
| NetBox | `NETBOX PENDING 0 · Zero-egress` | `0 NetBox changes pending` | |
| Spare cover | `H100 1390d` | `H100 over 1 year` (angka persis di popover) | verifikasi seeder |
| Solve | `SOLVE (S)` | `Plan swaps` + `<kbd>S</kbd>` | |
| View toggle | `GREEDY \| OPTIMAL \| BOTH` | `Greedy` \| `Certified` \| `Both` | "optimal" dihapus dari toggle (bukan komponen sertifikat) |
| Tilt | `HALL TILT (T)` / `EXIT TILT (T)` | `Tilt view` `<kbd>T</kbd>` (toggle, `aria-pressed`) | |
| Fit | (tidak ada) | `Fit` (zoom 1×) | P0-4 |
| Cascade | `SEED 20261222 N 12 GENERATE CASCADE` | More → `Random cascade…` → field `Seed`, `Number of faults (8–20)`, tombol `Generate cascade`; seed tampil di samping plan | |
| Filter | `Axis: All`, `SKU: All`, … `RESET` | `Filter (2)` → `Fault axis`, `SKU`, `Lot status`, `Job`, `Drift result`, `Cooling`, `Slot state`; `Clear filters` | |
| Legenda | `FAULTED 9 · WARN 0 · SWAP 0 · BAY QUAR 1 · LIQUID CDU 512 · DRIFT OVERLAY 0` | `Faulted 9` `Warning 0` `Swapping 0` `Bay quarantined 1` `Liquid-cooled 512` `Drift overlay` | |
| Tanpa hasil filter | — | `No slots match these filters.` + `Clear filters` | |
| Cage | `24 SPARES · CAP 2/WAVE` | `24 spares` / `2 swaps per wave` | |
| Slot drawer | `SLOT INSPECTOR` | Judul = slot path (mono); subjudul `Slot` | |
| Diagnosis fallback | `No active Bad-Bay or Card-Suspect escalation.` (juga saat bay QUARANTINED) | bayState = QUARANTINED tanpa headline → `Bay quarantined. {bay_reason}`; jika tidak ada keduanya → `No card or bay pattern found yet.` | bug `SlotDrawer.tsx:171` |
| Plan drawer | `CERTIFIED SWAP PLAN` | `Swap plan` + baris status `Optimal ✓  Dual certificate verified. 0 violations in 158 residual arcs.` | "optimal" bersebelahan dengan status sertifikat ✔ |
| Objective | `OBJECTIVE SAVINGS (INCL. π_j) $3,771.76 17.0% VS GREEDY ($18,406.43 VS $22,178.18)` | `Saves $3,771.76 in modeled cost` / `17.0% below the greedy baseline: $18,406.43 vs $22,178.18. Modeled cost includes job impact (π_j).` | baseline ✔ |
| Cash | `CASH-EQUIVALENT SAVINGS -$10.29` | `Costs $10.29 more in cash` / `Keeps the last H200-SXM5-141G in SPC-C for higher-impact faults. Stockout risk down 58.2%.` | tidak ada "savings negatif" yang membingungkan |
| Baseline | `GREEDY BASELINE = FIRST-COME-FIRST-SERVED + NEAREST COMPATIBLE SPARE` | `Greedy baseline = first-come-first-served + nearest compatible spare` (kata per kata, tanpa ALL-CAPS) | Ambil dari `GREEDY_BASELINE_LABEL` (`src/core/explain.ts`, SSOT `03` §4.4.6). Wajib di setiap tempat savings tampil. `WavesTab.tsx:40` memakai definisi lain yang di-hardcode: ganti |
| Certificate | `DUAL OPTIMALITY CERTIFICATE` | `Certificate` / `Optimal ✓  Dual certificate verified` | ✔ |
| Seal caption | `DUAL PROOF SEAL · 158 ARCS · 2MS · SHA8:03A36357` | `Checked 158 arcs in 2 ms` + `sha8 03a36357` (mono) | |
| Verify | `RE-VERIFY IN MY BROWSER` | `Verify in my browser` | |
| Tamper | (di bawah lipatan) | Judul `Tamper test` / `Change a copy of the certificate and verify again. The seal breaks where the math fails. The server copy is not changed.` / `Perturb a potential by −1` · `Swap two assignments` · `Reset copy` | |
| Download | `DOWNLOAD CERTIFICATE JSON` | `Download certificate` | |
| Wave actions | `VERIFY CHAIN FOR THIS WAVE · PRINT CUT-SHEET · CUT-SHEET PREVIEW · EXPORT SEALED BUNDLE (SPC-Z) · REMOTE-HANDS SIMULATOR (NOC) · CANCEL WAVE` | `Verify custody chain` · `Print cut-sheet` · `Preview cut-sheet` · `Export sealed bundle` · `Simulate remote hands` · `Cancel wave` | |
| Commit toast | `Wave committed live (ITO-9651 · tier J0).` | `Wave ITO-9651 committed. Remote hands can start scanning.` | |
| Per baris | (kolom NOC Action kosong) | `Simulate scan` | P2-2 |
| Log drop | `DEFAULT NODE CONTEXT (OPTIONAL) · PARSE · COMMIT TO FLEET` | `Paste a GPU log` / `Supports dmesg, nvidia-smi -q and dcgmi diag -j output. Nothing is saved until you commit.` / `Node context (optional)` / `Parse log` / `Commit to fleet` | |
| Warning parse | `WARNINGS: RELATIVE BOOT DMESG TIMESTAMPS ENCOUNTERED WITHOUT BOOTTIMEMS HINT; USED INGEST TIME.` | `Timestamps are relative to boot and no boot time was given, so ingest time was used.` | P2-3 |
| File | Native `Choose File` putih | `Load log file…` | P2-3 |
| Drift belum jalan | `0 SLOTS` + `NO OPEN DRIFT FINDINGS…` | `Drift check hasn't run yet.` / `Compares the custody ledger with the latest NetBox and telemetry snapshots.` / `Run drift check` | P0-2 |
| Drift nol | — | `No drift found in the run at 14:02.` | |
| Bridge | `UNSIGNED / NO PARTS` · `LAST RUNNER ACK: NEVER` · `SYNC MAILBOX NOW` | `No signed changes yet.` · `Runner hasn't acknowledged yet.` · `Sync bridge now` | |
| Captain prompts | `PLAN AN OPTIMAL SWAP WAVE AND COMPARE IT WITH GREEDY` | `Plan a certified swap wave and compare it with greedy` | "optimal" dihapus ✔ |
| Captain prompt baru | — | `Commit the planned wave` (memunculkan confirm card) | P1-2 |
| Captain input | `Ask Cage Captain (e.g. Check lot health…)` | Label `Ask Cage Captain` + contoh sebagai chip | |
| MCP modal | `SANDBOX-SAFE EXPORT (ZERO BLOB: URI). COPY OR SAVE…` | `Copy the JSON, or select all and save it as mcp-lot-health.json.` | |
| Kapabilitas MCP | — | `MCP: not detected. Use the console below (identical handlers).` | teks SSOT §6.8 |
| Admin buttons | `PROBE CAPABILITIES · SEED DEMO HALL · CLEANUP DEMO · RUN DETECTIVE NOW · CREATE EPOCH SEAL (SPC-A)` | `Check capabilities` · `Set up demo hall` · `Clean up demo` · `Run integrity sweep` · `Seal custody epoch (SPC-A)` | |
| Validator | `Never invoked` | `Not invoked yet` | |
| Ticker | `EVENT LOG Listening on hotswap.v1.fleet · 0 idle rAF frames · Press ? for keyboard map` | `● Live` … `? Shortcuts` | |
| Dismiss | `×` | Tetap glyph, `aria-label="Dismiss"` | a11y |
| Lots headline | — | `1 lot quarantined. LOT-H200-2609B: 14 of 64 failed, posterior mean 11.1%. Even the low end of its 95% interval is above the 5.0% threshold.` | Aturan `p_lo > θ` dan `n_eff ≥ 5` cocok dengan SSOT `03` dan `hazardEngine.ts:384`. `n` adalah `nEff` |

---

## 4. Smoothness & micro-interactions (tanpa melanggar 0 idle rAF)

### 4.1 Token motion

| Token | Nilai | Untuk | Reduced motion |
|---|---|---|---|
| `--hs-dur-press` | 80 ms | Skala tekan 0.97 | Tidak ada skala |
| `--hs-dur-hover` | 140 ms | Warna/fill hover | Tetap (perubahan warna, bukan gerak) |
| `--hs-dur-state` | 200 ms | Tab, toggle, popover buka | Opacity saja |
| `--hs-dur-exit` | 140 ms | Semua yang menutup | Instan |
| `--hs-dur-drawer` | 280 ms | Drawer push + FLIP wall | **0 ms** |
| `--hs-dur-tilt` | 480 ms | Hall Tilt | Tilt tidak tersedia (SSOT) |
| `--hs-dur-hero` | 600 ms | Morph arc delta, causality leader (SSOT) | **0 ms** |
| `--hs-stagger` | 40 ms | Urutan arc berdasarkan \|Δ\| | 0 |
| `--hs-ease-standard` | `cubic-bezier(0.2,0,0,1)` | Perubahan state di tempat (SSOT) | — |
| `--hs-ease-enter` | `cubic-bezier(0.16,1,0.3,1)` | Drawer, popover, tilt datang | — |
| `--hs-ease-exit` | `cubic-bezier(0.4,0,1,1)` | Pergi | — |

Di `@media (prefers-reduced-motion: reduce)` token gerak jadi 0 dan skala tekan jadi 1, sementara warna/opacity tetap (sudah ada di file proposal).

### 4.2 Interaksi spesifik

| Momen | Pemicu | Yang bergerak (hanya transform/opacity/warna) | Durasi / easing | Pengganti reduced-motion |
|---|---|---|---|---|
| Hover kontrol | pointer | background/warna | 140 / standard | sama |
| Tekan | pointerdown | `scale(0.97)` | 80 / standard | warna saja |
| Fokus | keyboard | outline 2 px ink, offset 2 | **tidak pernah dianimasikan** | sama |
| Ganti sheet | klik tab | indikator tab = satu elemen yang digeser `translateX` + `scaleX`; konten opacity 0→1 | 200 / enter | indikator melompat; konten instan |
| Drawer buka | klik sel / Solve / C | drawer `translateX(100%)→0`; **wall FLIP**: ukur rect lama/baru, terapkan `scale` terbalik di layer wall, animasikan ke identity, **satu kali redraw canvas** di akhir | 280 / enter | instan + satu redraw |
| Drawer tutup | Esc / ✕ | kebalikan + auto-fit 1× | 140 / exit | instan |
| Popover / filter / More | klik | opacity + `translateY(-4px→0)`; flip ke atas jika ruang < 260 px (P0-6) | 200 / enter; tutup 140 / exit | opacity saja |
| Callout hover di wall | pointer diam 120 ms (SSOT) | fade 100 ms; **melompat** ke sel baru, tidak menggeser | 100 | sama (fade boleh) |
| Fault baru | hint realtime | 3 pulsa × 400 ms di sel (SSOT), lalu 0 rAF | rAF hanya selama 1.2 s | cincin statis 2 px sampai sel dikunjungi |
| Solve | Plan swaps | arc digambar (`stroke-dashoffset`) dengan stagger 40 ms urut \|Δ\|; label Δ fade setelah arc-nya selesai; total savings muncul terakhir | 600 / standard | arc dan angka langsung final |
| Greedy ↔ Certified | toggle `g` | hanya assignment yang berbeda yang morph (SSOT) | 600 | final |
| Tilt | `t` | `perspective + rotateX` pada layer wall | 480 / enter | tidak tersedia; tombol menjelaskan alasannya |
| Seal draw | Worker progress | ring demi ring mengikuti progres **nyata** | sesuai worker | seal final |
| Seal fracture | Tamper test | segmen yang melanggar bergeser 3 px keluar + jadi vermilion | 240 / standard | warna saja |
| Seal re-knit | Reset | kebalikan | 240 | warna saja |
| Nilai KPI berubah | refetch | cross-fade nilai lama/baru + causality leader (SSOT, perbaiki P2-4) | 200 + 600 | titik "updated" statis di samping metrik sampai interaksi berikutnya |
| Toggle spare-nodes | klik | nilai ribbon opacity 60% + label `Updating…` selama round-trip | — | sama (tanpa spinner loop) |
| Loading | fetch awal | **skeleton statis**: frame rack (layer statis) langsung tampil, sel graphite, state mengisi saat data tiba; satu cross-fade 160 ms | — | tanpa fade |
| Toast | event | `translateY(-8px→0)` + opacity | 200 / enter | opacity |

### 4.3 Aturan implementasi

1. **Tidak pernah menganimasikan properti layout** (`grid-template-columns`, `width`, `height`, `top`). Hapus transisi `grid-template-columns` di `.hs-workspace`. `[fd]`
2. **Tidak ada animasi infinite** (`animation-iteration-count: infinite` = 0 di grep), tidak ada shimmer, tidak ada spinner loop. `[taste]`
3. rAF hanya selama animasi yang dipicu event, lalu berhenti. Penghitung idle-rAF dev harus 0 selama 10 s idle. (SSOT UI-D6)
4. Semua `getBoundingClientRect` dilakukan saat event (buka/resize), bukan per frame.
5. `scroll-behavior: smooth` hanya di `no-preference`.

---

## 5. Upgrade signature moments

### 5.1 Blast-radius hover (`panel_02b`) `[review][taste]`
**Yang terlihat:** 1.024 sel diisi garis cyan solid di band C1–C2. Fault R03 dan bay magenta R02 tenggelam. Tooltip cyan menutup sel. Cyan (certified) dipakai untuk konsep non-sertifikat.
1. **Balik logikanya.** Jangan mewarnai domain; **redupkan semua sel di luar domain ke 30%**. Sel di dalam domain tetap graphite, dan **fault/bay di dalamnya tetap 100%**, jadi justru makin menonjol. Gambar satu **hull outline** ink-1 1.5 px di sekeliling rack domain (satu path, bukan per sel).
2. **Callout jadi anotasi margin:** garis penunjuk 1 px (satu tekukan, cincin 4 px di sel) ke catatan di margin atas stage: `J-TRAIN-A` / `1,024 GPUs wait on this slot` / **`$2,406.40/hr`** (figure 28 px). Tidak ada kotak berbingkai di atas sel.

### 5.2 Isometric chassis cutaway (`panel_03`) `[taste][review]`
**Yang terlihat:** ~300×190 px di dalam kotak di dalam drawer, garis tipis seragam, label magenta menumpuk di atas tray, dan kontradiksi copy di bawahnya.
1. **Jadikan hero drawer, full-bleed** (tanpa frame), dengan **tiga tone flat per muka** (atas paling terang, sisi ke cahaya base, sisi jauh gelap; tanpa gradient) dan **tiga bobot garis** (struktur, part, hatch < 1 px). Hanya bay target yang berwarna.
2. **Label lewat leader**, sesuai pola gambar teknik: garis 1 px dari bay ke label di tepi lurus `GPU 1  Bay quarantined`. Tray slide (translate 280 ms) sekali saat drawer dibuka. Caption `Schematic` tetap (kejujuran UI-D5).

### 5.3 Hall Tilt + arc Optimal/Greedy (`panel_04a`) `[review][taste]`
**Yang terlihat:** tilt di stage 375 px tidak terbaca; arc keluar viewport ke atas filter bar (P0-4); greedy putus-putus putih seterang cyan; kotak `+$75.34` di tengah arc.
1. **Hierarki bobot:** Certified 2 px cyan 100%; Greedy 1 px ink-2 opacity 50% dash 4/4. Arc di-clip ke viewport (`overflow: hidden` + control point dijepit). Tilt hanya ditawarkan saat stage ≥ 640 px; saat tilt, legenda dan cage rail meredup supaya wall mendapat 100% perhatian.
2. **Δ sebagai garis dimensi**, bukan kotak: dua tick + nilai di titik tengah arc; hanya \|Δ\| terbesar ditulis 16 px, sisanya 12 px; **setiap** assignment yang berbeda wajib punya teks Δ yang tidak kosong (perbaiki bug 1-dari-3). Total `Saves $3,771.76` muncul terakhir sebagai figure di margin stage.

### 5.4 Guilloche seal (`panel_04b`) `[taste][review]`
**Yang terlihat:** aset terbaik, tapi terkurung kartu berbingkai; ✓ di tengah menyentuh `L1·L2` dan sha8; caption ALL-CAPS; tamper test terkubur di bawah.
1. **Beri ruang dan pisahkan teks dari rosette:** seal 220 px tanpa kartu; disc tengah hanya berisi path ✓ dengan jarak ≥ 8 px dari ring terdalam; `L1 · L2 · L3` dan `sha8` pindah ke caption di bawah (mono 12); ring luar 0.75 px, ring dalam 1 px, cyan dengan opacity bertingkat per ring supaya terlihat seperti cetak keamanan, bukan clip-art neon.
2. **Jadikan tamper test momen utama:** `Verify in my browser` dan `Tamper test` bersebelahan langsung di bawah seal. Fracture menggeser segmen 3 px keluar + vermilion, disertai satu baris hasil: `maxViolation 1 on 2 arcs. The certificate no longer holds.` Reset menyatukannya kembali.

### 5.5 Beta-Binomial forest plot (`panel_06`) `[taste][review]`
**Yang terlihat:** di bawah lipatan; θ dengan warna fault; baris karantina di paling bawah; 7 lot OK berimpit di 0–1%; label 9 px.
1. **Temuan dulu:** urutkan berdasarkan posterior mean menurun, jadi `LOT-H200-2609B` ada di **baris teratas**; headline kalimat di atasnya (copy deck §3.5). Baris karantina: CrI 3 px vermilion, titik 7 px, **label langsung di ujung bar** `14 of 64, 11.1% (95% CrI {lo}–{hi})`; lot lain 1.5 px ink-3 tanpa label kanan (detail di tooltip/tabel).
2. **θ sebagai garis referensi netral:** ink-2 putus-putus dengan label `Quarantine threshold θ = 5.0%` di ujung atas; sumbu 0–15% dengan tick 12 px; letakkan plot **di atas** papan RMA sehingga terlihat tanpa scroll di 735×777.

---

## 6. Spesifikasi eksekusi terkunci: `UI-V2-01..12` (urut prioritas)

### 6.0 Definition of done (berlaku untuk semua item)

- **DoD-1** `npm run gates` PASS (termasuk `check-ui-dist`, `copy-lint`, test).
- **DoD-2** 0 prop `style={…}` di file yang disentuh (rule ESLint dari UI-V2-02); 0 `style="` di dist HTML (sudah di-gate).
- **DoD-3** 0 idle rAF: penghitung dev tetap 0 selama 10 s idle setelah setiap interaksi baru.
- **DoD-4** Warna hanya dari token §2.4; 0 hex baru di TSX/CSS di luar `tokens.css` (grep).
- **DoD-5** Setiap animasi yang disentuh punya baris di §4.2 dan dicek dengan emulasi `prefers-reduced-motion: reduce`.
- **DoD-6** Re-capture di iframe Forge live pada 735×777 **dan** 1180×780; lampirkan ke PR.
- **DoD-7** Alur penuh dengan keyboard: fokus terlihat, Esc menutup, fokus kembali ke pemicu.

Ukuran: **S** ≤ ½ hari · **M** 1–2 hari · **L** 3–4 hari.

---

**UI-V2-01 · Fondasi "Carbon Sheet": token, font, dan retype kelas dasar** · `[taste][fd][a11y]` · **M**
- **File:** `static/shared/styles/tokens.css`, `static/shared/styles/fonts.css`, `static/rack-wall/src/styles/rack-wall.css`, `package.json` (devDependency `@fontsource-variable/instrument-sans`), `static/rack-wall/src/command/rackWallRenderer.ts`, `static/shared/palette.ts` (sumber warna renderer dan test ΔE).
- **Perubahan:**
  1. Ganti blok token dengan `docs/UI_V2_tokens.proposal.css`; alias lama tetap sampai UI-V2-02 selesai.
  2. Font: tambah Instrument Sans variable; Plex Mono 400/500; buang Plex Sans 400/500/600 dan Plex Mono 600; buang Plex Sans Condensed hanya jika axis `wdth` terverifikasi.
  3. Retype ke sentence case / sans 13 px: `.hs-meta`, `.hs-btn`, `.hs-chip`, `.hs-tab`, `.hs-seg-btn`, `.hs-table th`, `.hs-section-title`, `.hs-wizard-step-btn`, `.hs-filter-chip`, `.hs-ticker`, `.hs-wordmark`, `.hs-sheet-stamp`, `.hs-chassis-caption`, `.hs-skip-link`.
  4. Cyan allowlist: `--hs-optimal` hanya di `.hs-cert-*`, `.hs-btn-cert`, `.hs-chip-opt`, `.hs-arrow-opt*`, seal, dan arc certified di canvas. Fokus, tab terpilih, seg, dan filter memakai ink. Cyan di luar allowlist juga ada di TSX, bukan hanya CSS: verdict `NETBOX_STALE` (`LogDriftTab.tsx:64`, harus `--hs-drift-stale`), bay sehat di `ChassisCutaway.tsx:86/225`, label slot di `SlotDrawer.tsx:102` dan `RackWall.tsx:598`, serta `ShortcutDialog.tsx:71`.
  5. `.hs-table thead th` tidak sticky secara global; sticky hanya via `.hs-scroller .hs-table-sticky` dengan background opak (P0-3).
  6. Renderer canvas membaca warna via `getComputedStyle` saat mount/ganti tema (0 hex di renderer).
- **Acceptance:** grep `text-transform:\s*uppercase` di `static/**/src/**/*.css` = 0 · pemakai `--hs-optimal` dan `#56D4F5` di CSS **dan TSX/TS** ⊆ allowlist (script grep di PR) · test palet `wp11_palette_guilloche_model.test.ts` lolos dengan set dark baru dan ditambah untuk set light · tabel kontras §2.4 dijalankan ulang dengan `contrast.py` dan semua teks ≥ 4.5 / UI ≥ 3 · total byte `.woff2` di `dist/assets` ≤ sebelum · re-capture `panel_07b` tanpa header yang menimpa body (P0-3) · DoD.

**UI-V2-02 · Hapus inline style + gate lint gaya** · `[review][fd]` · **M**
- **File:** `eslint-rules/` (rule baru `hs/no-style-prop`), `eslint.config.js`, `tools/copy-lint.ts` atau `check-ui-dist.ts` (ban `text-transform: uppercase`), file TSX sisa yang belum disentuh item lain (337 kemunculan di 18 file).
- **Perubahan:** rule melarang prop JSX `style`. Geometri dinamis (posisi popover/callout, ukuran wall) di-set lewat helper `setCssVars(el, { '--hs-x': '12px' })` di layout effect (CSSOM `setProperty` pada custom property: aman CSP, bukan atribut). Style statis jadi kelas; warna status lewat atribut `data-state`. Setiap item lain membersihkan file yang disentuhnya; item ini menambah lint (mulai `warn`, jadi `error` di akhir sprint) dan membersihkan sisanya.
- **Acceptance:** `npx eslint` 0 pelanggaran `hs/no-style-prop` · `grep -r "style={" static/*/src` = 0 · gate uppercase aktif dan gagal pada fixture uji · re-capture tanpa regresi · DoD.

**UI-V2-03 · Shell Command Center stage-first** · `[review][taste][a11y][copy]` · **L**
- **File:** `static/rack-wall/src/surfaces/GlobalPage.tsx`, `static/rack-wall/src/command/RackWall.tsx` (cage rail, legenda), `static/rack-wall/src/command/SolvePlanDrawer.tsx` (hapus seg duplikat), `rack-wall.css`, baru: `static/shared/FilterPopover.tsx`, `static/shared/OverflowMenu.tsx`.
- **Perubahan:** semua yang ada di §3.1: masthead 1 baris + menu sheet < 900 px + titik status; ribbon 1 baris (metrik = pemicu INV-15, hapus 6 tombol `i`); command bar 1 baris dengan overflow prioritas; Filter (n) popover 7 facet tanpa `<select>` native; legenda = filter; cage rail teks; ticker 24 px; quick-jump hasil search menampilkan slot faulted/quarantined (P1-6); hapus GREEDY/OPTIMAL/BOTH ganda di drawer (P1-5); copy dari §3.5.
- **Acceptance:** tinggi stage (wall + legenda) **≥ 70%** iframe di 735×777, baik drawer tertutup maupun terbuka; **≥ 75%** di 1180×780 (angka `getBoundingClientRect` dicatat di PR) · command bar tidak pernah wrap di lebar stage 375 px · 0 `<select>` native di GlobalPage · ke-6 KPI hadir dan popover INV-15 bisa dicapai dengan Tab/Enter/Esc · search ≥ 200 px di 735 px · semua target ≥ 24×24 · P0-5 tertutup · DoD.

**UI-V2-04 · Jalur first-run: Setup → Rack wall → langkah pertama** · `[copy][review][taste]` · **M**
- **File:** `static/rack-wall/src/surfaces/AdminPage.tsx`, `GlobalPage.tsx` (empty state + strip "Start here").
- **Perubahan:** §3.2: Quick start (orkestrasi resolver yang ada, checklist live), `Open rack wall`, `Try these first`, Advanced setup sebagai disclosure, About ditulis ulang (P2-6), empty state global page sebelum seed, strip Start here.
- **Acceptance:** dari admin page: install dingin → wall ter-seed dalam **≤ 3 klik** (Set up demo hall → [konfirmasi project jika lebih dari satu] → Open rack wall) · banner tidak pernah "queued" setelah DONE · runner secret tampil sekali dengan tombol salin · baris checklist memakai `aria-live="polite"` · error menyebut step + `Retry {step}` · About memuat "Complementing Jira Assets" (test yang ada hanya mencocokkan frasa ini, jadi tidak perlu diubah) · 0 uppercase · DoD.

**UI-V2-05 · Pass signature wall: blast radius, arc, Δ, fit/auto-zoom** · `[review][taste][a11y]` · **L**
- **File:** `RackWall.tsx`, `rackWallRenderer.ts`, `rackWallModel.ts`, `rack-wall.css`.
- **Perubahan:** §5.1 + §5.3: sel tanpa stroke dan satu frame per rack; blast radius (redup luar 30%, hull ink, fault tetap 100%, callout margin + leader); arc di-clip + control point dijepit; bobot greedy/certified; Δ sebagai garis dimensi dan semua Δ berteks; auto-fit 1× saat Solve dan saat drawer ditutup; auto-zoom ke band saat stage < 560 px; tombol Fit (P0-4). Garis putus-putus `SWAP_IN_PROGRESS` bergerak 1.2 s saat slot masuk state itu, lalu diam: sekarang `rackWallRenderer.ts:258` menyalakan rAF terus selama ada wave aktif.
- **Acceptance:** unit test fungsi clamp: bbox arc ⊂ rect viewport · unit test model: setiap assignment berbeda punya Δ dengan teks tidak kosong · unit test reducer: zoom = 1 setelah drawer ditutup dan setelah Solve · unit test paint list: sel fault di dalam domain hover memakai `--hs-fault` opacity 1 · unit test renderer: `activeAnimation = false` 1.2 s setelah slot masuk `SWAP_IN_PROGRESS` · reduced motion: tanpa fly-to dan tilt · DoD.

**UI-V2-06 · Sistem overlay & motion (FLIP drawer, popover, toast)** · `[fd][taste][a11y]` · **M**
- **File:** `rack-wall.css`, `GlobalPage.tsx` (drawer, toast), `static/shared/ExplainPopover.tsx`, `RackWall.tsx` (FLIP hook).
- **Perubahan:** token §4.1 dan interaksi §4.2; drawer berbasis transform + FLIP wall (hapus transisi `grid-template-columns`); popover flip/clamp ke viewport (P0-6); indikator tab; cross-fade KPI + causality leader yang benar-benar menyala (P2-4); `Updating…` untuk toggle spare-nodes; skeleton statis.
- **Acceptance:** rekaman Performance saat drawer dibuka hanya berisi ≤ 2 Layout (awal/akhir), bukan per frame · unit test fungsi penempatan popover: tidak pernah keluar viewport untuk posisi pemicu mana pun · grep `infinite` di CSS = 0 · setiap baris §4.2 diverifikasi dengan reduced motion · leader 600 ms terlihat saat HARD STALL ↔ CKPT (rekaman) · DoD.

**UI-V2-07 · Isi drawer: cutaway slot, savings plan, seal + tamper** · `[taste][copy][review][a11y]` · **M**
- **File:** `SlotDrawer.tsx`, `SolvePlanDrawer.tsx`, `CertificateDrawer.tsx`, `static/shared/GuillocheSeal.tsx`, komponen cutaway isometrik.
- **Perubahan:** §5.2 + §5.4 + copy §3.5; fallback diagnosis yang sadar status bay (`SlotDrawer.tsx:171`); savings ditulis ulang (modeled vs cash + alasan + baseline); tabel assignment sel 2 baris tanpa clipping (P1-5); jarak label tengah seal + gap header histogram (P1-4).
- **Acceptance:** kolom Δ tidak terpotong pada drawer 320 px · string definisi baseline ada di setiap komponen yang menampilkan savings (cek copy-lint diperluas) · "optimal" hanya di komponen status sertifikat (rule UI-V2-12) · snapshot seal: hash sama → SVG sama; test geometri: bbox label tengah tidak overlap ring · "No active … escalation" tidak pernah tampil saat bayState = QUARANTINED (unit test) · DoD.

**UI-V2-08 · Lots & RMA: forest plot sebagai hero** · `[taste][review][copy]` · **M**
- **File:** `static/rack-wall/src/tabs/RmaLotsTab.tsx`.
- **Perubahan:** §5.5 + §3.3: plot di atas, urut temuan, θ netral berlabel, label langsung, headline dari data, tabel lot di balik disclosure dengan `nowrap` (P2-5), kolom RMA kosong jadi satu baris (P1-3). Seed 1 kasus RMA `OPEN_BENCH` (P1-3 bagian 2) adalah **dependensi backend opsional**.
- **Acceptance:** di 735×777 baris lot karantina terlihat tanpa scroll · garis θ tidak memakai `--hs-fault` · headline dihitung dari data (test dengan fixture lot lain) · ID lot/SKU tidak wrap · DoD.

**UI-V2-09 · Logs & drift: Run drift check + nol vs belum-jalan** · `[copy][review][taste]` · **M**
- **File:** `static/rack-wall/src/tabs/LogDriftTab.tsx`, opsional `src/app/seeder/seederService.ts` (rekonsiliasi awal saat seed).
- **Perubahan:** P0-2 tombol yang memanggil resolver **`startDriftRun` yang sudah ada** (`src/resolvers/main.ts:1757`, SSOT `04` §5.11) lalu membaca `getDriftRun`; empat state drift; panel "What this log will change"; contoh sentence case; input file berupa label tombol (P2-3); hapus backtick mentah di judul (P2-3); peringatan sentence case.
- **Acceptance:** setelah seed baru, sheet menampilkan `Drift check hasn't run yet.` (bukan "0") · setelah Run: donut dengan segmen nyata atau `No drift found in the run at HH:MM` · bridge kosong menampilkan `No signed changes yet.` · tidak ada tombol file native yang terlihat · DoD.

**UI-V2-10 · Captain & MCP: layout, Markdown aman, fakta** · `[copy][review][a11y]` · **L** (backend **M**)
- **File:** `static/rack-wall/src/tabs/McpCaptainTab.tsx`, `src/app/captain/captainRouter.ts`, `src/app/narration/narrationService.ts`, FactSheet `lot-health`.
- **Perubahan:** P0-1 layout (§3.3); renderer Markdown aman tanpa `dangerouslySetInnerHTML`; `Facts used (n)` dedup; FactSheet memuat `status`, `θ = 5.0%`, `p_lo > θ`; `maxTokens` cukup; quick prompt sentence case tanpa "optimal"; prompt `Commit the planned wave` (P1-2).
- **Acceptance:** tinggi console ≥ 240 px di 735×777 · test fixture: jawaban "Which lots are quarantined and why?" menyebut `LOT-H200-2609B`, statusnya, dan θ · unit test renderer: 0 token Markdown mentah (`#`, `|---|`, backtick) di output · jawaban berakhir dengan kalimat lengkap · DoD.

**UI-V2-11 · Swap waves + IssuePanel light** · `[review][copy][a11y][taste]` · **M**
- **File:** `static/rack-wall/src/tabs/WavesTab.tsx`, `static/rack-wall/src/surfaces/IssuePanel.tsx`.
- **Perubahan:** §3.3 (Waves) + §3.4 (IssuePanel): hero progres + seal, progress bar dengan track terlihat dan fill = verified/total, aksi kontekstual, Cancel wave terpisah + konfirmasi, `Simulate scan` per baris (P2-2); IssuePanel tanpa kotak luar, `nowrap`, sha8, `Showing 12 of 16` (P2-1), aturan fill-style light.
- **Acceptance:** IssuePanel 415 px tanpa sel slot/cage/serial yang wrap · unit test lebar progress (0/8 → 0%) · semua pasangan light sesuai §2.4 · 0 unit `vh` · DoD.

**UI-V2-12 · Gate aksesibilitas & copy** · `[a11y][copy]` · **M**
- **File:** `RackWall.tsx` (grid), `tokens.css` (`.hs-sr-only`), `GlobalPage.tsx` (tombol dismiss), `tools/copy-lint.ts`, `eslint-rules/`.
- **Perubahan:**
  1. Grid ARIA: `<button role="gridcell">` boleh tetap (diizinkan ARIA in HTML). Roving `tabindex` yang ada diberi tab stop awal: jika belum ada seleksi, sel fault pertama, atau sel pertama, mendapat `tabindex="0"`. Grid memakai `.hs-sr-only` yang **tidak pernah** muncul saat fokus; canvas menggambar cincin fokus untuk sel yang difokus (ink-1 2 px) dan menampilkan callout; region `aria-live="polite"` mengumumkan `H1.C2.R12.N03.G04, faulted, bay quarantined`.
  2. Tombol `×` → `aria-label="Dismiss"`.
  3. copy-lint: implementasi **aturan adjacency "optimal"** dengan allow-list komponen (CertificateDrawer, badge cert SolvePlanDrawer, baris cert Waves, baris cert IssuePanel); cek frasa wajib definisi baseline greedy di komponen savings.
  4. Aturan fill-style fault/warn di light theme (portal + IssuePanel).
- **Acceptance:** `a11y_scan.py` 0 error nyata (4 false positive label portal didokumentasikan) · copy-lint gagal pada fixture yang berisi "optimal" di luar allow-list dan pada savings tanpa baseline · cek manual NVDA: panah memindah fokus sel dan pengumuman terbaca, Tab keluar dari grid tanpa jebakan · uji CVD light dijalankan ulang (§2.4) · DoD. **Catatan:** axe-core tidak ada di proyek; jangan menambah dependensi tanpa persetujuan.

### 6.1 Cakupan bug audit → item UI-V2

| Audit | Item | Audit | Item |
|---|---|---|---|
| P0-1 MCP console tergencet | 10 | P1-3 Forest plot di bawah lipatan | 08 |
| P0-2 Tidak ada Run drift | 09 | P1-4 Jarak label seal, gap histogram | 07 |
| P0-3 Header sticky menimpa | 01 (CSS) + verifikasi 09/11 | P1-5 Tabel drawer terpotong, kontrol ganda | 03 + 07 |
| P0-4 Arc overflow, tanpa Fit, Δ kosong | 05 (+ Fit di 03) | P1-6 Search sempit, quick-jump fault | 03 + 12 |
| P0-5 Toolbar wrap 9 baris | 03 | P2-1 IssuePanel wrap, sha8, +4 legs | 11 |
| P0-6 Popover terpotong | 06 | P2-2 Kolom NOC Action kosong | 11 |
| P1-1 Onboarding | 04 | P2-3 Backtick, input file, BOOTTIMEMS | 09 |
| P1-2 Markdown Captain, fakta | 10 | P2-4 Pending toggle, causality leader | 06 |
| | | P2-5 Wrap tabel lot | 08 |
| | | P2-6 Footer About | 04 |

Temuan baru di luar audit: R-04 cyan di chrome (01), R-05/§1.3 uppercase & inline style (01, 02), kontradiksi diagnosis slot (07), progress bar 0/8 terbaca penuh (11), ticker dev-speak (03), drift nol vs belum jalan (09), grid ARIA & tombol × (12), lint "optimal" yang belum ada (12), CVD light (01 + 12).

### 6.2 Urutan sprint

1. **01** (semua bergantung padanya) → lint dari **02** dinyalakan sebagai `warn`.
2. **03** dan **04** paralel (file berbeda).
3. **06** → **05** → **07** (bergantung pada drawer/motion).
4. **08**, **09**, **10**, **11** paralel per tab (backend 10 bisa dimulai di hari 1).
5. **12** + lint **02** jadi `error` → re-capture 13 panel (DoD-6) → `npm run gates`.

---

## 7. Koreksi 2026-12-22

Ditemukan saat memverifikasi klaim sebelum dikunci ke SSOT. Isi di atas sudah diperbaiki.

| Yang salah | Yang benar |
|---|---|
| `<button role="gridcell">` disebut tidak valid | Valid menurut W3C ARIA in HTML. Masalah aslinya: grid tidak punya tab stop sebelum ada seleksi, dan bisa muncul saat difokus |
| Hero 40–64 px dipasang di ribbon 56 px | Tidak muat di layar lebar. Ribbon memakai 40 px tetap |
| Spare cover pindah ke cage rail | Rumusnya per SKU, jadi tetap di ribbon |
| UI-V2-09 butuh resolver baru `runDriftNow` | `startDriftRun` sudah ada; tinggal tombolnya |
| Definisi baseline greedy ditulis ulang | Harus kata per kata `GREEDY_BASELINE_LABEL`. `WavesTab.tsx` juga menyimpang |
| Semua warna drift dianggap lolos di semua surface | Empat warna gagal 4.5:1 di `raise`; ada aturan pemakaian |
| 13 chip `FACT:` di `panel_08b` | 12 chip, 10 di antaranya `FACT:` |
| Test About perlu diubah | Tidak perlu |
| (belum tercatat) | `palette.ts` masuk UI-V2-01; dash `SWAP_IN_PROGRESS` melanggar 0 idle rAF dan masuk UI-V2-05 |
