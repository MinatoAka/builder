# Builder — OpenCode Builder Tools

[![CI](https://img.shields.io/github/actions/workflow/status/MinatoAka/builder/ci.yml?branch=main&label=CI)](https://github.com/MinatoAka/builder/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/MinatoAka/builder)](LICENSE)
[![Version](https://img.shields.io/badge/dynamic/json?label=version&prefix=v&query=%24.version&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fbuilder%2Fmain%2Fpackage.json)](package.json)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-plugin%20server-blueviolet)](https://opencode.ai/docs/build/plugins)
[![Node.js](https://img.shields.io/badge/dynamic/json?label=node&color=brightgreen&query=%24.engines.node&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fbuilder%2Fmain%2Fpackage.json)](package.json)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Termux-lightgrey)
[![Support via Saweria](https://img.shields.io/badge/Support-Saweria-orange)](https://saweria.co/AKaAturDompet)

> **English summary:** UI/TUI builder tools for OpenCode: validated file
> writes, preview and screenshots, filtered build errors, layout/
> contrast/accessibility/security audits, web/APK builds, benchmarks and
> backtest sweeps, worktrees, an optimized web fetch, and tmux-based TUI
> capture/audit/matrix tools. Heavy tool groups stay hidden until their
> intent is detected. Full documentation below is in Bahasa Indonesia.

Plugin server OpenCode (V2) berisi 44 tool untuk pekerjaan builder
UI/TUI: tulis file tervalidasi, preview dan screenshot, audit layout/
keamanan/dependensi, build web/APK, benchmark dan backtest, worktree,
webfetch teroptimasi, dan tool TUI tmux. Semua tool membalikkan JSON
kecil `{ok, ...}` — bukan log mentah yang menguap jadi token.

![Demo output builder_web_studio: JSON dengan state_line "△ issues — 6 gagal" dan grammar ● running / ○ stopped / ● pass](docs/assets/builder-studio-demo.png)

*Ilustrasi output nyata grammar `state_line` — screenshot capture asli via `builder_screenshot` (Chrome headless lokal, tanpa layanan gambar AI).*

## Auto-hide per grup

Hanya 10 tool inti yang selalu tampil (`write_file`, `preview`,
`screenshot`, `get_errors`, `list_files`, `check_painter`, `set_route`,
`set_theme`, `worktree`, `webfetch`). Sisanya per grup — build, audit,
clean, tui, bench — disembunyikan dari request model sampai niatnya
terdeteksi dari pesanmu (dan menempel per sesi), atau lewat
**`/builder-on`** / **`forceOn: true`**; **`autoHide: false`** mematikan
penyembunyian. Beban skema selalu-tampilnya terukur: 10 tool inti itu
saja (6.377 char nama+deskripsi+input, ~1,6rb token aproksimasi),
sisanya nol biaya di sesi biasa.

## Fitur

| Tool | Fungsi singkat |
|---|---|
| `builder_write_file` | Tulis file UI dengan cek path di dalam proyek + validasi syntax JS/TS/JSX sebelum menulis. File rusak ditolak, HMR menerima file utuh (tulis atomik). |
| `builder_check_painter` | Cek syntax file painter JS/TS atau SVG yang sudah ada di disk sebelum preview → `{ok, valid}`. |
| `builder_preview` | Cek dev server jalan atau belum (port dari config/5173); bila mati, menjalankan script dev dari `package.json` sampai merespons. |
| `builder_screenshot` | Ambil PNG preview yang sedang jalan (Chrome/Chromium headless) dan balikkan gambarnya ke model — mata AI, bukan tebakan dari kode. Butuh browser terinstall. |
| `builder_get_errors` | Error build/syntax sebagai daftar rapi `{file, line, message}` (maks. 20) dari validasi write, log shell, buffer preview, dan probe Vite. |
| `builder_set_route` | Simpan route yang akan dibuka screenshot berikutnya (mis. `/camp/1`) — AI tidak nebak URL. |
| `builder_set_theme` | Simpan tema `light`/`dark` untuk screenshot (emulasi `prefers-color-scheme` Chrome) — tes dua tema tanpa edit file tema. |
| `builder_list_files` | Lihat struktur proyek sadar-gitignore (path relatif) dengan filter opsional `ext`/`pattern` (smart-case)/`type` — AI tidak nebak nama file. |
| `builder_build_web` | Build production web (script `build`) dan laporkan direktori outputnya — bukti code bisa di-build, bukan cuma jalan di dev. |
| `builder_build_apk` | Build APK debug/release (Flutter/Gradle terdeteksi otomatis) dan laporkan path APK-nya — log Gradle panjang dipotong jadi JSON error pendek. |
| `builder_web_studio` | Web Studio (pilot): satu alur preview (atau URL eksplisit) → screenshot → audit terpilih (layout/contrast/accessibility/performance/web_security/secrets/slop/slop_rendered, deps bila diminta) → build opsional, satu laporan; `failOnSlop` menahan build dan menyertakan saran perbaikan (tanpa mengubah file); baseline known-failures tidak pernah dilaporkan clean. |
| `builder_apk_studio` | APK Studio (pilot): build APK (default) atau pakai yang terbaru → audit statis APK + keamanan + scan slop sumber (strings/layout) → deteksi runtime jujur via adb (deteksi saja, screenshot runtime tidak dikarang); `failOnSlop` memindai sumber sebelum build dan menahan build bila terpicu. |
| `builder_clean` | Bersihkan output dir web terdeteksi (`dist/` dst.), `node_modules/.vite`, dan cache preview/build lain. Source tidak disentuh. |
| `builder_audit_layout` | Cek overflow horizontal, teks terpotong, dan elemen bertumpuk pada route (DOM via Chrome CDP). |
| `builder_audit_contrast` | Cek kontras teks vs ambang WCAG (4.5:1 / 3:1 teks besar) → `{ok, score, issues}`. |
| `builder_audit_performance` | Ukuran bundle output build (KB) + waktu load preview (ms). |
| `builder_audit_accessibility` | Cek tap target <44px, font <12px, dan gambar tanpa `alt`. |
| `builder_audit_apk` | Cek ukuran APK (MB), daftar permission, dan SDK min/target — via `aapt2` bila ada, fallback parser AndroidManifest bawaan. |
| `builder_audit_secrets` | Cek API key/token/password/private key yang ter-hardcode (issue hanya `{file,line,type}`), sadar-placeholder gaya RAE (nama env var sebagai nilai, `${…}`, `LookupEnv`/`env::var`, elipsis, dan sejenisnya tidak ditandai). |
| `builder_audit_slop` | Cek penanda visual AI-slop di sumber: gradien ungu-biru generik, glassmorphism berlebihan, emoji ikon, copy placeholder/pemasaran generik, font default AI (Inter/Roboto/dkk), gradient text, blob blur dekoratif, radius seragam, grid kartu identik. |
| `builder_audit_slop_rendered` | Audit slop atas halaman ter-render (computed styles via CDP): font utama, gradient text, backdrop-blur, blob blur, radius dominan, hero terpusat, kartu saudara identik, emoji ikon. Aturan murni atas snapshot gaya (bisa diuji tanpa browser). |
| `builder_audit_deps` | Cek dependensi web (npm/pnpm/yarn/bun) dan Go yang usang/kena CVE. |
| `builder_audit_web_security` | Cek pola bahaya web: `eval`, `innerHTML` tanpa sanitasi, `http://` eksternal, CSP kosong/hilang — statis, remote, dan runtime (browser headless: header aktual, flag cookie, mixed content, resource yang dimuat; probe loopback untuk `.git`/`.env`/actuator yang terekspos, dengan saran perbaikan). |
| `builder_ws_probe` | Probe WebSocket terbatas ke endpoint `ws://`/`wss://` (grup audit, auto-hide): satu koneksi, satu pesan awal eksplisit, durasi/frame terbatas, tanpa reconnect; payload hanya bila diminta eksplisit. |
| `builder_audit_apk_security` | Cek keamanan APK: permission berbahaya, komponen exported, cleartext traffic, debuggable. |
| `builder_bench` | Benchmark Go berulang (≥5 sampel): median/min/mean ns/op + CV/`noisy` (outlier dibuang dari mean/CV), median B/op + allocs/op. |
| `builder_bench_compare` | Bandingkan benchmark Go antar-ref di worktree terisolasi (sampel sama): delta median + gate alokasi, pprof top opsional dari run head. |
| `builder_bench_cmd` | Ukur perintah arbitrer (argv tanpa shell) berulang: warmup dibuang, outlier dibuang, median/min/mean/stddev ms + delta vs perintah pembanding. |
| `builder_test_cmd` | Jalankan test suite/typecheck sebagai argv (tanpa shell) dan laporkan ringkasan terstruktur saja: exit code, durasi, passed/failed/skipped/total, baris kegagalan terpilih — output lulus tidak dimuat utuh. Tanpa `command`, auto-deteksi go test/scripts.test/pytest atau go vet/tsc lokal. Tergate niat test. |
| `builder_backtest_sweep` | Sweep CLI backtest atas grid config pada salinan temp (asli tak tersentuh): tabel ringkas hasil + flag overfit split-half. |
| `builder_worktree` | Isolasi kerja paralel via git worktree: create/list/remove yang terdaftar saja. |
| `builder_git` | Urutan git satu panggilan tanpa rantai shell: `status` (status pendek + 3 commit terakhir) dan `commit` (stage file terdaftar lalu commit berpesan; argv murni). Padanan resmi untuk `git add && git commit` berantai. |
| `builder_chain` | Rantai argv berurutan tanpa shell (maks 8 langkah, berhenti di kegagalan pertama kecuali `continueOnError`; laporan per langkah + state_line) — pengganti resmi untuk pekerjaan berulang yang biasa dirantai `cmd1 && cmd2 && cmd3` di shell (mis. fmt→test→build). |
| `builder_agents_scaffold` | Tanam `AGENTS.md` pemetaan tugas→tool per proyek: deteksi stack dari marker (go.mod/Cargo.toml/package.json/pyproject), tolak timpa tanpa `force:true`, dan pastikan `/AGENTS.md` masuk `.gitignore` proyek itu. |
| `builder_webfetch` | Fetch GET teroptimasi: retry 429/5xx, rate-limit per host, cookie jar sesi, cap byte, cache validator sesi (ETag/Last-Modified → conditional request, 304 dilayani dari cache dengan `cached: true`), koneksi keep-alive per origin, dekode gzip/deflate/brotli, HTML→markdown dengan ekstraksi konten utama bertahap (article→main→blok terbesar→penuh, elemen tersembunyi dibuang dulu; hasil menyertakan `extraction_source`/`extraction_chars`/`full_chars`); tantangan Cloudflare jatuh ke render browser: vpanda-helper (v-panda, bila ditemukan via opsi `vpandaHelperPath`/env `BUILDER_VPANDA_HELPER`/PATH/`~/.local/bin`; hasil `via:"vpanda"`) lebih dulu, lalu Lightpanda via CDP TS lama (server `lightpanda serve` + target session; `via:"lightpanda"`) sebagai fallback fail-open, terakhir helper yang sama dengan backend Chromium bila binernya ditemukan (`via:"vpanda-chromium"`); tanpa ketiganya hasil direct + error terstruktur; hasil menyertakan `duration_ms` total dan `attempt_ms` per attempt (tanpa jeda backoff/rate-limit); challenge tak reda menyertakan `handoff` waiting_on_user. |
| `builder_tui_capture` | Tangkap layar sesi TUI tmux (ANSI, tunggu pola, sandbox opsional) untuk mata model. |
| `builder_tui_keys` | Kirim key/mouse SGR ke sesi TUI tmux. Mouse: `wheel_up`/`wheel_down`/`click`/`move` (SGR 1006), koordinat default tengah sesi, klik bisa `left`/`middle`/`right`, pengiriman per-chunk 10 sequence — hasil menggemakan `mouse` yang terkirim. |
| `builder_tui_audit` | Audit teks terminal: warna ANSI, lebar tampil, highlighting. |
| `builder_tui_render` | Render HTML dari capture TUI untuk inspeksi visual. |
| `builder_tui_gradient` | Uji gradien ANSI + snippet Go gradien. |
| `builder_tui_screenshot` | Screenshot PNG sesi TUI via browser headless. |
| `builder_tui_theme_audit` | Audit tema terminal: kontras dan keamanan colorblind. |
| `builder_tui_matrix` | Matriks TUI: banyak tema/ukuran/skenario dalam satu panggilan. |
| `builder_tui_studio` | TUI Studio (pilot): satu alur deteksi preset bahasa umum (go/rust/python/typescript/node) atau command eksplisit → capture → audit → keys opsional → screenshot → matrix opsional, satu laporan — termasuk metrik slop layar (border/emoji/gradien) dan scan slop sumber TUI per bahasanya; `failOnSlop` (+`slopThreshold:"low"`) menandai laporan gagal dan menyertakan saran; sesi simpan punya idle TTL (`BUILDER_TUI_IDLE_TTL_MS`). | Lapisan tmux-nya tidak peduli bahasa. |

## Struktur

```
builder/
├── .github/workflows/ci.yml   CI: test + typecheck
├── docs/                      Dokumentasi lengkap (lihat bawah)
├── src/
│   ├── index.ts               Registrasi plugin, 44 tool, hook shell + auto-hide per grup
│   ├── errors.ts              Parser log → {file,line,message} + ErrorStore
│   ├── paths.ts               Path-guard: write harus di dalam proyek
│   ├── syntax.ts              Cek syntax berlapis (Bun → TypeScript → vm)
│   ├── preview.ts             Probe HTTP, deteksi port/script, auto-start dev server
│   ├── screenshot.ts          Cari browser + Chrome headless --screenshot
│   ├── files.ts               Penelusuran struktur proyek untuk list_files
│   ├── build.ts               Eksekusi build web/APK + parse/agregasi bench Go
│   ├── painter.ts             Dispatch cek painter: JS/TS atau SVG/XML
│   ├── svg.ts                 Validator XML/SVG (tag, atribut, entitas, root)
│   ├── clean.ts               Penghapusan artefak/cache untuk builder_clean
│   ├── audit.ts               Script audit DOM (layout/kontras/aksesibilitas)
│   ├── cdp.ts                 Klien Chrome DevTools minimal (launch + evaluate + koleksi jaringan opsional; session-aware untuk Lightpanda)
│   ├── lightpanda.ts          Cari biner lightpanda + argumen server CDP serve
│   ├── apk.ts                 Inspeksi APK: ZIP + parser AXML + aapt2
│   ├── security.ts            Scanner secrets + pola keamanan web statis/remote
│   ├── runtime-security.ts    Audit runtime CDP: header aktual, flag cookie, resource dimuat
│   ├── deps.ts                Audit dependensi npm/pnpm & Go
│   ├── process.ts             Helper kill process-group bersama
│   ├── http.ts                Fetch dengan timeout bersama
│   ├── webfetch.ts            Fetch teroptimasi: retry/rate-limit/cookie/cap + ekstraksi konten utama
│   ├── ws-probe.ts            Probe WebSocket bounded: satu koneksi, satu pesan awal, tanpa reconnect
│   ├── tui.ts                 Sesi tmux TUI: capture berwarna/keys/audit ANSI/render HTML/gradasi+snippet Go
│   └── viteconfig.ts          Urutan file config Vite
├── test/builder.test.ts       126 test cepat + builder-slow.test.ts 52 test (tmux/Go/bench sungguhan, hanya CI/BUILDER_TEST_SLOW=1); total 178: pure logic + wiring + hook auto-hide + preview/build/audit asli + TUI tmux/ANSI/render/gradient/sandbox/waitFor/mouse/screenshot/tema/bench+sweep/matrix/worktree/webfetch+cf-fallback-vpanda/cdp-lightpanda + ekstraksi konten utama + listing git-aware + filter pola/tipe + bench_cmd/outlier + audit_slop/anggaran piksel + test_cmd terstruktur + audit web runtime CDP + audit deps yarn/bun + ws_probe lokal + tui_studio + agents_scaffold)
├── install.sh                 Installer curl | sh
├── package.json
└── README.md                  File ini
```

## Instalasi

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/builder/main/install.sh | sh
```

Installer men-clone ke `~/.config/opencode/plugins/builder` (otomatis
ditemukan OpenCode, tanpa edit config dan tanpa `npm install`), lalu
verifikasi dengan `opencode plugin list` → harus ada baris `builder`.
Cara manual, opsi konfigurasi, dan uninstall ada di
[docs/konfigurasi.md](docs/konfigurasi.md).

## Dokumentasi

Detail lengkap ada di folder [`docs/`](docs/) — README ini sengaja hanya
ringkasan. Isinya:

- [Panduan Penggunaan](docs/panduan-penggunaan.md) — detail tiap tool, contoh input/output, workflow, contoh prompt
- [Referensi Tool Terdaftar](docs/tools.md) — **digenerate otomatis** dari skema registrasi (`npm run docs:gen`); jangan edit manual, CI gagal bila drift (`docs:check`)
- [Konfigurasi](docs/konfigurasi.md) — pendaftaran plugin, semua opsi + env, mematikan per proyek
- [Arsitektur](docs/arsitektur.md) — alur internal tiap tool, keputusan desain, batasan
- [Troubleshooting](docs/troubleshooting.md) — gejala umum dan perbaikan
- [Hasil Test & Verifikasi](docs/hasil-test.md) — bukti test otomatis dan smoke test runtime

Lisensi: MIT ([LICENSE](LICENSE)); lisensi tambahan MITNC (MIT + No Claude) di [LICENSE-MITNC](LICENSE-MITNC).

## Changelog (Keep-a-Changelog)

Catatan rilis ke depan memakai heading `Added / Changed / Fixed` (Keep-a-Changelog) di sini — satu baris per perubahan, versi rilis sebagai judul.

### Added
- `tuiStateLine` di `src/tui.ts`: lima state TUI ber-glif+kata — `✗ error`, `○ stopped`, `△ empty`, `△ timeout`, `● running` — sebagai field `state_line` hasil `builder_tui_capture` / `builder_tui_keys`.
- `state_line` hasil sukses `builder_tui_studio` (`● pass` / `△ issues`).
- Screenshot demo README (`docs/assets/builder-studio-demo.png`) — capture asli via `builder_screenshot` lokal (Chrome headless), bukan gambar AI.

### Changed
- `builder_web_studio` / `builder_apk_studio` kini melaporkan `state_line` (`● pass — semua audit web lolos`, `△ issues — N gagal (lihat field errors)`, APK sepadan) — konsisten dengan studio lain, field lama tidak berubah.
- Clone live builder disinkron ke `eb89541` + restart server agar grammar berlaku live (terverifikasi: `web_studio` membalas `△ issues — 6 gagal …`).

### Fixed
- —
