# Hasil Test & Verifikasi

Halaman ini mendokumentasikan bukti pengujian plugin builder pada saat
commit pertama (`bc3f0cc`). Semua angka di bawah adalah keluaran perintah
yang benar-benar dijalankan di mesin pengembangan (Linux, Node 24), bukan
perkiraan.

## Test otomatis

Perintah:

```bash
npm install
npm test          # node --test test/builder.test.ts
npm run typecheck # tsc --noEmit
```

Hasil terakhir sebelum commit:

```text
ℹ tests 18
ℹ suites 7
ℹ pass 18
ℹ fail 0
ℹ duration_ms 7166.820571
```

Typecheck (`tsc --noEmit`): bersih, tanpa error.

### Yang dicakup test (`test/builder.test.ts`)

| Suite | Jumlah | Isi |
|---|---:|---|
| `paths` | 3 | Path relatif di dalam proyek diterima; path keluar (`../`, absolut luar) ditolak; `node_modules`/`.git` ditolak |
| `syntax` | 3 | JS valid lolos & JS rusak ditolak dengan file+line; TS/TSX rusak ditolak bila TypeScript tersedia; file non-JS dilewati tanpa error palsu |
| `parseErrors` | 2 | Pola tsc & vite dikenali, ANSI dibersihkan, hasil ter-dedupe; `ErrorStore.clearFile` hanya menghapus file terkait |
| `plugin wiring + builder_write_file` | 4 | Empat tool terdaftar sebagai `builder_*`; write valid menulis file & membalas `{ok,path}`; write rusak ditolak (file lama utuh, error muncul lalu hilang setelah diperbaiki); write keluar proyek ditolak tanpa membuat file |
| `builder_preview` | 3 | Server yang sudah jalan terdeteksi tanpa di-start; auto-start menjalankan script dev proyek fixture sungguhan dan server-nya menjawab HTTP; tanpa `package.json` membalas `running:false` + error yang jujur |
| `builder_screenshot` | 2 | Tanpa browser di mesin: `ok:false` dengan penjelasan browser (bukan sukses palsu); `findBrowser` tidak pernah throw |
| `hook shell → builder_get_errors` | 1 | Error `file(line,col): error TS…` dari output shell tercatat dan muncul di `builder_get_errors` |

Semua test offline: server HTTP lokal sementara, direktori temp, dan mock
`ctx` plugin V2 — tidak butuh API key, jaringan, maupun browser sungguhan.

### Bug yang ketahuan test saat pengembangan

Commit pertama sempat gagal 3 test karena opsi `jsx: undefined` diteruskan
ke `ts.transpileModule`, yang melaporkannya sebagai error config pada
file JS biasa. Diperbaiki dengan hanya mengirim opsi `jsx` untuk file
`.tsx`/`.jsx` (lihat `checkWithTypeScript` di `src/syntax.ts`), setelah
itu 18/18 lulus.

## Verifikasi integrasi OpenCode asli

```text
$ opencode plugin list
ID              VERSION  SOURCE
builder         local    /root/builder
ollama-nothink  local    /root/ollama-nothink
otf             local    /root/otf
```

Plugin juga muncul di katalog Code Mode sesi yang sedang berjalan sebagai
namespace `builder` dengan empat tool (`tools.builder.write_file`,
`tools.builder.preview`, `tools.builder.screenshot`,
`tools.builder.get_errors`) — skema input/output-nya sesuai definisi di
`src/index.ts`.

## Smoke test runtime (Bun.Transpiler aktif)

Dipanggil langsung lewat tool asli dalam sesi OpenCode (root = `/root`):

Pemanggilan:

```js
await tools.builder.get_errors({})
await tools.builder.write_file({ path: "builder-smoke-invalid.js", content: "const = 1\n" })
await tools.builder.write_file({ path: "../builder-smoke-escape.js", content: "const x = 1\n" })
```

Balasan nyata:

```json
{
  "errs": { "ok": true, "errors": [] },
  "bad": {
    "ok": false,
    "path": "builder-smoke-invalid.js",
    "errors": [{ "file": "builder-smoke-invalid.js", "line": 1, "message": "Parse error" }]
  },
  "esc": {
    "ok": false,
    "path": "../builder-smoke-escape.js",
    "error": "path di luar proyek: ../builder-smoke-escape.js"
  }
}
```

Kedua file percobaan terkonfirmasi tidak tercipta di disk.

## Level 2: set_route / set_theme / list_files

Ditambahkan setelah commit pertama (`bc3f0cc`). Test baru: 7 test dalam
suite `level 2: set_route / set_theme / list_files` — total suite menjadi
**25 test, 8 suites, semua lulus**, dan `tsc --noEmit` tetap bersih.

Yang dicakup test baru:

- `normalizeRoute`: tambah leading slash, buang trailing slash,
  pertahankan query, tolak URL absolut/`//host`/spasi/segmen `..`/non-string.
- `normalizeTheme`: hanya `light`/`dark`, case-insensitive (`Dark` → `dark`).
- Prioritas target screenshot: input `url` > input `route` > state route > origin.
- `builder_set_route`/`builder_set_theme` lewat wiring plugin: nilai buruk
  ditolak (`ok:false`) dan state lama tidak tertimpa.
- `buildScreenshotArgs` memuat `--force-prefers-color-scheme=dark|light`
  hanya bila tema valid — tanpa browser sungguhan.
- `builder_list_files`: struktur `src/` tampil, `node_modules`/`dist`/`.git`/
  `.cache` dikecualikan, `.gitignore` tetap tampil, subdir dibatasi ke
  isinya, `dir` luar proyek ditolak, `dir` file ditolak.
- Batas 500 entri terpenuhi → `truncated:true`.

Smoke test runtime pada sesi OpenCode yang menjalankan plugin ini
(katalog Code Mode langsung berubah menjadi 7 tool builder):

```json
{ "route": { "ok": true, "route": "/camp/1" } }
{ "theme": { "ok": true, "theme": "dark" } }
{ "files": ["builder/src/errors.ts", "builder/src/files.ts", "builder/src/index.ts", "builder/src/paths.ts", "builder/src/preview.ts", "builder/src/screenshot.ts", "builder/src/syntax.ts"] }
```

Dua temuan dari smoke test yang ikut diperbaiki/didokumentasikan:
(1) di Code Mode nilai `theme` di luar enum `light`/`dark` ditolak skema
sebelum eksekusi — sesuai desain, model mengirim huruf kecil;
(2) penelusuran `list_files` awalnya ikut masuk direktori dotfile
(`.cache/`, `.bun/`) sehingga penuh noise — sekarang direktori dotfile
dikecualikan dari penelusuran (file dotfile tetap ditampilkan).

## Level 3: build_web / build_apk

Ditambahkan setelah level 2. Test baru: 8 test dalam suite
`level 3: build_web / build_apk` — total menjadi **33 test, 9 suites,
semua lulus**, dan `tsc --noEmit` bersih.

Yang dicakup test baru:

- `detectWebOutDir`: `outDir` `vite.config` menang atas konvensi deps;
  `react-scripts` → `build`, `vite` → `dist`.
- `detectApkCommand` + `findApk`: deteksi Flutter (`flutter build apk
  --release`) dan Gradle (`android/gradlew assembleDebug`, cwd `android`);
  pemilihan APK debug/release dari folder `build/app/outputs/flutter-apk/`
  berdasarkan nama lalu mtime.
- `parseErrors` pola baru: Kotlin `e: file://…:line:col`, analyzer Dart
  `error • … • lib/main.dart:line`, generik Gradle
  (`* What went wrong:`, `Execution failed for task …`).
- `builder_build_web` sukses sungguhan: script `node build.mjs` fixture
  dijalankan lewat npm, `dist/index.html` tercipta, balasan persis
  `{ok:true, dir:"dist/"}`.
- `builder_build_web` gagal: exit 2 dengan log panjang → balasan hanya
  `errors` terfilter berisi file:line yang benar (string log panjang
  tidak ikut terbawa), dan error yang sama muncul di `builder_get_errors`.
- `builder_build_web` tanpa script `build`: `ok:false` dengan penjelasan.
- `builder_build_apk` dengan `flutter` palsu (script shell di PATH
  fixture): debug dan release sama-sama `ok:true` dengan path APK yang
  benar — membuktikan deteksi perintah, cwd, dan pencarian artefak.
- `builder_build_apk` di proyek tanpa pubspec/gradlew: `ok:false`
  menjelaskan deteksi yang gagal; `type` di luar enum ditolak.

Bug yang ketahuan saat pengembangan level ini: pola parser baru memakai
variabel `m` sebelum deklarasi `let m` (TDZ) — ketahuan typecheck,
test parser, dan test hook shell sekaligus; diperbaiki dengan satu
deklarasi di pola pertama.

Smoke test runtime (Code Mode sesi ini, katalog berubah menjadi
9 tool builder; root sesi bukan proyek web/Android):

```json
{ "web": { "ok": false, "dir": "", "error": "tidak ada script build di package.json untuk dijalankan" } }
{ "apk": { "ok": false, "apk": "", "error": "tidak ditemukan pubspec.yaml (Flutter) maupun gradlew (Android/Gradle) di proyek" } }
```

Jalur sukses build web teruji end-to-end lewat fixture test di atas;
jalur sukses APK dengan Flutter/Gradle sungguhan belum teruji karena
tidak ada Flutter SDK maupun proyek Android di mesin pengembangan —
yang teruji adalah seluruh rantai plugin-nya lewat `flutter` palsu.

## Susulan: check_painter (level 1) + clean (level 3)

Dua tool susulan setelah level 3: `builder_check_painter` melengkapi
level 1, `builder_clean` melengkapi level 3. Test baru: 6 test
(3 check_painter + 3 clean) — total menjadi **39 test, 11 suites,
semua lulus**, typecheck bersih.

Yang dicakup:

- `validateXml`: SVG valid lolos; tag penutup tidak cocok kena di baris
  yang benar; tag tak tertutup, root bukan `<svg>`, `&` telanjang,
  atribut ganda, atribut tanpa quote, dan teks di luar root semuanya
  ditolak dengan pesan + baris. Bug yang ketahuan test di sini: regex
  nama tag menyisipkan anchor `^` di tengah pola sehingga semua tag
  pembuka awalnya ditolak — diperbaiki, lalu seluruh kasus di atas lulus.
- `checkPainter` dispatch svg/js/unsupported, dan end-to-end lewat tool:
  SVG valid, JS valid, JS rusak (error masuk `builder_get_errors` dan
  terganti setelah file diperbaiki), file hilang, path di luar proyek,
  dan format `.txt` yang tidak didukung.
- `builder_clean`: `dist/` + `node_modules/.vite` + `node_modules/.cache`
  + `.svelte-kit` + file screenshot temp terhapus dan tercatat di
  `removed`, source utuh, panggilan kedua `removed:[]`; target berupa
  symlink hanya link-nya yang dihapus (file di luar proyek selamat);
  preview hasil auto-start terbukti mati setelah clean (fetch ke
  port-nya ditolak).

Smoke test runtime (katalog Code Mode sesi ini langsung berubah):

```json
{ "js": { "ok": true, "valid": true } }
{ "missing": { "ok": false, "valid": false, "error": "file tidak ditemukan: builder/src/tidak-ada.svg" } }
{ "cleaned": { "ok": true, "removed": [] } }
```

## Level 4: audit (layout, kontras, performance, aksesibilitas, APK)

Test baru: 6 test — total menjadi **45 test, 13 suites, semua lulus**,
typecheck bersih.

Yang dicakup:

- `contrastRatio` murni: hitam/putih tepat 21, warna sama tepat 1,
  abu rendah di bawah 1.5, `parseRgb` toleran `rgba(.…, alpha)`.
- `builder_audit_performance` end-to-end: bundle fixture tepat 2048 byte
  terbaca `bundle_kb: 2`, `load_ms` terisi dari server HTTP lokal sungguhan.
- Audit DOM (layout/kontras/aksesibilitas) dalam satu test: halaman
  fixture berisi overflow, teks terpotong, dua kotak bertumpuk, teks
  kontras rendah, tombol 20px, font 9px, dan `img` tanpa alt. Di mesin
  **dengan browser**, ketiga audit harus menemukan isu-isu itu
  (tipe `overflow-x`/`text-clipped`/`overlap`/`contrast`/`tap-target`/
  `font-small`/`missing-alt`, skor kontras <100). Di mesin pengembangan
  awal **tidak ada browser**, jadi yang teruji dan terkunci di sana
  adalah jalur jujurnya: ketiga audit `ok:false` dengan error browser,
  bukan isu karangan. Jalur sukses CDP-nya sendiri belum teruji
  end-to-end di mesin tanpa browser.
  *(Koreksi 22 Des 2026: kalimat terakhir itu sudah basi. Mesin
  pengembangan kini punya Chromium lokal terpasang (di-hold via dpkg),
  dan jalur sukses CDP terbukti end-to-end lewat audit runtime web
  v0.25.0 terhadap server HTTP lokal sungguhan serta slow-suite TUI
  yang memakai browser headless — bukan lagi hanya jalur jujurnya.)*
- `builder_audit_apk`: fixture APK biner dibangun test dari nol
  (string pool UTF-8 AXML + manifest `uses-sdk`/`uses-permission` +
  ZIP deflate dengan CRC32 benar). Parser terbaca menghasilkan
  permission CAMERA+INTERNET dan SDK 26/34 lewat jalur ZIP→inflate→AXML.
  Dengan `aapt2` palsu (script shell di PATH) yang mengeluarkan
  `RECORD_AUDIO` + SDK 21/35, hasilnya tergabung: permission union,
  SDK dari `aapt2` menang. APK hilang → `ok:false`.
  Sesuai permintaan: bila `aapt2` tidak ada di mesin, parser AXML
  bawaan inilah yang dipakai — audit APK tidak bergantung pada
  install Android SDK.
- Smoke test runtime sesi OpenCode (tanpa proyek web/Android di root):
  kelima tool terdaftar (katalog berubah menjadi 16 tool builder);
  layout/kontras/performance membalas `ok:false` berisi alasan preview
  tidak bisa di-start (bukan isu palsu), audit_apk membalas
  `file tidak ditemukan` untuk path yang memang tidak ada.

## Perbaikan audit menyeluruh + Level 5: audit keamanan

Setelah level 4, seluruh plugin diaudit tiga jalur terpisah (modul inti,
build/APK, index/CDP/audit) — 63 test total sekarang (**+18 test**:
9 regresi perbaikan audit, 9 fitur Level 5; suites 13 → 17), typecheck
bersih, CI hijau.

Perbaikan terkonfirmasi yang masuk bareng Level 5, antara lain:

- **Path-guard fail-closed**: symlink di komponen tengah yang belum ada
  kini terdeteksi lewat realpath leluhur terdekat (sebelumnya
  `builder_write_file` bisa menulis keluar proyek), nama `..foo`
  diterima, direktori/NUL ditolak.
- **Screenshot**: PNG basi tidak lagi dilaporkan sukses (file dihapus
  sebelum spawn + wajib exit 0), `mkdirSync` yang melempar jadi
  `ok:false`, panggilan paralel diantrekan pada satu file output, dan
  `url` relatif kini melewati auto-start preview yang sama.
- **`runCommand`**: selesai pada `exit` pemimpin (bukan `close`) dengan
  drain 300ms, timeout/abort menunggu proses mati (SIGTERM→SIGKILL),
  field `aborted`, output head+tail ber-`StringDecoder`. **`findApk`**
  kini mencari di `android/app/build/...` (layout Gradle standar) dan
  memilih varian dari segmen path debug/release. Build web sukses tanpa
  direktori output yang ditemukan kini `ok:false` yang jujur.
- **Preview**: port hanya dari blok `server:` (1–65535, urutan config
  Vite yang benar), child mati-sinyal tidak lagi "hidup", abort dicek
  sebelum spawn, port eksplisit `builder_preview` diingat tool lain.
- **`get_errors`**: kurson buffer preview (error yang sudah diperbaiki
  tidak bangkit lagi) dan preview dipastikan aktif untuk probe Vite.
- **Kontras**: alpha dikompositkan source-over di Node helper maupun
  script browser (dulu `rgba(0,0,0,.4)` di atas putih dilaporkan 21:1
  sempurna). Skor 0 saat tidak ada teks terukur, total/truncated
  diteruskan ke output.
- **CDP**: spawn-error browser tidak lagi mematikan proses plugin,
  satu deadline total, `errorText` navigasi diperiksa (halaman error
  Chrome tidak lagi diaudit sebagai halaman bersih), abort membatalkan
  dengan benar, kill process-group.
- **`builder_clean`**: `outDir` yang menunjuk source (`src` dst.)
  ditolak sebagai failure eksplisit, bukan dihapus diam-diam.

Level 5 teruji lewat:

- `builder_audit_secrets`: fixture `.env` + kunci palsu format kuat +
  env/placeholder + file di `node_modules`/`dist` — semua pola kena
  tepat ({file,line,type}), nilai secret tidak ikut ke balasan.
  Bug fixture pertama (nilai `.env` tak ber-quote dan prefix
  `DB_PASSWORD` tanpa word-boundary) ketahuan test dan diperbaiki.
- `builder_audit_deps`: parser go.mod/go outdated/npm audit pada
  fixture nyata, ditambah `npm` palsu di PATH — CVE diutamakan atas
  outdated, versi dari `node_modules` terinstall. Tanpa
  package.json/go.mod → `ok:false` dengan penjelasan.
- `builder_audit_web_security`: statis (eval/innerHTML/http/CSP
  kosong, localhost dikecualikan) dan remote (server lokal: CSP
  hilang + eval di script yang dimuat halaman).
- `builder_audit_apk_security`: fixture AXML diperluas aplikasi +
  activity exported/implisit + network-config cleartext — keempat
  kategori isu kena, `permissions` hanya berisi yang berbahaya.

Smoke test runtime setelah restart service (cache modul lama yang
membandel — plugin sempat gagal load sesaat selama edit besar —
bersih setelah restart): katalog sesi langsung berubah menjadi
20 tool builder; `audit_secrets` pada folder test repo menangkap
fixture palsu yang memang disengaja di sana, `audit_web_security`
statis dan `audit_deps` (go.mod root sesi) membalas wajar,
`audit_apk_security` pada path hilang membalas `ok:false` eksplisit.

## Auto-hide per grup (v0.7.0)

Total test menjadi **66** (suites 18) setelah penambahan suite
`auto-hide per grup (context hook)`: prompt coding biasa
menyembunyikan grup build/audit/clean sementara tool inti tetap
tampil; niat build/audit/clean mengaktifkan grupnya masing-masing
secara sticky per sesi (sesi lain tetap tersembunyi); dan
`forceOn`/`autoHide: false` menampilkan semuanya tanpa deteksi.

## Builder TUI (v0.8.0)

Total test menjadi **69** setelah suite TUI: audit teks murni
(overflow dengan lebar CJK, garbled U+FFFD, layar kosong) dan
integration capture → keys → audit pada skrip menu sungguhan lewat
tmux (atau jalur jujur "tmux tidak ditemukan" bila binary-nya absen).
Patch v0.8.1: tanpa `command`, proyek TS/JS kini terdeteksi dari
script `start`/`dev` di `package.json` (teruji capture → keys
end-to-end lewat `npm run start` fixture), total test menjadi 70.
Dua hal ketahuan saat pengembangan dan diperbaiki: polling layar
untuk `tui_keys` sekarang menunggu snapshot *berubah* dari sebelum
key dikirim (bukan sekadar tidak kosong), dan helper `tmux` yang
gagal menemukan binary mengembalikan bentuk hasil yang sama
lengkapnya dengan jalur sukses.

## Yang belum teruji end-to-end

Jalur sukses `builder_screenshot` dengan browser sungguhan belum teruji di
mesin pengembangan awal karena tidak ada Chrome/Chromium terinstall di
mesin itu (test-nya mengunci perilaku jujur saat browser tidak ada).
Untuk memverifikasi manual: install `chromium`/`google-chrome`, jalankan
proyek Vite apa pun, lalu minta model menjalankan
`builder_preview` → `builder_screenshot` — file
`<tmpdir>/builder-preview.png` harus tercipta dan gambarnya terlampir
pada hasil tool.

**Pembaruan 22 Des 2026**: bagian di atas adalah catatan historis mesin
pengembangan *awal*. Mesin kini punya Chromium lokal terpasang, dan
jalur browser terbukti end-to-end oleh audit runtime web v0.25.0
(server HTTP lokal + Chromium headless sungguhan; lihat entri v0.25.0
di bawah) serta verifikasi screenshot smoke manual 21 Des
(`Chromium 159.0.8154.112`, PNG 800×600 tercipta). Yang masih belum
teruji end-to-end secara jujur: build APK dengan Flutter/Gradle
sungguhan (hanya rantai plugin lewat biner palsu) — lihat catatan di
bagian Level 3 di atas.

## v0.24.0 — builder_test_cmd terstruktur + grup intent test (2026-12-20)

- Suite penuh pada commit `47a2a4c`: tests 113, suites 21, pass 113,
  fail 0 (duration_ms 174541.478892); typecheck bersih; CI run
  `50646825758` sukses.
- `parseTestOutput` teruji persis untuk go test (--- PASS/FAIL + baris
  paket), ringkasan jest ("Tests: 2 failed, 1 skipped, 10 passed,
  13 total"), ringkasan pytest, diagnostic error TS (cap failures +
  flag truncated), reporter spec Node (✔/✖ + "ℹ pass/fail"), dan TAP
  ("# pass N").
- Integrasi `builder_test_cmd` teruji: perintah gagal menghasilkan
  `ok:false` + code 1 + baris kegagalan terpilih; ringkasan lulus
  menghasilkan counts persis; timeout 1000 ms pada proses 5000 ms
  menghasilkan `timed_out:true`; kind typecheck tanpa detektor gagal
  jujur; auto-deteksi go.mod menjalankan `go test ./...` sungguhan
  sampai lulus. Grup `test` terbukti tersembunyi di prompt coding dan
  muncul pada niat "jalankan test".
- Verifikasi mesin asli setelah tweak parser ringkasan Node:
  `runTestCommand` pada repo otf melaporkan passed 69, failed 0,
  total 69 — sama persis dengan jumlah test suite otf.

## v0.24.1 — suite lambat dipisah (2026-12-21)

- Test dipindah tanpa diubah isinya: describe TUI (37 test — tmux PTY
  sungguhan, go run, bench, matrix) pindah ke
  `test/builder-slow.test.ts`; `test/builder.test.ts` kini 76 test.
- Lokal: `npm test` menjalankan 76 test dalam duration_ms 35341
  (sebelumnya gabungan 113 test dalam 174541). Suite lambat hanya
  jalan bila `BUILDER_TEST_SLOW=1` atau env `CI` ada (script
  `npm run test:slow`); CI menjalankannya eksplisit lewat step
  terpisah, jadi tidak ada cakupan yang hilang dari gerbang rilis.
- Verifikasi: suite lambat dengan `BUILDER_TEST_SLOW=1` → tests 37,
  pass 37, fail 0; suite cepat 76/76; typecheck bersih. Total tetap
  113 test (76 + 37) — total saat itu; v0.25.0 menaikkan total ke 115.

## v0.25.0 — audit keamanan runtime web (CDP) (2026-12-21)

- `runInBrowser` kini mendukung `collectNetwork: true` (domain
  `Network`): request/response selama navigasi dikumpulkan, nilai
  cookie tidak pernah disimpan (hanya nama + atribut flag).
- `builder_audit_web_security` mode route kini juga menjalankan
  audit runtime di browser headless: header respons aktual,
  flag cookie (`Secure/HttpOnly/SameSite`), mixed content, script
  origin ketiga yang benar-benar dimuat, script inline, atribut
  handler `on*`, dan iframe tertanam. Hasil ditempel di field
  `runtime`; tanpa browser, runtime ditandai `skipped` dan jalur
  statis/remote tidak berubah. Audit runtime APK/TUI sengaja tidak
  dibuat — belum ada perangkat/emulator pembukti di mesin ini.
- Test baru (2 di suite cepat): analisis header/cookie/request
  teruji persis (termasuk parser Set-Cookie membuang nilai), dan
  end-to-end dengan server HTTP lokal + Chromium sungguhan
  membuktikan inline script/handler/frame terdeteksi dan nilai
  cookie tidak bocor ke hasil.
- Suite: cepat tests 78 pass 78 (duration_ms 44576.197066); lambat
  tests 37 pass 37 (BUILDER_TEST_SLOW=1, duration_ms 88992.052935);
  typecheck bersih. Total 115 test.

## v0.25.1 — daftar skip kanonis (2026-12-22)

- `EXCLUDED_DIRS` di `files.ts` diselaraskan ke himpunan kanonis
  ekosistem yang sama dengan reviewer (`node_modules`, `.git`,
  `dist`, `build`, `coverage`, `.next`, `.nuxt`, `.cache`,
  `vendor`): tambah `.cache` + `vendor` yang sebelumnya hilang di
  builder. Pengecualian `.github` tetap berlaku, walker git tetap
  jalur utama di repo git.
- Suite: cepat tests 78 pass 78 (duration_ms 47651.38045);
  typecheck bersih. Tidak ada perubahan jumlah test.

## v0.25.2 — audit deps yarn/bun + koreksi catatan bukti CDP (2026-12-22)

- **Yarn**: `parseYarnAudit` membaca NDJSON Classic
  (`auditAdvisory`) dan dokumen Berry (`npm audit --json`);
  runner mencoba Berry dulu, mundur ke Classic bila tanpa output.
- **Bun**: `parseBunAudit` membaca peta advisory `--json`
  (severity tertinggi per paket), `parseBunOutdated` membaca tabel
  pipe `bun outdated` termasuk sufiks `(dev)` dan alias
  `nama@npm:asli`. Biner yang absen (mesin ini tidak punya yarn/bun)
  dilaporkan degraded jujur lewat `error`, bukan daftar kosong —
  teruji pada test tanpa binary.
- **Koreksi dokumentasi bukti**: dua paragraf historis yang
  menyatakan jalur sukses CDP/screenshot “belum teruji” di mesin
  tanpa browser ditandai eksplisit sebagai catatan mesin awal dan
  diperbarui dengan bukti terbaru (Chromium lokal terpasang,
  audit runtime v0.25.0 end-to-end, screenshot smoke manual).
  Klaim historis tidak diubah; yang masih belum teruji tetap
  dinyatakan: build APK sungguhan.
- Suite: cepat tests 81 pass 81 (duration_ms 47992.762794);
  typecheck bersih. Total dengan slow-suite tetap 37 terpisah.

## v0.25.3 — builder_ws_probe bounded di grup audit (2026-12-22)

- Tool baru `builder_ws_probe` (tool ke-37), masuk grup `audit`
  pada `BUILDER_GROUP_TOOLS`: tersembunyi di sesi coding biasa,
  muncul saat niat audit/WebSocket terdeteksi (`websocket`,
  `web socket`, `ws probe`, `probe ws`, `endpoint ws`, URL
  `ws://`/`wss://`, atau kata kerja cek/probe/test/connect yang
  diikuti token `ws`/`wss`), sticky per sesi, atau lewat
  `/builder-on`/`forceOn`. Frasa negasi “jangan websocket/ws …”
  tidak menyalakannya — teruji.
- Probe-nya (`src/ws-probe.ts`, tanpa dependency): satu koneksi,
  satu pesan awal eksplisit, durasi maks. 30 detik, maks. 20 frame,
  tanpa reconnect. Payload teks hanya bila `includePayload: true`
  (cap 4.096 char/frame, 16.384 char total).
- Test: intent sempit + gating auto-hide; server WebSocket lokal
  RFC6455 minimal tanpa dependency pada port bebas — pesan awal
  terkirim, dua frame diterima dan dibatasi, payload hanya muncul
  bila diminta; skema HTTP dan URL berkredensial ditolak.
- Smoke nyata (pengungkapan jujur, bukan bagian suite): endpoint
  publik Indodax `wss://ws3.indodax.com/ws/` dengan auth static
  token publik dari dokumentasi resmi membalas frame `result`
  (client/version 2.8.7), lalu ping method `7` membalas `{"id":3}`
  dan subscribe `market:trade-activity-btcidr` method `1`
  membalas `recoverable:true` + offset. Token pribadi tidak dipakai
  dan tidak ada kredensial baru yang disimpan.
- Suite: cepat tests 82 pass 82; typecheck bersih. Total dengan
  slow-suite 119 (82 cepat + 37 lambat).

### v0.26.0 — TUI Studio pilot (2026-12-24)

- **Baru `builder_tui_studio`** (tool ke-38, grup tui): satu alur
  orkestrasi di atas fungsi internal yang sudah ada — deteksi
  preset bahasa → capture → audit → keys opsional → screenshot →
  matrix opsional → satu laporan, sesi dibersihkan kecuali
  `keepSession:true`.
- **Preset multi-bahasa yang umum saja** (`detectTuiPreset` murni
  di `src/tui.ts`): Go (`go.mod`, layout `cmd/*` tunggal),
  Rust (`Cargo.toml`→`cargo run`), Python (`main.py`/`app.py`/
  `[project.scripts]` pyproject), TypeScript (tsconfig +
  script tui/start/dev atau main .ts), Node (script/main/index.js).
  Deteksi subdir tanpa command eksplisit ditolak jujur (cwd sesi
  = root proyek). Lapisan tmux menangkap ANSI dari bahasa apa pun.
- Test: 5 unit preset cepat (semua bahasa + error jujur +
  registrasi grup) dan 1 integrasi slow terhadap tmux sungguhan
  (fixture Python: deteksi→capture→keys echo→audit→cleanup).
  Smoke slow ter-target itu lulus lokal; suite slow penuh tidak
  dijalankan ulang di mesin ini — CI yang menjalankannya.
- Suite cepat: tests 87, pass 87, fail 0 (duration_ms
  42295.052119); typecheck bersih. Total 125 (87 cepat + 38 slow).

### v0.27.0 — Web Studio + APK Studio pilot (2026-12-24)

Pola yang sama dengan TUI Studio v0.26.0, di atas tool internal yang
sudah ada — tanpa mesin baru:

- **`builder_web_studio`** (grup build): preview dipastikan (atau URL
  eksplisit untuk screenshot) → screenshot → audit terpilih
  (default layout/contrast/accessibility/performance/web_security/
  secrets/slop; `deps` hanya bila diminta karena jaringan) → build
  web opsional. Error per audit dicatat dan membuat `ok: false`
  secara jujur; temuan audit adalah isi laporan, bukan kegagalan studio.
- **`builder_apk_studio`** (grup build): build APK (default) atau
  pakai APK terbaru yang ditemukan → audit statis `audit_apk` +
  `audit_apk_security` → deteksi runtime via `adb devices`
  (hanya deteksi — screenshot runtime tidak dikarang bila device
  tidak ada, sesuai batas pilot sebelumnya).
- Frasa “studio web/apk” dan “web/apk studio” memicu grup build
  (`BUILD_INTENT`); total tool 40.
- Test: wiring 40 nama eksak diperbarui; test cepat baru (registrasi,
  intent grup, gagal-jujur web tanpa target & apk tanpa APK) dan
  satu integrasi slow web studio terhadap server HTTP lokal +
  audit statis. Suite cepat: tests 88, pass 88, fail 0
  (duration_ms 65386.749194); typecheck bersih. Slow studio
  ter-target lulus lokal; suite slow penuh tidak dijalankan ulang
  di mesin ini — CI yang menjalankannya. Total 127 (88 + 39).

### v0.27.1 — fleksibilitas intent dua bahasa (2026-12-25)

Baterai frasa alami pengguna (ID + EN) membuktikan banyak frasa
luput dari regex intent lama. Perluasan konservatif per grup:
build (membuat/buatkan/bikin/hasilkan/package/kemas + make/create/
generate/produce, `apknya`), audit (kerentanan, scan kode/code),
test (verifikasi/pengujian, artikel opsional “the”, jamak
“tests”, “tes sekarang/run tests now”), bench (cek/measure +
kecepatan/speed), clean (kosongkan, clean up), tui (cek tampilan
terminal, check the terminal screen). Negatif lama tetap bersih
(“build me a login page”, “buka terminal baru di vscode”).
Suite cepat: tests 88, pass 88, fail 0 (duration_ms
74037.405337); typecheck bersih.

### v0.27.2 — scan rahasia sadar-placeholder (adopsi konsep RAE) (2026-12-25)

Dari pengecekan reverse-api-engineer (via karantina preflight):
pemindai `checks/secrets.py`-nya membedakan **nama** env var dari
**nilainya** dan menyaring placeholder/interpolasi agar contoh dan
referensi env tidak ditandai sebagai kredensial asli. Diadopsi
polanya ke `scanSecrets` builder (implementasi ulang, bukan salinan):

- Hint placeholder ditambah: `lookupenv`, `env::var`, `$_env`,
  `{{…}}`, elipsis `…` dan `‹`.
- Nilai berbentuk nama variabel env kredensial
  (`^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$` ber-segmen KEY/TOKEN/SECRET/
  PASSWORD/COOKIE/CREDENTIAL/AUTH) dianggap referensi, bukan nilai.
- Kata kunci generik diperluas: `session_cookie`, `cookie`,
  `credential`, `private_key`, `encryption_key`, `signing_key`,
  `auth_key` — terpetakan ke tipe baru `credential`.
- Test fixture diperluas: env-name & elipsis lolos, LookupEnv/
  env::var lolos, session_cookie nyata tetap tertandai.

Suite cepat: tests 88, pass 88, fail 0 (duration_ms
66240.552787); typecheck bersih.

### v0.27.3 — optimasi TUI Studio dari referensi rendering (2026-12-26)

Tiga penghalusan murah dari literatur optimasi TUI (diffing
ratatui/Bubble Tea, polling adaptif, cache lebar), tanpa
dependensi baru:

- **Polling adaptif** di `waitForScreen` (opt-in `pollMs`/
  `adaptive`/`maxPollMs`, default lama 200ms tetap untuk pemanggil
  lama): interval mulai rapat lalu mundur ×2 sampai batas saat
  layar tidak berubah — meniru renderer event-driven yang idle.
  Studio dan matrix memakainya (50ms → maks 1s); skema tool
  capture/keys mengekspos ketiga opsi itu.
- **Cache lebar grapheme** di `displayWidth` (Map maks 1.024
  entri, dibersihkan penuh saat penuh) — audit berulang atas
  baris yang sama tidak menghitung ulang Segmenter.
- **Cache audit & screenshot per sesi**: layar identik (hash
  untuk audit; teks polos untuk screenshot) mengembalikan hasil/
  file sebelumnya dengan `cached: true`, kecuali pemanggil
  meminta `compare` atau `outFile` eksplisit.

Test slow baru terhadap tmux sungguhan: waitForScreen adaptif
menangkap pola yang muncul setelah jeda, dan audit+screenshot
kedua atas sesi tak-berubah terbukti `cached:true` dengan hasil
identik. Suite cepat: tests 88, pass 88, fail 0 (duration_ms
50825.851022); typecheck bersih.

### v0.28.0 — penyaringan AI slop semua studio (2026-12-26)

Dari riset referensi anti-slop (katalog slop-detect-mcp/Honello,
panduan frontend-design Anthropic, computed-style audit
Slop-Detector), difilter slop kini menjangkau ketiga studio
dengan adaptasi per platform — semua tetap daftar periksa
deterministik, bukan vonis selera:

- **Web — sumber**: `scanSlop` diperluas (font default AI,
  gradient text, blob blur dekoratif, radius seragam ≥6 baris,
  grid kartu className identik ≥3, copy generik tambahan).
- **Web — ter-render**: kind audit baru `slop` di `audit.ts`
  (`builder_audit_slop_rendered`, tool ke-41) — satu kali
  evaluate CDP mengumpulkan snapshot computed-style, dinilai
  fungsi murni `analyzeRenderedSlop` (font utama, gradient text,
  glass, blob, radius dominan, hero terpusat, kartu saudara
  identik, emoji ikon). Web Studio menjalankannya secara default.
- **TUI**: `tuiSlopMetrics` atas layar capture (border-heavy,
  emoji-heavy, gradient-heavy via statistik ANSI) +
  `scanTuiSourceSlop` (gradien/border/emoji di sumber
  Go/Rust/Python/TS), dilaporkan di field `slop` TUI Studio.
- **APK**: `scanApkSlop` fase sumber atas strings/layout/sumber
  (placeholder, copy generik, app_name generik, emoji) di APK
  Studio; fase render tetap tidak dikarang tanpa device.

Suite cepat: tests 93, pass 93, fail 0 (duration_ms
64847.051173); typecheck bersih. Total 132 (93 cepat + 39 slow).

### v0.28.1 — perbaikan skema command tui_studio (2026-12-26)

Bug tercatat di memory global (`harness-tool-bugs-2026-12`, sesi
ROCaS 25 Des): deskripsi `builder_tui_studio` menyebut command
sebagai run command array, tetapi skema inputnya bertipe
`string` — mengirim array gagal di validasi harness. Diperbaiki
menjadi `type: "array"` (satu baris) + asersi regresi pada test
registrasi grup tui. Penyebabnya kesalahan salin pola dari tool
sebelah saat registrasi awal v0.26.0; jalur studio tanpa command
eksplisit (preset) tidak pernah terpengaruh.

Suite cepat: tests 93, pass 93, fail 0 (duration_ms
52378.850449); typecheck bersih.

## v0.28.2 — hasil builder_webfetch membawa timing per-attempt

- `WebfetchResult` kini membawa `durationMs` (total, termasuk
  retry/backoff/rate-limit) dan `attemptMs` (durasi request tiap
  attempt, jeda backoff/rate-limit tidak dihitung) — menutup celah
  diagnostik latensi saat smoke-check endpoint tanpa perlu
  benchmark jaringan yang noise. Di output tool menjadi
  `duration_ms`/`attempt_ms` pada ketiga jalur (direct, fallback
  browser gagal, via browser), dan jalur error sesudah attempt
  mulai ikut membawanya lewat error.
- Assertion timing ditambahkan ke test webfetch yang ada
  (retry/redirect + jalur error connection-refused); jumlah test
  tidak berubah. Angka slow terukur kini 41 (README sebelumnya
  menulis 39 — dikoreksi ke angka suite persis, total 134).

Suite cepat: tests 93, suites 22, pass 93, fail 0 (duration_ms
99642.013451); suite slow (BUILDER_TEST_SLOW=1): tests 41, pass 41,
fail 0 (duration_ms 201372.436173); typecheck bersih.

## v0.28.3 — kenyamanan gaya Puppeteer di client CDP manual (tanpa dependensi)

- `runInBrowser` (src/cdp.ts) kini menerima opsi opt-in gaya
  Puppeteer: `waitUntil: "networkidle"` (tunggu request jaringan
  berhenti menggantung selama `networkIdleMs`, default 500),
  `waitForFunction` (polling expression dari client sampai truthy),
  `waitForSelector` (sugar-nya), dan `waitForTimeoutMs`. Default
  tetap perilaku lama ("load" + satu evaluate), jadi audit dan
  runtime-security tidak berubah; tanpa dependensi runtime baru.
- Fallback browser di `builder_webfetch` memakai `waitForFunction`
  client-side untuk menunggu challenge Cloudflare reda,
  menggantikan polling manual 15 detik di dalam string expression
  halaman.
- Test slow baru: halaman yang elemennya muncul setelah 700 ms
  dengan request lambat 900 ms membuktikan networkidle +
  waitForSelector menunggu dengan benar, dan timeout waitFor
  berstatus error yang jelas.

Suite cepat: tests 93, suites 22, pass 93, fail 0 (duration_ms
83205.903979); suite slow (BUILDER_TEST_SLOW=1): tests 42, pass 42,
fail 0 (duration_ms 160126.437543); typecheck bersih.

## v0.29.0 — gerbang slop opt-in di ketiga Studio + saran perbaikan

- `failOnSlop` (+ `slopThreshold` low|medium, default medium) pada
  `builder_web_studio`, `builder_tui_studio`, dan `builder_apk_studio`:
  bila temuan slop mencapai ambang, hasil studio gagal; Web Studio
  menahan build opsional dan APK Studio memindai sumber SEBELUM
  build sehingga build benar-benar tidak terjadi. Tanpa flag itu,
  perilaku lama persis dipertahankan (temuan = isi laporan).
- Setiap temuan slop kini disertai `suggestion` perbaikan per tipe
  isu dalam `slop_gate` — murni usulan, tidak ada file yang diubah
  otomatis; keputusan menerapkan perbaikan tetap di pemanggil.
- Test baru: gerbang APK (fast, berhenti sebelum build), gerbang
  Web (slow, build ditahan + ungated tetap ok), gerbang TUI
  (slow, laporan gagal + file sumber tidak berubah).

Suite cepat: tests 94, suites 22, pass 94, fail 0 (duration_ms 70755.262057); suite slow (BUILDER_TEST_SLOW=1): tests 44, pass 44, fail 0 (duration_ms 109591.630687); typecheck bersih.

## v0.30.0 — handoff challenge terstruktur + idle TTL sesi TUI

- Fallback browser `builder_webfetch`: challenge Cloudflare yang
  tidak reda (timeout tunggu `waitForFunction` atau masih challenged
  setelah ekstraksi) kini menyertakan `handoff` berstatus
  `waiting_on_user` (alasan `cloudflare_challenge` + petunjuk
  resume) — status eksplisit untuk diselesaikan manual lalu dipanggil
  ulang, bukan sekadar error. Field lama tidak berubah.
- Idle TTL sesi TUI: sesi dari `startTuiSession` dicatat masa hidupnya
  (`BUILDER_TUI_IDLE_TTL_MS`, default 30 menit, `0` nonaktif);
  aktivitas capture/keys/mouse/resize memperpanjang, sweep
  oportunistik membunuh yang lewat TTL — `keepSession` tidak lagi
  berarti hidup selamanya dan tidak ada sesi yatim yang menumpuk.
- Test slow baru (2): sesi tersimpan kedaluwarsa terbukti lewat
  capture kedua yang gagal; challenge tak reda menghasilkan
  handoff. Test fallback sukses dan retry webfetch tetap hijau.

Suite cepat: tests 94, suites 22, pass 94, fail 0 (duration_ms 72956.177211); suite slow (BUILDER_TEST_SLOW=1): tests 46, pass 46, fail 0 (duration_ms 162395.654729); typecheck bersih.

## v0.31.0 — probe path sensitif loopback di audit runtime web

- `builder_audit_web_security` mode runtime kini memprobe path
  sensitif yang terkenal hanya pada origin loopback/preview sendiri
  (`/.git/HEAD`, `/.git/config`, `/.env`, `/.env.local`,
  `/actuator/env`): yang terlayani dengan isi khasnya menjadi
  `exposed_vcs`/`exposed_env_file`/`exposed_debug_endpoint`
  severity high lengkap dengan peringatan + saran perbaikan.
  Origin jauh tidak pernah diprobe; tidak ada perbaikan yang
  dieksekusi otomatis.
- Test baru (fast): server lokal yang menyajikan .git/HEAD dan .env
  terdeteksi dengan saran di tiap temuan; origin example.com
  dilewati tanpa probe.

Suite cepat: tests 95, suites 22, pass 95, fail 0 (duration_ms 47573.092951); suite slow (BUILDER_TEST_SLOW=1): tests 46, pass 46, fail 0 (duration_ms 126845.469587); typecheck bersih.

## v0.32.0 — baseline known-failures di gerbang slop (tidak pernah clean)

- Gerbang slop ketiga Studio kini memahami baseline:
  `knownSlopFailures` (kunci `type|file`) memisahkan temuan menjadi
  dikenal vs baru. Temuan baru tetap memicu gerbang (build ditahan);
  baseline yang diterima eksplisit (`acceptKnownSlop`) menghasilkan
  verdict `passed_with_known_failures` dengan `ok` tetap false —
  tidak pernah dilaporkan clean pass, dan saran perbaikan tetap
  disertakan untuk semua temuan. Eksekusi perbaikan tetap keputusan
  pemanggil; tidak ada file yang diubah otomatis.
- Test gerbang web diperluas: baseline diterima (build jalan,
  verdict passed_with_known_failures) vs baseline tanpa penerimaan
  (build ditahan, verdict fail).

Suite cepat: tests 95, suites 22, pass 95, fail 0 (duration_ms 47387.725295); suite slow (BUILDER_TEST_SLOW=1): tests 46, pass 46, fail 0 (duration_ms 125893.711411); typecheck bersih.

## v0.32.1 — perbaikan skema keys studio/matrix (string kini diterima validator)

- Skema input `builder_tui_studio.keys` dan `builder_tui_matrix`
  `scenarios[].keys` kini `anyOf` string|object, menyamai
  `builder_tui_keys` yang memang menerima string ("Down", "Enter")
  maupun objek {key, repeat, intervalMs}. Sebelumnya keduanya
  object-only sehingga panggilan lewat Code Mode dengan keys string
  ditolak validator sebelum eksekusi — padahal panggilan native
  langsung jalan. Perilaku runtime tidak berubah.
- Assertion regresi di test registrasi: skema keys studio dan matrix
  wajib memuat alternatif string.

Suite cepat: tests 95, suites 22, pass 95, fail 0 (duration_ms 105654.916158); suite slow (BUILDER_TEST_SLOW=1): tests 46, pass 46, fail 0 (duration_ms 159902.94671); typecheck bersih.

## v0.32.2 — kill sesi TUI terverifikasi sebelum dilupakan (adopsi pola settled-state Daytona)

- `killTuiSession` kini mengembalikan boolean terbukti: entri registry
  hanya dihapus setelah `kill-session` berhasil atau `has-session`
  membuktikan sesi sudah tidak ada (idempoten untuk sesi yang sudah
  mati).
- Sweep TTL tidak lagi menghapus entri sebelum membunuh: kill yang
  gagal mempertahankan entri agar sweep berikutnya mencoba lagi;
  sesi yatim tidak dilupakan diam-diam.
- Pola host-key pinning SSH Daytona (manual pin > auto-pin TOFU
  fail-closed > inherited, tanpa mode nonaktif) belum diadopsi sebagai
  kode — ekosistem belum punya jalur eksekusi SSH sendiri; dicatat
  sebagai referensi di memori global.
- Test slow baru: kill terverifikasi + idempoten pada sesi tmux
  sungguhan.

Suite cepat: tests 95, suites 22, pass 95, fail 0 (duration_ms 62358.57107); suite slow (BUILDER_TEST_SLOW=1): tests 47, suites 1, pass 47, fail 0 (duration_ms 177624.720193); typecheck bersih.

## v0.32.3 — grup test hilang dari BUILDER_GROUPS + state_line lengkap

- Perbaikan: daftar `BUILDER_GROUPS` (jalur restore storage +
  `/builder-on`/`/builder-off`) tidak memuat grup `test`, sehingga
  `builder_test_cmd` hilang lagi setiap restart server sampai kata
  test disebut ulang, dan tidak ikut sakelar manual. Bug
  direproduksi: test restore baru gagal pada kode lama, lolos
  sesudah fix (grup `test` ditambahkan + komentar invariant).
- `TEST_INTENT` mengenal frasa alami Indonesia: klitik `-nya`
  ("jalankan tesnya"), frasa nomina tanpa kata kerja ("semua test
  harus lulus", "tes semuanya") — grup test hanya satu tool, biaya
  false-positive-nya kecil. Negasi tetap dibuang sebelum deteksi.
- Termasuk perubahan `state_line` pada hasil sukses bench,
  bench_compare, worktree (create/list/remove), build_web, dan
  build_apk yang ter-commit sebelum bump ini — kini grammar status
  glif+status seragam di semua jalur capture/build/bench.
- Test baru (1): restore grup test dari storage bersama pada
  instance plugin baru (simulasi restart) + asersi
  `builder_test_cmd` pada `/builder-on`/`/builder-off` dan
  `detectBuilderGroups` frasa alami.

Suite cepat: tests 96, suites 22, pass 96, fail 0 (duration_ms
55872.459093 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.0 — builder_agents_scaffold (tanam AGENTS.md per proyek)

- Tool inti baru `builder_agents_scaffold`: deteksi stack proyek dari
  marker (go.mod/Cargo.toml/package.json±tsconfig/pyproject|requirements),
  tulis `AGENTS.md` pemetaan tugas→tool sesuai stack (baca→read,
  ubah→edit/write, test terarah→builder_test_cmd, suite penuh→CI,
  bench→builder_bench*, review→reviewer_*, rilis→deployer_*), tolak
  timpa file yang ada tanpa `force:true`, dan pastikan `/AGENTS.md`
  masuk `.gitignore` target (dibuat bila belum ada, tidak diduplikasi).
  Target subdirektori proyek didukung; path di luar proyek ditolak.
  Tool terdaftar kini 42.
- Test baru (2): scaffold multi-stack (Go+TypeScript) + penolakan
  timpa & idempotensi gitignore; subdirektori Rust + path luar proyek
  ditolak. Daftar tool terdaftar diperbarui 41 → 42.

Suite cepat: tests 98, suites 22, pass 98, fail 0 (duration_ms
56781.660239 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.1 — capture scrollback tmux pada builder_tui_capture

- Opsi baru `scrollbackLines` (0-10000, default 0) pada
  `builder_tui_capture`: capture final menyertakan riwayat pane di
  atas area terlihat (`capture-pane -S -N`) sehingga output TUI
  panjang yang sudah ter-scroll tidak hilang dari hasil.
  Polling/`waitFor` tetap pane terlihat (murah dan stabil);
  scrollback diambil sekali pada capture final, sebelum `stop`.
  Warna (`-e`) dan pemotongan layar yang ada tidak berubah.
- Test baru (1): `captureTuiSession` dengan tmux palsu di PATH —
  argumen `-S -250` hanya terpasang bila diminta, layar tetap
  dikembalikan utuh.

Suite cepat: tests 99, suites 22, pass 99, fail 0 (duration_ms
49046.273732 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.2 — transport webfetch: cache validator, keep-alive, dekode konten

- **Cache kondisional sesi**: `FetchState.validators` menyimpan
  `{etag,lastModified,body,contentType,status}` per URL dari respons
  200 utuh (maks 200 entri, tertua dibuang). Request berikutnya ke
  URL sama mengirim `If-None-Match`/`If-Modified-Since` (kecuali
  pemanggil memasang sendiri); respons 304 dilayani dari body
  tersimpan dengan `cached: true` pada hasil.
- **Keep-alive per origin**: `http.Agent`/`https.Agent` disimpan di
  state dan dipakai ulang antar-attempt/redirect/conditional —
  retry ke host sama tidak membuka TCP+TLS baru. Agent dimusnahkan
  massal bila origin mencapai 50.
- **Dekode content-encoding**: `Accept-Encoding: gzip, deflate, br`
  dengan dekode `zlib` bawaan; cap `maxBytes` diterapkan lagi
  sesudah dekode (payload mekar dipotong + `truncated`). Gagal
  dekode jatuh ke body mentah apa adanya.
- Test slow baru: rute `/gz` (gzip terdekode benar), `/etag`
  (fetch kedua terlayani 304 dari cache, `cached: true`), dan test
  keep-alive tersendiri (dua fetch satu origin = satu koneksi).
  Suite slow kini 48 test.

Suite cepat: tests 99, suites 22, pass 99, fail 0 (duration_ms
78110.47997 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.3 — ekstraksi konten bertahap + pengukuran pada webfetch

- `extractMainHtml` kini melebar bertahap: article substansial
  (>=120 char teks) → main → blok section/div terbesar yang
  substansial → halaman penuh terbersih. Elemen tersembunyi
  (`hidden`, `aria-hidden="true"`, `display:none`,
  `visibility:hidden`) dibuang sebelum pemilihan sehingga tak bisa
  menang sebagai kandidat. Nol dependensi baru — pola adopsi dari
  ekstraktor modern (defuddle/readability) tanpa bundle DOM-nya.
- Hasil fetch kini menyertakan `extraction_source`,
  `extraction_chars`, dan `full_chars` untuk respons HTML pada
  format markdown/text — sinyal terukur untuk keputusan ekstraktor
  penuh di masa depan.
- Test slow baru: pelebaran bertahap + hidden (article tersembunyi
  kalah dari main terlihat, aria-hidden dibuang, blok fallback),
  dan asersi pengukuran ekstraksi pada rute /page fixture.

Suite cepat: tests 99, suites 22, pass 99, fail 0 (duration_ms
75864.623669 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.4 — jsonResult bebas undefined (perbaiki tui_studio non-JSON)

- Bug (ditemukan sesi NewChronos, dicatat memory global
  `builder-tui-studio-nonjson`): `builder_tui_studio` gagal di
  Code Mode dengan "Tool returned a non-JSON value for its output
  schema: Expected JSON value" — penyebabnya nilai undefined
  eksplisit pada objek output (`session: undefined`,
  `preset_source: undefined`) yang ditolak validator skema walau
  JSON.stringify membuangnya untuk content.
- Fix di akar: `jsonResult` kini mensanitasi output lewat
  round-trip JSON sehingga objek output identik dengan
  content-nya — semua tool builder terlindung dari kelas bug yang
  sama, bukan hanya studio. Terverifikasi live lewat Code Mode
  (studio kembali mengembalikan hasil terstruktur) dan regresi
  terdeteksi test baru (gagal pada kode lama, lolos sesudah fix).

Suite cepat: tests 100, suites 22, pass 100, fail 0 (duration_ms
52064.978417 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.5 — dukungan V: preset TUI + deteksi test_cmd

- `detectTuiPreset` mengenal bahasa `v` (alias `vlang`):
  marker `v.mod` → perintah `v run .` (sumber `v.mod`), urutan
  auto-detect terakhir setelah node agar tidak menggeser preset
  yang ada. Deskripsi tool `tui_studio` diperbarui memuat v.
- `detectTestCommand`: `v.mod` → `v test` (kind test) dan
  `v vet` (kind typecheck); go.mod tetap didahulukan pada repo
  campuran. Pesan error deteksi menyebut v.mod.
- Test baru (2): preset v (auto + alias eksplisit + penolakan
  lang v pada proyek Go) dan deteksi test/vet V.

Suite cepat: tests 102, suites 22, pass 102, fail 0 (duration_ms
42178.193994 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.6 — agents_scaffold mengenal stack V (v.mod)

- Deteksi stack `builder_agents_scaffold` kini mencakup `v.mod`:
  stack `V` terdeteksi dengan baris pemetaan test terarah
  (`v test <path>` ) dan vet via `builder_test_cmd` (auto-detect
  `v.mod` dari v0.33.5), suite penuh hanya via CI. Melengkapi
  dukungan V yang dimulai v0.33.5 (preset TUI + test_cmd) —
  AGENTS.md proyek V kini bisa ditanam scaffold secara akurat,
  bukan generik.
- Test baru (1): scaffold proyek v.mod murni menghasilkan stack
  [V] dengan baris test/vet V di kontennya.

Suite cepat: tests 103, suites 22, pass 103, fail 0 (duration_ms
41476.644932 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.7 — tui_capture verifikasi sesi hidup (session_alive)

- Perbaiki laporan sesi v-tui 30 Des (memory global
  `builder-tui-capture-session-ends`): capture yang berhasil lalu
  keys berikutnya gagal "tidak ada lagi" karena proses TUI
  berakhir di antara keduanya (atau sesi disapu idle-TTL) tanpa
  pernah dilaporkan. Kini `builder_tui_capture` memverifikasi
  `has-session` sebelum mengembalikan hasil (kecuali stop yang
  disengaja): hasil menyertakan `session_alive`, state_line
  menjadi stopped bila pane sudah mati, dan entri sesi basi
  dibuang dari state. Error `tui_keys` pada sesi mati kini
  menyebut kedua penyebab mungkin (berakhir/disapu TTL 30 mnt)
  beserta pemulihannya (sesi baru via capture), dan state basi
  ikut dibuang.
- Test baru (1): tmux palsu (capture sukses, has-session gagal)
  → `session_alive: false` + state_line stopped; gagal pada kode
  lama (diverifikasi via stash), lolos sesudah fix.

Suite cepat: tests 104, suites 22, pass 104, fail 0 (duration_ms
45059.120816 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.8 — scan slop sumber TUI mengenal .v

- Daftar ekstensi `scanTuiSourceSlop` kini memuat `.v`, sehingga
  sumber V di proyek TUI ikut diperiksa pola border/gradien/emoji
  seperti Go/Rust/Python/TS. Tanpa ini file `.v` lolos diam-diam
  dari audit slop sumber.
- Test: fixture slop lama ditambah `app.v` beremoji — terdeteksi
  dan teratribusi ke file .v tersebut.

Suite cepat: tests 104, suites 22, pass 104, fail 0 (duration_ms
53094.127792 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.9 — jeda antar-key 100ms anti-coalescing (temuan term.ui V)

- Jeda default antar-key `sendTuiKeys` dan parsing `tui_keys`
  dinaikkan 50ms → 100ms (konstanta bersama
  `TUI_KEY_DEFAULT_DELAY_MS`, satu sumber untuk helper dan
  parsing tool). Bukti pendorong: laporan memory global
  `v-termui-coalesced-keys` — term.ui V menggabung byte berurutan
  dalam satu read() menjadi satu event, sehingga Tab Tab dalam
  satu send-keys mentah hanya terdaftar sekali; CI smoke v-tui
  gagal 2x lalu hijau dengan sleep 0.5 antar send-keys. 50ms
  terlalu tipis untuk aplikasi lambat-baca di bawah beban.
  Pemanggil yang butuh urutan ketat tetap bisa menaikkan
  `intervalMs` per key ke 300-500 (kini terdokumentasi di
  deskripsi tool).
- Test baru (1): konstanta 100ms + tiga key menjadi tiga panggilan
  tmux terpisah (tmux palsu).

Suite cepat: tests 105, suites 22, pass 105, fail 0 (duration_ms
42493.677588 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.33.10 — builder_git: urutan git satu panggilan anti-rantai

- Tool inti baru `builder_git`: action `status` (status pendek +
  3 commit terakhir) dan `commit` (stage file terdaftar eksplisit
  lalu commit berpesan; argv murni tanpa shell). Ini jalur resmi
  satu-panggilan untuk pola yang paling sering dirantai model di
  shell (`git add … && git commit …`) — cacat rantai yang tersisa
  di audit sesi kini punya padanan tool, bukan cuma larangan.
  Tag/push rilis tetap wilayah deployer.
- Test baru (1): fixture git — status membaca file tak ter-track,
  commit menolak tanpa message, commit sukses ber-sha dan tree
  bersih sesudahnya. Daftar tool terdaftar kini 43.

Suite cepat: tests 106, suites 22, pass 106, fail 0 (duration_ms
49919.498366 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.34.0 — builder_chain: rantai argv satu panggilan anti-loop

- Tool inti baru `builder_chain`: menjalankan 1-8 langkah argv
  terstruktur secara berurutan TANPA shell — pengganti resmi
  untuk rantai `cmd1 && cmd2 && cmd3` pada pekerjaan berulang
  (fmt→test→build). Berhenti di kegagalan pertama kecuali
  `continueOnError: true`; tiap langkah dibatasi timeout
  sendiri dan dilaporkan (argv, exit code, durasi, ekor output
  maks 5 baris). Batas anti-loop ditegakkan di validasi: >8
  langkah atau argv tak valid ditolak sebelum eksekusi apa pun.
- Test baru (1): urutan sukses ber-side-effect, berhenti tepat
  di langkah gagal (langkah berikut tidak jalan), mode
  continueOnError, dan penolakan 9 langkah/argv non-string.
  Daftar tool terdaftar kini 44.

Suite cepat: tests 107, suites 22, pass 107, fail 0 (duration_ms
48601.938836 lokal); typecheck bersih. Suite slow hanya via CI.

## v0.35.0 — webfetch: fallback Cloudflare Chromium diganti Lightpanda (CDP)

- Jalur render satu-satunya pada fallback challenge
  `builder_webfetch` kini Lightpanda via CDP (`src/lightpanda.ts`
  menemukan biner via opsi `lightpandaPath` → env
  `BUILDER_LIGHTPANDA` → PATH → `~/.local/bin`; `src/cdp.ts`
  menjalankan `lightpanda serve`, menghubungkan WebSocket
  browser-level dari `/json/version`, lalu
  `Target.createTarget` + `Target.attachToTarget` (flatten)
  dengan routing sessionId). Chromium dicabut dari webfetch;
  tanpa Lightpanda hasil direct dikembalikan dengan error
  terstruktur (dan handoff bila challenge memang tak reda),
  `via` kini `direct|lightpanda`. Opsi plugin baru:
  `lightpandaPath`.
- Klien CDP kini session-aware (`CdpClient.send(..., sessionId?)`);
  satu core bersama Chrome/Lightpanda (`runInBrowser` /
  `runInLightpanda`) — logika navigasi/wait/evaluate tidak
  diduplikasi.
- Test baru cepat (3): findLightpanda tidak pernah throw,
  argumen serve loopback, sessionId hanya terkirim bila
  diberikan. Dua tes slow webfetch kini berbahasa Lightpanda
  (server membedakan UA Lightpanda; challenge tak reda →
  handoff), terverifikasi lokal terarah dengan biner asli:
  fallback 552ms, handoff 15,7 dtk.

Suite cepat: tests 110, suites 22, pass 110, fail 0 (duration_ms
25327.100564 lokal); typecheck bersih. Suite slow penuh hanya
via CI; dua tes webfetch di atas juga dijalankan terarah lokal
(`BUILDER_TEST_SLOW=1` + pola nama) dengan Lightpanda sungguhan.

## v0.36.0 — docs/tools.md digenerate otomatis + drift check CI

- `docs/tools.md` kini hasil generate dari skema terdaftar
  (`scripts/generate-docs.mjs` memuat plugin dengan ctx mock
  pola test harness, lalu merender nama/deskripsi/input/output
  44 tool) — pola sama dengan v-tui: output generate dikomit,
  jangan edit manual.
- `npm run docs:gen` menulis ulang; `npm run docs:check`
  membandingkan isi dan exit 1 bila drift. CI menjalankannya
  tepat sesudah `npm ci`, dan suite cepat punya tes penjaga
  yang sama. Terbukti lokal: satu baris file generate dirusak
  → `docs:check` exit 1 ("drift") → regen → hijau lagi.
- README menautkan file generate tersebut; tabel ringkas README
  tetap kurasi manual berbahasa Indonesia.

Suite cepat: tests 111, suites 22, pass 111, fail 0 (duration_ms
29458.190353 lokal); typecheck bersih. Suite slow penuh hanya via CI.

## v0.37.0 — mouse TUI diperdalam: tengah default, chunked, move + klik kanan/tengah

- `builder_tui_keys` mouse: koordinat default kini tengah sesi
  (bukan sudut 1,1 yang sering jatuh di title bar); aksi baru
  `move` (motion SGR 1006 tanpa tombol) dan parameter `button`
  untuk klik (`left`/`middle`/`right`, press+release). Hasil
  menggemakan `mouse` yang benar-benar terkirim (aksi,
  koordinat ter-resolve, count, button).
- `buildMouseSequences` murni diekspor dari `src/tui.ts`
  (sequence wheel 64/65, move 35, klik 0/1/2) dan
  `sendTuiMouse` kini mengirim per-chunk 10 sequence per
  panggilan tmux dengan jeda 50ms antar-chunk — count=50
  berarti 5 spawn, bukan 50.
- Test baru: unit sequence builder (1, cepat) + slow mouse
  tembus tmux asli — move di tengah default (40x10 → 20,5),
  klik kanan press+release, wheel_up 25 chunked utuh.
  `docs/tools.md` diregenerasi (skema mouse berubah).

Suite cepat: tests 112, suites 22, pass 112, fail 0 (duration_ms
42641.611702 lokal); typecheck bersih. Suite slow (kini 50 test)
penuh hanya via CI; dua tes mouse di atas dijalankan terarah
lokal dengan tmux sungguhan.

## v0.37.1 — webfetch: jalur challenge memakai vpanda-helper lebih dulu

- Modul baru `src/vpanda.ts`: discovery `vpanda-helper` (opsi
  `vpandaHelperPath` → env `BUILDER_VPANDA_HELPER` → PATH →
  `~/.local/bin`) dan klien stdio JSON helper v-panda
  (launch/new_page/goto/wait_for_function/evaluate_any/close,
  timeout total ditegakkan sisi TS, helper selalu dimatikan
  deterministik). Engine yang diteruskan adalah biner Lightpanda
  hasil `findLightpanda` yang sama seperti jalur lama.
- Cabang challenge Cloudflare `builder_webfetch`: bila helper
  ditemukan, render lewat v-panda dulu (`via:"vpanda"`); gagal
  atau absen jatuh ke CDP TS lama (`runInLightpanda`,
  `via:"lightpanda"`) — fail-open, perilaku lama utuh bila helper
  tidak ada. Error akhir memuat sebab kedua jalur bila keduanya
  gagal.
- Test baru (4, cepat): discovery tidak-throw, urutan protokol
  penuh lewat helper palsu, error helper diteruskan sebagai
  `ok:false`, helper menggantung dibunuh timeout total. Tes slow
  challenge Cloudflare kini menerima `via` vpanda/lightpanda dan
  terbukti terarah lokal lewat helper asli (log protokol:
  launch backend lightpanda → goto → evaluate berisi konten
  asli) dengan jalur CDP TS sengaja dimatikan.
- Suite cepat lokal: tests 116, suites 22, pass 115, fail 1
  (duration_ms 26636.771917); typecheck bersih. Satu fail adalah
  `runtime end-to-end` audit web yang butuh Chromium asli —
  direproduksi identik pada commit lama `a1652c4` (fixture sama,
  worktree bersih): stub snap `chromium` lokal keluar dengan
  pesan install, di luar cakupan diff ini. Suite penuh + slow
  adalah ranah CI.

## v0.37.2 — webfetch: fallback Chromium via vpanda-helper sebagai langkah terakhir

- Cabang challenge Cloudflare kini berurutan: vpanda-helper
  backend lightpanda → CDP TS `runInLightpanda` → vpanda-helper
  backend **chromium** (`via:"vpanda-chromium"`) — hanya bila
  `findBrowser(options.browserPath)` menemukan biner Chromium;
  tanpa biner (medan mini) langkah ini terlewati. Pemilihan
  backend dilakukan helper per launch; v-panda sendiri tidak
  berpindah otomatis, kebijakan urutan ini hidup di builder.
- Test baru: unit propagasi `backend`/`binary` ke op launch
  helper (cepat) dan slow end-to-end helper palsu (lightpanda
  gagal di goto, chromium sukses; CDP TS diarahkan ke biner yang
  tidak ada) membuktikan urutan fallback secara nyata lokal.
- Suite cepat lokal: tests 117, suites 22, pass 116, fail 1
  (duration_ms 27386.813688); typecheck bersih. Satu fail sama
  seperti v0.37.1 (stub snap `chromium` lokal, pre-existing dan
  terbukti di `a1652c4`). Suite slow kini 51 test, penuh via CI.

## v0.37.3 — webfetch: cap output juga berlaku pada replay cache 304

- Bug ditemukan dari uji langsung ke blog aturdompet.my.id
  (1 Jan 2027): panggilan kedua `format:"html", maxBytes:4096`
  pada URL yang sama mengembalikan 71.559 char utuh dengan
  `truncated:false` dan `cached:true` — replay 304 menyajikan
  body yang disimpan di bawah cap panggilan sebelumnya yang
  lebih besar, mengabaikan cap panggilan ini.
- Fix di `optimizedFetch`: output akhir (semua jalur: fresh,
  cache 304, html/markdown/text) dipotong ke `maxBytes`
  panggilan ini dan `truncated` ditandai semestinya.
- Test regresi slow: `/big` ber-etag — panggilan penuh lalu
  panggilan cache dengan `maxBytes:1024` wajib `cached:true`,
  `truncated:true`, teks ≤1024.
- Verifikasi langsung sesudah fix pada blog yang sama:
  panggilan kedua `cached:true, text_len=4096, truncated:true}.
- Suite cepat lokal: tests 117, suites 22, pass 116, fail 1
  (duration_ms 26855.948739); typecheck bersih. Satu fail sama
  (stub snap `chromium` lokal, pre-existing).

## v0.37.4 — screenshot studio via vpanda-helper + deteksi stub snap chromium

- Bug: `builder_tui_screenshot`/`tui_studio` gagal capture PNG
  ("browser keluar tanpa menghasilkan gambar — snap install
  chromium") karena `findBrowser` berhenti pada stub transisi
  Ubuntu `/usr/bin/chromium-browser` (script yang keluar 1 bila
  snap chromium absen) yang mendahului launcher Chromium asli
  Termux di PATH. Fix di `findBrowser`: kandidat yang terbaca
  sebagai stub snap mati (`isDeadSnapStub`: teks "snap install
  chromium" tanpa `/snap/bin/chromium`) dilewati; bila snap
  benar-benar ada stub adalah launcher sah dan tetap dipakai.
  Jalur nama telanjang kini menyisir semua direktori PATH.
- Semua studio screenshot kini lewat `takeScreenshot` yang sama:
  vpanda-helper backend chromium lebih dulu (bila helper + biner
  Chromium ada), lalu CLI Chromium langsung, terakhir
  vpanda-helper backend lightpanda (`screenshotViaVpanda` di
  `src/vpanda.ts`, sesi helper dipakai bersama jalur webfetch).
  Audit CDP (`runInBrowser`: audit runtime/rendered) tetap jalur
  TS dan ikut terpulihkan oleh fix stub di titik yang sama.
- Test baru (3, cepat): deteksi stub (snap absen/ada/script
  biasa), `findBrowser` tidak pernah mengembalikan stub mati,
  `screenshotViaVpanda` + routing `takeScreenshot` via helper
  palsu. Terverifikasi live: PNG 9.100 byte dari halaman lokal
  via helper asli + Chromium Termux; tes `runtime end-to-end`
  yang sebelumnya gagal lokal kini lulus.
- Suite cepat lokal: tests 120, suites 22, pass 120, fail 0
  (duration_ms 61474.75831); typecheck bersih. Suite slow kini
  51 test, penuh via CI.

## v0.38.0 — studio TUI modern: fidelitas render, drag, bracketed paste

- `renderTuiHtml` kini mereproduksi fitur TUI modern yang
  sebelumnya hilang/datang menyimpang di screenshot PNG:
  reverse video (7/27, fg/bg tertukar efektif), strikethrough
  (9/29), underline gaya titik-dua (4:0–4:5 → single/double/
  wavy/dotted/dashed), SGR titik-dua truecolor/256
  (`38:2::r:g:b`, `38:5:n`), dan hyperlink OSC 8 (hanya
  http/https/mailto/file yang dirender sebagai tautan). Parser
  tidak lagi menelan kode sesudah bentuk titik-dua sebagai NaN.
  `ansiColorStats` ikut mengenali bentuk titik-dua.
- Mouse: aksi baru `drag` (press di `from_x/from_y`, motion
  bertombol terinterpolasi ke x/y, release) untuk seleksi/seret
  ala OpenTUI; `buildMouseSequences` diekspor menguji urutannya.
- Paste: item keys kini mendukung `{paste: "..."}` —
  bracketed paste lewat tmux `load-buffer` + `paste-buffer -p`
  (batas 100.000 char, buffer/file temp selalu dibersihkan),
  urutan campuran key/paste dipertahankan apa adanya.
- Test baru: unit render/stats/drag/paste (3, cepat) + slow
  drag sungguhan pada aplikasi uji mouse dan slow bracketed
  paste yang tiba utuh pada aplikasi yang mengaktifkan
  bracketed paste.
- Suite cepat lokal: tests 122, suites 22, pass 122, fail 0
  (duration_ms 62110.929664); typecheck bersih. Suite slow kini
  52 test, penuh via CI.

## v0.39.0 — studio TUI: steps persisten, resize tengah sesi, delay/settle, output ringkas

- **`steps` di `builder_tui_studio`**: 1–20 langkah berurutan
  dalam satu sesi persisten (capture → events/resize → wait →
  capture), termasuk resize di tengah sesi untuk memverifikasi
  `on_resize` dan transisi seperti cache A→B→A dalam satu run.
  Tiap langkah membawa `{label?, keys?, mouse?, resize?, waitFor?,
  waitMs?, screenshot?}`; berhenti pada langkah gagal pertama.
  `steps` dan `keys`/`mouse` top-level saling menutup.
- **`keyDelayMs`**: jeda default antar-event per panggilan
  `builder_tui_keys` (mengalahkan 100ms bawaan; `intervalMs`
  per item tetap menang) — mencegah rangkaian key cepat
  ter-coalesce oleh aplikasi pembaca lambat.
- **`waitAfterKeysMs`**: tidur settle eksplisit sesudah semua
  event terkirim dan sebelum polling stabilitas dimulai,
  menghapus diagnosis palsu akibat capture pertama yang balapan
  dengan redraw.
- **Mode output `full|plain|lines`** di capture/keys/studio:
  `plain` menghilangkan `screen_ansi`, `lines` menghilangkan
  field screen sama sekali (hanya hitungan baris) untuk loop
  capture hemat konteks. Audit/screenshot internal tetap
  memakai layar penuh.
- Test baru (3, cepat): steps multi-capture + resize tengah
  jalan dengan output lines, penolakan steps+keys bersamaan,
  dan penerimaan keyDelay/waitAfterKeys + output lines di
  tui_keys — semuanya terverifikasi pada tmux sungguhan.
- Suite cepat lokal: tests 125, suites 22, pass 125, fail 0
  (duration_ms 124265.36964); typecheck bersih. Suite slow
  penuh hanya via CI.

## v0.39.1 — studio melaporkan `stopped` terverifikasi

- Catatan dari sesi persisten: hasil `builder_tui_studio` tidak
  membawa field `stopped` sama sekali — sesi sebenarnya
  dimatikan di `finally` best-effort yang hasilnya tidak
  terbaca pemanggil, sehingga stop sesi persisten tampak
  seperti `stopped:false`.
- Studio kini mematikan sesi (bila tidak `keepSession`)
  *sebelum* hasil dibangun dan melaporkan `stopped` dari bukti
  kill terverifikasi capture (`stopped:true` dari
  `builder_tui_capture` stop), bukan asumsi. Dengan
  `keepSession:true`, `stopped:false` dan `session` tetap
  dikembalikan untuk pengendalian lanjutan.
- Test baru (1, cepat): keepSession memberi `stopped:false`
  lalu `builder_tui_keys` stop memberi `stopped:true`;
  asersi multi-capture diperluas memeriksa `stopped:true`
  pada run default.
- Suite cepat lokal: tests 126, suites 22, pass 126, fail 0
  (duration_ms 115577.291049); typecheck bersih.

## v0.39.2 — selaras protokol helper v-panda v1 (v-panda 0.9.0)

- Klien `vpanda.ts` kini memverifikasi protokol helper v1:
  op `ping` sebelum launch dan field `protocol` pada hasil
  launch harus `1`; protokol asing ditolak dengan error jelas.
  Helper lama tanpa op `ping` diterima sebagai protokol legacy
  0 (fail-open seperti sebelumnya).
- Metadata screenshot baru v-panda (`bytes`, `backend`,
  `pixel_accurate`, `width`, `height`) divalidasi sisi builder:
  `bytes` harus sama dengan ukuran file aktual.
- Tipe backend helper diperluas menerima `"auto"` (resolusi
  internal v-panda) selain lightpanda/chromium eksplisit.
- Test baru (1, cepat): protokol asing (99) dari helper palsu
  ditolak dengan pesan jelas. Terverifikasi live dengan helper
  terpasang hasil build v0.9.0: ping membalas protocol 1, tes
  slow challenge Cloudflare dan screenshot langsung lulus.
- Suite cepat lokal: tests 127, suites 22, pass 127, fail 0
  (duration_ms 81005.441479); typecheck bersih.

## v0.39.3 — selaras v-panda 0.9.1: validasi backend ter-resolve helper

- v-panda 0.9.1 memperbaiki laporan backend launch helper:
  kini melaporkan backend ter-resolve (`h.browser.backend`),
  bukan echo request — kasus `auto` yang jatuh ke Chromium
  sebelumnya dilaporkan sebagai `lightpanda`.
- `launchPage` builder kini memvalidasi backend ter-resolve
  itu di semua jalur v-panda (webfetch + semua studio
  screenshot lewat `takeScreenshot`): nilai asing ditolak, dan
  untuk request eksplisit mismatch (mis. diminta chromium
  ter-resolve lightpanda) gagal dengan error jelas alih-alih
  diam-diam memakai fidelity yang salah.
- Test baru (1, cepat): helper yang berbohong soal backend
  (lightpanda diminta, chromium dilaporkan) ditolak.
- Binary helper terpasang diperbarui ke build v0.9.1 dari
  source lokal (detached); terverifikasi langsung: launch
  `backend:"auto"` di lingkungan tanpa Lightpanda (+ Chromium
  via env) membalas `{"backend":"chromium","protocol":1}`.
- Suite cepat lokal: tests 128, suites 22, pass 128, fail 0
  (duration_ms 71290.532785); typecheck bersih.
