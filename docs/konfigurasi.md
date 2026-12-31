# Konfigurasi Plugin Builder

## Cara mendaftar plugin

### Cara 1 — installer (disarankan, tanpa edit config)

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/builder/main/install.sh | sh
```

Installer men-clone repo ke `~/.config/opencode/plugins/builder`
(mengikuti `$XDG_CONFIG_HOME` bila diset). Direktori itu otomatis
ditemukan OpenCode, jadi tidak perlu entri config sama sekali.
Jalankan perintah yang sama lagi untuk update (fast-forward pull),
atau tambahkan `-- --uninstall` untuk menghapus instalasi.
Variabel: `BUILDER_DIR`, `BUILDER_REF`, `BUILDER_REPO_URL`.
Jangan mencampur cara ini dengan pendaftaran manual untuk folder yang
sama — plugin yang sama terdaftar dua kali membuat hook-nya dobel.

### Cara 2 — manual lewat config

Tambahkan entri ke array `plugins` di config OpenCode. Global
(`~/.config/opencode/opencode.json(c)`) berlaku untuk semua proyek;
proyek (`opencode.json(c)` atau `.opencode/opencode.json(c)` di root
proyek) hanya berlaku di proyek itu dan mengalahkan global.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/absolut/ke/folder/builder",
      "options": { "autoStart": true }
    }
  ]
}
```

Catatan:

- Path harus **absolut** — JSON tidak mengenal `~`.
- Jangan daftarkan folder yang sama dua kali (mis. lewat config dan
  lewat direktori plugins): hook tool-nya akan berjalan dobel.
- Perubahan config terbaca live, tetapi plugin baru dimuat setelah
  `/reload` di TUI atau membuka sesi `opencode` baru.
- Verifikasi: `opencode plugin list` harus menampilkan baris
  `builder  local  /path/absolut/ke/folder/builder`.

### Mematikan builder di satu proyek saja

Tambahkan `"-builder"` ke array `plugins` di config yang lebih spesifik
(mis. config proyek):

```jsonc
{ "plugins": ["-builder"] }
```

## Opsi plugin

Semua opsi opsional. Nilai dengan tipe salah diabaikan dan memakai default.

| Opsi | Tipe | Default | Keterangan |
|---|---|---|---|
| `enabled` | boolean | `true` | `false` = plugin tidak mendaftar tool maupun hook sama sekali |
| `autoStart` | boolean | `true` | `false` = `builder_preview` dan screenshot hanya mengecek server yang sudah jalan, tidak pernah menjalankan dev server |
| `previewPort` | number (1–65535) | — | Port default tool preview. Urutan penentuan port: input tool → opsi ini → `server.port` di `vite.config.*` → 5173 |
| `previewTimeoutMs` | number | `15000` | Batas waktu menunggu dev server merespons setelah di-start |
| `browserPath` | string | — | Path biner Chrome/Chromium untuk `builder_screenshot` |
| `screenshotWidth` | number | `1280` | Lebar window virtual screenshot (dijepit: maks. 1600 & total maks. 1,2 MP) |
| `screenshotHeight` | number | `800` | Tinggi window virtual screenshot (dijepit: maks. 1200 & total maks. 1,2 MP) |
| `screenshotTimeoutMs` | number | `30000` | Batas waktu satu pengambilan screenshot |
| `buildTimeoutMs` | number | `600000` | Batas waktu `builder_build_web` dan `builder_build_apk` (build APK bisa lama) |
| `autoHide` | boolean | `true` | Sembunyikan grup build/audit/clean/tui/bench dari request model sampai niatnya terdeteksi (tool inti tetap selalu tampil). `false` = tampilkan semua selalu. |
| `forceOn` | boolean | `false` | `true` = semua grup selalu tampil (mengalahkan `autoHide`) |

Contoh lengkap:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/kamu/builder",
      "options": {
        "enabled": true,
        "autoStart": true,
        "previewPort": 5173,
        "previewTimeoutMs": 15000,
        "browserPath": "/usr/bin/chromium",
        "lightpandaPath": "/root/.local/bin/lightpanda",
        "screenshotWidth": 1280,
        "screenshotHeight": 800,
        "screenshotTimeoutMs": 30000
      }
    }
  ]
}
```

## Environment variable

| Env | Keterangan |
|---|---|
| `BUILDER_BROWSER` | Path biner browser untuk screenshot (di bawah `browserPath`, di atas pencarian PATH) |
| `CHROME_PATH` | Sama seperti di atas, dicek setelah `BUILDER_BROWSER` |

## Interaksi dengan plugin/config lain

- **OTF (`opencode-token-filter`)** — tidak konflik. OTF memampatkan output
  `shell`; builder membaca error dari output shell yang sama lewat hook
  tersendiri. Keduanya bisa aktif bersamaan.
- **`tool_output` di config** — batas global output tool OpenCode
  (`tool_output.max_lines`/`max_bytes`) tetap berlaku di atas hasil tool
  builder. Karena balasan builder memang JSON kecil, batas itu praktis
  tidak pernah menyentuhnya.
- **Izin (permissions) OpenCode** — tool builder adalah tool biasa;
  aturan permission proyek berlaku seperti tool lainnya.

## Contoh prasyarat proyek UI

Proyek target cukup proyek web biasa. Yang dipakai builder dari proyek:

- `package.json` — script `dev`/`start`/`preview` untuk auto-start.
- Lockfile (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock*`) — deteksi package manager.
- `vite.config.*` — dibaca hanya untuk `server.port` (bila port input kosong).
- `node_modules/typescript` — dipakai untuk cek syntax TS/JSX bila runtime
  plugin tidak menyediakan Bun.Transpiler.
- Dev server yang jalan atas perintah apa pun — probe cukup HTTP `GET /`.
