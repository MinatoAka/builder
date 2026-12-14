# Builder — OpenCode Builder Tools

[![CI](https://github.com/MinatoAka/builder/actions/workflows/ci.yml/badge.svg)](https://github.com/MinatoAka/builder/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/MinatoAka/builder)](LICENSE)

Plugin server OpenCode (V2) berisi tool-tool khusus builder UI/painter:
tulis file dengan validasi, cek/start preview, screenshot yang benar-benar
dilihat model, dan daftar error yang sudah terfilter. Semua tool membalikkan
JSON kecil `{ ok, ... }` — tidak ada log mentah yang menguap jadi token.

## Tool

### `builder_write_file` — tulis file UI dengan validasi

Input: `{ path, content }` → Output: `{ ok, path }` (atau `{ ok:false, path, errors }`)

- Path harus di dalam proyek (`node_modules`/`.git` ditolak, symlink keluar proyek ditolak).
- Syntax JS/TS/JSX dicek **sebelum** menulis. File rusak ditolak — versi terakhir yang baik tetap utuh, dan daftar error-nya dicatat untuk `builder_get_errors`.
- Penulisan atomik (file temp + rename), jadi watcher/HMR dev server tidak membaca file setengah jadi. Menulis ke filesystem-lah yang men-trigger HMR Vite.

Lapisan cek syntax (yang tidak tersedia membuat hasil "tidak diperiksa", bukan error palsu):

1. `Bun.Transpiler` — runtime OpenCode (Bun).
2. TypeScript milik proyek (`node_modules/typescript`, `transpileModule` + diagnostics saja, tanpa emit/typecheck penuh).
3. `vm.Script` — hanya untuk JS polos non-ESM.

### `builder_preview` — preview jalan atau tidak, sekalian dinyalakan

Input: `{ port? }` (default: `server.port` di `vite.config.*`, lalu 5173) →
Output: `{ ok, url, running, started?, error? }`

- Server yang sudah jalan cukup di-probe, tidak di-start ulang.
- Bila mati, script `dev`/`start`/`preview` dari `package.json` dijalankan di background (package manager dideteksi dari lockfile), lalu ditunggu sampai merespons — termasuk bila Vite menggeser port karena bentrok.
- Mati total saat plugin unload (process-group di-kill, bukan cuma npm-nya).

### `builder_screenshot` — mata AI

Input: `{ url?, route? }` → Output: `{ ok, file }` + gambar PNG-nya

- Tanpa `url`, memakai preview yang sedang jalan (di-start dulu bila perlu); `route` menempel ke origin preview, mis. `/canvas`.
- Diambil dengan Chrome/Chromium headless (`--screenshot`, `--virtual-time-budget=5000` supaya SPA sempat render) — tanpa dependensi npm dan tanpa download browser.
- File disimpan di `<tmpdir>/builder-preview.png` dan dibalikkan sebagai file content, jadi model vision benar-benar melihat UI-nya. Model teks saja menerima catatan + path file.
- Browser dicari dari: opsi `browserPath` → env `BUILDER_BROWSER`/`CHROME_PATH` → PATH → path absolut umum. Tidak ketemu? Balasannya jujur `ok:false`, bukan sukses palsu.

### `builder_get_errors` — error rapi, bukan log mentah

Input: `{}` → Output: `{ ok, errors: [{ file, line, message }] }`

Sumbernya digabung dan ter-dedupe (maksimal 20):

1. Error syntax yang tercatat saat `builder_write_file` menolak file.
2. Error dari output tool `shell` yang lewat hook `execute.after` (mis. `npm run build` gagal) — diparse file:line-nya.
3. Buffer output server preview yang di-start plugin ini.
4. Probe Vite: file terakhir yang ditulis diminta transform-nya; HTTP error dari Vite diparse jadi error terstruktur.

File yang berhasil ditulis ulang bersih otomatis hilang dari daftar.

## Dokumentasi

Dokumentasi lengkap ada di folder [`docs/`](docs/):

- [Panduan Penggunaan](docs/panduan-penggunaan.md) — detail tiap tool, contoh input/output, workflow, contoh prompt
- [Konfigurasi](docs/konfigurasi.md) — cara daftar plugin, semua opsi, env, mematikan per proyek
- [Arsitektur](docs/arsitektur.md) — peta modul, alur tiap tool, keputusan desain
- [Troubleshooting](docs/troubleshooting.md) — gejala dan perbaikan umum
- [Hasil Test & Verifikasi](docs/hasil-test.md) — bukti test otomatis dan smoke test runtime

## Instalasi

### Cara 1 — installer satu perintah (disarankan)

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/builder/main/install.sh | sh
```

Yang dilakukan installer:

1. Men-clone repo ini (branch `main`) ke `~/.config/opencode/plugins/builder` — mengikuti `$XDG_CONFIG_HOME` bila diset.
2. Folder itu otomatis ditemukan OpenCode setiap startup, jadi **tidak perlu edit config sama sekali**.
3. Tidak menjalankan `npm install` apa pun (modul `@opencode/plugin` disediakan runtime OpenCode), dan mengecek apakah browser untuk screenshot tersedia.
4. Menjalankan installer lagi akan fast-forward pull ke versi terbaru.

Didukung di Linux, macOS, dan Termux. Di Windows pakai WSL2 untuk cara ini, atau langsung ke Cara 2.

Uninstall lewat installer:

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/builder/main/install.sh | sh -s -- --uninstall
```

Variabel installer yang tersedia: `BUILDER_DIR` (tujuan, default `<config>/opencode/plugins/builder`), `BUILDER_REF` (branch/tag, default `main`), `BUILDER_REPO_URL`. Setelah memasang, verifikasi dengan `opencode plugin list` — harus muncul baris `builder`.

### Cara 2 — clone manual + daftarkan di config

```bash
git clone https://github.com/MinatoAka/builder.git ~/builder
```

Lalu daftarkan di config global OpenCode (`~/.config/opencode/opencode.json(c)`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "/home/kamu/builder", "options": { "autoStart": true } }
  ]
}
```

Ganti path dengan lokasi clone kamu (JSON tidak mengenal `~`). Perubahan config terbaca live, tapi plugin baru dimuat setelah `/reload` atau sesi baru.

Prasyarat screenshot: Chromium/Google Chrome terinstall (atau set `browserPath`/`BUILDER_BROWSER`). Tanpa browser, tiga tool lain tetap jalan dan screenshot membalas `ok:false` dengan penjelasan.

## Opsi

| Opsi | Default | Keterangan |
|---|---|---|
| `enabled` | `true` | `false` = plugin tidak mendaftar tool/hook sama sekali |
| `autoStart` | `true` | `false` = `builder_preview` hanya mengecek, tidak menjalankan server |
| `previewPort` | — | Port default bila input tool kosong (mengalahkan deteksi config) |
| `previewTimeoutMs` | `15000` | Batas tunggu server selesai start |
| `browserPath` | — | Path biner Chrome/Chromium untuk screenshot |
| `screenshotWidth` | `1280` | Lebar window screenshot |
| `screenshotHeight` | `800` | Tinggi window screenshot |
| `screenshotTimeoutMs` | `30000` | Batas waktu satu pengambilan screenshot |

## Batasan yang diketahui

- Root proyek diambil dari `ctx.location` OpenCode (kanonik proyek bila tersedia).
- Cek syntax TS/JSX butuh salah satu: runtime Bun, atau TypeScript di `node_modules` proyek. Tanpa keduanya, file TS/JSX tetap ditulis (tanpa klaim) dan errornya akan ketahuan lewat probe Vite di `builder_get_errors`.
- `builder_preview` hanya menjalankan script yang sudah ada di `package.json`; ia tidak menginstall dependensi.
- Screenshot butuh model/browser pendukung gambar di sisi provider untuk benar-benar "terlihat"; file PNG-nya selalu tersedia di path yang dibalas.
- Hanya OpenCode V2 (`@opencode/plugin` 2.x). Tidak ada shim V1.

## Pengembangan

```bash
npm install
npm test          # 18 test: pure logic + wiring plugin (mock ctx) + auto-start preview asli
npm run typecheck # tsc --noEmit
```

Semua test offline (server http lokal sementara, tanpa API key/browser sungguhan).
