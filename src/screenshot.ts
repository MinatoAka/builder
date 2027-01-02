import * as fs from "node:fs"
import * as path from "node:path"
import { spawn } from "node:child_process"
import { findVpandaHelper, screenshotViaVpanda } from "./vpanda.ts"

export interface ScreenshotOptions {
  url: string
  outFile: string
  width: number
  height: number
  timeoutMs: number
  browserPath?: string
  /** Path vpanda-helper (V) untuk jalur screenshot pertama; default env BUILDER_VPANDA_HELPER → PATH → ~/.local/bin. */
  helperPath?: string
  /** "light" | "dark" — diteruskan sebagai --force-prefers-color-scheme */
  colorScheme?: string
  signal?: AbortSignal
}

export const BROWSER_NOT_FOUND_ERROR =
  "browser tidak ditemukan (cari chromium/google-chrome di PATH). Install chromium, atau set opsi browserPath / env BUILDER_BROWSER"

/** Flag dasar bersama untuk semua peluncuran Chrome headless (screenshot & CDP). */
export const CHROME_BASE_ARGS = ["--headless", "--disable-gpu", "--no-sandbox", "--hide-scrollbars"]

/** Anggaran piksel screenshot: token gambar model tumbuh bersama luas
 * piksel, jadi dimensi dibatasi di satu tempat untuk semua jalur
 * (opsi config, input per panggilan, dan turunan TUI). */
export const SCREENSHOT_MAX_WIDTH = 1600
export const SCREENSHOT_MAX_HEIGHT = 1200
export const SCREENSHOT_MAX_PIXELS = 1_200_000
const SCREENSHOT_MIN_WIDTH = 240
const SCREENSHOT_MIN_HEIGHT = 200

/** Jepit dimensi ke anggaran piksel; kelebihan diskalakan proporsional. */
export function clampScreenshotSize(width: number, height: number): { width: number; height: number } {
  let w = Math.round(width)
  let h = Math.round(height)
  if (!Number.isFinite(w) || w <= 0) w = 1280
  if (!Number.isFinite(h) || h <= 0) h = 800
  w = Math.min(SCREENSHOT_MAX_WIDTH, Math.max(SCREENSHOT_MIN_WIDTH, w))
  h = Math.min(SCREENSHOT_MAX_HEIGHT, Math.max(SCREENSHOT_MIN_HEIGHT, h))
  if (w * h > SCREENSHOT_MAX_PIXELS) {
    const scale = Math.sqrt(SCREENSHOT_MAX_PIXELS / (w * h))
    w = Math.max(SCREENSHOT_MIN_WIDTH, Math.floor(w * scale))
    h = Math.max(SCREENSHOT_MIN_HEIGHT, Math.floor(h * scale))
  }
  return { width: w, height: h }
}

/** Susun argumen Chrome headless; diekspor agar bisa ditest tanpa browser. */
export function buildScreenshotArgs(opts: {
  url: string
  outFile: string
  width: number
  height: number
  colorScheme?: string
}): string[] {
  const size = clampScreenshotSize(opts.width, opts.height)
  const args = [
    ...CHROME_BASE_ARGS,
    `--window-size=${size.width},${size.height}`,
    "--virtual-time-budget=5000",
  ]
  const scheme = opts.colorScheme?.trim().toLowerCase()
  if (scheme === "light" || scheme === "dark") {
    args.push(`--force-prefers-color-scheme=${scheme}`)
  }
  args.push(`--screenshot=${opts.outFile}`, opts.url)
  return args
}

export type ScreenshotResult = { ok: true; file: string } | { ok: false; error: string }

const BROWSER_NAMES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "google-chrome-unstable",
  "chrome",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
]

const BROWSER_ABSPATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/microsoft-edge",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
]

export function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** Cari nama biner di PATH (root filesystem dipakai bersama, mis. alat Android). */
export function findExecutable(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name)
    if (isExecutable(p)) return p
  }
  return undefined
}

/**
 * True bila `p` adalah script stub transisi Ubuntu yang hanya
 * mencetak "Please install it with: snap install chromium" lalu
 * keluar 1 karena snap chromium tidak terpasang. Stub seperti itu
 * lolos cek executable biasa, sehingga findBrowser berhenti
 * padanya dan screenshot selalu gagal "browser keluar tanpa
 * menghasilkan gambar" — padahal Chromium asli bisa saja ada
 * lebih jauh di PATH (mis. launcher Termux di prefix). Bila snap
 * chromium benar-benar ada, stub itu launcher yang sah (exec ke
 * /snap/bin/chromium) dan tidak ditandai.
 */
export function isDeadSnapStub(p: string, snapPath = "/snap/bin/chromium"): boolean {
  try {
    const fd = fs.openSync(p, "r")
    const buf = Buffer.alloc(8192)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    fs.closeSync(fd)
    if (!buf.subarray(0, n).toString("utf8").includes("snap install chromium")) return false
    return !isExecutable(snapPath)
  } catch {
    return false
  }
}

function isUsableBrowser(p: string): boolean {
  return isExecutable(p) && !isDeadSnapStub(p)
}

/** Cari biner browser: opsi plugin → env → PATH → path absolut umum. */
export function findBrowser(explicit?: string): string | undefined {
  const candidates: string[] = []
  if (explicit?.trim()) candidates.push(explicit.trim())
  const envPath = process.env.BUILDER_BROWSER || process.env.CHROME_PATH
  if (envPath?.trim()) candidates.push(envPath.trim())

  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  for (const c of candidates) {
    if (c.includes("/") || c.includes(path.sep)) {
      if (isUsableBrowser(c)) return c
    } else {
      // nama telanjang: cari di PATH dan kembalikan path absolutnya,
      // supaya spawn tidak menebak-nebak dan tidak salah ambil file di CWD.
      // Sisiri semua direktori: hit pertama bisa stub mati yang harus dilewati.
      for (const dir of dirs) {
        const p = path.join(dir, c)
        if (isUsableBrowser(p)) return p
      }
    }
  }
  for (const name of BROWSER_NAMES) {
    for (const dir of dirs) {
      const p = path.join(dir, name)
      if (isUsableBrowser(p)) return p
    }
  }
  for (const p of BROWSER_ABSPATHS) {
    if (isUsableBrowser(p)) return p
  }
  return undefined
}

/**
 * Ambil screenshot. Urutan jalur (semua studio bertemu di sini):
 * vpanda-helper backend chromium (bila helper + biner Chromium
 * ada) → CLI Chromium langsung (`--screenshot`) → vpanda-helper
 * backend lightpanda sebagai jalan terakhir di medan mini.
 * Tanpa dependensi npm/browser download.
 */
export async function takeScreenshot(opts: ScreenshotOptions): Promise<ScreenshotResult> {
  try {
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true })
    // hapus hasil lama: PNG basi tidak boleh dilaporkan sebagai screenshot baru
    try {
      fs.unlinkSync(opts.outFile)
    } catch {}
  } catch (err) {
    return { ok: false, error: `tidak bisa menyiapkan folder screenshot: ${(err as Error).message}` }
  }

  const errors: string[] = []
  const helperPath = findVpandaHelper(opts.helperPath)
  const chromiumPath = findBrowser(opts.browserPath)

  if (helperPath && chromiumPath) {
    const r = await screenshotViaVpanda({
      url: opts.url,
      outFile: opts.outFile,
      width: opts.width,
      height: opts.height,
      colorScheme: opts.colorScheme,
      timeoutMs: opts.timeoutMs,
      helperPath,
      engineBinary: chromiumPath,
      backend: "chromium",
      signal: opts.signal,
    })
    if (r.ok) return r
    errors.push(`vpanda chromium: ${r.error}`)
  }

  if (chromiumPath) {
    const r = await takeScreenshotDirect(chromiumPath, opts)
    if (r.ok) return r
    errors.push(`chromium CLI: ${r.error}`)
  }

  if (helperPath) {
    const r = await screenshotViaVpanda({
      url: opts.url,
      outFile: opts.outFile,
      width: opts.width,
      height: opts.height,
      colorScheme: opts.colorScheme,
      timeoutMs: opts.timeoutMs,
      helperPath,
      backend: "lightpanda",
      signal: opts.signal,
    })
    if (r.ok) return r
    errors.push(`vpanda lightpanda: ${r.error}`)
  }

  return { ok: false, error: errors.length ? errors.join("; ") : BROWSER_NOT_FOUND_ERROR }
}

function takeScreenshotDirect(browser: string, opts: ScreenshotOptions): Promise<ScreenshotResult> {
  const args = buildScreenshotArgs(opts)

  return new Promise((resolve) => {
    let settled = false
    let stderr = ""
    const finish = (r: ScreenshotResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort)
      resolve(r)
    }
    const child = spawn(browser, args, { stdio: ["ignore", "ignore", "pipe"] })
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      finish({ ok: false, error: `browser timeout setelah ${opts.timeoutMs}ms` })
    }, opts.timeoutMs)
    timer.unref?.()
    const onAbort = () => {
      try {
        child.kill("SIGKILL")
      } catch {}
      finish({ ok: false, error: "dibatalkan" })
    }
    if (opts.signal) {
      if (opts.signal.aborted) return onAbort()
      opts.signal.addEventListener("abort", onAbort, { once: true })
    }
    child.stderr?.on("data", (d) => {
      stderr = (stderr + String(d)).slice(-2000)
    })
    child.on("error", (err) => finish({ ok: false, error: `gagal menjalankan browser: ${err.message}` }))
    child.on("close", (code) => {
      try {
        const st = fs.statSync(opts.outFile)
        if (code === 0 && st.isFile() && st.size > 0) return finish({ ok: true, file: opts.outFile })
      } catch {}
      const tail = stderr.trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300)
      finish({
        ok: false,
        error: `browser keluar tanpa menghasilkan gambar (exit ${code})${tail ? ` — ${tail}` : ""}`,
      })
    })
  })
}
