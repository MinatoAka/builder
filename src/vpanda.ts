import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { findExecutable, isExecutable } from "./screenshot.ts"
import { killProcessGroup } from "./process.ts"

// Klien stdio JSON helper v-panda (github.com/MinatoAka/v-panda):
// binary V yang mengekspos fasad Puppeteer-style di atas engine
// Lightpanda (default) atau Chromium lewat CDP. Protokolnya satu
// JSON per baris di stdin/stdout:
//
//   {"id":1,"op":"launch","backend":"lightpanda"}
//   {"id":2,"op":"new_page"}                     -> {"result":{"page":1}}
//   {"id":3,"op":"goto","page":1,"url":"..."}
//   {"id":4,"op":"evaluate_any","page":1,"expr":"..."}
//   {"id":5,"op":"close"}
//
// Success: {"id":N,"ok":true,"result":...}; gagal: {"id":N,"ok":false,
// "error":"..."}. Helper dipakai kondisional: hanya bila binernya
// ditemukan; gagal di tengah jalan dilaporkan sebagai error
// terstruktur agar pemanggil bisa fallback ke jalur lama
// (runInLightpanda di cdp.ts / CLI screenshot langsung) — perilaku
// lama tidak berubah bila helper absen/rusak.

export const VPANDA_HELPER_NOT_FOUND_ERROR =
  "vpanda-helper tidak ditemukan (cari di PATH/~/.local/bin). Install helper v-panda, atau set opsi vpandaHelperPath / env BUILDER_VPANDA_HELPER"

/** Cari biner vpanda-helper: opsi eksplisit → env BUILDER_VPANDA_HELPER → PATH → ~/.local/bin → path absolut umum. */
export function findVpandaHelper(explicit?: string): string | undefined {
  const candidates: string[] = []
  if (explicit?.trim()) candidates.push(explicit.trim())
  const envPath = process.env.BUILDER_VPANDA_HELPER
  if (envPath?.trim()) candidates.push(envPath.trim())
  for (const c of candidates) {
    if (c.includes("/") || c.includes(path.sep)) {
      if (isExecutable(c)) return c
    } else {
      const found = findExecutable(c)
      if (found) return found
    }
  }
  const fromPath = findExecutable("vpanda-helper")
  if (fromPath) return fromPath
  // Instalasi helper (scripts/install-helper.sh di repo v-panda)
  // menaruh biner di ~/.local/bin, yang di banyak mesin (mis.
  // Termux) tidak masuk PATH sesi plugin.
  const homeBin = path.join(os.homedir(), ".local", "bin", "vpanda-helper")
  if (fs.existsSync(homeBin) && isExecutable(homeBin)) return homeBin
  for (const p of ["/usr/local/bin/vpanda-helper", "/usr/bin/vpanda-helper"]) {
    if (isExecutable(p)) return p
  }
  return undefined
}

export interface VpandaRenderedPage {
  title: string
  url: string
  html: string
  text: string
}

export type VpandaFetchResult =
  | { ok: true; value: VpandaRenderedPage }
  | { ok: false; error: string }

export interface VpandaFetchOptions {
  url: string
  /** Batas total seluruh sesi helper (ms), termasuk launch+goto+wait+evaluate. */
  timeoutMs: number
  /** Path vpanda-helper (hasil findVpandaHelper, sudah tervalidasi ada). */
  helperPath: string
  /** Biner engine yang diteruskan ke op launch (`binary`) bila diketahui. */
  engineBinary?: string
  /** Backend helper: "lightpanda" (default), "chromium" bila binernya ada, atau "auto" (resolusi v-panda: Lightpanda bila ada, Chromium berikutnya). */
  backend?: "lightpanda" | "chromium" | "auto"
  signal?: AbortSignal
  /** Expression JS yang dievaluasi sesudah navigasi (hasilnya objek halaman). */
  expression: string
  /** Expression JS opsional yang ditunggu truthy sebelum expression utama. */
  waitForFunction?: string
}

export interface VpandaScreenshotOptions {
  url: string
  outFile: string
  width: number
  height: number
  colorScheme?: string
  timeoutMs: number
  helperPath: string
  engineBinary?: string
  backend?: "lightpanda" | "chromium" | "auto"
  signal?: AbortSignal
}

export type VpandaScreenshotResult =
  | { ok: true; file: string }
  | { ok: false; error: string }

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : ""
}

/**
 * Satu sesi vpanda-helper: spawn, demux respons berdasarkan id,
 * timeout total, abort, dan shutdown deterministik (op close
 * best-effort, lalu stdin ditutup dan grup proses dibunuh bila
 * masih hidup). Dipakai bersama jalur fetch dan screenshot.
 */
class VpandaSession {
  private readonly child: ChildProcess
  private readonly timeoutMs: number
  private readonly signal?: AbortSignal
  private readonly deadline: number
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 0
  private buffer = ""
  private readonly decoder = new StringDecoder("utf8")
  private readonly stderrDecoder = new StringDecoder("utf8")
  private stderrTail = ""
  private readonly onAbort = () => {
    for (const [, p] of this.pending) p.reject(new Error("vpanda: dibatalkan pemanggil"))
    this.pending.clear()
  }

  constructor(child: ChildProcess, timeoutMs: number, signal?: AbortSignal) {
    this.child = child
    this.timeoutMs = timeoutMs
    this.signal = signal
    this.deadline = Date.now() + Math.max(1, Math.round(timeoutMs) || 30000)
    child.on("error", (err) => {
      for (const [, p] of this.pending) p.reject(err)
      this.pending.clear()
    })
    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk))
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + this.stderrDecoder.write(chunk)).slice(-4000)
    })
    signal?.addEventListener("abort", this.onAbort, { once: true })
  }

  private onStdout(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk)
    let idx: number
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const rec = asRecord(msg)
      const id = typeof rec.id === "number" ? rec.id : -1
      const p = this.pending.get(id)
      if (!p) continue
      this.pending.delete(id)
      if (rec.ok === true) {
        p.resolve(rec.result)
      } else {
        p.reject(new Error(typeof rec.error === "string" && rec.error ? rec.error : "vpanda-helper menolak request"))
      }
    }
  }

  remaining(): number {
    return this.deadline - Date.now()
  }

  withStderr(msg: string): string {
    return this.stderrTail.trim() ? `${msg} [vpanda-helper stderr: ${this.stderrTail.trim().slice(-500)}]` : msg
  }

  async request(payload: Record<string, unknown>): Promise<unknown> {
    if (this.signal?.aborted) throw new Error("vpanda: dibatalkan sebelum mulai")
    if (this.remaining() <= 0) throw new Error(`timeout ${Math.round(this.timeoutMs)}ms di vpanda-helper sebelum op ${String(payload.op)}`)
    const id = ++this.nextId
    const result = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    const timer = setTimeout(() => {
      const p = this.pending.get(id)
      if (p) {
        this.pending.delete(id)
        p.reject(new Error(`timeout menunggu respons vpanda-helper op ${String(payload.op)}`))
      }
    }, Math.max(1, this.remaining()))
    try {
      this.child.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`)
      return await result
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Versi protokol helper (v-panda ≥0.9.0, protocol v1). Helper
   * lama menjawab "unknown op: ping" — itu diterima sebagai
   * protokol legacy 0 agar helper terpasang lama tetap bekerja
   * fail-open; protokol asing selain 0/1 ditolak dengan jelas.
   */
  async pingProtocol(): Promise<number> {
    try {
      const r = asRecord(await this.request({ op: "ping" }))
      const p = typeof r.protocol === "number" ? r.protocol : 0
      if (p !== 1 && p !== 0) throw new Error(`vpanda-helper protocol tidak didukung: got ${p}, expected 1`)
      return p
    } catch (err) {
      if (err instanceof Error && /unknown op/.test(err.message)) return 0
      throw err
    }
  }

  async launchPage(backend: "lightpanda" | "chromium" | "auto", engineBinary?: string): Promise<number> {
    const launchPayload: Record<string, unknown> = { op: "launch", backend }
    if (engineBinary) launchPayload.binary = engineBinary
    const launchRec = asRecord(await this.request(launchPayload))
    if (typeof launchRec.protocol === "number" && launchRec.protocol !== 1) {
      throw new Error(`vpanda-helper protocol tidak didukung: got ${launchRec.protocol}, expected 1`)
    }
    // v-panda ≥0.9.1 melaporkan backend TER-RESOLVE. Untuk request
    // eksplisit nilainya harus sama dengan yang diminta — mismatch
    // berarti fidelity yang diharapkan pemanggil tidak terpenuhi
    // (mis. diminta chromium ternyata lightpanda), jadi gagal jelas.
    if (typeof launchRec.backend === "string" && launchRec.backend !== "") {
      if (launchRec.backend !== "lightpanda" && launchRec.backend !== "chromium") {
        throw new Error(`vpanda-helper melaporkan backend tidak dikenal: ${launchRec.backend}`)
      }
      if (backend !== "auto" && launchRec.backend !== backend) {
        throw new Error(`vpanda-helper mismatch backend: diminta ${backend}, ter-resolve ${launchRec.backend}`)
      }
    }
    const pageRec = asRecord(await this.request({ op: "new_page" }))
    const page = typeof pageRec.page === "number" ? pageRec.page : 0
    if (!page) throw new Error("vpanda-helper tidak mengembalikan id page dari new_page")
    return page
  }

  async close(): Promise<void> {
    this.signal?.removeEventListener("abort", this.onAbort)
    try {
      this.child.stdin?.end()
    } catch {}
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => this.child.once("exit", () => resolve(true))),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ])
    if (!exited) killProcessGroup(this.child, true)
  }
}

function openSession(helperPath: string, timeoutMs: number, signal?: AbortSignal): VpandaSession {
  return new VpandaSession(spawn(helperPath, [], { stdio: ["pipe", "pipe", "pipe"] }), timeoutMs, signal)
}

/**
 * Render satu URL lewat vpanda-helper: launch → new_page → goto →
 * (wait_for_function) → evaluate_any(expression) → close. Helper
 * selalu dimatikan pada semua jalur keluar. Timeout total
 * ditegakkan di sisi TS: helper yang menggantung dibunuh dan
 * dilaporkan sebagai error, tidak pernah menyeret pemanggil
 * tanpa batas.
 */
export async function fetchViaVpanda(opts: VpandaFetchOptions): Promise<VpandaFetchResult> {
  const session = openSession(opts.helperPath, opts.timeoutMs, opts.signal)
  try {
    await session.pingProtocol()
    const page = await session.launchPage(opts.backend ?? "lightpanda", opts.engineBinary)
    await session.request({
      op: "goto",
      page,
      url: opts.url,
      timeout_ms: Math.max(1, session.remaining()),
      wait_until: "load",
    })
    if (opts.waitForFunction) {
      await session.request({ op: "wait_for_function", page, expr: opts.waitForFunction })
    }
    const value = asRecord(await session.request({ op: "evaluate_any", page, expr: opts.expression }))
    await session.request({ op: "close" }).catch(() => undefined)
    return {
      ok: true,
      value: {
        title: asString(value.title),
        url: asString(value.url),
        html: asString(value.html),
        text: asString(value.text),
      },
    }
  } catch (err) {
    return { ok: false, error: session.withStderr(`vpanda gagal: ${err instanceof Error ? err.message : String(err)}`) }
  } finally {
    await session.close()
  }
}

/**
 * Screenshot satu URL lewat vpanda-helper: launch → new_page →
 * emulate viewport/skema warna best-effort → goto → screenshot →
 * close. Keberhasilan wajib dibuktikan file hasil tidak kosong —
 * respons op sukses tanpa file tetap dilaporkan gagal.
 */
export async function screenshotViaVpanda(opts: VpandaScreenshotOptions): Promise<VpandaScreenshotResult> {
  const session = openSession(opts.helperPath, opts.timeoutMs, opts.signal)
  try {
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true })
    await session.pingProtocol()
    const page = await session.launchPage(opts.backend ?? "lightpanda", opts.engineBinary)
    await session
      .request({ op: "emulate_viewport", page, width: opts.width, height: opts.height, device_scale_factor: 1, mobile: false })
      .catch(() => undefined)
    if (opts.colorScheme === "light" || opts.colorScheme === "dark") {
      await session.request({ op: "emulate_color_scheme", page, scheme: opts.colorScheme }).catch(() => undefined)
    }
    await session.request({
      op: "goto",
      page,
      url: opts.url,
      timeout_ms: Math.max(1, session.remaining()),
      wait_until: "load",
    })
    const shotRec = asRecord(
      await session.request({ op: "screenshot", page, path: opts.outFile, format: "png", full_page: false }),
    )
    await session.request({ op: "close" }).catch(() => undefined)
    let size = 0
    try {
      size = fs.statSync(opts.outFile).size
    } catch {}
    if (!size) throw new Error("vpanda screenshot tidak menghasilkan file")
    if (typeof shotRec.bytes === "number" && shotRec.bytes !== size) {
      throw new Error(`vpanda screenshot metadata bytes ${shotRec.bytes} != ukuran file ${size}`)
    }
    return { ok: true, file: opts.outFile }
  } catch (err) {
    return { ok: false, error: session.withStderr(`vpanda screenshot gagal: ${err instanceof Error ? err.message : String(err)}`) }
  } finally {
    await session.close()
  }
}
