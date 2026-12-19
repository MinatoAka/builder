# Troubleshooting Builder

## Tool build/audit/clean/tui/bench tidak terlihat oleh model

Itu perilaku auto-hide per grup (v0.7.0+): tool inti selalu tampil,
sedangkan grup build/audit/clean/tui/bench hanya muncul setelah niatnya
terdeteksi dari pesanmu (mis. "build production", "audit keamanan",
"bersihkan cache") dan menempel per sesi. Paksa selalu tampil dengan
`"forceOn": true` atau `"autoHide": false` di opsi plugin pada
config proyek itu.

## builder_tui_*: "tmux tidak ditemukan" / sesi tidak dikenal

- Tool TUI butuh binary `tmux` di PATH (di Termux: `pkg install tmux`;
  di Debian/Ubuntu: `apt install tmux`). Tanpa itu capture/keys/audit
  membalas `ok:false` dengan penjelasan itu — tool web lain tidak
  terpengaruh.
- Hanya sesi yang dibuat `builder_tui_capture` pada instance plugin
  ini yang bisa di-capture ulang/di-kirim key/di-audit live; sesi
  tmux asing (buatanmu sendiri di terminal) sengaja ditolak supaya
  plugin tidak mengendalikan sesi yang bukan miliknya. Pakai capture
  baru, atau `builder_tui_audit` dengan teks `screen` tempelan.
- Bila aplikasi TUI-nya langsung keluar (mis. `go run .` gagal
  compile), capture membalas sesi tidak ada lagi — periksa log
  error compile-nya lewat `builder_get_errors` atau jalankan
  perintah yang sama di terminal biasa dulu.

## Plugin tidak muncul

**Gejala:** `opencode plugin list` tidak menampilkan `builder`, atau tool
`builder_*` tidak ada di sesi.

Penyebab paling mungkin, urut cek:

1. Path di config salah atau folder clone tidak berisi `package.json` +
   `src/index.ts`. Path di JSON harus absolut (tidak mengenal `~`).
2. Plugin baru dimuat setelah `/reload` atau sesi baru — config berubah
   live, pemuatan plugin tidak.
3. Folder yang sama terdaftar dua kali (config + direktori plugins).
   Pilih satu cara; dobel = hook berjalan dua kali.
4. Lihat log server: `~/.local/share/opencode/log/opencode.log`, cari
   baris `loading plugin` dan nama `builder` di sekitar waktu error.

## builder_screenshot: "browser tidak ditemukan"

Balasan `ok:false` dengan error berisi kalimat itu berarti tidak ada biner
Chromium/Chrome yang ketemu. Perbaiki salah satu:

- Install browser: `chromium`, `google-chrome`, `microsoft-edge`, dll.
- Set opsi plugin secara absolut:

  ```jsonc
  { "package": "/path/ke/builder", "options": { "browserPath": "/usr/bin/chromium" } }
  ```

- Atau lewat env sebelum menjalankan OpenCode: `BUILDER_BROWSER=/usr/bin/chromium`
  (atau `CHROME_PATH=...`).

Di Termux/Android, Chrome desktop tidak tersedia — screenshot memang tidak
akan jalan di sana; tiga tool lain tetap berfungsi.

## Screenshot berhasil tapi gambar kosong/putih

- **Route salah.** Kalau `route` tidak cocok dengan route aplikasi SPA,
  server dev bisa menjawab fallback `index.html` untuk semua path — gambar
  yang diambil adalah halaman awal, bukan route yang dimaksud. Pakai
  `url` absolut untuk memastikan.
- **SPA belum sempat render.** `--virtual-time-budget=5000` memberi waktu
  virtual 5 detik; halaman yang menunggu jaringan eksternal/font besar
  kadang tetap kosong. Sederhanakan ketergantungan halaman, lalu ambil lagi.
- **Model tidak bisa melihat gambar.** Model teks saja atau provider yang
  menolak input gambar akan menerima teks/ringkasan saja. File PNG-nya
  tetap ada di path yang dibalas (`<tmpdir>/builder-preview.png`) dan bisa
  dibuka dengan tool `read` bawaan.

## Screenshot tidak berubah tema setelah builder_set_theme

Flag `--force-prefers-color-scheme` hanya mengemulasi media query
`prefers-color-scheme`. Aplikasi yang temanya ditentukan class manual,
cookie, atau `localStorage` (bukan media query) tidak akan berubah —
untuk aplikasi seperti itu arahkan route ke varian tema aplikasi sendiri,
mis. lewat query yang memang dibaca aplikasi.

Di Code Mode, `theme` juga adalah enum skema (`"light"`/`"dark"`), jadi
nilai seperti `"Dark"` atau `"sepia"` ditolak sebelum tool jalan — kirim
persis `light`/`dark` huruf kecil.

## builder_list_files: hasil terpotong / isi folder tidak tampil

- Balasan berisi `"truncated":true` berarti melewati batas 500 entri —
  persempit dengan `dir`, mis. `{ "dir": "src" }`.
- `node_modules`, `dist`, `build`, `.git`, dan direktori dotfile
  (`.cache`, `.bun`, …) memang sengaja tidak ditelusuri; file dotfile
  (`.gitignore`) tetap tampil. Symlink tidak diikuti.

## Build web/APK gagal atau tidak terdeteksi

- **"tidak ada script build"** — `package.json` tidak punya script
  `build`. Tool tidak mengarang perintah build lain.
- **`flutter` tidak ditemukan** — error spawn menyertakan nama binernya.
  Install Flutter SDK dan pastikan `flutter` ada di PATH, atau build APK
  lewat shell manual (errornya tetap tercatat di `builder_get_errors`).
- **Build sukses tapi "tidak ada file .apk di build/"** — proyek memakai
  output dir/flavor task di luar deteksi (`assemble<Flavor>Debug`), atau
  APK-nya ditulis tool eksternal. Path hasil pencarian plugin hanya
  menelusuri `<root>/build/**` sampai kedalaman 8.
- **Timeout build** — naikkan opsi `buildTimeoutMs`. Build APK pertama
  (download dependensi Gradle) memang bisa jauh lebih lama dari 10 menit
  di jaringan lambat; timeout membunuh seluruh process-group build.
- **Log build sangat panjang** — memang tidak dikembalikan. Yang dibalas
  tool hanya daftar `errors` terfilter (maks. 20); pola error yang tidak
  dikenali parser bisa lolos dari daftar itu, jadi untuk diagnosis
  mendalam jalankan build yang sama lewat shell dan baca log-nya di luar
  konteks model.

## builder_check_painter: valid:false padahal file-nya biasa saja

- **SVG**: validator menuntut XML yang well-formed dan root `<svg>` —
  HTML-SVG yang longgar (atribut tanpa quote, tag tak tertutup, `&`
  telanjang, root `<html>`) memang ditolak, dengan nomor barisnya.
  Validator mengembalikan error pertama; perbaiki, cek lagi.
- **JS/TS**: bila parser tidak tersedia (tidak ada runtime Bun,
  TypeScript proyek belum terinstall, file ESM) balasannya
  "valid tidak diklaim" — bukan vonis rusak. Install TypeScript di
  proyek (`npm i -D typescript`), atau andalkan probe Vite lewat
  `builder_get_errors`.
- Format di luar JS/TS/SVG/XML ditolak dengan `ok:false` + penjelasan.

## builder_clean: removed kosong / preview terasa mati setelah clean

- `removed:[]` dengan `ok:true` berarti target-target itu memang tidak
  ada di disk — clean idempotent, aman dipanggil ulang.
- Clean menghentikan dev server yang di-start plugin (cache-nya tidak
  bisa dibersihkan dengan aman selagi berjalan). Panggil
  `builder_preview` lagi untuk server segar. Dev server yang kamu
  jalankan sendiri di luar plugin tidak dihentikan, tapi restart manual
  tetap disarankan setelah cache-nya dihapus.
- Direktori di luar daftar target (mis. `build/` Android, `.dart_tool`)
  tidak disentuh tool ini.

## Audit DOM: ok:false / score 0 / isu tidak masuk akal

- **Browser tidak ditemukan** — audit layout/kontras/aksesibilitas
  butuh Chrome/Chromium (screenshot tidak). Install browser atau set
  `browserPath`/`BUILDER_BROWSER`; tiga audit ini lalu jalan. Audit
  performance dan APK tidak butuh browser.
- **Preview tidak jalan** — audit route memastikan preview hidup dulu
  (auto-start bila opsi aktif). Di proyek tanpa script dev, jalankan
  server sendiri lalu panggil auditnya (port dari `previewPort`).
- **Score kontras 100 padahal teksnya terlihat pucat** — elemen di atas
  `background-image`/gradasi dilewati karena rasionya tidak bisa
  dihitung dari computed style; teks hasil gambar/canvas juga tidak
  terdeteksi sebagai teks DOM.
- **`overlap` untuk modal/overlay yang disengaja** — deteksi ini
  geometris murni (dua elemen tak berkerabat bertumpuk >25%); perlakukan
  sebagai petunjuk untuk dilihat di screenshot, bukan vonis bug.

## builder_audit_apk: permission kosong / sdk tidak ada

- File wajib `.apk` valid (signature ZIP) di dalam proyek — file lain
  ditolak dengan alasan eksplisit.
- Parser bawaan membaca `AndroidManifest.xml` biner standar; manifest
  yang sangat tidak biasa (string pool terenkripsi, ZIP64) bisa gagal
  sebagian. Bila Android SDK terinstall, hasil `aapt2 dump badging`
  digabung sebagai sumber utama.
- `permissions:[]` juga berarti APK-fixture/proyek memang tanpa
  `uses-permission` — bukan otomatis tanda parser rusak. Bandingkan
  dengan `aapt2 dump permissions` manual bila ragu.

## Audit keamanan: false-positive / hasil kosong yang membingungkan

- **`builder_audit_secrets` menandai fixture test / contoh dokumentasi** —
  scanner tidak bisa membedakan kunci palsu yang disengaja di test
  dengan kunci asli. Nilai yang memang contoh tetap lebih aman dihapus
  atau dipecah penulisannya di repo publik.
- **`builder_audit_deps` membalas `ok:false` walau dependensi sehat** —
  audit/outdated butuh registry (jaringan) dan kadang exit code
  non-nol yang normal. Bila keduanya tidak menghasilkan data, alasannya
  ditulis di field `error`; periksa koneksi atau jalankan
  `npm audit`/`go list -m -u` manual. Di proyek yarn/bun, CVE otomatis
  tidak didukung tool ini.
- **`builder_audit_web_security` menandai `missing_csp` di route API/JSON**
  — pemeriksaan remote mengharapkan halaman HTML. Untuk route API,
  panggil mode statis saja (`dir`) atau abaikan temuan route tersebut.
  File scanner itu sendiri (regex pola bahaya di `src/security.ts`)
  juga bisa tertandai bila repo-nya sendiri yang dipindai.
- **`builder_audit_apk_security`: `permissions` hanya yang berbahaya** —
  daftar lengkap permission ada di `builder_audit_apk`. Permission
  kosong dari tool keamanan berarti tidak ada yang berbahaya, bukan
  berarti APK-nya tanpa permission sama sekali.

## builder_preview: "tidak ada script dev/start/preview"

`package.json` proyek tidak punya ketiga script itu, atau `package.json`
tidak terbaca (folder bukan root proyek). Periksa:

- OpenCode dibuka dari root proyek yang benar (bukan subfolder di luar
  jangkauan deteksi proyek).
- Script dev memang ada, mis. `"dev": "vite"`.

## builder_preview: server tidak merespons dalam batas waktu

Pesan error menyertakan ekor output server. Penyebab umum:

- Dependensi proyek belum terinstall → jalankan `npm install` (atau
  padanannya) di proyek dulu. Plugin sengaja tidak menginstall apa pun.
- Port yang diminta sudah dipakai proses lain yang bukan dev server
  (probe akan *menjawab* proses itu dan menganggapnya preview jalan —
  beri `port` lain ke tool, atau cocokkan dengan port vite.config).
- Server crash saat start → pola errornya ada di buffer output; panggil
  `builder_get_errors` untuk versi terfilternya, atau jalankan script dev
  manual lewat shell untuk melihat log penuh.
- Server lambat start → naikkan `previewTimeoutMs`.

## Syntax check terasa tidak memeriksa (file TS/JSX lolos padahal rusak)

Cek syntax berlapis: Bun.Transpiler (runtime OpenCode) → TypeScript
proyek → vm.Script (JS polos saja). Bila ketiganya tidak tersedia untuk
file itu, hasilnya *tidak diperiksa* dan file tetap ditulis — itu
perilaku yang disengaja agar tidak ada error palsu.

Obatnya: install TypeScript di proyek target (`npm i -D typescript`),
atau andalkan probe Vite di `builder_get_errors` yang menangkap error
transform dev server untuk file yang baru ditulis.

## get_errors kosong padahal build gagal

- Parser mengenali pola `file:line`, `file(line,col): error TS…`, stack
  trace, dan kata kunci error umum. Output build yang tidak memuat
  lokasi file hanya menghasilkan error generik `{file:"",line:0}`.
- Error yang hanya muncul di browser (runtime error JavaScript di
  halaman) tidak terlihat oleh plugin — tidak ada browser yang
  mengawasi konsol. Screenshot + get_errors mencakup error build/syntax,
  bukan semua runtime error halaman.
- Error dari perintah yang dijalankan manual di TUI (`!npm run build`)
  tidak lewat tool `shell` model, jadi tidak masuk hook. Jalankan build
  lewat model (tool shell) supaya tercatat.

## Dev server tertinggal setelah sesi selesai

Normalnya server yang di-start plugin dimatikan saat plugin unload
(seluruh process-group). Bila OpenCode dimatikan paksa (`kill -9`),
server bisa tertinggal. Matikan manual dari port-nya, mis.:

```bash
ss -ltnp | grep 5173        # cari PID (Linux)
kill <pid>
```

## Dua tool builder terasa lambat

- `builder_preview` pertama kali setelah server mati memang menunggu
  server selesai start (maksimum `previewTimeoutMs`). Berikutnya hanya
  probe cepat.
- `builder_screenshot` meluncurkan browser headless baru tiap panggilan;
  jeda beberapa detik per gambar adalah hal normal.
