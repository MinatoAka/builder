# Arsitektur Plugin Builder

Halaman ini menjelaskan cara kerja internal builder — untuk yang mau
mengutak-atik kodenya, bukan syarat pemakaian.

## Peta modul

```
src/
  index.ts       Registrasi plugin V2, 37 tool, hook shell, wiring state
  errors.ts      Parser log → {file,line,message} + ErrorStore per sesi
  paths.ts       Path-guard: tujuan write harus di dalam root proyek
  syntax.ts      Cek syntax berlapis (Bun → TypeScript → vm.Script)
  preview.ts     Probe HTTP, deteksi port/script, spawn dev server
  screenshot.ts  Pencarian biner browser + Chrome headless --screenshot
  files.ts       Penelusuran struktur proyek untuk builder_list_files
  build.ts       Eksekusi build + deteksi direktori web & file APK
  painter.ts     Dispatch cek_painter: JS/TS (syntax.ts) atau SVG/XML (svg.ts)
  svg.ts         Validator XML/SVG: tag seimbang, atribut, entitas, root <svg>
  clean.ts       Target & penghapusan artefak/cache untuk builder_clean
  audit.ts       Script audit DOM (layout/kontras/aksesibilitas) + rasio kontras
  cdp.ts         Launcher Chrome headless + klien DevTools Protocol minimal (+ koleksi jaringan opsional)
  apk.ts         Inspeksi APK: ZIP, parser AXML, dan jalur aapt2/aapt
  security.ts    Walker file bersama + scanner secrets & keamanan web
  runtime-security.ts Analisis runtime CDP: header aktual, flag cookie, resource dimuat
  deps.ts        Audit dependensi web (npm/pnpm) & Go
  process.ts     Kill process-group bersama (preview/build/CDP)
  http.ts        Fetch dengan timeout & sinyal bersama
  ws-probe.ts    Probe WebSocket bounded untuk endpoint ws/wss (grup audit)
  tui.ts         Sesi tmux untuk capture/keys/audit layar TUI
  viteconfig.ts  Daftar nama file config Vite
test/
  builder.test.ts  Pure logic + wiring mock ctx + preview auto-start asli (cepat)
  builder-slow.test.ts  Suite TUI/bench lambat — hanya CI atau BUILDER_TEST_SLOW=1
```

Plugin memakai API server V2 dari `@opencode/plugin`
(`Plugin.define`, `ctx.tool.transform`, `ctx.tool.hook`,
`ctx.location`). Tidak ada TUI part dan tidak ada RPC — sengaja, supaya
plugin tetap sekecil mungkin.

### Penamaan tool

Tool didaftarkan dengan `editor.namespace({name: "builder", ...})` dan nama
pendek (`write_file`, `preview`, `screenshot`, `get_errors`) dengan opsi
`{namespace: "builder", codemode: true}`. Nama efektifnya menjadi
`builder_write_file`, `builder_preview`, `builder_screenshot`, dan
`builder_get_errors` untuk pemanggilan langsung model, serta
`tools.builder.*` di dalam Code Mode.

### Root proyek

Root diambil dari `ctx.location.project.canonical`, fallback ke
`ctx.location.directory`, lalu `process.cwd()`.

### Visibilitas per grup (auto-hide)

Tool inti (`write_file`, `preview`, `screenshot`, `get_errors`,
`list_files`, `check_painter`, `set_route`, `set_theme`) selalu tampil.
Grup sisanya — build (`build_web`, `build_apk`), audit (sembilan
`audit_*`), clean (`builder_clean`), tui (delapan `tui_*`), bench
(`bench`, `bench_compare`, `bench_cmd`, `backtest_sweep`) — hanya tampil bila
grupnya aktif
per sesi: terdeteksi dari pesan user terakhir di hook `context`
(`detectBuilderGroups`), sudah pernah terdeteksi sebelumnya di sesi
yang sama (memori proses + storage plugin), `forceOn: true`, atau
`autoHide: false` (hook tidak didaftarkan sama sekali). Plugin yang
lebih tua dari gambaran ini dulu selalu menampilkan ke-20 tool;
sejak v0.7.0 skema yang tidak relevan dengan tugas berjalan tidak
ikut terkirim.

## State per sesi

State hidup di memori proses plugin (per lokasi proyek yang dimuat):

- `ErrorStore` — peta error ter-dedupe (`file:line:message`, maks. 500),
  daftar ≤20 file terakhir yang ditulis lewat builder, dan daftar error
  yang ditampilkan `builder_get_errors` (maks. 20). File yang berhasil
  ditulis ulang dibersihkan errornya.
- `PreviewState` — child process dev server, port/url aktif, ring buffer
  output server (8000 char terakhir), dan script yang dijalankan.
- Route & tema sesi — `route` dari `builder_set_route` (ternormalisasi,
  selalu diawali `/`) dan `theme` dari `builder_set_theme`
  (`light`|`dark`). Keduanya dipakai `builder_screenshot` sebagai default
  bila input tool kosong; nilai buruk ditolak dan state lama dipertahankan.

Tidak ada state yang ditulis ke disk selain file target write itu sendiri
dan PNG screenshot di direktori temp.

## Alur tiap tool

### builder_write_file

```
input ─► resolveInsideProject (paths.ts)
           │ tolak: kosong / direktori / di luar root / node_modules / .git / symlink kabur
           ▼
         isCheckableFile? ──ya──► checkSyntax (syntax.ts)
           │ tidak                 │ errors>0 → catat ke ErrorStore, return ok:false (TIDAK menulis)
           ▼                       ▼ errors=0 / tidak diperiksa
         tulis atomik: mkdir induk → <file>.builder-tmp-<pid>-<ts> → rename
           ▼
         clearFile(rel) + markWritten(rel) → {ok:true, path:rel}
```

### builder_preview

```
port = input ?? opsi previewPort ?? vite.config port ?? 5173
probe GET http://127.0.0.1:<port>/ (timeout 900ms)
  ├─ menjawab ─► {ok:true, running:true, started:false}
  └─ tidak menjawab
       ├─ autoStart=false ─► {ok:true, running:false}
       ├─ tanpa script dev di package.json ─► {ok:false, running:false, error}
       └─ spawn "<manager> run <script>" (detached, process-group sendiri)
            └─ polling ≤ previewTimeoutMs:
                 probe port awal + port dari output server ("localhost:NNNN")
                 ├─ menjawab ─► {ok:true, running:true, started:true}
                 └─ child mati / timeout ─► {ok:false, error + ekor output}
```

`detached: true` membuat child menjadi pemimpin process-group-nya.
`stopPreview` membunuh satu grup (`process.kill(-pid, "SIGTERM")`), jadi
yang mati adalah package manager **beserta** server di bawahnya — bukan
npm-nya saja yang meninggalkan server yatim.

### builder_screenshot

```
tanpa url absolut ─► ensurePreview (probe/auto-start) ─► base = url aktif
resolveTargetUrl: url absolut http(s) | route relatif terhadap base
findBrowser: opsi → env → PATH → path absolut umum
  └─ tidak ketemu ─► {ok:false, error:"browser tidak ditemukan ..."}
spawn browser --headless ... --screenshot=<tmpdir>/builder-preview.png <url>
  ├─ kill setelah screenshotTimeoutMs / saat signal abort
  └─ close ─► stat file: ada & >0 byte? ─► {ok:true,file} + file content
                                       └► {ok:false, error + ekor stderr}
```

Hasil sukses dibalikkan sebagai `content` berisi dua part: teks JSON
`{ok:true,file}` dan file content `{type:"file", uri:file://…, mime:"image/png"}`.
`output` terstruktur `{ok, file}` menyertainya untuk pemanggil Code Mode.

### builder_get_errors

```
1. parse buffer output preview ─► ErrorStore
2. base preview ada & merespons? ─► untuk ≤10 file terakhir yang ditulis:
     GET <base>/<file> → status ≥400 ─► parseErrors (fallback 1 baris HTTP)
3. return {ok:true, errors: store.list(20)}
```

Sumber lain masuk lewat jalur lain: penolakan syntax `builder_write_file`
langsung memanggil `store.add`, dan hook `execute.after` pada tool
`shell`/`bash` mem-parse hasil perintah (status completed maupun error).

### builder_set_route / builder_set_theme / builder_list_files

- `builder_set_route` hanya menormalisasi + menyimpan ke state
  (`normalizeRoute`, diekspor untuk test). Tidak ada navigasi browser
  persisten — screenshot selalu spawn browser baru, jadi state route
  adalah satu-satunya "ingatan" halaman antar-panggilan. Prioritas target
  screenshot: input `url` → input `route` → state route → origin preview.
- `builder_set_theme` menyimpan `light`/`dark`; `buildScreenshotArgs`
  meneruskannya sebagai `--force-prefers-color-scheme=<tema>` hanya bila
  nilainya valid. Flag itu mengemulasi media query
  `prefers-color-scheme` — aplikasi bertema class/manual tidak terpengaruh.
- `builder_list_files` memakai `listProjectFiles` (`src/files.ts`):
  penelusuran DFS terurut dengan pengecualian direktori berat + direktori
  dotfile, tanpa mengikuti symlink, kedalaman ≤6, entri ≤500. Path
  selalu relatif terhadap root proyek; direktori target sendiri
  divalidasi leksikal + realpath seperti path-guard write.

### builder_build_web / builder_build_apk

Keduanya memakai `runCommand` di `src/build.ts`: spawn detached sebagai
pemimpin process-group sendiri (timeout/abort membunuh satu grup — package
manager, flutter tool, atau wrapper Gradle sekaligus), output digabung
ke ring buffer 32000 char terakhir untuk `parseErrors`, tanpa pernah
meneruskan log mentah ke model.

- `builder_build_web`: script dari `findScriptCommand(root, ["build"])`
  (reuse deteksi lockfile milik preview). Sukses ditentukan exit code 0;
  direktori output dari `detectWebOutDir` (outDir vite.config → deps
  framework → kandidat di disk → `dist`), diverifikasi ada di disk
  dengan fallback kandidat setelah build.
- `builder_build_apk`: `detectApkCommand` memilih Flutter bila ada
  `pubspec.yaml`, else Gradle (`android/gradlew` dulu, lalu root;
  `assembleDebug`/`assembleRelease`, cwd disesuaikan). Setelah exit 0,
  `findApk` mencari `*.apk` di bawah `build/` (prioritas nama
  mengandung tipe, lalu mtime terbaru) — sehingga path balasan benar
  untuk layout Flutter (`build/app/outputs/flutter-apk/…`) maupun
  Gradle (`app/build/outputs/apk/…`) tanpa hard-code per framework.
- Kegagalan di kedua tool: `parseErrors(output)` disimpan ke
  `ErrorStore` (muncul di `builder_get_errors`) dan dikembalikan sebagai
  field `errors` maksimal 20 item. Parser kini juga mengenali pola
  Kotlin `e: file://…`, analyzer Dart `error • pesan • file:line`, dan
  baris generik Gradle (`FAILURE:`, `What went wrong`, `Execution failed`).

### builder_check_painter

`checkPainter` (`src/painter.ts`) meng-dispath berdasarkan ekstensi:
`.svg`/`.xml` ke `validateXml` (`src/svg.ts`, parser token-level dengan
stack tag + nomor baris dari peta line-start; error pertama yang
ditemukan dikembalikan — cukup untuk loop perbaikan), file JS/TS ke
`checkSyntax` yang sama dengan `builder_write_file`. Hasil invalid
menulis ke `ErrorStore` (menggantikan error file itu), hasil valid
membersihkannya. `checked:false` (parser JS tidak tersedia) dilaporkan
sebagai "valid tidak diklaim", bukan valid palsu.

### builder_clean

`cleanProject` (`src/clean.ts`) menghapus daftar tetap: output dir web
terdeteksi + `node_modules/.vite`, `node_modules/.cache`, `.vite`,
`.svelte-kit`, `.nuxt`, `.angular/cache`. Setiap target divalidasi:
di dalam root, symlink hanya di-unlink (target luar proyek tidak
disentuh), realpath induk harus di dalam root. Tool-nya menghentikan
preview hasil start plugin dan me-reset `PreviewState` sebelum
menghapus, dan ikut menghapus file screenshot temp terakhir.

### Audit DOM (layout / contrast / accessibility) + performance

`runDomAudit` (`src/audit.ts`) menjalankan satu script JS polos di
halaman lewat `runInBrowser` (`src/cdp.ts`): spawn Chrome headless
dengan `--remote-debugging-port` acak + profil temp sekali pakai,
ambil target halaman dari `/json/list`, bicara CDP lewat WebSocket
bawaan runtime (id → promise, event `Page.loadEventFired`), navigasi,
lalu `Runtime.evaluate` script auditnya. Browser dan profil selalu
dibersihkan di `finally`; tema tersimpan diteruskan sebagai emulasi
CDP `prefers-color-scheme`. Script layout mendeteksi overflow
viewport, teks terpotong (scroll size vs client size pada overflow
non-visible), dan tumpang-tindih antarelemen tak berkerabat >25% area
terkecil. Script kontras menghitung luminansi WCAG terhadap background
efektif (elemen ber-`background-image` dilewati) dan skor = persentase
teks lulus. Script aksesibilitas memeriksa tap target <44px (inline
dilewati), font <12px, dan `img` tanpa atribut `alt`.

`builder_audit_performance` tidak butuh browser: `bundle_kb` dari
`directorySizeBytes` atas direktori output terdeteksi, `load_ms` dari
fetch preview lokal yang diukur `performance.now()`.

### builder_audit_apk

`inspectApk` (`src/apk.ts`) menggabungkan dua sumber: (1) binary
`aapt2`/`aapt` dari PATH atau `$ANDROID_HOME/build-tools` terbaru —
`dump badging` diparse untuk permission + sdkVersion/targetSdkVersion;
(2) parser bawaan: baca central directory ZIP dengan file handle,
inflasi entri `AndroidManifest.xml` (`node:zlib`), parse binary XML —
string pool UTF-8/UTF-16, lalu atribut start-element `uses-permission`
dan `uses-sdk` (min/target). Parser murni inilah yang membuat audit
tetap berfungsi tanpa Android SDK; hasil `aapt2` bila ada digabung
(union permission, SDK dari sumber pertama yang terbaca). ZIP64 dan
manifest terenkripsi tidak didukung.

### Audit keamanan (secrets / deps / web / apk_security)

`security.ts` memakai satu walker (`walkScanFiles`: direktori berat +
dot-dir dilewati, symlink tidak diikuti, lockfile dan biner dilewati)
untuk dua scanner baris-per-baris. `scanSecrets` mencocokkan pola
berformat-kuat (kunci privat, AKIA, token GitHub/OpenAI/Google/Slack,
JWT, URL berkredensial) dan assignment generik ber-quote (placeholder
dan referensi env dikecualikan; nilai tak ber-quote hanya di `.env*`
atau token panjang huruf+angka). Balasan hanya `{file,line,type}`.
`scanWebSecurityStatic` memakai daftar pola eval/XSS/http yang sama
dengan varian remote-nya; `auditWebRemote` mengambil halaman preview,
memeriksa CSP dari header/meta, dan memindai script se-origin yang
dimuatnya. `deps.ts` menjalankan `npm/pnpm audit+outdated`, audit
Yarn (Berry `npm audit` lalu mundur ke Classic NDJSON) dan Bun
(`audit --json` peta advisory + `outdated` tabel pipe), serta
`go list -m -u` (+ `govulncheck` bila ada) lewat `runCommand` ber-
`maxOutputChars` besar, lalu mem-parse JSON-nya menjadi satu daftar
`{package,version,severity}` yang digabung per paket (CVE menang atas
outdated). `inspectApkSecurity` di `apk.ts` memperluas parser AXML
yang sama: atribut application (`usesCleartextTraffic`, `debuggable`,
`networkSecurityConfig` — XML config-nya ikut dipindai dari ZIP),
komponen exported (eksplisit dan implisit via intent-filter), dan
filter permission berbahaya.

Catatan audit menyeluruh (perbaikan dari tiga audit kode terpisah
atas seluruh plugin): path-guard kini fail-closed terhadap symlink
di komponen yang belum ada; screenshot tidak lagi menerima PNG basi
dan dijalankan berurutan pada satu file output; `runCommand`
menyelesaikan proses dari `exit` si pemimpin (bukan `close`) dengan
eskalasi TERM→KILL yang menunggu kematian; `findApk` mencari di
layout Gradle standar `android/app/build/...` dan memilih varian dari
segmen path; kontras dikompositkan secara source-over (alpha);
script audit DOM melaporkan total/truncated dan melewatkan overlay
yang disengaja; `builder_clean` menolak target denylist (mis.
`outDir:"src"`) sebagai failure eksplisit; CDP menangani spawn-error
browser, satu deadline total, error navigasi, dan abort yang bersih.

## Parser error (errors.ts)

`parseErrors(text, root?)` mengenali, per baris (ANSI dibersihkan dulu):

| Pola | Contoh |
|---|---|
| tsc | `src/a.ts(3,5): error TS2322: pesan` |
| Kolon | `src/b.js:10:3: pesan` / `src/b.ts:10: pesan` |
| Stack trace | `at fn (src/x.ts:7:1)` — pesan memakai baris error generik terakhir |
| Generik | baris mengandung `SyntaxError`, `Error:`, `error TS…`, `BUILD FAILED`, `failed to`, dll → `{file:"", line:0}` |

Hasil ter-dedupe per `file:line:message`, diurut file→baris, dibatasi.
Path dinormalkan menjadi relatif terhadap root proyek bila cocok.

## Keputusan desain

- **Fail-open untuk hook, fail-closed untuk write.** Hook shell tidak
  boleh menggagalkan tool lain (error ditelan). Sebaliknya write menolak
  file syntax-rusak secara sengaja: versi baik di disk lebih berharga
  daripada file baru yang salah.
- **Tidak ada klaim palsu.** Lapisan syntax yang tidak tersedia, browser
  yang tidak ditemukan, dan preview yang tidak merespons semuanya
  dilaporkan apa adanya lewat `ok:false` + `error`, bukan pesan sukses
  karangan.
- **Tanpa dependensi runtime.** Selain `@opencode/plugin` (disediakan
  runtime OpenCode), plugin hanya memakai builtin Node/Bun
  (`node:fs`, `node:child_process`, `node:vm`, fetch global). TypeScript
  hanya devDependency untuk typecheck/test — di mesin pengguna, parser
  TS diambil dari proyek target.
- **Balasan sekecil mungkin.** Output sukses sengaja dieja persis
  `{ok,path}` / `{ok,url,running}` / `{ok,file}` / `{ok,errors}`.
  Metadata tambahan (via `metadata.builder`) tidak ikut ke konteks model.
- **Respect `context.signal`.** Operasi fetch/spawn meneruskan
  AbortSignal dari pemanggilan tool, jadi tombol stop sesi benar-benar
  menghentikan probe, start server, dan screenshot yang sedang berjalan.

## Batasan yang disadari

- Screenshot bergantung pada biner Chrome/Chromium di mesin pengguna dan
  pada dukungan gambar model/provider untuk benar-benar "terlihat".
- Cek syntax tanpa Bun maupun TypeScript proyek hanya menjangkau JS polos
  non-ESM; sisanya diserahkan ke probe Vite di `builder_get_errors`.
- Probe Vite hanya memeriksa file yang ditulis lewat `builder_write_file`
  pada sesi berjalan (bukan seluruh repo).
- Server preview yang di-start plugin hidup selama proses plugin; bila
  OpenCode dimatikan paksa (kill -9), server bisa tertinggal — matikan
  manual dari port-nya (lihat troubleshooting).

## Kontrak urutan hook antar-plugin

Plugin-plugin di ekosistem ini tidak berkomunikasi langsung (tidak ada
RPC/event bus antar-plugin). Integrasinya lewat urutan hook OpenCode
yang harus dipertahankan:

1. **Memory** (`session.hook("context")`) — pertama: prune ringkasan
   compaction → auto-recall (suntik `event.system`) → gating tool
   `memory_*` → ukur budget (dengan cache sidik jari per sesi).
2. **Reviewer, deployer, builder, writer** (`session.hook("context")`) —
   deteksi niat dari teks user terakhir, lalu hapus tool berawalnya
   sendiri dari `event.tools`. Prefix (`reviewer_`, `deployer_`,
   `builder_`, `writer_`) saling disjoint, jadi urutan di antara
   keempatnya bebas. Writer hanya terdaftar bila `enabled: true`;
   `forceOn: true` membuat tool-nya selalu tampil.
3. **OTF** (`tool.hook("execute.after")`) — terakhir: kompresi output
   tool sesudah semua plugin lain selesai membaca hasil mentah. Builder
   juga membaca output shell mentah di `execute.after` untuk
   `builder_get_errors`; mode safe OTF mempertahankan baris error, jadi
   pembacaan itu tetap bekerja meski OTF berjalan duluan.

Helper `extractLatestUserText`/`collectText` adalah satu-satunya kode
yang disalin antar-plugin (memory, reviewer, deployer, builder, writer)
sebagai `src/context-text.ts` yang identik dan di-hash oleh test tiap
repo — ubah hanya lewat kelima repo sekaligus.

Mengubah urutan di atas memerlukan pembaruan kontrak ini di keenam repo
(otf, memory, reviewer, deployer, builder, writer).
