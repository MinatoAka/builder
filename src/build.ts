import * as fs from "node:fs"
import * as path from "node:path"
import { spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { killProcessGroup } from "./process.ts"
import { isInsidePath, toPosixPath } from "./paths.ts"
import { VITE_CONFIG_FILES } from "./viteconfig.ts"
// daftar file config Vite tinggal di viteconfig.ts

// Eksekusi build (web & APK) + deteksi artefak hasilnya.
// Log build mentah tidak pernah diteruskan ke model — hanya ringkasan
// error terstruktur hasil parseErrors di pemanggil.

export interface CommandRunResult {
  code: number | null
  /** head+tail output gabungan stdout+stderr (untuk parseErrors) */
  output: string
  timedOut: boolean
  aborted: boolean
  spawnError?: string
}

export interface BenchSample {
  benchmark: string
  iterations: number
  ns_per_op: number
  bytes_per_op?: number
  allocs_per_op?: number
}

export interface BenchAggregate {
  benchmark: string
  samples: number
  /** Median ns/op (juga diekspos sebagai ns_per_op untuk kompatibilitas). */
  ns_per_op: number
  median_ns_per_op: number
  min_ns_per_op: number
  mean_ns_per_op: number
  /** Koefisien variasi ns/op (std populasi / mean, sesudah outlier dibuang); noisy bila > 0.30. */
  cv: number
  noisy: boolean
  /** Sampel ns/op yang dibuang sebagai outlier (modified z-score MAD > 3.5) dari mean/CV. */
  outliers_excluded: number
  bytes_per_op?: number
  allocs_per_op?: number
}

/** Parse baris benchmark `go test -bench` ("Name-8  1234  56.7 ns/op ..."). */
export function parseBenchmarkOutput(output: string): BenchSample[] {
  const rows: BenchSample[] = []
  for (const line of output.split("\n")) {
    const m = line.match(/^(\S+?)(?:-\d+)?\s+(\d+)\s+([\d.]+)\s+ns\/op(?:\s+([\d.]+)\s+B\/op)?(?:\s+(\d+)\s+allocs\/op)?/)
    if (!m) continue
    rows.push({
      benchmark: m[1],
      iterations: Number(m[2]),
      ns_per_op: Number(m[3]),
      ...(m[4] !== undefined ? { bytes_per_op: Number(m[4]) } : {}),
      ...(m[5] !== undefined ? { allocs_per_op: Number(m[5]) } : {}),
    })
  }
  return rows
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Buang outlier dengan modified z-score berbasis MAD (ambang 3.5,
 * cara hyperfine) — lonjakan interferensi sesaat tidak boleh
 * mengotori mean/CV. Guard: sampel <4 atau MAD=0 tidak dibuang,
 * dan hasil bersih tidak boleh menyusut di bawah separuh sampel.
 */
export function cleanOutliers(values: number[]): { clean: number[]; excluded: number } {
  if (values.length < 4) return { clean: [...values], excluded: 0 }
  const med = medianOf(values)
  const mad = medianOf(values.map((v) => Math.abs(v - med)))
  if (!mad) return { clean: [...values], excluded: 0 }
  const clean = values.filter((v) => Math.abs((0.6745 * (v - med)) / mad) <= 3.5)
  if (clean.length < 2 || clean.length < Math.ceil(values.length / 2)) {
    return { clean: [...values], excluded: 0 }
  }
  return { clean, excluded: values.length - clean.length }
}

export interface CmdTimeSummary {
  runs: number
  outliers_excluded: number
  mean_ms: number
  median_ms: number
  min_ms: number
  max_ms: number
  stddev_ms: number
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/** Ringkasan statistik waktu perintah (ms) sesudah outlier dibuang. */
export function summarizeTimes(values: number[]): CmdTimeSummary {
  const { clean, excluded } = cleanOutliers(values)
  const mean = clean.reduce((a, b) => a + b, 0) / clean.length
  const variance = clean.reduce((a, b) => a + (b - mean) ** 2, 0) / clean.length
  return {
    runs: values.length,
    outliers_excluded: excluded,
    mean_ms: round3(mean),
    median_ms: round3(medianOf(clean)),
    min_ms: round3(Math.min(...clean)),
    max_ms: round3(Math.max(...clean)),
    stddev_ms: round3(Math.sqrt(variance)),
  }
}

/**
 * Agregasi sampel bench per benchmark: median/min/mean ns/op + CV.
 * Outlier ns/op (modified z-score MAD) dibuang dari mean/CV dan
 * dilaporkan sebagai outliers_excluded; median/min tetap atas semua sampel.
 * ns/op di Termux/device sibuk sangat berisik antar-run — median dari
 * >=5 sampel dan flag noisy (CV > 30%) jauh lebih bisa dipegang, dan
 * B/op + allocs/op (deterministik) tetap tersedia sebagai metrik utama.
 */
export function aggregateBenchmarks(samples: BenchSample[]): BenchAggregate[] {
  const groups = new Map<string, BenchSample[]>()
  for (const s of samples) {
    if (!groups.has(s.benchmark)) groups.set(s.benchmark, [])
    groups.get(s.benchmark)!.push(s)
  }
  const out: BenchAggregate[] = []
  for (const [benchmark, group] of groups) {
    const nsValues = group.map((g) => g.ns_per_op)
    // Median/min tetap atas semua sampel (robust apa adanya);
    // mean/CV dihitung dari sampel bersih sesudah outlier dibuang.
    const cleaned = cleanOutliers(nsValues)
    const basis = cleaned.clean
    const mean = basis.reduce((a, b) => a + b, 0) / basis.length
    const variance = basis.reduce((a, b) => a + (b - mean) ** 2, 0) / basis.length
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0
    const bytes = group.flatMap((g) => (g.bytes_per_op !== undefined ? [g.bytes_per_op] : []))
    const allocs = group.flatMap((g) => (g.allocs_per_op !== undefined ? [g.allocs_per_op] : []))
    const median = medianOf(nsValues)
    out.push({
      benchmark,
      samples: group.length,
      ns_per_op: median,
      median_ns_per_op: median,
      min_ns_per_op: Math.min(...nsValues),
      mean_ns_per_op: mean,
      cv: Math.round(cv * 1000) / 1000,
      noisy: cv > 0.3,
      outliers_excluded: cleaned.excluded,
      ...(bytes.length ? { bytes_per_op: medianOf(bytes) } : {}),
      ...(allocs.length ? { allocs_per_op: medianOf(allocs) } : {}),
    })
  }
  return out.sort((a, b) => a.median_ns_per_op - b.median_ns_per_op)
}

/**
 * Jalankan argv (tanpa shell) sebanyak warmup + runs kali dan kembalikan
 * durasi tiap run terukur dalam ms. Warmup dibuang dari hasil.
 * `prepare` (argv juga) dijalankan tanpa timing sebelum setiap
 * eksekusi. Kegagalan run mana pun menggugurkan seluruh pengukuran —
 * angka parsial dari perintah yang gagal lebih menyesatkan daripada
 * tidak ada angka sama sekali.
 */
export async function timeCommandRuns(opts: {
  root: string
  argv: string[]
  runs: number
  warmup: number
  prepare?: string[]
  timeoutMs: number
  signal?: AbortSignal
}): Promise<{ times: number[] } | { error: string }> {
  const times: number[] = []
  const total = opts.warmup + opts.runs
  for (let i = 0; i < total; i++) {
    const warm = i < opts.warmup
    const label = warm ? `warmup ke-${i + 1}` : `run ke-${i - opts.warmup + 1}`
    if (opts.prepare?.length) {
      const prep = await runCommand({
        root: opts.root,
        program: opts.prepare[0],
        args: opts.prepare.slice(1),
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        maxOutputChars: 4096,
      })
      if (prep.spawnError || prep.timedOut || prep.aborted || prep.code !== 0) {
        return { error: `prepare gagal sebelum ${label}: exit ${prep.code}${prep.spawnError ? ` (${prep.spawnError})` : ""}` }
      }
    }
    const t0 = performance.now()
    const run = await runCommand({
      root: opts.root,
      program: opts.argv[0],
      args: opts.argv.slice(1),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      maxOutputChars: 4096,
    })
    const dt = performance.now() - t0
    if (run.spawnError) return { error: `${label} gagal spawn: ${run.spawnError}` }
    if (run.timedOut) return { error: `${label} timeout (${opts.timeoutMs}ms)` }
    if (run.aborted) return { error: `${label} dibatalkan` }
    if (run.code !== 0) return { error: `${label} gagal (exit ${run.code}): ${run.output.trim().slice(-200)}` }
    if (!warm) times.push(dt)
  }
  return { times }
}

const DEFAULT_OUTPUT_CHARS = 32000
const HEAD_CHARS = 8000

/**
 * Jalankan satu perintah sampai selesai. Spawn detached sebagai pemimpin
 * process-group; penyelesaian menunggu event `exit` si pemimpin (dengan
 * grace singkat untuk drain pipe), bukan `close` — grandchild yang
 * mewarisi stdout tidak bisa menggantung build sampai timeout.
 * Timeout/abort: SIGTERM grup → grace → SIGKILL, dan promise baru
 * resolve setelah proses diketahui mati (atau batas keras terakhir).
 */
export function runCommand(opts: {
  root: string
  program: string
  args: string[]
  timeoutMs: number
  signal?: AbortSignal
  maxOutputChars?: number
}): Promise<CommandRunResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({ code: null, output: "", timedOut: false, aborted: true })
  }
  const cap = Math.max(1024, opts.maxOutputChars ?? DEFAULT_OUTPUT_CHARS)
  const headMax = Math.min(HEAD_CHARS, cap)

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let spawnError: string | undefined
    let head = ""
    let tail = ""
    let total = 0
    const decStdout = new StringDecoder("utf8")
    const decStderr = new StringDecoder("utf8")

    let timer: ReturnType<typeof setTimeout> | undefined
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let hardTimer: ReturnType<typeof setTimeout> | undefined

    const append = (s: string) => {
      if (!s) return
      total += s.length
      if (head.length < headMax) head = (head + s).slice(0, headMax)
      tail = (tail + s).slice(-cap)
    }
    const combined = (): string => {
      if (total <= cap) return tail
      const marker = "\n…[output terpotong]…\n"
      const keep = Math.max(0, cap - head.length - marker.length)
      return head + marker + tail.slice(-keep)
    }
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      for (const t of [timer, drainTimer, killTimer, hardTimer]) if (t) clearTimeout(t)
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort)
      append(decStdout.end())
      append(decStderr.end())
      resolve({ code, output: combined(), timedOut, aborted, spawnError })
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(opts.program, opts.args, {
        cwd: opts.root,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, BROWSER: "none" },
      })
    } catch (err) {
      resolve({ code: null, output: "", timedOut: false, aborted: false, spawnError: (err as Error).message })
      return
    }

    child.stdout?.on("data", (d: Buffer) => append(decStdout.write(d)))
    child.stderr?.on("data", (d: Buffer) => append(decStderr.write(d)))
    child.on("error", (err) => {
      spawnError = err.message
      finish(null)
    })

    let exitCode: number | null = null
    let exited = false
    child.on("exit", (code) => {
      exited = true
      exitCode = code
      // beri pipe waktu drain singkat, lalu paksa tutup agar grandchild
      // yang mewarisi stdout tidak menggantung penyelesaian
      drainTimer = setTimeout(() => {
        try {
          child.stdout?.destroy()
          child.stderr?.destroy()
        } catch {}
        finish(exitCode)
      }, 300)
      drainTimer.unref?.()
    })
    child.on("close", (code) => finish(exited ? exitCode : code))

    const terminate = (kind: "timeout" | "abort") => {
      if (settled || timedOut || aborted) return
      if (kind === "timeout") timedOut = true
      else aborted = true
      killProcessGroup(child)
      killTimer = setTimeout(() => {
        killProcessGroup(child, true)
        hardTimer = setTimeout(() => {
          try {
            child.stdout?.destroy()
            child.stderr?.destroy()
          } catch {}
          finish(null)
        }, 2000)
        hardTimer.unref?.()
      }, 1500)
      killTimer.unref?.()
    }

    timer = setTimeout(() => terminate("timeout"), opts.timeoutMs)
    timer.unref?.()

    const onAbort = () => terminate("abort")
    if (opts.signal) {
      if (opts.signal.aborted) terminate("abort")
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
  })
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

export const WEB_OUT_CANDIDATES = ["dist", "build", "out", ".output/public", ".output"]

/** Normalisasi nama direktori relatif; tolak absolut/lolos keluar proyek. */
function saneRelDir(value: string): string | undefined {
  const raw = value.trim()
  if (!raw || path.isAbsolute(raw)) return undefined
  const norm = toPosixPath(path.normalize(raw))
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) return undefined
  return norm
}

/**
 * Tentukan direktori output build web (relatif, tanpa trailing slash):
 * 1) outDir eksplisit di vite.config.*  2) distDir/output Next  3) konvensi
 * framework dari deps  4) kandidat yang ada di disk  5) default "dist"
 */
export function detectWebOutDir(root: string): string {
  // 1) vite.config outDir
  for (const name of VITE_CONFIG_FILES) {
    try {
      const text = fs.readFileSync(path.join(root, name), "utf8")
      const m = text.match(/\boutDir\s*:\s*["'`]([^"'`]+)["'`]/)
      if (m) {
        const sane = saneRelDir(m[1])
        if (sane) return sane
      }
    } catch {}
  }

  // 2) deps framework
  let deps: Record<string, string> = {}
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  } catch {}
  if (deps["vite"] || deps["@vitejs/plugin-react"] || deps["@vitejs/plugin-vue"]) return "dist"
  if (deps["react-scripts"]) return "build"
  if (deps["@angular/core"]) return "dist"
  if (deps["nuxt"]) return ".output/public"
  if (deps["next"]) {
    let cfg = ""
    try {
      cfg = fs
        .readdirSync(root)
        .filter((n) => /^next\.config\./.test(n))
        .map((n) => {
          try {
            return fs.readFileSync(path.join(root, n), "utf8")
          } catch {
            return ""
          }
        })
        .join("\n")
    } catch {}
    const distDir = cfg.match(/\bdistDir\s*:\s*["'`]([^"'`]+)["'`]/)
    if (distDir) {
      const sane = saneRelDir(distDir[1])
      if (sane) return sane
    }
    return /output\s*:\s*["']export["']/.test(cfg) ? "out" : ".next"
  }

  // 3) kandidat yang ada di disk
  for (const cand of WEB_OUT_CANDIDATES) {
    if (isDirectory(path.join(root, cand))) return cand
  }
  return "dist"
}

/**
 * Pilih direktori output yang benar-benar ada setelah build, dari
 * detected + kandidat — yang paling baru dimodifikasi (agar output basi
 * tidak dilaporkan). undefined bila tidak ada satu pun.
 */
export function pickExistingOutDir(root: string, detected: string): string | undefined {
  const candidates = [...new Set([detected, ...WEB_OUT_CANDIDATES])]
  let best: { rel: string; mtimeMs: number } | undefined
  for (const rel of candidates) {
    const sane = saneRelDir(rel)
    if (!sane) continue
    try {
      const st = fs.statSync(path.join(root, sane))
      if (!st.isDirectory()) continue
      if (!best || st.mtimeMs > best.mtimeMs) best = { rel: sane, mtimeMs: st.mtimeMs }
    } catch {}
  }
  return best?.rel
}

/** Total ukuran file di sebuah direktori (byte), tanpa mengikuti symlink. */
export function directorySizeBytes(root: string, relDir: string): number {
  const rootAbs = path.resolve(root)
  const base = path.resolve(rootAbs, relDir)
  if (base !== rootAbs && !isInsidePath(rootAbs, base)) return 0
  if (!isDirectory(base)) return 0
  let total = 0
  let visited = 0
  let stop = false
  const walk = (dir: string): void => {
    if (stop) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (stop) return
      visited++
      if (visited > 20000) {
        stop = true
        return
      }
      const abs = path.join(dir, e.name)
      // Dirent symlink-tidak-pernah isDirectory/isFile, jadi symlink dilewati alami
      if (e.isDirectory()) walk(abs)
      else if (e.isFile()) {
        try {
          total += fs.statSync(abs).size
        } catch {}
      }
    }
  }
  walk(base)
  return total
}

export type ApkType = "debug" | "release"

export interface ApkCommand {
  program: string
  args: string[]
  /** direktori kerja relatif terhadap root proyek ("" = root) */
  cwdRel: string
  via: "flutter" | "gradle"
}

/**
 * Deteksi cara build APK: Flutter bila pubspec.yaml adalah proyek Flutter
 * (ada seksi flutter:, atau tidak ada gradlew sama sekali), selain itu
 * Gradle wrapper (android/gradlew lebih dulu, lalu gradlew di root).
 */
export function detectApkCommand(root: string, type: ApkType): ApkCommand | undefined {
  const pubspecPath = path.join(root, "pubspec.yaml")
  const gradleCandidates: { rel: string; cwdRel: string }[] = [
    { rel: "android/gradlew", cwdRel: "android" },
    { rel: "gradlew", cwdRel: "" },
  ]
  const hasGradle = gradleCandidates.some((c) => fs.existsSync(path.join(root, c.rel)))
  if (fs.existsSync(pubspecPath)) {
    let text = ""
    try {
      text = fs.readFileSync(pubspecPath, "utf8")
    } catch {}
    if (/^flutter\s*:/m.test(text) || !hasGradle) {
      return {
        program: "flutter",
        args: ["build", "apk", type === "release" ? "--release" : "--debug"],
        cwdRel: "",
        via: "flutter",
      }
    }
  }
  const task = type === "release" ? "assembleRelease" : "assembleDebug"
  for (const c of gradleCandidates) {
    const abs = path.join(root, c.rel)
    if (!fs.existsSync(abs)) continue
    let executable = false
    try {
      fs.accessSync(abs, fs.constants.X_OK)
      executable = true
    } catch {}
    return executable
      ? { program: `./${path.basename(c.rel)}`, args: [task], cwdRel: c.cwdRel, via: "gradle" }
      : { program: "sh", args: [path.basename(c.rel), task], cwdRel: c.cwdRel, via: "gradle" }
  }
  return undefined
}

/**
 * Cari file APK hasil build. Folder pencarian mengikuti cara build-nya:
 * Flutter → <root>/build; Gradle → <root>/<cwdRel>/app/build/outputs
 * (layout standar android/app/build/...) dengan fallback <root>/build.
 * Pemilihan varian: segmen path debug/release dulu, nama file kedua,
 * lalu mtime terbaru.
 */
export function findApk(root: string, type: ApkType, cmd?: ApkCommand): string | undefined {
  const roots: string[] = []
  const addRoot = (abs: string) => {
    if (!roots.includes(abs)) roots.push(abs)
  }
  if (cmd?.via === "gradle") {
    addRoot(path.join(root, cmd.cwdRel, "app/build/outputs"))
    addRoot(path.join(root, cmd.cwdRel, "app/build"))
    addRoot(path.join(root, cmd.cwdRel, "build"))
    addRoot(path.join(root, "build"))
  } else {
    addRoot(path.join(root, "build"))
    addRoot(path.join(root, "android/app/build"))
  }

  const found: { rel: string; mtimeMs: number }[] = []
  let visited = 0
  let stop = false
  const walk = (dir: string, depth: number): void => {
    if (stop || depth > 8) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (stop) return
      visited++
      if (visited > 5000) {
        stop = true
        return
      }
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) walk(abs, depth + 1)
      else if (e.isFile() && e.name.toLowerCase().endsWith(".apk")) {
        try {
          const st = fs.statSync(abs)
          if (st.size > 0) found.push({ rel: toPosixPath(path.relative(root, abs)), mtimeMs: st.mtimeMs })
        } catch {}
      }
    }
  }
  for (const r of roots) {
    if (isDirectory(r)) walk(r, 0)
  }
  if (!found.length) return undefined

  const bySegment = found.filter((f) => f.rel.split("/").some((seg) => seg.toLowerCase() === type))
  const byName = found.filter((f) => path.basename(f.rel).toLowerCase().includes(type))
  const pool = bySegment.length ? bySegment : byName.length ? byName : found
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return pool[0].rel
}
