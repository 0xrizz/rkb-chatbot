---
title: Skema Vault Pengetahuan RKB
type: schema
domain: rkb-roastery
updated: "2026-12-06"
aliases:
  - skema vault
tags:
  - schema
  - governance
---

# Skema Vault Pengetahuan RKB

Dokumen ini mendefinisikan struktur kurasi luring untuk `hermes/knowledge/`.

## Struktur Direktori

- `index.md` — Peta navigasi utama dengan tautan relatif.
- `brewing-guides.md` — Panduan seduh manual, espresso, dan pemilihan ukuran gilingan.
- `entities/` — Profil varian kopi atau proses spesifik (contoh: [Cikasur Honey](entities/cikasur-honey.md)).
- `concepts/` — Konsep terroir, fermentasi, dan budidaya (contoh: [Terroir Argopuro](concepts/argopuro-terroir.md)).
- `comparisons/` — Perbandingan objektif antar proses atau profil seduh (contoh: [Full Wash vs Honey](comparisons/wash-vs-honey.md)).

## Aturan Kurasi

1. Setiap berkas wajib memiliki YAML frontmatter (`title`, `type`, `domain`, `updated`, serta opsional `aliases` dan `tags`).
2. Gunakan tautan relatif antar dokumen agar konsisten saat diindeks ke SQLite FTS5.
3. Dilarang mencantumkan data komersial dinamis (katalog aktif, tarif, maupun instruksi transaksi).
