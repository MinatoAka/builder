import * as fs from "node:fs"
import * as path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { childAlive, killProcessGroup } from "./process.ts"
import { fetchWithTimeout } from "./http.ts"
import { VITE_CONFIG_FILES } from "./viteconfig.ts"
// konstanta config Vite tinggal di viteconfig.ts (loader plugin + cache modul)

export interface PreviewState {
  child?: ChildProcess
  port?: number
  url?: string
  /** ring buffer output server terakhir (untuk builder_get_errors + deteksi port) */
  output: string
  /** jumlah char output yang sudah diparse get_errors (kurson anti-duplikat) */
  outputConsumed?: number
  script?: string
}

export interface EnsureOptions {
  root: string
  port?: number
  timeoutMs: number
  autoStart: boolean
  state: PreviewState
  signal?: AbortSignal
}

export interface EnsureResult {
  ok: boolean
  url: string
  running: boolean
  started?: boolean
  error?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** true bila ada server HTTP yang menjawab di URL itu (status apa pun). */
export async function probe(url: string, timeoutMs = 900, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  try {
    await fetchWithTimeout(url, timeoutMs, { redirect: "manual", signal })
    return true
  } catch {
    return false
  }
}

function validPort(token: string): number | undefined {
  const n = Number(token)
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined
}

/** Cari `server.port` di blok server vite.config.* — AI tidak perlu nebak port. */
export function findConfigPort(root: string): number | undefined {
  for (const name of VITE_CONFIG_FILES) {
    let text: string
    try {
      text = fs.readFileSync(path.join(root, name), "utf8")
    } catch {
      continue
    }
    // buang komentar agar "port:" di komentar tidak ikut terbaca
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
    const serverAt = stripped.search(/\bserver\s*:\s*\{/)
    if (serverAt < 0) continue
    const openBrace = stripped.indexOf("{", serverAt)
    let depth = 0
    let end = -1
    for (let i = openBrace; i < stripped.length; i++) {
      if (stripped[i] === "{") depth++
      else if (stripped[i] === "}") {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    const block = end > openBrace ? stripped.slice(openBrace, end) : stripped.slice(openBrace)
    const m = block.match(/\bport\s*:\s*(\d{1,5})(?!\d)/)
    if (m) {
      const port = validPort(m[1])
      if (port !== undefined) return port
    }
  }
  return undefined
}

export type DevCommand = { script: string; program: string; args: string[] }

/** Deteksi package manager dari lockfile (dipakai preview, build, dan audit deps). */
export function detectPackageManager(root: string): string {
  const has = (n: string) => fs.existsSync(path.join(root, n))
  return has("pnpm-lock.yaml")
    ? "pnpm"
    : has("yarn.lock")
      ? "yarn"
      : has("bun.lock") || has("bun.lockb")
        ? "bun"
        : "npm"
}

/**
 * Deteksi package manager (lockfile) + script pertama yang ada dari
 * daftar kandidat di package.json (dipakai preview dan build_web).
 */
export function findScriptCommand(root: string, candidates: string[]): DevCommand | undefined {
  let pkg: any
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  } catch {
    return undefined
  }
  const scripts = pkg?.scripts ?? {}
  const script = candidates.find((s) => typeof scripts[s] === "string" && scripts[s].trim())
  if (!script) return undefined

  return { script, program: detectPackageManager(root), args: ["run", script] }
}

/** Script dev/preview untuk builder_preview. */
export function findDevCommand(root: string): DevCommand | undefined {
  return findScriptCommand(root, ["dev", "start", "preview"])
}

function discoveredPort(output: string): number | undefined {
  let found: number | undefined
  for (const m of output.matchAll(/(?:localhost|127\.0\.0\.1):(\d{1,5})(?!\d)/g)) {
    const p = validPort(m[1])
    if (p !== undefined) found = p
  }
  return found
}

function pushOutput(state: PreviewState, chunk: string): void {
  state.output = (state.output + chunk).slice(-8000)
}

function previewChildAlive(state: PreviewState): boolean {
  return childAlive(state.child)
}

/**
 * Matikan server preview yang di-start plugin ini (dipanggil saat plugin
 * unload dan oleh builder_clean). SIGTERM ke seluruh process-group,
 * eskalasi SIGKILL bila masih hidup, lalu state dibersihkan.
 */
export function stopPreview(state: PreviewState): void {
  const child = state.child
  if (child && childAlive(child)) {
    killProcessGroup(child)
    const timer = setTimeout(() => {
      if (childAlive(child)) killProcessGroup(child, true)
    }, 2000)
    timer.unref?.()
  }
  state.child = undefined
  state.port = undefined
  state.url = undefined
  state.script = undefined
  state.output = ""
  state.outputConsumed = 0
}

/**
 * Pastikan preview jalan: probe dulu; bila mati dan autoStart aktif,
 * jalankan script dev di background lalu tunggu sampai merespons
 * (termasuk port berbeda dari yang diminta bila vite menggesernya).
 */
export async function ensurePreview(opts: EnsureOptions): Promise<EnsureResult> {
  const { root, timeoutMs, autoStart, state, signal } = opts
  const port = opts.port ?? findConfigPort(root) ?? 5173
  const baseUrl = `http://127.0.0.1:${port}/`

  if (signal?.aborted) {
    return { ok: false, url: baseUrl, running: false, started: false, error: "dibatalkan" }
  }

  if (await probe(baseUrl, 900, signal)) {
    state.port = port
    state.url = baseUrl
    return { ok: true, url: baseUrl, running: true, started: false }
  }

  if (!autoStart) {
    return {
      ok: false,
      url: baseUrl,
      running: false,
      started: false,
      error: "preview tidak jalan dan autoStart nonaktif",
    }
  }

  const cmd = findDevCommand(root)
  if (!cmd) {
    return {
      ok: false,
      url: baseUrl,
      running: false,
      started: false,
      error: "server tidak jalan dan tidak ada script dev/start/preview di package.json untuk di-start",
    }
  }

  let startedChild = false
  if (!previewChildAlive(state)) {
    try {
      const child = spawn(cmd.program, cmd.args, {
        cwd: root,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, BROWSER: "none" },
      })
      state.child = child
      state.script = cmd.script
      state.output = ""
      state.outputConsumed = 0
      startedChild = true
      const onData = (d: any) => pushOutput(state, String(d))
      child.stdout?.on("data", onData)
      child.stderr?.on("data", onData)
      child.on("error", (err) => pushOutput(state, `\n[builder] gagal menjalankan ${cmd.program}: ${err.message}\n`))
    } catch (err) {
      return { ok: false, url: baseUrl, running: false, started: false, error: `gagal start server: ${(err as Error).message}` }
    }
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) break
    const found = discoveredPort(state.output)
    if (found && found !== state.port) {
      state.port = found
      state.url = `http://127.0.0.1:${found}/`
    }
    const url = state.url && state.port !== port ? state.url : baseUrl
    if (await probe(url, 700, signal)) {
      if (!state.url) state.url = url
      return { ok: true, url: state.url, running: true, started: startedChild }
    }
    if (state.child && !childAlive(state.child)) break
    await sleep(250)
  }

  if (signal?.aborted) {
    return { ok: false, url: state.url ?? baseUrl, running: false, started: startedChild, error: "dibatalkan" }
  }
  const tail = state.output.trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300)
  return {
    ok: false,
    url: state.url ?? baseUrl,
    running: false,
    started: startedChild,
    error: `server tidak merespons dalam ${timeoutMs}ms${tail ? ` — output terakhir: ${tail}` : ""}`,
  }
}
