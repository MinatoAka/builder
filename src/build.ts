import * as fs from "node:fs"
import * as path from "node:path"
import { spawn } from "node:child_process"
import { findScriptCommand } from "./preview.ts"

// Eksekusi build (web & APK) + deteksi artefak hasilnya.
// Log build mentah tidak pernah diteruskan ke model — hanya ringkasan
// { code, output ekor } untuk di-parse menjadi error terstruktur.

export interface CommandRunResult {
  code: number | null
  /** ekor output gabungan stdout+stderr (untuk parseErrors) */
  output: string
  timedOut: boolean
  spawnError?: string
}

const OUTPUT_TAIL_CHARS = 32000

function killGroup(child: ReturnType<typeof spawn>, hard = false): void {
  const pid = child.pid
  try {
    if (pid) process.kill(-pid, hard ? "SIGKILL" : "SIGTERM")
    else child.kill(hard ? "SIGKILL" : "SIGTERM")
  } catch {
    try {
      child.kill(hard ? "SIGKILL" : "SIGTERM")
    } catch {
      // sudah mati
    }
  }
}

/**
 * Jalankan satu perintah build sampai selesai (detached sebagai pemimpin
 * process-group, supaya timeout/abort bisa membunuh seluruh grup:
 * package manager / gradle daemon wrapper / flutter tool).
 */
export function runCommand(opts: {
  root: string
  program: string
  args: string[]
  timeoutMs: number
  signal?: AbortSignal
}): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    let output = ""
    let settled = false
    let timedOut = false
    let spawnError: string | undefined

    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort)
      resolve({ code, output, timedOut, spawnError })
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
      resolve({ code: null, output: "", timedOut: false, spawnError: (err as Error).message })
      return
    }

    const onData = (d: unknown) => {
      output = (output + String(d)).slice(-OUTPUT_TAIL_CHARS)
    }
    child.stdout?.on("data", onData)
    child.stderr?.on("data", onData)
    child.on("error", (err) => {
      spawnError = err.message
      finish(null)
    })
    child.on("close", (code) => finish(code))

    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child, true)
      finish(null)
    }, opts.timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      killGroup(child, true)
      finish(null)
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
  })
}

export { findScriptCommand }

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

/**
 * Tentukan direktori output build web (relatif, tanpa trailing slash):
 * 1) outDir eksplisit di vite.config.*  2) konvensi framework dari deps
 * 3) kandidat yang benar-benar ada di disk  4) default "dist"
 */
export function detectWebOutDir(root: string): string {
  // 1) vite.config outDir
  try {
    for (const name of fs.readdirSync(root).filter((n) => /^vite\.config\./.test(n)).sort()) {
      try {
        const text = fs.readFileSync(path.join(root, name), "utf8")
        const m = text.match(/\boutDir\s*:\s*["'`]([^"'`]+)["'`]/)
        if (m) return toPosix(path.normalize(m[1]))
      } catch {}
    }
  } catch {}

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
    try {
      const cfg = fs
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
      return /output\s*:\s*["']export["']/.test(cfg) ? "out" : ".next"
    } catch {
      return ".next"
    }
  }

  // 3) kandidat yang ada di disk
  for (const cand of ["dist", "build", "out", ".output/public", ".output"]) {
    if (isDirectory(path.join(root, cand))) return cand
  }
  return "dist"
}

/** Total ukuran file di sebuah direktori (byte), tanpa mengikuti symlink. */
export function directorySizeBytes(root: string, relDir: string): number {
  const base = path.join(root, relDir)
  if (!isDirectory(base)) return 0
  let total = 0
  let visited = 0
  const walk = (dir: string): void => {
    if (visited > 20000) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      visited++
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!e.isSymbolicLink()) walk(abs)
      } else if (e.isFile()) {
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
 * Deteksi cara build APK: Flutter bila ada pubspec.yaml, selain itu
 * Gradle wrapper (android/gradlew lebih dulu, lalu gradlew di root).
 */
export function detectApkCommand(root: string, type: ApkType): ApkCommand | undefined {
  if (fs.existsSync(path.join(root, "pubspec.yaml"))) {
    return {
      program: "flutter",
      args: ["build", "apk", type === "release" ? "--release" : "--debug"],
      cwdRel: "",
      via: "flutter",
    }
  }
  const task = type === "release" ? "assembleRelease" : "assembleDebug"
  const candidates: { rel: string; cwdRel: string }[] = [
    { rel: "android/gradlew", cwdRel: "android" },
    { rel: "gradlew", cwdRel: "" },
  ]
  for (const c of candidates) {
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
 * Cari file APK hasil build di bawah build/: cocokkan kata debug/release
 * pada nama file bila mungkin, lalu ambil yang paling baru.
 */
export function findApk(root: string, type: ApkType): string | undefined {
  const buildDir = path.join(root, "build")
  if (!isDirectory(buildDir)) return undefined

  const found: { rel: string; mtimeMs: number }[] = []
  let visited = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || visited > 5000) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      visited++
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!e.isSymbolicLink()) walk(abs, depth + 1)
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".apk")) {
        try {
          const st = fs.statSync(abs)
          if (st.size > 0) found.push({ rel: toPosix(path.relative(root, abs)), mtimeMs: st.mtimeMs })
        } catch {}
      }
    }
  }
  walk(buildDir, 0)
  if (!found.length) return undefined

  const matching = found.filter((f) => path.basename(f.rel).toLowerCase().includes(type))
  const pool = matching.length ? matching : found
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return pool[0].rel
}
