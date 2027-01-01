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
// terstruktur agar pemanggil bisa fallback ke jalur CDP TS lama
// (runInLightpanda di cdp.ts) — perilaku lama tidak berubah bila
// helper absen/rusak.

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
  /** Backend helper: "lightpanda" (default) atau "chromium" bila binernya ada. */
  backend?: "lightpanda" | "chromium"
  signal?: AbortSignal
  /** Expression JS yang dievaluasi sesudah navigasi (hasilnya objek halaman). */
  expression: string
  /** Expression JS opsional yang ditunggu truthy sebelum expression utama. */
  waitForFunction?: string
}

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
 * Render satu URL lewat vpanda-helper: launch → new_page → goto →
 * (wait_for_function) → evaluate_any(expression) → close. Helper
 * selalu dimatikan (op close, lalu kill grup bila masih hidup)
 * pada semua jalur keluar. Timeout total ditegakkan di sisi TS:
 * helper yang menggantung dibunuh dan dilaporkan sebagai error,
 * tidak pernah menyeret webfetch tanpa batas.
 */
export async function fetchViaVpanda(opts: VpandaFetchOptions): Promise<VpandaFetchResult> {
  const deadline = Date.now() + Math.max(1, Math.round(opts.timeoutMs) || 30000)
  const remaining = () => deadline - Date.now()
  let child: ChildProcess | undefined
  let stderrTail = ""
  const pending = new Map<number, PendingRequest>()
  let nextId = 0
  let buffer = ""
  const decoder = new StringDecoder("utf8")
  const stderrDecoder = new StringDecoder("utf8")

  const fail = (msg: string): VpandaFetchResult => ({
    ok: false,
    error: stderrTail.trim() ? `${msg} [vpanda-helper stderr: ${stderrTail.trim().slice(-500)}]` : msg,
  })

  try {
    if (opts.signal?.aborted) return fail("vpanda: dibatalkan sebelum mulai")
    child = spawn(opts.helperPath, [], { stdio: ["pipe", "pipe", "pipe"] })
    const proc = child
    proc.on("error", (err) => {
      for (const [, p] of pending) p.reject(err)
      pending.clear()
    })
    proc.stdout?.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk)
      let idx: number
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let msg: unknown
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        const rec = asRecord(msg)
        const id = typeof rec.id === "number" ? rec.id : -1
        const p = pending.get(id)
        if (!p) continue
        pending.delete(id)
        if (rec.ok === true) {
          p.resolve(rec.result)
        } else {
          p.reject(new Error(typeof rec.error === "string" && rec.error ? rec.error : "vpanda-helper menolak request"))
        }
      }
    })
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-4000)
    })

    const request = async (payload: Record<string, unknown>): Promise<unknown> => {
      if (remaining() <= 0) throw new Error(`timeout ${Math.round(opts.timeoutMs)}ms di vpanda-helper sebelum op ${String(payload.op)}`)
      const id = ++nextId
      const result = new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject })
      })
      const timer = setTimeout(() => {
        const p = pending.get(id)
        if (p) {
          pending.delete(id)
          p.reject(new Error(`timeout menunggu respons vpanda-helper op ${String(payload.op)}`))
        }
      }, Math.max(1, remaining()))
      try {
        proc.stdin?.write(`${JSON.stringify({ id, ...payload })}\n`)
        return await result
      } finally {
        clearTimeout(timer)
      }
    }

    const onAbort = () => {
      for (const [, p] of pending) p.reject(new Error("vpanda: dibatalkan pemanggil"))
      pending.clear()
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const launchPayload: Record<string, unknown> = { op: "launch", backend: opts.backend ?? "lightpanda" }
      if (opts.engineBinary) launchPayload.binary = opts.engineBinary
      await request(launchPayload)
      const pageRec = asRecord(await request({ op: "new_page" }))
      const page = typeof pageRec.page === "number" ? pageRec.page : 0
      if (!page) throw new Error("vpanda-helper tidak mengembalikan id page dari new_page")
      await request({
        op: "goto",
        page,
        url: opts.url,
        timeout_ms: Math.max(1, remaining()),
        wait_until: "load",
      })
      if (opts.waitForFunction) {
        await request({ op: "wait_for_function", page, expr: opts.waitForFunction })
      }
      const value = asRecord(await request({ op: "evaluate_any", page, expr: opts.expression }))
      await request({ op: "close" }).catch(() => undefined)
      return {
        ok: true,
        value: {
          title: asString(value.title),
          url: asString(value.url),
          html: asString(value.html),
          text: asString(value.text),
        },
      }
    } finally {
      opts.signal?.removeEventListener("abort", onAbort)
    }
  } catch (err) {
    return fail(`vpanda gagal: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    if (child) {
      try {
        child.stdin?.end()
      } catch {}
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => child!.once("exit", () => resolve(true))),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
      ])
      if (!exited) killProcessGroup(child, true)
    }
  }
}
