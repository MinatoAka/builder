import * as fs from "node:fs"
import * as path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"

export interface PreviewState {
  child?: ChildProcess
  port?: number
  url?: string
  /** ring buffer output server terakhir (untuk builder_get_errors + deteksi port) */
  output: string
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
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  const onAbort = () => ctl.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    await fetch(url, { signal: ctl.signal, redirect: "manual" })
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

/** Cari `server.port` di vite.config.* — AI tidak perlu nebak port. */
export function findConfigPort(root: string): number | undefined {
  let entries: string[] = []
  try {
    entries = fs.readdirSync(root)
  } catch {
    return undefined
  }
  for (const name of entries.filter((n) => /^vite\.config\./.test(n)).sort()) {
    try {
      const text = fs.readFileSync(path.join(root, name), "utf8")
      const m = text.match(/\bport\s*:\s*(\d{2,5})/)
      if (m) return Number(m[1])
    } catch {
      // config tidak terbaca — lanjut ke kandidat berikutnya
    }
  }
  return undefined
}

export type DevCommand = { script: string; program: string; args: string[] }

export type ScriptCommand = DevCommand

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

  const has = (n: string) => fs.existsSync(path.join(root, n))
  const program = has("pnpm-lock.yaml")
    ? "pnpm"
    : has("yarn.lock")
      ? "yarn"
      : has("bun.lock") || has("bun.lockb")
        ? "bun"
        : "npm"
  return { script, program, args: ["run", script] }
}

/** Script dev/preview untuk builder_preview. */
export function findDevCommand(root: string): DevCommand | undefined {
  return findScriptCommand(root, ["dev", "start", "preview"])
}

function discoveredPort(output: string): number | undefined {
  const matches = [...output.matchAll(/(?:localhost|127\.0\.0\.1):(\d{2,5})/g)]
  if (!matches.length) return undefined
  return Number(matches[matches.length - 1][1])
}

function pushOutput(state: PreviewState, chunk: string): void {
  state.output = (state.output + chunk).slice(-8000)
}

function childAlive(state: PreviewState): boolean {
  return !!state.child && state.child.exitCode === null && !state.child.killed
}

/** Matikan server preview yang di-start plugin ini (dipanggil saat plugin unload). */
export function stopPreview(state: PreviewState): void {
  if (state.child && childAlive(state)) {
    const pid = state.child.pid
    try {
      // child di-spawn detached sebagai leader process-group: bunuh satu grup
      // (package manager + server di bawahnya) sekaligus, bukan cuma npm-nya.
      if (pid) process.kill(-pid, "SIGTERM")
      else state.child.kill("SIGTERM")
    } catch {
      try {
        state.child.kill("SIGTERM")
      } catch {
        // sudah mati — abaikan
      }
    }
  }
  state.child = undefined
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

  if (await probe(baseUrl, 900, signal)) {
    state.port = port
    state.url = baseUrl
    return { ok: true, url: baseUrl, running: true, started: false }
  }

  if (!autoStart) return { ok: true, url: baseUrl, running: false, started: false }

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
  if (!childAlive(state)) {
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
    if (found && found !== port) {
      if (await probe(`http://127.0.0.1:${found}/`, 700, signal)) {
        state.port = found
        state.url = `http://127.0.0.1:${found}/`
        return { ok: true, url: state.url, running: true, started: startedChild }
      }
    }
    if (state.child && state.child.exitCode !== null) break
    await sleep(250)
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
