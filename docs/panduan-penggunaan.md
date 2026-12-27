# Panduan Penggunaan Builder Tools

Dokumentasi lengkap plugin **builder** untuk OpenCode. Ringkasannya ada di
[README.md](../README.md); halaman ini menjelaskan tiap tool secara detail
beserta contoh input/output nyata.

## Daftar isi

- [Sekilas: empat tool](#sekilas-empat-tool)
- [builder_write_file](#builder_write_file--tulis-file-ui-dengan-validasi)
- [builder_preview](#builder_preview--cek-dan-jalankan-preview)
- [builder_screenshot](#builder_screenshot--mata-ai)
- [builder_get_errors](#builder_get_errors--error-rapi-bukan-log-mentah)
- [Visibilitas tool (auto-hide per grup)](#visibilitas-tool-auto-hide-per-grup)
- [Workflow yang disarankan](#workflow-yang-disarankan)
- [Contoh prompt untuk AI](#contoh-prompt-untuk-ai)

## Sekilas: empat tool

| Tool | Gunanya | Input | Output |
|---|---|---|---|
| `builder_write_file` | Menulis file UI/painter dengan validasi path + syntax | `{path, content}` | `{ok, path}` / `{ok:false, path, errors}` |
| `builder_check_painter` | Mengecek syntax file painter/SVG yang sudah ada di disk | `{path}` | `{ok, valid}` / `{ok, valid:false, errors}` |
| `builder_clean` | Membersihkan dist + cache preview/build | `{}` | `{ok, removed:[...]}` |
| `builder_audit_layout` | Overflow, teks terpotong, elemen bertumpuk (route) | `{route}` | `{ok, issues:[...]}` |
| `builder_audit_contrast` | Kontras teks WCAG + skor kelulusan (route) | `{route}` | `{ok, score, issues:[...]}` |
| `builder_audit_performance` | Ukuran bundle + waktu load preview | `{}` | `{ok, bundle_kb, load_ms}` |
| `builder_audit_accessibility` | Tap target, ukuran font, alt text (route) | `{route}` | `{ok, issues:[...]}` |
| `builder_audit_apk` | Ukuran, permission, SDK sebuah APK | `{apk_path}` | `{ok, apk_mb, permissions:[...], sdk?}` |
| `builder_audit_secrets` | Secret hardcoded di code/config | `{dir?}` | `{ok, issues:[{file,line,type}]}` |
| `builder_audit_deps` | Dependensi usang/kena CVE (web & Go) | `{}` | `{ok, issues:[{package,version,severity}]}` |
| `builder_audit_web_security` | Pola bahaya web + CSP | `{route?, dir?}` | `{ok, issues:[{type,file,line,severity}]}` |
| `builder_audit_apk_security` | Permission berbahaya, exported, cleartext, debuggable | `{apk_path}` | `{ok, permissions:[bahaya], issues:[...]}` |
| `builder_preview` | Mengecek preview jalan atau belum; menjalankan dev server bila mati | `{port?}` | `{ok, url, running, started?, error?}` |
| `builder_screenshot` | Mengambil gambar preview yang sedang jalan | `{url?, route?}` | `{ok, file}` + gambar PNG |
| `builder_get_errors` | Mengambil error terfilter (bukan log mentah) | `{}` | `{ok, errors:[{file,line,message}]}` |
| `builder_set_route` | Menyimpan route untuk screenshot berikutnya | `{route}` | `{ok, route}` |
| `builder_set_theme` | Menyimpan tema light/dark untuk screenshot | `{theme}` | `{ok, theme}` |
| `builder_list_files` | Melihat struktur file proyek | `{dir?, ext?, pattern?, type?}` | `{ok, files:[...]}` |
| `builder_build_web` | Build production web | `{}` | `{ok, dir}` |
| `builder_build_apk` | Build APK debug/release (Flutter/Gradle) | `{type?}` | `{ok, apk}` |

Level 2 (tiga tool terakhir) membuat iterasi UI bebas tebak: route dan tema
disimpan sebagai state sesi dan dipakai `builder_screenshot` berikutnya.

Di dalam Code Mode, tool yang sama muncul sebagai `tools.builder.write_file`,
`tools.builder.preview`, `tools.builder.screenshot`, dan
`tools.builder.get_errors`.

Prinsip semua tool: **balasan kecil selalu JSON `{ok: ...}`**. Berhasil atau
gagal selalu dilaporkan lewat field itu — tool tidak pernah "sukses palsu"
dan tidak pernah melempar error mentah ke model kecuali kegagalan tidak
terduga di luar kendali plugin.

### Visibilitas tool (auto-hide per grup)

Tidak semua tool selalu tampil. Tool inti harian selalu terlihat:
`write_file`, `preview`, `screenshot`, `get_errors`, `list_files`,
`check_painter`, `set_route`, `set_theme`. Sisanya per grup muncul saat
niatnya terdeteksi dari pesanmu (dan menempel per sesi):

- **build** (`build_web`, `build_apk`) — kata kunci build/compile/apk/produksi.
- **audit** (semua `audit_*`) — kata kunci audit/review/periksa-keamanan/
  performa/deps/secret/kontras/layout/aksesibilitas.
- **clean** (`builder_clean`) — kata kunci bersih/cache.
- **tui** (semua `tui_*`) — kata kunci tui/tmux/ansi atau capture terminal.
- **bench** (`bench`, `bench_compare`, `bench_cmd`, `backtest_sweep`) — kata kunci bench/backtest/sweep.

Di luar itu grup-grup tersebut dicabut dari request model oleh hook
`context`, jadi skemanya tidak membebani sesi coding biasa. Override:
opsi config `"forceOn": true` menampilkan semuanya selalu, atau
`"autoHide": false` mematikan penyembunyian ini.

---

## `builder_write_file` — tulis file UI dengan validasi

Pengganti tool `write` bawaan untuk file UI/painter. Tool bawaan menulis apa
pun tanpa pemeriksaan; tool ini menolak menulis file rusak.

### Input

```json
{ "path": "src/painter.js", "content": "export const x = 1\n" }
```

- `path` — path file. Relatif di-resolve terhadap root proyek; absolut
  diterima **hanya bila** masih di dalam root proyek.
- `content` — isi file lengkap (selalu tulis file utuh, bukan potongan).

### Output sukses

```json
{"ok":true,"path":"src/painter.js"}
```

### Output gagal — syntax rusak

File **tidak ditulis sama sekali** (versi terakhir yang baik tetap utuh),
dan error syntax dikembalikan terstruktur:

```json
{
  "ok": false,
  "path": "src/painter.js",
  "errors": [
    { "file": "src/painter.js", "line": 1, "message": "Parse error" }
  ]
}
```

Perbaiki `content` berdasarkan `message`, lalu panggil lagi. Error ini juga
tersimpan, jadi muncul di `builder_get_errors` sampai file-nya berhasil
ditulis ulang.

### Output gagal — path tidak valid

```json
{"ok":false,"path":"../jahat.js","error":"path di luar proyek: ../jahat.js"}
```

Path di luar proyek, path yang berakhiran `/` (direktori), serta path yang
mengandung segmen `node_modules` atau `.git` ditolak. Symlink yang
mengarah keluar proyek juga ditolak (realpath direktori induk dicek).

### Lapisan cek syntax

Tidak semua lingkungan punya parser. Lapisan dicoba berurutan, dan lapisan
yang tidak tersedia menghasilkan status *tidak diperiksa* — bukan tebakan:

1. **`Bun.Transpiler`** — bila runtime OpenCode menyediakan Bun (kasus
   normal saat menjalankan OpenCode). Mendukung JS/TS/JSX/TSX.
2. **TypeScript milik proyek** — `node_modules/typescript` proyek, memakai
   `transpileModule` dengan `reportDiagnostics` saja: hanya syntax, tanpa
   typecheck penuh dan tanpa emit. Jadi tidak ada false-positive dari
   error tipe/gaya kode.
3. **`vm.Script`** — hanya untuk JS polos non-ESM. File JS ber-`import`/
   `export` statis dilewati (*tidak diperiksa*) daripada salah dilaporkan
   rusak.

File non-JS (`.html`, `.css`, `.json`, dll) dilewati tanpa cek.

### HMR

Tidak ada tombol "trigger HMR" khusus: menulis file ke filesystem-lah yang
memicu watcher dev server (Vite) melakukan HMR. Penulisan dilakukan atomik
(file temp per proses → `rename`), supaya watcher tidak pernah membaca file
setengah jadi. Karena validasi terjadi *sebelum* tulis, HMR tidak pernah
menerima syntax rusak dari tool ini.

---

## `builder_check_painter` — cek file yang sudah ada sebelum preview

Input: `{ "path": "assets/icon.svg" }` → Output: `{ "ok": true, "valid": true }`

Pasangan `builder_write_file` untuk file yang **sudah ada di disk** (hasil
edit editor lain, hasil generate, atau warisan proyek): memeriksa tanpa
mengubah apa pun.

- **JS/TS/JSX/TSX** — lapisan syntax yang sama dengan `write_file`
  (Bun.Transpiler → TypeScript proyek → `vm.Script`). Hasilnya:
  - valid → `{ok:true, valid:true}`
  - rusak → `{ok:true, valid:false, errors:[{file,line,message}]}`; daftar
    error itu juga masuk ke `builder_get_errors`
  - parser tidak tersedia di lingkungan ini →
    `{ok:true, valid:false, error:"…tidak bisa diperiksa…valid tidak diklaim"}`
    (bukan klaim valid palsu; errornya akan ketahuan lewat probe Vite)
- **SVG/XML** — validator XML ringkas (`src/svg.ts`): keseimbangan tag,
  tag penutup cocok, atribut wajib ber-quote dan tidak ganda, nilai tanpa
  `<`, entitas valid (`&amp;`, `&#123;`, …), komentar/CDATA/PI/DOCTYPE
  tertutup benar, tepat satu root — dan untuk `.svg` root-nya wajib
  `<svg>`. Mengembalikan error pertama dengan nomor barisnya.
- File tidak ditemukan, direktori, path di luar proyek, atau format di
  luar JS/TS/SVG/XML → `{ok:false, valid:false, error}`.
- File yang dinyatakan valid membersihkan error lama file itu dari
  `builder_get_errors`; yang invalid menggantinya dengan error terbaru.

## `builder_preview` — cek dan jalankan preview

Input: `{ "port": 5173 }` — `port` opsional (integer 1–65535).

Port ditentukan dengan urutan: input tool → opsi plugin `previewPort` →
`server.port` di `vite.config.*` proyek → **5173**.

### Output: server sudah jalan

```json
{"ok":true,"url":"http://127.0.0.1:5173/","running":true,"started":false}
```

Server yang menjawab HTTP (status apa pun) dianggap jalan dan tidak
di-start ulang.

### Output: server mati lalu di-start otomatis

Kurang lebih:

```json
{"ok":true,"url":"http://127.0.0.1:5173/","running":true,"started":true}
```

Cara auto-start:

1. Baca `package.json`, pilih script pertama yang ada dari urutan
   `dev` → `start` → `preview`.
2. Package manager dideteksi dari lockfile: `pnpm-lock.yaml` → pnpm,
   `yarn.lock` → yarn, `bun.lock`/`bun.lockb` → bun, selain itu npm.
3. Jalankan `<manager> run <script>` di background dari root proyek
   (`BROWSER=none`), outputnya di-buffer plugin (maksimum 8000 char terakhir).
4. Polling sampai server merespons (batas: opsi `previewTimeoutMs`,
   default 15000). Port aktual juga dibaca dari output server
   (`localhost:NNNN`), jadi bila Vite menggeser port karena bentrok,
   `url` yang dibalas tetap port yang benar.

Server yang di-start plugin dimatikan (satu process-group) saat plugin
unload. Perilaku ini bisa dimatikan dengan opsi `autoStart:false` —
`builder_preview` lalu hanya mengecek.

### Output gagal

```json
{
  "ok": false,
  "url": "http://127.0.0.1:5173/",
  "running": false,
  "started": false,
  "error": "server tidak jalan dan tidak ada script dev/start/preview di package.json untuk di-start"
}
```

Kegagalan lain (server crash saat start, timeout) memakai pola yang sama,
dengan pesan yang menyertakan ekor output server.

> Catatan: plugin **tidak** menginstall dependensi proyek. Jalankan
> `npm install` (atau setara) di proyek UI-nya dulu bila `node_modules`
> belum ada.

---

## `builder_screenshot` — mata AI

Input (semua opsional):

```json
{ "route": "/canvas" }
```

- `url` — URL absolut `http://`/`https://`, atau route relatif seperti
  `/canvas` (diperlakukan sebagai route terhadap preview).
- `route` — route pada preview yang sedang jalan, mis. `/canvas`.
  Diabaikan bila `url` diberikan. Bila keduanya kosong, route yang
  disimpan `builder_set_route` dipakai; tema yang disimpan
  `builder_set_theme` diterapkan lewat flag Chrome.
- `width`/`height` — ukuran viewport per panggilan. Selalu dijepit ke
  anggaran piksel screenshot (maks. 1600×1200 dan 1,2 MP; kelebihan
  diskalakan proporsional) supaya biaya token gambar tidak meledak;
  ukuran akhir dilaporkan di metadata hasil.

Bila `url` tidak diberikan, preview dipastikan jalan dulu (probe, lalu
auto-start bila opsi `autoStart` aktif). Hasilnya disimpan menimpa di
`<tmpdir>/builder-preview.png` dan dibalikkan sebagai **file content**
(`image/png`, nama `preview.png`) di samping teks JSON:

```json
{"ok":true,"file":"/tmp/builder-preview.png"}
```

Model vision menerima gambarnya langsung; tulisannya tetap ada sebagai
bukti path file. Model teks saja tetap menerima path file tersebut
(gambar tidak akan terlihat oleh model non-multimodal maupun provider
yang menolak gambar — itu batasan provider, bukan plugin).

### Cara pengambilan gambar

Chrome/Chromium headless dengan flag:

```
--headless --disable-gpu --no-sandbox --hide-scrollbars
--window-size=<lebar>,<tinggi> --virtual-time-budget=5000
--screenshot=<file> <url>
```

`--virtual-time-budget` memberi halaman SPA waktu virtual untuk render
sebelum gambar diambil. Biner browser dicari dari:

1. Opsi plugin `browserPath`.
2. Env `BUILDER_BROWSER`, lalu `CHROME_PATH`.
3. Nama umum di `PATH`: `chromium`, `chromium-browser`, `google-chrome`,
   `google-chrome-stable`, `google-chrome-unstable`, `chrome`,
   `microsoft-edge*`, `brave-browser`.
4. Path absolut umum (`/usr/bin/chromium`, `/usr/bin/google-chrome`, …,
   app bundle macOS).

Tidak ada browser = balasan jujur:

```json
{"ok":false,"file":"/tmp/builder-preview.png","error":"browser tidak ditemukan (cari chromium/google-chrome di PATH). Install chromium, atau set opsi browserPath / env BUILDER_BROWSER"}
```

---

## `builder_get_errors` — error rapi, bukan log mentah

Input: `{}` → Output:

```json
{
  "ok": true,
  "errors": [
    { "file": "src/painter.ts", "line": 7, "message": "error TS1000: ..." }
  ]
}
```

Maksimal 20 error, ter-dedupe, urut file lalu baris. Sumbernya digabung:

1. **Validasi `builder_write_file`** — syntax error yang membuat write
   ditolak di sesi ini. Hilang otomatis setelah file berhasil ditulis ulang.
2. **Hook tool `shell`/`bash`** — output perintah shell (mis. build gagal)
   di-parse pola `file:line:col`, `file(line,col): error TS…:`, dan baris
   error generiknya.
3. **Buffer output server preview** yang di-start plugin ini.
4. **Probe Vite** — untuk sampai 10 file terakhir yang ditulis, plugin
   meminta transform-nya ke dev server (`GET /<file>`); balasan HTTP error
   dari Vite di-parse menjadi error terstruktur. Sumber ini yang menangkap
   error TS/JSX yang lolos dari cek syntax sisi plugin.

Jadi alur debugging normal cukup: `builder_get_errors` → perbaiki dengan
`builder_write_file` → ulangi. Tidak perlu lagi menggali log `bash` yang
panjang — itu memang sumber token yang menguap.

---

---

## `builder_set_route` — pindah halaman tanpa nebak URL

Input: `{ "route": "/camp/1" }` → Output: `{ "ok": true, "route": "/camp/1" }`

Menyimpan route sebagai state sesi. Screenshot berikutnya yang dipanggil
tanpa `url`/`route` membuka route ini pada origin preview yang aktif:

```json
{"ok":true,"route":"/camp/1"}
```

Normalisasi dan validasi:

- Tanpa `/` di awal tetap diterima (`camp/1` → `/camp/1`); trailing slash dibuang (`/detail/` → `/detail`); query/hash dipertahankan (`/detail?tab=2`).
- URL absolut (`https://…`, `//host/…`), spasi, backslash, dan segmen `..` ditolak dengan `{ok:false, route, error}` — state sebelumnya tidak berubah.
- Urutan prioritas di `builder_screenshot`: input `url` → input `route` → route dari `builder_set_route` → origin preview.

## `builder_set_theme` — ganti tema light/dark untuk screenshot

Input: `{ "theme": "dark" }` → Output: `{ "ok": true, "theme": "dark" }`

Menyimpan tema sebagai state sesi. Screenshot berikutnya meneruskannya ke
Chrome sebagai `--force-prefers-color-scheme=dark|light`, yaitu emulasi
media query `prefers-color-scheme` — AI bisa membandingkan dua tema cukup
dengan memanggil tool ini dua kali, tanpa mengedit file tema.

- Nilai yang diterima hanya `light`/`dark` (di skema tool berupa enum,
  jadi bentuk lain ditolak sebelum eksekusi; normalisasi internal juga
  case-insensitive).
- Batasan jujur: flag ini hanya memengaruhi `prefers-color-scheme`.
  Aplikasi yang temanya diganti lewat class manual/`localStorage` boleh
  saja tidak berubah — dalam hal itu tetap perlu mekanisme tema aplikasi
  sendiri (mis. query `?theme=dark` yang dibaca aplikasi) lewat route.

## `builder_list_files` — lihat struktur proyek

Input: `{}` atau `{ "dir": "src" }` atau `{ "ext": ".go" }` → Output:

```json
{"ok":true,"files":["src/","src/app.ts","src/components/","src/components/Button.tsx"]}
```

- Path selalu relatif terhadap **root proyek** (bukan terhadap `dir`),
  direktori diakhiri `/`. Tanpa `dir`, seluruh proyek ditelusuri.
- Pada repo git, enumerasi memakai `git ls-files --exclude-standard`:
  yang di-ignore `.gitignore`/`.ignore` tidak muncul, dan `.github/`
  (workflow CI) tetap terlihat. Di luar repo git, fallback penelusuran
  lokal melewatkan `node_modules`, `.git`, `dist`, `build`, `.next`,
  `.nuxt`, `coverage`, dan direktori dotfile lain (`.cache`, `.bun`, …;
  `.github` dikecualikan). File dotfile seperti `.gitignore` tetap muncul.
- `ext` membatasi file ke satu ekstensi (mis. `".go"`); direktori
  tetap disertakan sebagai penunjuk navigasi.
- `pattern` adalah regex terhadap **nama dasar** entri, smart-case
  ala fd: tidak sensitif huruf kecuali pola mengandung huruf besar.
  Pola tidak valid membalas `{ok:false, error}`.
- `type`: `"file"` hanya file, `"dir"` hanya direktori, `"exec"`
  hanya file dengan bit executable.
- Symlink tidak diikuti penelusurannya.
- Batas: kedalaman 6 dan maksimal 500 entri. Bila batas entri kena,
  balasan menyertakan `"truncated":true` — persempit dengan `dir`.
- `dir` di luar proyek, di dalam direktori yang diblokir, atau bukan
  direktori membalas `{ok:false, files:[], error}`.

---

## `builder_build_web` — build production, bukan cuma dev

Input: `{}` → Output sukses: `{ "ok": true, "dir": "dist/" }`

Menjalankan script `build` dari `package.json` (package manager dideteksi
dari lockfile, sama seperti preview) secara foreground sampai selesai,
dengan timeout opsi `buildTimeoutMs` (default 600000 ms).

Direktori output ditentukan berurutan: `outDir` eksplisit di
`vite.config.*` → konvensi framework dari dependensi (`vite`/`@angular` →
`dist`, `react-scripts` → `build`, `nuxt` → `.output/public`, Next.js
export → `out`, Next biasa → `.next`) → kandidat yang ada di disk
(`dist`, `build`, `out`, `.output`) → default `dist`. Selalu relatif
terhadap root proyek dan diakhiri `/`.

Bila build gagal, log mentahnya **tidak** dikembalikan. Balasannya:

```json
{
  "ok": false,
  "dir": "",
  "errors": [{ "file": "src/main.ts", "line": 3, "message": "error: ..." }],
  "error": "build gagal (exit 2)"
}
```

Daftar error itu juga masuk ke `builder_get_errors`. Tanpa script `build`
di `package.json`, balasannya `ok:false` dengan penjelasan — tidak
mengarang perintah.

## `builder_build_apk` — APK debug/release tanpa log Gradle mentah

Input: `{}` (default debug) atau `{ "type": "release" }` →
Output sukses: `{ "ok": true, "apk": "build/app/outputs/flutter-apk/app-debug.apk" }`

Deteksi proyek:

- **Flutter** — ada `pubspec.yaml`: menjalankan
  `flutter build apk --debug|--release`.
- **Gradle** — ada `android/gradlew` (didahulukan) atau `gradlew` di root:
  menjalankan `assembleDebug`/`assembleRelease` dari direktori yang benar
  (`./gradlew` bila executable, selain itu lewat `sh`).

Setelah proses selesai tanpa error, file `.apk` dicari di bawah folder
`build/` proyek: nama yang mengandung kata `debug`/`release` diprioritaskan,
lalu yang paling baru. Path-nya relatif terhadap root proyek.

Kegagalan mengikuti pola yang sama: `{ok:false, apk:"", errors:[...], error}`.
Log Gradle/Flutter yang panjang hanya diparse menjadi daftar error pendek
(pola Kotlin `e: file://…:line:col`, analyzer Dart `error • … • file:line`,
generik `FAILURE:`/`What went wrong`/`Execution failed…`) — dan daftar itu
juga masuk ke `builder_get_errors`. Kasus khusus yang dibalas jujur:

- Tidak ada `pubspec.yaml` maupun `gradlew` → error deteksi.
- Biner tidak ditemukan (`flutter` tidak di PATH) → error spawn + petunjuk.
- Build sukses tapi tidak ada `.apk` di `build/` → `ok:false` dengan penjelasan itu.
- Timeout (`buildTimeoutMs` habis) atau sesi di-stop → seluruh process-group
  build dimatikan; balasannya `ok:false`.

> Batasan: proyek Android dengan *product flavors* memakai task seperti
> `assembleFreeDebug` yang tidak dicakup deteksi ini — untuk proyek
> seperti itu build APK tetap lewat shell manual (errornya tetap akan
> tercatat di `builder_get_errors` lewat hook shell).

## `builder_clean` — bersihkan dist dan cache preview

Input: `{}` → Output: `{ "ok": true, "removed": ["dist/", "node_modules/.vite/", …] }`

Menghapus tepat artefak hasil generate berikut (yang ada saja; tidak ada
sama sekali yang dihapus tetap `ok:true` dengan `removed:[]`, jadi aman
dipanggil berulang):

- Direktori output web terdeteksi (`detectWebOutDir`: `dist/`, `build/`,
  `out/`, `.output/`, … sesuai proyek).
- `node_modules/.vite`, `node_modules/.cache`, `.vite`, `.svelte-kit`,
  `.nuxt`, `.angular/cache`.
- File screenshot terakhir (`<tmpdir>/builder-preview.png`, tercatat apa
  adanya di `removed`).

Pengaman: source tidak pernah disentuh; target symlink hanya link-nya
yang dihapus (isi di luar proyek selamat), target yang realpath-nya
keluar proyek dilewati. Dev server preview yang di-start plugin
dihentikan dulu dan state preview direset — panggilan `builder_preview`
berikutnya menjalankan server segar. Cache milik dev server yang
dijalankan di luar plugin tidak bisa dihentikan paksa; setelah clean
seperti itu, restart servernya manual.

---

## Level 4 — Audit

Lima tool audit memakai preview yang sedang jalan (route diberikan
langsung, atau route dari `builder_set_route` untuk performance) dan,
kecuali `audit_apk`, browser sungguhan lewat Chrome DevTools Protocol.
Tanpa browser/pratinjau yang hidup, balasannya `ok:false` + alasan —
tidak pernah isu karangan.

### `builder_audit_layout` `{route}` → `{ok, issues}`

Mengevaluasi DOM route dan melaporkan (maks. 20):

- `overflow-x` — halaman/element melebar keluar viewport.
- `text-clipped` — teks langsung elemen dengan `overflow` non-visible
  yang kontennya melebihi kotaknya.
- `overlap` — dua elemen tak berkerabat (bukan induk-anak) yang
  bertumpuk >25% dari elemen terkecil. Modal/overlay yang disengaja
  bisa ikut terdeteksi — perlakukan sebagai petunjuk, bukan vonis.

Item isu berbentuk `{type, selector, message, …}` dengan selector CSS
pendek dari elemen terkait.

### `builder_audit_contrast` `{route}` → `{ok, score, issues}`

Untuk setiap elemen berteks langsung yang terlihat, warna teks
dibandingkan dengan background efektif (menelusuri induk sampai warna
tak transparan; elemen di atas `background-image` dilewati karena
kontrasnya tak bisa dihitung dari computed style). Rasio dihitung
dengan formula luminansi WCAG; syaratnya 4.5:1 (teks normal) atau 3:1
(teks besar ≥24px, atau ≥18.66px tebal). `score` = persentase elemen
berteks yang lulus (0–100). Tema tersimpan (`builder_set_theme`)
diterapkan sebagai emulasi `prefers-color-scheme` di browser audit.

### `builder_audit_accessibility` `{route}` → `{ok, issues}`

Tiga pemeriksaan: tap target terlihat (`a[href]`, `button`, `input`,
`select`, `textarea`, `[role=button/tab]`) berukuran di bawah 44px
(`tap-target`, elemen inline dilewati), teks yang dihitung di bawah
12px (`font-small`), dan `img` tanpa atribut `alt` sama sekali
(`missing-alt`; `alt=""` untuk gambar dekoratif diterima).

### `builder_audit_performance` `{}` → `{ok, bundle_kb, load_ms}`

- `bundle_kb` — total ukuran file di direktori output web terdeteksi
  (`dist/` dst.), satu desimal KB. Direktori belum ada → 0.
- `load_ms` — waktu memuat preview (route tersimpan bila ada) dari
  `builder_preview`/auto-start sampai body halaman selesai diterima,
  diukur lokal. Ini bukan metrik jaringan produksi/lighthouse —
  gunanya perbandingan sebelum/sesudah perubahan di mesin yang sama.

### `builder_audit_apk` `{apk_path}` → `{ok, apk_mb, permissions, sdk?}`

Memeriksa satu file `.apk` di dalam proyek:

- `apk_mb` — ukuran file dalam MB (2 desimal).
- `permissions` — nama permission dari manifest, terurut unik.
- `sdk` — `{min, target}` bila terbaca.

Sumber data digabung berurutan: output `aapt2`/`aapt dump badging`
(dari PATH, atau dari folder `build-tools` pada
`ANDROID_HOME`/`ANDROID_SDK_ROOT` bila diset) **dan** parser biner bawaan
(`AndroidManifest.xml` di dalam ZIP: string pool UTF-8/UTF-16 + atribut
`uses-permission`/`uses-sdk`). Jadi tanpa Android SDK sama sekali audit
ini tetap jalan dari parser bawaan; dengan SDK, hasilnya
`aapt2` ditambah parser (union). File bukan `.apk`, tidak ditemukan,
di luar proyek, atau bukan ZIP valid → `ok:false` + alasan.

## Level 5 — Audit Keamanan

### `builder_audit_secrets` `{dir?}` → `{ok, issues:[{file,line,type}]}`

Memindai file teks proyek (default root; `node_modules`/`dist`/lockfile/
biner dilewati, maksimal 2000 file @1MB) untuk:

- Kunci terekspos berformat kuat: `private_key` (blok `BEGIN … PRIVATE
  KEY`), `aws_access_key` (`AKIA…`), `github_token`, `openai_key`,
  `google_api_key`, `slack_token`, `jwt`, `db_url` (URL berkredensial).
- Assignment generik ber-quote pada nama seperti `api_key`, `secret`,
  `password`, `token`, `client_secret` — bertipe `api_key`/`secret`/
  `password`/`token`. Nilai tak ber-quote hanya dinilai di file `.env*`
  atau bila tokennya panjang bercampur huruf+angka; placeholder
  (`your-…`, `example`, `${ENV}`, `process.env.…`) dilewati.

Issue hanya berisi `file`/`line`/`type` — nilai secret **tidak pernah**
ikut ke balasan. Maksimal 50 issue (`truncated:true` bila lebih).

### `builder_audit_slop` `{dir?}` → `{ok, issues:[{file,line,type,severity}]}`

Memindai file UI (`.ts/.tsx/.js/.jsx/.vue/.svelte/.html/.css/.scss`)
untuk penanda visual AI-slop yang bisa diukur dari teks:

- `purple_blue_gradient` — gradien ungu/biru generik (CSS
  `linear-gradient` dengan keluarga ungu/hex template klasik, atau
  kelas Tailwind `from/to-(purple|violet|indigo|fuchsia|blue)-*`).
- `glassmorphism_heavy` — `backdrop-filter`/`backdrop-blur` empat
  kali atau lebih dalam satu file.
- `emoji_icon` — emoji dipakai sebagai ikon di teks UI.
- `placeholder_copy` — Lorem ipsum, "your text here", "coming soon",
  dan sejenisnya.
- `generic_ai_copy` — frasa copy pemasaran generik AI ("seamless
  experience", "elevate your", "supercharge your", …).

Ini daftar periksa desain severity rendah–sedang, bukan vonis
selera — gaya merek yang memang disengaja boleh mengabaikannya.
Maksimal 50 issue.
Fixture test dan contoh dokumentasi yang memakai kunci palsu memang
akan ikut tertandai — nilai palsu yang disengaja itu konsekuensi
scanner yang tidak bisa membaca niat.

### `builder_audit_deps` `{}` → `{ok, issues:[{package,version,severity}]}`

- **Web** (ada `package.json`): manager dideteksi dari lockfile.
  `npm audit --json`/`pnpm audit --json` untuk CVE (severity dari
  advisory, versi terinstall dari `node_modules` bila ada), digabung
  `npm outdated`/`pnpm outdated` untuk yang usang (severity menurut
  jauhnya lompatan versi: mayor=high, minor=medium, patch=low).
  Perintah bisa butuh jaringan ke registry; bila audit dan outdated
  sama-sama tidak menghasilkan data, balasannya `ok:false` + alasan
  (bukan daftar kosong palsu). Biner manager yang tidak ada di PATH
  juga dilaporkan apa adanya lewat alasan yang sama.
  - **Yarn** (v0.25.2): Classic memakai `yarn audit --json` (NDJSON
    `auditAdvisory`); Berry memakai `yarn npm audit --json`
    (dokumen `advisories`), dicoba pertama lalu mundur ke Classic
    bila tanpa output. Outdated lewat `yarn outdated --json`.
  - **Bun** (v0.25.2): `bun audit --json` (peta nama paket → advisory;
    severity tertinggi per paket yang dipakai) dan `bun outdated`
    tabel pipe (tanpa `--json` — parser menangani sufiks `(dev)` dan
    alias `nama@npm:asli`).
- **Go** (ada `go.mod`): `go list -m -u` untuk yang punya versi
  `Update`, ditambah `govulncheck -json` bila binernya ada di PATH
  (finding-nya ber-severity `high`). Keduanya opsional; yang jalan
  menghasilkan data hanya yang dipakai.
- Tidak ada `package.json` **maupun** `go.mod` → `ok:false` + penjelasan.

### `builder_audit_web_security` `{route?, dir?}` → `{ok, issues:[{type,file,line,severity}]}`

Dua mode yang bisa digabung:

- **Statis** (`dir`, atau default seluruh proyek bila `route` kosong):
  pola per baris di file JS/TS/Vue/HTML — `eval_risk` (`eval(`),
  `xss_risk` (`.innerHTML =`, `outerHTML`, `insertAdjacentHTML`,
  `document.write`, `v-html=`, `dangerouslySetInnerHTML`, `new Function(`),
  `insecure_http` (URL `http://` eksternal; localhost dan namespace
  SVG `www.w3.org` dikecualikan), dan `missing_csp` untuk meta CSP
  dengan `content` kosong.
- **Remote** (`route`): preview memastikan hidup, halaman di-fetch —
  header/meta CSP yang hilang atau kosong menjadi `missing_csp`,
  markup halaman dipindai pola yang sama, dan script se-origin yang
  dimuat halaman (maks. 20) ikut dipindai baris demi baris.
- **Runtime** (`route`, v0.25.0): halaman yang sama juga dibuka di
  browser headless lewat CDP dengan pengumpulan jaringan
  (`Network` domain): header respons aktual dianalisis
  (`missing_csp`/`csp_report_only`/`missing_hsts`/`hsts_weak`/
  `missing_nosniff`/`clickjacking_surface`), flag cookie yang
  benar-benar disetel (`cookie_no_secure`/`cookie_no_httponly`/
  `cookie_no_samesite` — nilai cookie tidak pernah dibaca), resource
  yang benar-benar dimuat (`mixed_content`, `third_party_script`),
  dan permukaan DOM runtime (`inline_script`,
  `inline_event_handler`, `embedded_frame`). Hasilnya ditempel di
  field `runtime` balasan; localhost dikecualikan dari tuntutan
  header HTTPS, dan tanpa browser jalur statis/remote tetap jalan
  (runtime ditandai `skipped`). Deteksi dini pintu masuk: origin
  loopback saja diprobe untuk path sensitif yang terlayani dari
  webroot (`/.git/HEAD`, `/.git/config`, `/.env`, `/.env.local`,
  `/actuator/env`) — yang cocok dengan isi khasnya menjadi
  `exposed_vcs`/`exposed_env_file`/`exposed_debug_endpoint` lengkap
  dengan saran perbaikan; origin jauh tidak pernah diprobe.
  Audit keamanan **runtime APK/TUI tidak ada** — tidak ada perangkat
  atau emulator di mesin pengembangan untuk membuktikannya, jadi
  permukaan itu tidak diklaim.

### `builder_ws_probe` `{url, durationMs?, maxFrames?, sendMessage?, includePayload?}` → `{ok, url, connected, protocol, sent, duration_ms, frames, frames_truncated}`

Probe WebSocket **terbatas** untuk endpoint `ws://` atau `wss://`
(grup `audit`, auto-hide — muncul saat niat audit/WebSocket
terdeteksi atau `/builder-on`). Sengaja terpisah dari
`builder_webfetch` yang kontraknya HTTP GET sekali jalan:
probe ini membuka **satu** koneksi, mengirim paling banyak satu
pesan awal yang eksplisit (`sendMessage`: string, atau objek yang
di-JSON-kan, maks. 16.384 char), mendengarkan selama
`durationMs` (500–30.000, default 5.000) atau sampai `maxFrames`
frame diterima (1–20, default 10), lalu menutup koneksinya.
Tidak ada reconnect dan tidak ada antrean pesan tanpa batas.

Frame yang dikembalikan secara default hanya ringkasan
(`kind` + `bytes`); teks payload hanya ikut bila
`includePayload: true`, dipotong per frame 4.096 char dan total
16.384 char (`frames_truncated` menandainya). URL berkredensial
ditolak; protokol selain `ws:`/`wss:` ditolak dengan pesan yang
mengarahkan ke `builder_webfetch` untuk HTTP. Contoh nyata yang
terverifikasi: auth publik + ping ke `wss://ws3.indodax.com/ws/`
berhasil menerima frame `result` dan pong `{"id":3}`.

### `builder_audit_apk_security` `{apk_path}` → `{ok, permissions:[bahaya saja], issues}`

Memakai parser manifest yang sama dengan `builder_audit_apk` (tanpa
`aapt2` pun jalan), lalu memeriksa:

- `dangerous_permission` (severity `high`) untuk setiap permission
  berlevel dangerous yang hadir — field `permissions` balasan hanya
  berisi yang berbahaya ini, bukan semua permission.
- `cleartext` (`high`): `usesCleartextTraffic=true` pada
  `<application>`, atau `cleartextTrafficPermitted="true"` pada
  network-security-config XML yang dirujuk/di APK.
- `debuggable` (`high`): `android:debuggable=true`.
- `exported_component`: komponen dengan `android:exported=true`
  (`high`), atau ber-`intent-filter` tanpa atribut exported eksplisit
  (`medium`, implisit).

---

## Builder untuk TUI (terminal UI)

Untuk proyek CLI/TUI (mis. aplikasi Go berbasis terminal), builder
punya padanan terminal dari screenshot web — empat tool yang bekerja
lewat sesi **tmux** asli (PTY sungguhan). Tool TUI termasuk grup
**tui** yang digate per niat seperti build/audit/clean (skema
gabungannya terberat di antara semua tool builder — terukur
~11,3rb karakter nama+deskripsi+input; sebut terminal/TUI di
pesanmu, atau `/builder-on`, untuk menampilkannya):

- **`builder_tui_capture`** `{command?, session?, cols?, rows?, waitMs?, waitFor?, stop?, color?, sandbox?, sandboxFiles?}` →
  `{ok, session, stopped, cols, rows, lines, screen, screen_ansi?, condition_met?, sandbox_dir?, sandbox_changed_files?}`.
  Tanpa `session`, menjalankan `command` (array argv, tanpa shell)
  di pane baru — default `go run .` bila ada `go.mod`, atau script
  `start`/`dev` dari `package.json` (package manager dari lockfile)
  untuk proyek TS/JS. Dengan `session`, menangkap ulang sesi yang
  dibuat panggilan sebelumnya. Polling menunggu layar stabil (bukan
  sekadar tidak kosong, supaya banner awal proses tidak terpotong).
  `stop: true` mematikan sesi sesudah capture. `color: true`
  menyertakan `screen_ansi` mentah berisi sequence warna/style ANSI
  (field `screen` tetap teks polos).
  `waitFor` (regex; tidak valid = substring literal) membuat polling
  berhenti begitu pola muncul di layar (`condition_met: true`), atau
  di `waitMs` (`condition_met: false`, layar terakhir tetap
  dikembalikan, bukan error) — untuk aplikasi yang compile+fetch
  data lama tanpa capture berulang.
  `sandbox: true` menjalankan aplikasi di direktori temporer berisi
  salinan `config.json` + manifest JS yang ada (atau daftar
  `sandboxFiles` sendiri), supaya aplikasi yang menyimpan tema/
  preferensi saat keluar **tidak menyentuh file asli project**.
  Default `go run .` di sandbox menunjuk paket di root asli lewat
  path absolut, jadi sumber tetap ditemukan. Saat sesi berhenti,
  `sandbox_changed_files` melaporkan file salinan yang berubah
  (modified/added/deleted) dan direktori temporer dihapus.
- **`builder_tui_keys`** `{session, keys?, mouse?, waitFor?, waitMs?, stop?, color?}` —
  mengirim key (nama key tmux seperti `Enter`/`Down`, atau teks
  literal), lalu menunggu sampai layarnya *berubah* dari snapshot
  sebelum kirim, dan mengembalikan layar terbaru. Item key boleh
  objek `{key, repeat?, intervalMs?}`: repeat dikirim sebagai
  event ketukan **terpisah** dengan jeda per ketukan (bukan satu
  rangkaian, yang dibaca framework TUI sebagai satu key tidak
  dikenal) — sekuens campuran bisa ditulis
  `[{key:"j",repeat:6}, "pagedown"]`. `mouse` mensimulasikan event
  mouse asli (`wheel_up`/`wheel_down` dengan `count` takik,
  `click` pada koordinat sel `x`/`y` 1-based) via sequence SGR
  1006 yang disuntikkan ke pane. `waitFor` bekerja seperti di
  capture. Pada sesi sandbox, `stop: true` ikut melaporkan
  `sandbox_changed_files`.
- **`builder_tui_audit`** `{session? | screen?, cols?}` — memeriksa
  snapshot layar (live dari sesi atau teks tempel, ANSI diterima):
  baris yang lebih lebar dari terminal (dihitung per grapheme
  cluster — emoji ZWJ/modifier dihitung sekali, tab ke kelipatan 8),
  karakter pengganti U+FFFD, sisa karakter kontrol, layar kosong,
  **border kotak yang tidak sejajar**, trailing whitespace berulang,
  dan indentasi campuran tab/spasi. Balasannya menyertakan `colors`:
  statistik warna/style ANSI (jumlah warna fg/bg berbeda, truecolor,
  bold/dim/italic/underline) — nol warna berarti TUI polos tanpa style.
- **`builder_tui_render`** `{session? | screen?, title?}` → `{ok, html}` —
  me-render layar (dari sesi live dengan warna, atau teks ANSI
  tempel) menjadi halaman HTML terminal gelap mandiri dengan warna
  ANSI (16 warna, 256, dan truecolor RGB) dipertahankan. Loop
  "cakepnya": render → tulis html via `builder_write_file` →
  `builder_preview` + `builder_screenshot` untuk melihat hasil TUI
  secara visual, sama seperti workflow screenshot web.
- **`builder_tui_gradient`** `{text, from?, to?, stops?, preset?, direction?, mode?, background?, language?}` →
  `{ok, ansi, plain, html, colors, snippet_go?, presets?}` — membuat
  teks bergradasi warna per karakter: warna diinterpolasi antar-stop
  (preset `sunset`/`ocean`/`aurora`/`forest`/`ember`/`mono`, array
  `stops` hex, atau pasangan `from`+`to`), arah `horizontal`
  (default, per baris) / `vertical` / `diagonal`, mode `truecolor`
  (default) atau `256`, foreground (default) atau `background`.
  Balasannya berisi string ANSI siap pakai, preview HTML-nya
  (halaman yang sama dengan `tui_render`, untuk screenshot), dan
  statistik warnanya. Untuk aplikasi TUI **Go**, kirim
  `language: "go"`: balasannya ikut menyertakan `snippet_go` —
  package Go mandiri `tuigradient` (hanya stdlib, preset dan
  kuantisasi 256 ikut di dalamnya) yang menerapkan gradasi yang
  sama persis di dalam program Go:

  ```go
  // tempel snippet_go sebagai internal/tuigradient/gradient.go
  import "example.com/proyekmu/internal/tuigradient"

  judul := tuigradient.PresetText("ChronosPrem", "sunset")
  sub   := tuigradient.Gradient("sinyal berputar", "#ff0000", "#0000ff")
  blok  := tuigradient.Text(teks, tuigradient.Options{
      Stops: []string{"#f59e0b", "#ef4444", "#7c2d12"},
      Direction: tuigradient.Vertical, Mode256: true,
  })
  ```

  Catatan snippet Go: interpolasi bekerja per **rune** (bukan
  grapheme cluster), dan parser warnanya hanya format hex
  `#rrggbb`/`#rgb`.
- **`builder_tui_screenshot`** `{session? | screen?, outFile?, title?, width?, height?, compare?}` →
  `{ok, file, width, height, cols, lines, ...}` — satu panggilan
  menghasilkan **PNG sungguhan** dari sesi live (dengan warnanya)
  atau teks ANSI, dirender lewat halaman yang sama dengan
  `tui_render` dan browser headless yang sama dengan
  `builder_screenshot` — tanpa rantai render→tulis→preview manual.
  `outFile` harus di dalam proyek (default: direktori temp).
  `compare: true` pada sesi melaporkan `previous_file`,
  `changed_lines`, dan `changed_cells` terhadap screenshot sesi itu
  sebelumnya (visual diff sederhana).
- **`builder_tui_theme_audit`** `{themes? | palette?+name?, themesFile?, defaultBackground?}` →
  `{ok, thresholds, themes[]}` — menghitung rasio kontras WCAG
  (pass ≥ 4,5 / warn ≥ 3,0) untuk role semantik (`text`, `accent`,
  `muted`, `up`, `down`, `warn` terhadap `background`;
  `status_hint` terhadap `status_bg` bila ada). Warna gradien
  (array hex) dinilai dari ujung terburuknya. Tema tanpa background
  eksplisit memakai `defaultBackground` dan asumsinya dinyatakan
  per tema. Sekalian simulasi **protanopia/deuteranopia** untuk
  pasangan Up/Down/Warn: apakah ketiganya masih terbedakan bukan
  hanya oleh hue. Palet bisa inline, tunggal (`palette`), atau
  file JSON project (`themesFile`, isi `{themes:{...}}` atau map
  nama→palet langsung).
- **`builder_tui_matrix`** `{command?, themes?, sizes?, scenarios?, env?, sandbox?, sandboxFiles?, waitMs?, screenshot?, goldenDir?}` →
  `{ok, cells, failures, rows}` — menjalankan matriks tema × ukuran ×
  skenario keys/mouse dalam satu panggilan. Tiap sel: sesi baru
  (sandbox + `configPatch` tema bila diberikan), skenario diterapkan,
  lalu dilaporkan pelanggaran overflow, byte ANSI, dan status per
  sel. Dengan `screenshot: true` tiap sel juga dirender PNG (ke
  `goldenDir` sebagai `<tema>-<cols>x<rows>-<n>.png` bila diberikan,
  dibandingkan byte-per-byte dengan golden yang sudah ada), sehingga
  verifikasi frame gradien/layout/rusak lebar cukup satu panggilan.
- **`builder_tui_studio`** `{dir?, lang?, command?, cols?, rows?, waitMs?, waitFor?, keys?, mouse?, env?, screenshot?, matrix?, sizes?, themes?, goldenDir?, keepSession?, failOnSlop?, slopThreshold?}` →
  `{ok, lang, preset_source, command, screen, audit, screenshot?, matrix?}` —
  TUI Studio pilot: deteksi preset bahasa umum (go/rust/python/typescript/node
  dari penanda proyek) atau command eksplisit, capture layar hidup sekali,
  audit ANSI, keys opsional, screenshot PNG, matrix opsional; sesi
  dibersihkan kecuali `keepSession: true`. `failOnSlop`
(+ `slopThreshold: "low"` untuk temuan low khas TUI) menandai laporan
gagal dan menyertakan saran perbaikan per temuan; tidak ada file yang
diubah otomatis. Sesi yang disimpan punya idle TTL
  (`BUILDER_TUI_IDLE_TTL_MS`, default 30 menit, `0` nonaktif) yang
  diperpanjang oleh aktivitas capture/keys/mouse/resize dan disapu
  otomatis saat lewat — tidak ada sesi yatim yang bertahan selamanya.
  Sesi yang disapu hanya dilupakan setelah kematian tmux-nya
  terverifikasi (`has-session`); kill yang gagal mempertahankan entri
  registry untuk dicoba sweep berikutnya.
- **`builder_web_studio`** `{url?, route?, port?, preview?, screenshot?, width?, height?, audits?, dir?, build?, failOnSlop?, slopThreshold?}` →
  `{ok, url, route, screenshot?, audits, build?, errors}` — Web Studio pilot:
  pastikan preview (atau URL eksplisit untuk screenshot), screenshot, audit
  terpilih (default layout/contrast/accessibility/performance/web_security/
  secrets/slop; `deps` hanya bila diminta), build web opsional. Error audit
  dicatat per audit dan membuat `ok: false` secara jujur. `failOnSlop` menahan build
  opsional saat temuan slop mencapai ambang dan menyertakan saran
  perbaikan; tanpa flag itu temuan tetap isi laporan. Baseline
  `knownSlopFailures` (kunci `type|file`) dengan `acceptKnownSlop`
  menghasilkan verdict `passed_with_known_failures` — tidak pernah
  clean pass, saran tetap disertakan, dan eksekusi perbaikan tetap
  keputusan pemanggil.
- **`builder_apk_studio`** `{type?, build?, audit?, failOnSlop?, slopThreshold?}` →
  `{ok, type, apk, apk_mb, audit?, audit_security?, runtime}` — APK Studio
  pilot: build APK (default) atau pakai yang terbaru di output build,
  audit statis + keamanan APK, lalu deteksi runtime via adb (hanya deteksi
  keberadaan device — capture runtime tidak dikarang bila tidak ada).
  `failOnSlop` memindai sumber sebelum build dan menahan build bila
  terpicu, dengan saran perbaikan per temuan. APK hasil build CI dapat diunduh
  ke `build/` dengan `deployer_ci_download_artifact`, lalu Studio
  dijalankan dengan `build: false`.
- **`builder_backtest_sweep`** `{symbols, grid?, feeScenarios?, binary?, configPath?, splitHalf?, timeoutMs?, outFile?}` →
  `{ok, rows, errors, out_file?}` — sweep parameter backtest dalam
  satu panggilan: grid override config (path bertitik di JSON
  config, mis. `signal.zone_pct`) dikali daftar simbol (dan skenario
  fee opsional yang dihitung ulang per trade) dijalankan lewat
  biner dist terakhir atau satu kali build Go ke temp, dengan salinan
  config temporer — config asli tidak disentuh. Tabel ringkas per
  baris: trades, winrate, median/avg return, TP1 rate, invalidasi,
  split-half (median paruh 1 vs 2 + flag `overfit_risk`), dan
  `small_sample` untuk <30 trade. `outFile` menulis artefak JSON/CSV
  di dalam proyek bila diminta.
- **`builder_bench_compare`** `{baseRef?, headRef?, pattern?, pkg?, count?, timeoutMs?, pprof?}` →
  `{ok, comparisons, regressions_allocs, pprof_cpu_top?, pprof_mem_top?}` —
  membandingkan benchmark dua ref (default `HEAD~1` vs `HEAD`) di
  worktree git temporer terpisah dengan jumlah sampel sama: delta
  median ns/op (dengan CV/noisy), delta deterministik B/op +
  allocs/op, gerbang regresi alokasi (`allocs_regression`), dan
  ringkasan pprof top-15 fungsi self/total CPU + memori dari run
  head. Worktree dibersihkan sesudahnya; klaim sebelum/sesudah
  digate angka alokasi.
- **`builder_webfetch`** `{url, format?, timeoutMs?, attemptTimeoutMs?, retries?, baseDelayMs?, minIntervalMs?, maxRedirects?, maxBytes?, userAgent?, headers?}` →
  `{ok, status, url, content_type, headers, text, truncated, attempts, redirects}` —
  fetch URL teroptimasi untuk konteks model, melengkapi `webfetch`
  bawaan dengan kontrol transport yang tidak dibukanya: retry +
  backoff pada error jaringan/429/502/503/504 (menghormati
  `Retry-After`), timeout total dan per-attempt, rate-limit per
  origin, cookie jar per sesi, batas redirect, dan cap ukuran byte
  dengan flag `truncated`. Bentuknya sengaja **mini-browser tanpa
  mesin browser**: request HTTP polos, JavaScript halaman tidak
  pernah dieksekusi, hanya GET, URL berkredensial ditolak, dan teks
  HTML dikonversi ke markdown dengan ekstraksi konten utama
  (blok article/main yang substansial menang; nav/header/footer/
  aside/form dibuang sebelum konversi) — ringan
  di device lemah dan aman sebagai data untuk AI, bukan permukaan
  eksekusi. DoH sengaja tidak didukung di sini (resolusi mengikuti
  sistem). Bila respons mentok di challenge Cloudflare
  (403/429/503 bermarker challenge), tool **jatuh otomatis ke
  browser headless** (`browserFallback`, default aktif): halaman
  dimuat Chromium lokal, challenge JS ditunggu sampai lolos, lalu
  teks/HTML hasilnya dikonversi seperti biasa (`via: "browser"`).
  Tanpa browser terinstall, hasil challenge asli dikembalikan apa
  adanya dengan catatan fallback gagal di field `error`. Bila
  challenge tidak reda setelah menunggu di browser, hasilnya
  menyertakan `handoff` berstatus `waiting_on_user` (alasan
  `cloudflare_challenge` + petunjuk resume) — selesaikan secara
  manual lalu panggil ulang URL yang sama. Untuk
  fetch teks biasa, jalur lama `tui_render` → preview → screenshot
  dan `builder_screenshot` web tetap ada.
- **`builder_worktree`** `{action, name?, ref?, force?}` →
  `{ok, action?, name?, path?, ref?, main?, worktrees?}` — isolasi
  kerja paralel/subagen dalam git worktree terpisah di sebelah repo
  utama (`<repo>-<name>`, detached di ref pilihan, default HEAD):
  `create` membuat, `list` memetakan yang terdaftar, `remove`
  menghapus yang terdaftar saja (`force: true` hanya untuk
  worktree kotor, atas permintaan eksplisit). Agen paralel tidak
  lagi berebut working tree yang sama.
- **`builder_bench`** `{pattern?, pkg?, count?, timeoutMs?}` →
  `{ok, rows, summary}` — menjalankan `go test -bench` terdaftar
  dengan sampel minimal 5 run per benchmark, lalu mengagregasi per
  benchmark: median/min/mean ns/op, CV dengan flag `noisy`
  (CV > 30%), serta median B/op + allocs/op sebagai metrik utama
  yang deterministik. ringkasan menyertakan fastest/slowest,
  `least_allocations`, dan daftar benchmark noisy. Klaim
  sebelum/sesudah seharusnya digate angka alokasi, bukan satu
  kali jalan ns/op — di Termux ns/op bisa berisik 1,6–7,7 ms untuk
  frame yang sama. Untuk profil frame TUI (mis. redraw per frame
  animasi) tanpa membaca log mentah panjang. Outlier ns/op
  (modified z-score berbasis MAD) dibuang dari mean/CV dan
  dilaporkan sebagai `outliers_excluded`.
- **`builder_bench_cmd`** `{command:[argv], compare?, prepare?, runs?,
  warmup?, timeoutMs?}` → `{ok, main, compare?}` — mengukur perintah
  arbitrer (argv tanpa shell) secara berulang: warmup dibuang,
  `prepare` dijalankan tanpa timing sebelum tiap eksekusi, lalu
  median/min/mean/max/stddev ms dengan outlier dibuang. `compare`
  adalah argv kedua dengan delta median terhadap main
  (`vs_main_percent`). Kegagalan run mana pun membatalkan
  pengukuran dengan error jelas.
- **`builder_test_cmd`** `{command?:[argv], kind?: "test"|"typecheck",
  timeoutMs?, maxFailures?}` → `{ok, kind, command, code, duration_ms,
  timed_out, aborted, passed, failed, skipped, total, failures,
  failures_truncated}` — menjalankan test suite/typecheck sebagai argv
  tanpa shell dan melaporkan ringkasan terstruktur saja: output lulus
  diparse streaming per baris (go test, ringkasan jest/vitest/pytest,
  error TS) dan tidak pernah dimuat utuh ke konteks. Tanpa `command`,
  auto-deteksi `go test ./...` dari go.mod, scripts.test dari
  package.json (manager dari lockfile), atau pytest -q; untuk
  `kind:"typecheck"` dari go.mod menjadi `go vet ./...` dan dari
  tsconfig menjadi `tsc --noEmit` lokal. Tool ini tergate grup `test`:
  muncul setelah niat test/typecheck terdeteksi atau lewat
  `/builder-on`, bukan di sesi coding biasa.
- **Env deterministik & resize**: `tui_capture` menerima `env`
  (objek `{KEY:"value"}`) yang diteruskan ke proses pane — mis.
  `{"NO_COLOR":"1"}` atau `{"TERM":"xterm-256color","COLORTERM":""}`
  untuk memaksa/menguji profil warna secara bisa-diulang. Di mode
  sandbox tanpa `command` eksplisit, capture memakai biner package
  terakhir di `dist/`/`build/`/`out/` bila ada; untuk proyek Go
  tanpa biner, builder men-build sekali ke sandbox lalu memakainya
  (tidak ada lagi sesi mati karena path relatif modul). Resize
  sesi berjalan tersedia lewat `tui_keys` (`resize:{cols,rows}`,
  aplikasi menerima ukuran baru via SIGWINCH) dan lewat capture
  lanjutan dengan `cols`/`rows` eksplisit.

Prasyarat: binary `tmux` di PATH (`apt install tmux`; di Termux
`pkg install tmux`). Hanya sesi yang dibuat tool ini yang bisa
dikendalikan/dikirim key — sesi tmux asing ditolak. Sesi yang masih
hidup dibersihkan saat plugin unload, dan `stop: true` tersedia di
capture/keys bila kamu ingin siklus pendek yang deterministik.

## Workflow yang disarankan

Loop kerja UI/painter yang hemat token:

1. `builder_list_files` — lihat struktur proyek dulu bila belum tahu file-nya (sekali per sesi biasanya cukup).
2. `builder_write_file` — tulis/perbarui file UI (tervalidasi); untuk file painter/SVG yang sudah ada dari luar, `builder_check_painter` dulu sebelum preview.
   Bila cache/dist terasa basi, `builder_clean` (sekali jalan) lalu preview segar.
3. `builder_preview` — pastikan preview hidup (sekali per sesi biasanya cukup).
4. `builder_set_route` — arahkan ke halaman yang mau dicek, mis. `/camp/1`; bila perlu bandingkan tema, `builder_set_theme` dengan `dark` lalu `light`.
5. `builder_screenshot` — ambil gambar route+tema yang sudah diset; **lihat** hasilnya. Bila perlu angka, `builder_audit_layout`/`builder_audit_contrast`/`builder_audit_accessibility` untuk route yang sama, dan `builder_audit_performance` untuk ukuran+load.
6. `builder_get_errors` — bila ada yang merah/gagal, ambil daftar error rapi.
7. Bila hasil screenshot sudah benar: `builder_build_web` untuk membuktikan build production lolos (web), dan/atau `builder_build_apk` untuk APK-nya, lalu `builder_audit_apk` + `builder_audit_apk_security` pada file hasil build. Error build apa pun muncul terfilter di hasil tool ini dan di `builder_get_errors`.
8. Sebelum rilis: `builder_audit_secrets`, `builder_audit_deps`, dan `builder_audit_web_security` (statis + route), lalu perbaiki temuannya.
9. Kembali ke langkah 2.

Tidak perlu menebak port, perintah `vite`, nama file, URL halaman, tema,
atau isi layar dari kode.

## Contoh prompt untuk AI

```text
Pakai builder_write_file untuk menulis src/canvas.ts (kanvas painter +
toolbar). Lalu builder_preview, dan builder_screenshot route /canvas.
Tampilkan hasilnya dan perbaiki sendiri bila ada error dari
builder_get_errors sampai screenshot-nya benar.
```

Atau untuk perbaikan cepat:

```text
Cek builder_get_errors, perbaiki file yang disebut, tulis ulang pakai
builder_write_file, lalu screenshot lagi sampai bersih.
```
